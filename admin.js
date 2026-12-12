// Nexus Chat admin tools: ban, timeout, kick and mute in voice, delete an account.
// The database checks every action (admins only, never on another admin); this
// file is the buttons in Settings and how everyone's page reacts right away.
"use strict";

// Who is banned, timed out or muted right now, so voice can leave them out.
async function loadModState() {
  if (!("voice_muted" in S.me)) return;
  const { data } = await sb.from("profiles").select("id, banned, timeout_until, voice_muted")
    .or(`banned.eq.true,voice_muted.eq.true,timeout_until.gt.${new Date().toISOString()}`);
  S.mod.clear();
  for (const p of data || []) S.mod.set(p.id, p);
}

function onProfileChange({ new: row }) {
  if (!row || !S.me) return;
  if (row.id === S.me.id) {
    const before = S.me;
    S.me = { ...S.me, ...row };
    if (before.is_admin !== S.me.is_admin) { renderMe(); renderSidebar(); }
    if (isChat(S.view) && (before.banned !== S.me.banned || before.timeout_until !== S.me.timeout_until)) {
      renderLock();
      renderMessages();
    }
    if (!before.banned && S.me.banned) toast("A moderator banned you from posting.", true);
    else if (timedOut(S.me) && before.timeout_until !== S.me.timeout_until) toast("A moderator timed you out until " + fmtStamp(S.me.timeout_until) + ".", true);
    else if (before.timeout_until && !S.me.timeout_until) toast("Your timeout was ended early.");
    if (typeof voiceModSelf === "function") voiceModSelf(before);
    return;
  }
  const was = S.mod.get(row.id);
  const now = { id: row.id, banned: row.banned, timeout_until: row.timeout_until, voice_muted: row.voice_muted };
  if (now.banned || now.voice_muted || timedOut(now)) S.mod.set(row.id, now); else S.mod.delete(row.id);
  // Someone timed out shows up again here when their time runs out.
  if (timedOut(now)) setTimeout(() => { if (typeof voiceModChanged === "function") voiceModChanged(row.id); }, Math.min(Date.parse(now.timeout_until) - Date.now() + 500, 6 * 3600 * 1000));
  if (typeof voiceModChanged === "function" && (was || S.mod.has(row.id))) voiceModChanged(row.id);
}

// ------------------------------------------------------------------ Settings > Admin
const adminName = () => $("ban-name").value.trim();

async function adminCall(fn, args, done) {
  const name = adminName();
  if (!name) { toast("Type a username first.", true); $("ban-name").focus(); return; }
  const { data, error } = await sb.rpc(fn, { target: name, ...args });
  if (error) return toast(errText(error), true);
  toast(done(name, data));
}

function inVoice(name) {
  for (const p of S.online.values()) if (p.username.toLowerCase() === name.toLowerCase()) return p.voice || "";
  return "";
}

$("kick-btn").onclick = () => {
  const name = adminName();
  if (name && !inVoice(name)) return toast(`${name} isn't in voice right now.`, true);
  adminCall("kick_from_voice", {}, (n) => `${n} was removed from voice.`);
};
$("vmute-btn").onclick = () => adminCall("set_voice_mute", { value: true }, (n) => `${n} is muted in voice until you unmute them.`);
$("vunmute-btn").onclick = () => adminCall("set_voice_mute", { value: false }, (n) => `${n} can talk in voice again.`);
$("timeout-btn").onclick = () => {
  const secs = Number($("timeout-len").value);
  const label = $("timeout-len").selectedOptions[0].textContent;
  adminCall("set_timeout", { seconds: secs }, (n) => `${n} is timed out for ${label}.`);
};
$("untimeout-btn").onclick = () => adminCall("set_timeout", { seconds: 0 }, (n) => `${n}'s timeout is over.`);

$("deluser-btn").onclick = () => {
  const name = adminName();
  if (!name) { toast("Type a username first.", true); $("ban-name").focus(); return; }
  $("deluser-text").textContent = `This deletes ${name}'s account: their sign-in, profile, friends and reactions. It can't be undone.`;
  $("deluser-keep").checked = true;
  $("deluser-confirm").textContent = `Delete ${name}`;
  $("deluser-confirm").disabled = false;
  $("deluser-dialog").dataset.name = name;
  $("deluser-dialog").showModal();
};
$("deluser-confirm").onclick = async () => {
  const name = $("deluser-dialog").dataset.name;
  const keep = $("deluser-keep").checked;
  $("deluser-confirm").disabled = true;
  const { data: pic, error } = await sb.rpc("delete_user", { target: name, keep_messages: keep });
  $("deluser-confirm").disabled = false;
  if (error) return toast(errText(error), true);
  $("deluser-dialog").close();
  if (pic) sb.functions.invoke("files", { body: { action: "avatar-purge", path: pic } }).catch(() => {});
  $("ban-name").value = "";
  toast(keep ? `Deleted ${name}'s account. Their messages stay.` : `Deleted ${name}'s account and their messages.`);
};

// The extra admin buttons only work once the database update has been run.
function renderAdminTools() {
  const ready = !!S.me && "voice_muted" in S.me;
  for (const id of ["kick-btn", "vmute-btn", "vunmute-btn", "timeout-len", "timeout-btn", "untimeout-btn", "deluser-btn"]) $(id).disabled = !ready;
}
