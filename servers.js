// Nexus Chat: servers. A strip on the left holds Messages (friends and DMs) and one
// icon per server. "Nexus" is the server everyone's in: #global, its channels and the
// voice rooms from before. Anyone can make their own server and bring friends in
// with a server code. Servers turn on once supabase/servers.sql has been run; until
// then the strip shows Messages and Nexus only.
"use strict";

const SV = {
  ready: false,           // servers.sql has been run
  list: [],               // servers I'm in, Nexus first
  mine: new Map(),        // server id -> { is_mod } for servers I've joined
  members: new Map(),     // server id -> Map(user id -> { is_mod, joined_at })
  people: new Map(),      // user id -> { username, color } for members who aren't online
  current: "nexus",       // server on screen, or null for Messages
  last: JSON.parse(localStorage.getItem("nexus-last-view") || "{}"), // server id -> last view there
  home: "friends",        // last view in Messages
};
const NEXUS = "nexus";
const isHomeView = (v) => v === "friends" || v.startsWith("dm:") || v.startsWith("voice:dm:");

function currentServer() { return SV.current; }
function serverById(id) { return SV.list.find((s) => s.id === id) || null; }

// Which server a view belongs to: a channel, a voice room, or null for Messages.
function serverOfView(v) {
  if (!v || isHomeView(v)) return null;
  if (v === GLOBAL) return NEXUS;
  const key = v.startsWith("voice:") ? v.slice(6) : v;
  if (key.startsWith("ch-")) {
    const c = S.textChannels.find((x) => x.id === key);
    return c ? c.server_id || NEXUS : NEXUS;
  }
  return NEXUS; // the voice rooms from the site's settings
}

// What I may do in a server. Nexus goes by roles; in other servers the owner can do
// everything and mods can manage channels, messages and codes.
function serverCan(s, perm) {
  if (!s || s === NEXUS) return can(perm);
  const srv = serverById(s);
  if (!srv || !S.me || S.me.banned) return false;
  if (srv.owner === S.me.id) return true;
  return !!SV.mine.get(s)?.is_mod && ["channels", "messages", "invites"].includes(perm);
}
const isOwner = (s) => !!S.me && serverById(s)?.owner === S.me.id;

function initials(name) {
  const words = String(name || "?").trim().split(/\s+/).filter(Boolean);
  const t = words.length > 1 ? words[0][0] + words[1][0] : (words[0] || "?").slice(0, 2);
  return t.toUpperCase();
}

// ------------------------------------------------------------------ loading
async function loadServers() {
  const { data, error } = await sb.from("servers").select("*").order("created_at");
  SV.ready = !error;
  if (error) {
    SV.list = [{ id: NEXUS, name: "Nexus", color: "#5b9be6", owner: null }];
    SV.mine.clear();
  } else {
    const mine = await sb.from("server_members").select("server_id, is_mod").eq("user_id", S.me.id);
    SV.mine = new Map((mine.data || []).map((m) => [m.server_id, m]));
    const nexus = data.find((s) => s.id === NEXUS) || { id: NEXUS, name: "Nexus", color: "#5b9be6", owner: null };
    SV.list = [nexus, ...data.filter((s) => s.id !== NEXUS && SV.mine.has(s.id))];
  }
  $("rail-add").hidden = !SV.ready;
  renderRail();
}

async function loadMembers(s) {
  if (!SV.ready || !s || s === NEXUS) return;
  const { data, error } = await sb.from("server_members").select("user_id, is_mod, joined_at").eq("server_id", s);
  if (error) return;
  SV.members.set(s, new Map(data.map((m) => [m.user_id, m])));
  const missing = data.map((m) => m.user_id).filter((id) => !SV.people.has(id));
  if (missing.length) {
    const { data: ppl } = await sb.from("profiles").select("id, username, color").in("id", missing);
    for (const p of ppl || []) SV.people.set(p.id, { username: p.username, color: p.color });
  }
  if (SV.current === s) renderOnline();
}

// ------------------------------------------------------------------ the strip
function serverUnread(s) {
  let n = 0;
  if (s === NEXUS) n += chan(GLOBAL).unread;
  for (const c of S.textChannels) if ((c.server_id || NEXUS) === s) n += chan(c.id).unread;
  return n;
}

function homeUnread() {
  let n = typeof incoming === "function" ? incoming().length : 0;
  for (const [k, c] of S.channels) if (k.startsWith("dm:")) n += c.unread;
  return n;
}

function railButton(cls, label, active, unread, onclick) {
  const b = el("button", "rail-btn " + cls + (active ? " active" : "") + (unread ? " unread" : ""));
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", unread ? `${label}, new messages` : label);
  if (active) b.setAttribute("aria-current", "true");
  b.onclick = onclick;
  return b;
}

function renderRail() {
  const box = $("rail-servers");
  if (!box || !S.me) return;
  const home = $("rail-home");
  home.classList.toggle("active", SV.current === null);
  const hu = homeUnread();
  $("rail-home-badge").hidden = !hu;
  $("rail-home-badge").textContent = hu > 99 ? "99+" : String(hu);
  box.replaceChildren();
  for (const s of SV.list) {
    const b = railButton("server", s.name, SV.current === s.id, serverUnread(s.id), () => openServer(s.id));
    b.dataset.server = s.id;
    const face = el("span", "rail-face", initials(s.name));
    face.style.setProperty("--srv", s.color || "#5b9be6");
    b.append(face);
    box.append(b);
  }
}

// The panel next to the strip shows either Messages or the server's channels.
function renderPanelMode() {
  const side = $("sidebar");
  const s = SV.current;
  side.dataset.mode = s ? "server" : "home";
  $("nav-global").hidden = s !== NEXUS;
  const srv = s && serverById(s);
  $("side-title").textContent = s ? (srv?.name || "Nexus") : "Messages";
  $("server-menu").hidden = !(SV.ready && s && s !== NEXUS);
  const voice = typeof voiceRoomsHere === "function" ? voiceRoomsHere() : [];
  $("voice-label").hidden = !voice.length && !(typeof canHere === "function" && canHere("channels"));
}

function openServer(s) {
  if (s === null) return openView(SV.home && (SV.home === "friends" || accepted().some((f) => dmKey(f.requester_name, f.addressee_name) === SV.home)) ? SV.home : "friends");
  const last = SV.last[s];
  if (last && serverOfView(last) === s && (last === GLOBAL || S.textChannels.some((c) => c.id === last.replace(/^voice:/, "")) || last.startsWith("voice:"))) {
    return openView(last);
  }
  if (s === NEXUS) return openView(GLOBAL);
  const first = S.textChannels.find((c) => c.server_id === s && (c.kind || "text") === "text");
  if (first) return openView(first.id);
  // A server with no text channels yet: show its first voice room, or just the panel.
  const v = S.textChannels.find((c) => c.server_id === s);
  if (v) return openView("voice:" + v.id);
  SV.current = s;
  renderSidebar();
}

$("rail-home").onclick = () => openServer(null);

// ------------------------------------------------------------------ hooks into the app
{
  const before = openView;
  openView = function (view) {
    SV.current = serverOfView(view);
    if (SV.current) { SV.last[SV.current] = view; localStorage.setItem("nexus-last-view", JSON.stringify(SV.last)); }
    else SV.home = view;
    if (SV.current && SV.current !== NEXUS && !SV.members.has(SV.current)) loadMembers(SV.current);
    const r = before(view);
    renderOnline();
    return r;
  };
}
{
  const before = renderSidebar;
  renderSidebar = function () {
    before();
    if (!S.me) return;
    renderPanelMode();
    renderRail();
    if (typeof renderVoiceSide === "function") renderVoiceSide();
  };
}
{
  const before = loadChannels;
  loadChannels = async function () {
    await loadServers();
    return before();
  };
}
{
  const before = stop;
  stop = function () {
    before();
    SV.ready = false;
    SV.list = [];
    SV.mine.clear();
    SV.members.clear();
    SV.current = NEXUS;
    SV.home = "friends";
  };
}

// The member list on the right: in Nexus everyone online, in other servers its members.
{
  const before = renderOnline;
  renderOnline = function () {
    const s = SV.current;
    const members = s && s !== NEXUS ? SV.members.get(s) : null;
    $("members-title").textContent = members ? "Members" : "Online now";
    if (!members) return before();
    const srv = serverById(s);
    const list = $("online-list");
    list.replaceChildren();
    const rows = [...members.keys()].map((id) => {
      const on = S.online.get(id);
      const p = on || SV.people.get(id) || (id === S.me.id ? S.me : null);
      return { id, on, name: p?.username || "Someone", color: p?.color || colorOf(id), m: members.get(id) };
    }).sort((a, b) => (!!b.on - !!a.on) || a.name.localeCompare(b.name));
    const online = rows.filter((r) => r.on).length;
    $("online-count").textContent = `· ${online} of ${rows.length} online`;
    let shownOff = false;
    for (const r of rows) {
      if (!r.on && !shownOff) { list.append(el("div", "members-sub", "Offline")); shownOff = true; }
      const row = el("div", "member" + (r.on ? "" : " off"));
      row.dataset.uid = r.id;
      row.append(avatar(r.name, r.color, "sm", !!r.on, r.id));
      const t = el("div", "m-text");
      const n = el("div", "m-name", r.name);
      n.style.color = r.color;
      if (typeof styleName === "function") styleName(n, r.id, true);
      if (srv?.owner === r.id) n.append(el("span", "role-tag owner", "Owner"));
      else if (r.m?.is_mod) n.append(el("span", "role-tag", "Mod"));
      t.append(n);
      const p = r.on;
      const sub = p ? (p.sharing ? "Sharing their screen" : p.voice ? "In voice: " + roomLabel(p.voice) : p.status) : "";
      if (sub) t.append(el("div", "m-sub", sub));
      row.append(t);
      list.append(row);
    }
  };
}

// ------------------------------------------------------------------ live updates
function serversRealtime(ch) {
  if (!SV.ready) return;
  ch.on("postgres_changes", { event: "*", schema: "public", table: "servers" }, onServerChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "server_members" }, onMemberChange);
}

function onServerChange({ eventType, new: row, old }) {
  if (eventType === "DELETE") return dropServer(old.id, "was deleted");
  const i = SV.list.findIndex((s) => s.id === row.id);
  if (i < 0) return;
  SV.list[i] = row;
  renderSidebar();
  renderOnline();
  if (SV.current === row.id && isChat(S.view)) renderMessages();
}

async function onMemberChange({ eventType, new: row, old }) {
  const r = eventType === "DELETE" ? old : row;
  if (!r?.server_id) return;
  if (r.user_id === S.me.id) {
    if (eventType === "DELETE") return dropServer(r.server_id, "removed you");
    if (eventType === "INSERT" && !SV.mine.has(r.server_id)) { await loadChannels(); return; }
    SV.mine.set(r.server_id, row);
    renderSidebar();
  }
  const m = SV.members.get(r.server_id);
  if (!m) return;
  if (eventType === "DELETE") m.delete(r.user_id);
  else {
    m.set(r.user_id, row);
    if (!S.online.has(r.user_id) && !SV.people.has(r.user_id)) return loadMembers(r.server_id);
  }
  if (SV.current === r.server_id) { renderOnline(); if (isChat(S.view)) renderMessages(); }
}

// I left, got kicked, or the server was deleted.
function dropServer(s, why) {
  const srv = serverById(s);
  if (!srv || s === NEXUS) return;
  SV.list = SV.list.filter((x) => x.id !== s);
  SV.mine.delete(s);
  SV.members.delete(s);
  const gone = S.textChannels.filter((c) => c.server_id === s).map((c) => c.id);
  S.textChannels = S.textChannels.filter((c) => c.server_id !== s);
  for (const id of gone) S.channels.delete(id);
  if (typeof V !== "undefined" && V.room && gone.includes(V.room) && typeof leaveVoice === "function") leaveVoice();
  if (SV.current === s) openView(GLOBAL);
  else renderSidebar();
  if (why) toast(why === "was deleted" ? `${srv.name} was deleted.` : `You're no longer in ${srv.name}.`);
}

// ------------------------------------------------------------------ make or join
let srvColor = "#5b9be6";
function renderSrvSwatches(boxId, pick) {
  const box = $(boxId);
  box.replaceChildren();
  for (const c of COLORS) {
    const b = el("button", "swatch" + (c.toLowerCase() === srvColor.toLowerCase() ? " sel" : ""));
    b.type = "button";
    b.style.background = c;
    b.title = c;
    b.onclick = () => { srvColor = c; renderSrvSwatches(boxId, pick); if (pick) pick(c); };
    box.append(b);
  }
}

function openServerDialog() {
  srvColor = COLORS[Math.floor(Math.random() * COLORS.length)];
  $("srv-name").value = "";
  $("srv-code").value = "";
  $("srv-error").textContent = "";
  renderSrvSwatches("srv-swatches");
  $("server-dialog").showModal();
  $("srv-name").focus();
}
$("rail-add").onclick = openServerDialog;

$("srv-make").onclick = async () => {
  const name = $("srv-name").value.trim().replace(/\s+/g, " ");
  if (!name) { $("srv-error").textContent = "Give the server a name."; return; }
  $("srv-make").disabled = true;
  const { data, error } = await sb.rpc("create_server", { name, color: srvColor.toLowerCase() });
  $("srv-make").disabled = false;
  if (error) { $("srv-error").textContent = errText(error); return; }
  const srv = Array.isArray(data) ? data[0] : data;
  $("server-dialog").close();
  await loadChannels();
  openServer(srv.id);
  toast(`Made ${srv.name}. Make a server code in its settings to bring friends in.`);
};

async function joinCode(code) {
  const c = cleanCode(code);
  if (!c) return { error: "Type the server code." };
  const { data, error } = await sb.rpc("join_server", { code: c });
  if (error) return { error: errText(error) };
  if (!data) return { error: "That code doesn't work. It may have run out." };
  await loadChannels();
  openServer(data);
  toast(`You're in ${serverById(data)?.name || "the server"}.`);
  return {};
}

$("srv-join").onclick = async () => {
  $("srv-join").disabled = true;
  const r = await joinCode($("srv-code").value);
  $("srv-join").disabled = false;
  if (r.error) $("srv-error").textContent = r.error;
  else $("server-dialog").close();
};
$("srv-code").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("srv-join").click(); } });
$("srv-name").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("srv-make").click(); } });

// Server links look like nexus.raddwastaken.art/?join=ABCD2345. The code waits through
// sign-in and the invite screen, then gets used.
const JOIN_KEY = "nexus-join";
(() => {
  const q = new URLSearchParams(location.search);
  const c = cleanCode(q.get("join"));
  if (!c) return;
  sessionStorage.setItem(JOIN_KEY, c);
  q.delete("join");
  history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash);
})();
{
  const before = connectRealtime;
  connectRealtime = function () {
    before();
    const c = sessionStorage.getItem(JOIN_KEY);
    if (!c) return;
    sessionStorage.removeItem(JOIN_KEY);
    if (!SV.ready) return;
    // Opening Nexus happens right after this; join once that's done.
    setTimeout(async () => { const r = await joinCode(c); if (r.error) toast(r.error, true); }, 0);
  };
}
const serverLink = (code) => location.origin + "/?join=" + code;

// ------------------------------------------------------------------ server settings
let ssServer = null;

function openServerSettings() {
  const s = SV.current;
  const srv = serverById(s);
  if (!srv || s === NEXUS) return;
  ssServer = s;
  srvColor = srv.color || "#5b9be6";
  $("ss-title").textContent = srv.name;
  $("ss-name").value = srv.name;
  $("ss-edit").hidden = !isOwner(s);
  renderSrvSwatches("ss-swatches");
  $("ss-codes").hidden = !serverCan(s, "invites");
  $("ss-leave").hidden = isOwner(s);
  $("ss-delete").hidden = !isOwner(s);
  $("ss-error").textContent = "";
  renderServerCodes();
  renderServerMembers();
  if (!SV.members.has(s)) loadMembers(s).then(renderServerMembers);
  $("server-settings").showModal();
}
$("server-menu").onclick = openServerSettings;
$("side-title").onclick = () => { if (!$("server-menu").hidden) openServerSettings(); };

$("ss-save").onclick = async () => {
  const name = $("ss-name").value.trim().replace(/\s+/g, " ");
  const { data, error } = await sb.rpc("update_server", { id: ssServer, name, color: srvColor.toLowerCase() });
  if (error) { $("ss-error").textContent = errText(error); return; }
  onServerChange({ eventType: "UPDATE", new: Array.isArray(data) ? data[0] : data });
  $("ss-title").textContent = name;
  toast("Saved.");
};

async function renderServerCodes() {
  const list = $("ss-code-list");
  list.replaceChildren();
  if ($("ss-codes").hidden) return;
  const { data, error } = await sb.from("server_invites").select("*").eq("server_id", ssServer).order("created_at", { ascending: false });
  if (error) return list.append(el("p", "modal-text", "Couldn't load codes: " + errText(error)));
  if (!data.length) return list.append(el("p", "modal-text", "No codes yet. Make one and send the link to friends."));
  for (const i of data) {
    const line = inviteLine(i);
    const row = el("div", "inv-row" + (line.done ? " done" : ""));
    row.append(el("code", "inv-code", i.code), el("span", "inv-info", line.text));
    const copy = el("button", "btn", "Copy link");
    copy.type = "button";
    copy.disabled = line.done;
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(serverLink(i.code)); toast("Server link copied."); }
      catch { toast("Couldn't copy. The code is " + i.code + ".", true); }
    };
    const del = el("button", "btn danger-text", "Delete");
    del.type = "button";
    del.onclick = async () => {
      const { error: e } = await sb.rpc("delete_server_invite", { code: i.code });
      if (e) return toast(errText(e), true);
      renderServerCodes();
    };
    row.append(copy, del);
    list.append(row);
  }
}

$("ss-make").onclick = async () => {
  const uses = $("ss-uses").value;
  const { data, error } = await sb.rpc("create_server_invite", { server: ssServer, max_uses: uses ? Number(uses) : null, seconds: Number($("ss-time").value) });
  if (error) { $("ss-error").textContent = errText(error); return; }
  const code = Array.isArray(data) ? data[0]?.code : data?.code;
  try { await navigator.clipboard.writeText(serverLink(code)); toast(`Made ${code}. The link is copied.`); }
  catch { toast(`Made ${code}.`); }
  renderServerCodes();
};

function renderServerMembers() {
  const box = $("ss-members");
  if (!box || !ssServer) return;
  box.replaceChildren();
  const s = ssServer, srv = serverById(s), members = SV.members.get(s);
  if (!members) return box.append(el("p", "modal-text", "Loading members"));
  $("ss-members-title").textContent = `Members · ${members.size}`;
  const owner = isOwner(s), mod = serverCan(s, "channels");
  const rows = [...members.values()].map((m) => {
    const p = S.online.get(m.user_id) || SV.people.get(m.user_id) || (m.user_id === S.me.id ? S.me : {});
    return { ...m, name: p.username || "Someone", color: p.color || colorOf(m.user_id) };
  }).sort((a, b) => (b.user_id === srv.owner) - (a.user_id === srv.owner) || b.is_mod - a.is_mod || a.name.localeCompare(b.name));
  for (const m of rows) {
    const row = el("div", "ss-member");
    row.append(avatar(m.name, m.color, "sm", null, m.user_id));
    const n = el("span", "ss-name", m.name);
    n.style.color = m.color;
    row.append(n);
    if (m.user_id === srv.owner) row.append(el("span", "role-tag owner", "Owner"));
    else if (m.is_mod) row.append(el("span", "role-tag", "Mod"));
    const isMe = m.user_id === S.me.id, isTheOwner = m.user_id === srv.owner;
    if (owner && !isMe) {
      const t = el("button", "btn", m.is_mod ? "Remove mod" : "Make mod");
      t.type = "button";
      t.onclick = () => memberCall("set_server_mod", { server: s, target: m.user_id, value: !m.is_mod }, m.is_mod ? `${m.name} isn't a mod now.` : `${m.name} is a mod now.`);
      const give = el("button", "btn", "Make owner");
      give.type = "button";
      give.onclick = () => {
        if (!confirm(`Make ${m.name} the owner of ${srv.name}? You'll stay as a mod.`)) return;
        memberCall("give_server", { server: s, target: m.user_id }, `${m.name} owns ${srv.name} now.`, true);
      };
      row.append(t, give);
    }
    if (!isMe && !isTheOwner && (owner || (mod && !m.is_mod))) {
      const k = el("button", "btn danger-text", "Kick");
      k.type = "button";
      k.onclick = () => {
        if (!confirm(`Kick ${m.name} from ${srv.name}? They can come back with a server code.`)) return;
        memberCall("kick_member", { server: s, target: m.user_id }, `Kicked ${m.name}.`);
      };
      row.append(k);
    }
    box.append(row);
  }
}

async function memberCall(fn, args, done, reload = false) {
  const { error } = await sb.rpc(fn, args);
  if (error) { $("ss-error").textContent = errText(error); return; }
  toast(done);
  if (reload) await loadServers();
  await loadMembers(args.server);
  if ($("server-settings").open) openServerSettings();
}

$("ss-leave").onclick = async () => {
  const srv = serverById(ssServer);
  if (!srv || !confirm(`Leave ${srv.name}? You'll need a server code to come back.`)) return;
  const { error } = await sb.rpc("leave_server", { id: ssServer });
  if (error) { $("ss-error").textContent = errText(error); return; }
  $("server-settings").close();
  dropServer(ssServer, null);
  toast(`You left ${srv.name}.`);
};

$("ss-delete").onclick = async () => {
  const srv = serverById(ssServer);
  if (!srv || !confirm(`Delete ${srv.name}? Every channel and message in it goes too, and this can't be undone.`)) return;
  const { error } = await sb.rpc("delete_server", { id: ssServer });
  if (error) { $("ss-error").textContent = errText(error); return; }
  $("server-settings").close();
  dropServer(ssServer, null);
  toast(`Deleted ${srv.name}.`);
};
