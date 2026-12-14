// Nexus Chat: invite codes. New accounts wait at the invite screen until a code
// (or an admin) lets them in. Admins make and remove codes in Settings > Admin.

const INVITE_KEY = "nexus-invite";
const cleanCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);

// A code typed at sign-up, or from an invite link, is used once the account exists.
function keepInvite(code) {
  const c = cleanCode(code);
  if (c) sessionStorage.setItem(INVITE_KEY, c); else sessionStorage.removeItem(INVITE_KEY);
}

// Invite links look like nexus.raddwastaken.art/?invite=ABCD2345
(() => {
  const q = new URLSearchParams(location.search);
  const c = cleanCode(q.get("invite"));
  if (!c) return;
  keepInvite(c);
  q.delete("invite");
  history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash);
  $("auth-invite").value = c;
  $("invite-code").value = c;
  setTimeout(() => { if (!S.me && !$("auth").hidden && $("invite-form").hidden) setRegistering(true); });
})();

let invitePending = null;

async function needInvite(profile) {
  invitePending = profile;
  const saved = sessionStorage.getItem(INVITE_KEY);
  if (saved) {
    const { data } = await sb.rpc("redeem_invite", { code: saved });
    sessionStorage.removeItem(INVITE_KEY);
    if (data === true) return start(profile.id);
    showInvite(saved, "That invite code didn't work. Check it, or ask for a new one.");
  } else {
    showInvite("", "");
  }
}

function showInvite(code, err) {
  $("app").hidden = true;
  $("auth").hidden = false;
  for (const id of ["auth-form", "auth-discord", "auth-switch"]) $(id).hidden = true;
  $("auth-switch").parentElement.hidden = true;
  document.querySelector(".auth-or").hidden = true;
  $("auth-sub").textContent = `You're signed in as ${invitePending?.username || "a new account"}. Nexus is invite only, so enter the code you were given.`;
  $("invite-form").hidden = false;
  if (code) $("invite-code").value = code;
  $("invite-error").textContent = err || "";
  $("invite-submit").disabled = false;
  $("invite-code").focus();
}

function hideInvite() {
  invitePending = null;
  for (const id of ["auth-form", "auth-discord", "auth-switch"]) $(id).hidden = false;
  $("auth-switch").parentElement.hidden = false;
  document.querySelector(".auth-or").hidden = false;
  $("invite-form").hidden = true;
}

$("invite-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const code = cleanCode($("invite-code").value);
  if (code.length !== 8) { $("invite-error").textContent = "Invite codes are 8 letters and numbers."; return; }
  $("invite-submit").disabled = true;
  $("invite-error").textContent = "";
  const { data, error } = await sb.rpc("redeem_invite", { code });
  if (error) { $("invite-error").textContent = errText(error); $("invite-submit").disabled = false; return; }
  if (data !== true) { $("invite-error").textContent = "That code didn't work. It may be used up or out of date."; $("invite-submit").disabled = false; return; }
  const id = invitePending.id;
  hideInvite();
  $("auth").hidden = true;
  start(id);
};

$("invite-signout").onclick = async () => {
  invitePending = null;
  await sb.auth.signOut();
  showAuth();
};

// ------------------------------------------------------------------ Settings > Admin
function inviteLink(code) { return location.origin + "/?invite=" + code; }

function inviteLine(i) {
  const used = i.max_uses ? `${i.uses} of ${i.max_uses} used` : `${i.uses} used`;
  const ends = i.expires_at ? "until " + fmtStamp(i.expires_at) : "never runs out";
  const done = (i.max_uses && i.uses >= i.max_uses) || (i.expires_at && Date.parse(i.expires_at) < Date.now());
  return { text: `${used}, ${done ? "finished" : ends}`, done };
}

async function renderInvites() {
  const box = $("invite-admin");
  box.hidden = CFG.invites === false || !(S.me && "approved" in S.me && can("invites"));
  $("approve-btn").disabled = box.hidden;
  if (box.hidden) return;
  const { data, error } = await sb.from("invites").select("*").order("created_at", { ascending: false });
  const list = $("inv-list");
  list.replaceChildren();
  if (error) return list.append(el("p", "modal-text", "Couldn't load invites: " + errText(error)));
  if (!data.length) return list.append(el("p", "modal-text", "No invite codes yet."));
  for (const i of data) {
    const line = inviteLine(i);
    const row = el("div", "inv-row" + (line.done ? " done" : ""));
    row.append(el("code", "inv-code", i.code), el("span", "inv-info", line.text));
    const copy = el("button", "btn", "Copy link");
    copy.type = "button";
    copy.disabled = line.done;
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(inviteLink(i.code)); toast("Invite link copied."); }
      catch { toast("Couldn't copy. The code is " + i.code + ".", true); }
    };
    const del = el("button", "btn danger-text", "Delete");
    del.type = "button";
    del.onclick = async () => {
      const { error: e } = await sb.rpc("delete_invite", { code: i.code });
      if (e) return toast(errText(e), true);
      renderInvites();
    };
    row.append(copy, del);
    list.append(row);
  }
}

$("inv-make").onclick = async () => {
  const uses = $("inv-uses").value;
  const { data, error } = await sb.rpc("create_invite", { max_uses: uses ? Number(uses) : null, seconds: Number($("inv-time").value) });
  if (error) return toast(errText(error), true);
  const code = Array.isArray(data) ? data[0]?.code : data?.code;
  try { await navigator.clipboard.writeText(inviteLink(code)); toast(`Made ${code}. The link is copied.`); }
  catch { toast(`Made ${code}.`); }
  renderInvites();
};

$("approve-btn").onclick = () => adminCall("approve_user", {}, (n) => `${n} is in.`);

// Hook into the settings window next to the other admin tools.
{
  const before = renderAdminTools;
  renderAdminTools = function () { before(); renderInvites(); };
}
