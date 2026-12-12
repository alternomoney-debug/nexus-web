// Nexus Chat: roles with powers, and Nexus+ (free perks an admin hands out).
// Everything here waits until roles.sql has been run ("plus" shows up on profiles).

const PERMS = [
  ["channels", "Channels"],
  ["messages", "Delete messages"],
  ["voice", "Voice kick and mute"],
  ["timeout", "Time out"],
  ["ban", "Ban"],
  ["invites", "Invites"],
];
const R = {
  ready: false,
  roles: [],            // rows of public.roles in order
  byUser: new Map(),    // user id -> [role ids]
  plus: new Map(),      // user id -> { color2 } for people with Nexus+
};

function rolesOf(uid) {
  const ids = R.byUser.get(uid) || [];
  return R.roles.filter((r) => ids.includes(r.id));
}

function computePerms() {
  S.myPerms = new Set();
  if (!S.me) return;
  for (const r of rolesOf(S.me.id)) for (const p of r.perms || []) S.myPerms.add(p);
}

async function loadRoles() {
  R.ready = !!S.me && "plus" in S.me;
  if (!R.ready) { S.myPerms = new Set(); return; }
  const [roles, links, plus] = await Promise.all([
    sb.from("roles").select("*").order("position"),
    sb.from("user_roles").select("*"),
    sb.from("profiles").select("id, color2").eq("plus", true),
  ]);
  R.roles = roles.data || [];
  R.byUser.clear();
  for (const l of links.data || []) {
    if (!R.byUser.has(l.user_id)) R.byUser.set(l.user_id, []);
    R.byUser.get(l.user_id).push(l.role_id);
  }
  R.plus.clear();
  for (const p of plus.data || []) R.plus.set(p.id, { color2: p.color2 });
  computePerms();
}

function rolesRealtime(ch) {
  if (!S.me || !("plus" in S.me)) return;
  let t = null;
  const again = () => { clearTimeout(t); t = setTimeout(async () => { await loadRoles(); rolesChanged(); }, 150); };
  ch.on("postgres_changes", { event: "*", schema: "public", table: "roles" }, again)
    .on("postgres_changes", { event: "*", schema: "public", table: "user_roles" }, again);
}

// Redraw whatever shows names, powers or perks.
function rolesChanged() {
  renderMe();
  renderSidebar();
  renderOnline();
  if (isChat(S.view)) { renderHead(); renderMessages(); }
  if ($("settings").open) { renderAdminTools(); renderPlusSettings(); }
}

// Keep Nexus+ up to date when an admin gives or takes it, or someone changes their colors.
{
  const before = onProfileChange;
  onProfileChange = function (p) {
    before(p);
    const row = p?.new;
    if (!row || !("plus" in row)) return;
    const had = R.plus.get(row.id);
    if (row.plus) R.plus.set(row.id, { color2: row.color2 }); else R.plus.delete(row.id);
    const now = R.plus.get(row.id);
    if (row.id === S.me?.id && !!had !== !!now) toast(now ? "You've got Nexus+." : "Your Nexus+ ended.", !now);
    if (!!had !== !!now || had?.color2 !== now?.color2) rolesChanged();
  };
}

// Two-color names and the Nexus+ mark. withRole adds the person's top role (Online list).
function styleName(node, uid, withRole = false) {
  const p = R.plus.get(uid);
  const base = node.style.color;
  node.classList.remove("name-fade");
  if (p?.color2 && base) {
    node.classList.add("name-fade");
    node.style.backgroundImage = `linear-gradient(90deg, ${base}, ${p.color2})`;
  }
  if (p) {
    const mark = el("span", "plus-mark", "+");
    mark.title = "Nexus+";
    node.append(mark);
  }
  if (withRole) {
    const top = rolesOf(uid)[0];
    if (top) {
      const tag = el("span", "role-tag", top.name);
      tag.style.setProperty("--rc", top.color);
      node.append(tag);
    }
  }
}

{
  const before = renderMe;
  renderMe = function () { before(); if (S.me) styleName($("me-name"), S.me.id); };
}

// ------------------------------------------------------------------ Settings: second name color
function renderPlusSettings() {
  const row = $("set-color2-row");
  row.hidden = !S.me?.plus;
  if (row.hidden) return;
  $("set-color2-on").checked = !!S.me.color2;
  $("set-color2").value = S.me.color2 || "#c9a7ff";
  $("set-color2").disabled = !S.me.color2;
}
$("set-color2-on").onchange = (e) => { $("set-color2").disabled = !e.target.checked; };

// Saved together with the rest of Settings.
{
  const save = $("save-settings").onclick;
  $("save-settings").onclick = async () => {
    if (S.me?.plus) {
      const color2 = $("set-color2-on").checked ? $("set-color2").value : null;
      if (color2 !== (S.me.color2 || null)) {
        const { data, error } = await sb.from("profiles").update({ color2 }).eq("id", S.me.id).select().single();
        if (error) return toast("Couldn't save: " + errText(error), true);
        S.me = data;
        R.plus.set(S.me.id, { color2: data.color2 });
        if (S.rt) S.rt.track(presencePayload());
      }
    }
    return save();
  };
}

// ------------------------------------------------------------------ Settings > Admin
async function roleCall(fn, args) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) { toast(errText(error), true); return null; }
  return data ?? true;
}

function renderRolesAdmin() {
  const admin = !!S.me?.is_admin && R.ready;
  $("roles-admin").hidden = !admin;
  $("role-give-row").hidden = !admin;
  if (!admin) return;
  const pick = $("role-pick");
  const was = pick.value;
  pick.replaceChildren();
  for (const r of R.roles) pick.append(new Option(r.name, r.id));
  if (!R.roles.length) pick.append(new Option("No roles yet", ""));
  if (R.roles.some((r) => r.id === was)) pick.value = was;
  $("role-give").disabled = $("role-take").disabled = !R.roles.length;

  const list = $("role-list");
  list.replaceChildren();
  if (!R.roles.length) list.append(el("p", "modal-text", "Make a role, pick what it can do, then give it to people."));
  for (const r of R.roles) {
    const row = el("div", "role-row");
    const color = el("input");
    color.type = "color";
    color.value = r.color;
    color.setAttribute("aria-label", "Color for " + r.name);
    const name = el("input", "role-name");
    name.value = r.name;
    name.maxLength = 24;
    const save = async (perms = r.perms) => {
      const ok = await roleCall("update_role", { id: r.id, name: name.value, color: color.value, perms });
      if (ok) { await loadRoles(); rolesChanged(); }
    };
    color.onchange = () => save();
    name.onchange = () => save();
    const people = [...R.byUser].filter(([, ids]) => ids.includes(r.id)).length;
    const head = el("div", "role-head");
    head.append(color, name, el("span", "role-count", people === 1 ? "1 person" : people + " people"));
    const del = el("button", "btn danger-text", "Delete");
    del.type = "button";
    del.onclick = async () => {
      if (!confirm(`Delete the ${r.name} role? Everyone who has it loses it.`)) return;
      if (await roleCall("delete_role", { id: r.id })) { await loadRoles(); rolesChanged(); }
    };
    head.append(del);
    const perms = el("div", "role-perms");
    for (const [key, label] of PERMS) {
      const b = el("button", "perm" + (r.perms.includes(key) ? " on" : ""), label);
      b.type = "button";
      b.setAttribute("aria-pressed", r.perms.includes(key));
      b.onclick = () => save(r.perms.includes(key) ? r.perms.filter((x) => x !== key) : [...r.perms, key]);
      perms.append(b);
    }
    row.append(head, perms);
    list.append(row);
  }
}

$("role-new").onclick = async () => {
  const name = $("role-new-name").value.trim();
  if (!name) { toast("Give the role a name first.", true); return $("role-new-name").focus(); }
  if (await roleCall("create_role", { name, color: $("role-new-color").value, perms: [] })) {
    $("role-new-name").value = "";
    await loadRoles();
    rolesChanged();
  }
};

function giveRole(value) {
  const name = adminName();
  if (!name) { toast("Type a username first.", true); return $("ban-name").focus(); }
  const role = R.roles.find((r) => r.id === $("role-pick").value);
  if (!role) return;
  roleCall("set_user_role", { target: name, role_id: role.id, value }).then(async (who) => {
    if (!who) return;
    toast(value ? `${who} has the ${role.name} role.` : `${who} no longer has the ${role.name} role.`);
    await loadRoles();
    rolesChanged();
  });
}
$("role-give").onclick = () => giveRole(true);
$("role-take").onclick = () => giveRole(false);

function givePlus(value) {
  const name = adminName();
  if (!name) { toast("Type a username first.", true); return $("ban-name").focus(); }
  roleCall("set_plus", { target: name, value }).then((who) => {
    if (who) toast(value ? `${who} has Nexus+.` : `${who} no longer has Nexus+.`);
  });
}
$("plus-give").onclick = () => givePlus(true);
$("plus-take").onclick = () => givePlus(false);

// Buttons follow powers: people with a role only get the tools their role allows.
{
  const before = renderAdminTools;
  renderAdminTools = function () {
    before();
    if (!S.me) return;
    const ready = "voice_muted" in S.me;
    const set = (ids, on) => { for (const id of ids) $(id).disabled = !on; };
    set(["ban-btn", "unban-btn"], can("ban"));
    set(["kick-btn", "vmute-btn", "vunmute-btn"], ready && can("voice"));
    set(["timeout-len", "timeout-btn", "untimeout-btn"], ready && can("timeout"));
    set(["deluser-btn"], ready && !!S.me.is_admin);
    renderRolesAdmin();
  };
}
{
  const open = openSettings;
  openSettings = function () { open(); renderPlusSettings(); };
  $("open-settings").onclick = openSettings;
}
