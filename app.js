// Nexus Chat, browser client. Talks to the same Supabase project as the desktop app.
"use strict";

const CFG = window.NEXUS_CONFIG;
const sb = window.supabase.createClient(CFG.url, CFG.key, {
  auth: { persistSession: true, autoRefreshToken: true, storageKey: "nexus-auth" },
});

const GLOBAL = "global";
// Views that show messages: #global, other text channels and DMs (not Friends or a voice room).
const isChat = (v) => v === GLOBAL || v.startsWith("ch-") || v.startsWith("dm:");
const PAGE = 60;
const EMOJI = ["👍", "❤️", "😂", "😮", "😢", "🔥", "🎉", "👀", "💀", "🙏", "😭", "👎", "✅", "🤔", "😎", "🫡"];
const COLORS = ["#a2d2ff", "#5b9be6", "#9cc4f2", "#b8f2c8", "#4fbf7f", "#ffe08a", "#ffb46b", "#ff8f8f", "#e86a6a", "#f5a8d4", "#c9a7ff", "#f1f3f5"];

// The desktop app signs people in with an address made from their username; keep it identical.
const loginEmail = (name) => `${name.toLowerCase()}@users.raddwastaken.art`;
// Same as public.dm_key in the database: lowercased names in byte order.
function dmKey(a, b) {
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x < y ? `dm:${x}:${y}` : `dm:${y}:${x}`;
}

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

// ------------------------------------------------------------------ state
const S = {
  me: null,
  friendships: [],
  channels: new Map(),   // key -> { messages: [], complete: bool, loaded: bool, unread: 0, last: msg|null }
  reactions: new Map(),  // message id -> [{ user_id, user_name, emoji }]
  online: new Map(),     // user id -> { username, color, status, sharing }
  colors: new Map(),     // user id -> color seen in messages
  typing: new Map(),     // channel -> Map(username -> expiry ms)
  textChannels: [],      // rows of public.channels other than #global, in sidebar order
  mod: new Map(),        // user id -> { banned, timeout_until, voice_muted } for people under an admin action
  view: GLOBAL,
  friendsTab: "online",
  replyTo: null,
  editing: null,
  rt: null,
  typingSentAt: 0,
};

// What the signed-in person may do: admins can do everything, roles add powers.
function can(perm) { return !!S.me && (!!S.me.is_admin || !!S.myPerms?.has(perm)); }
// The same, for the server a thing belongs to (the server on screen if none is given).
function canHere(perm, server) {
  const s = server === undefined ? (typeof currentServer === "function" ? currentServer() : "nexus") : server;
  return typeof serverCan === "function" ? serverCan(s, perm) : can(perm);
}
function isStaff() { return !!S.me && (!!S.me.is_admin || !!S.myPerms?.size); }

function chan(key) {
  if (!S.channels.has(key)) S.channels.set(key, { messages: [], complete: false, loaded: false, unread: 0, last: null });
  return S.channels.get(key);
}

// ------------------------------------------------------------------ small helpers
function toast(text, err = false) {
  const t = el("div", "toast" + (err ? " err" : ""), text);
  $("toasts").append(t);
  setTimeout(() => t.remove(), err ? 5000 : 2600);
}

function avatar(name, color, size = "", dot = null, uid = null) {
  const wrap = el("div", "avatar-wrap");
  const a = el("div", "avatar " + size, (name || "?").charAt(0).toUpperCase());
  a.style.background = color || "#a2d2ff";
  if (uid && typeof applyAvatar === "function") applyAvatar(a, uid);
  wrap.append(a);
  if (dot !== null) wrap.append(el("span", "dot" + (dot ? " on" : "")));
  return wrap;
}

function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
// "now", "5m", "3h", "2d", then the date: how long ago a DM's last message was.
function shortAgo(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!(ms >= 0)) return "";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "now";
  if (m < 60) return m + "m";
  if (m < 1440) return Math.floor(m / 60) + "h";
  if (m < 7 * 1440) return Math.floor(m / 1440) + "d";
  return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
}
function fmtDay(iso) {
  const d = new Date(iso), now = new Date();
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}
function fmtStamp(iso) {
  const day = fmtDay(iso);
  return (day === "Today" || day === "Yesterday" ? day + " at " : new Date(iso).toLocaleDateString() + " ") + fmtTime(iso);
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
// Message text: escape it, then turn links into real links and apply the formatting people type,
// like Discord: **bold**, *italics* or _italics_, __underline__, ~~strike~~, ||spoiler||,
// `code`, ```code blocks``` and "> " quotes. A backslash before a mark shows the mark itself.
const URL_RE = /https?:\/\/[^\s<\u0000]+/g;
function richText(s) {
  const keep = [];
  const hold = (html) => "\u0000" + (keep.push(html) - 1) + "\u0000";
  let t = String(s ?? "").replace(/\u0000/g, "");
  // Code first, so nothing inside it is formatted.
  t = t.replace(/```(?:([a-z0-9+#-]{1,20})\n)?([\s\S]*?)```/gi, (all, lang, code) => {
    code = code.replace(/^\n+|\n+$/g, "");
    if (!code) return all;
    return hold(`<pre class="codeblock"><code>${escapeHtml(code)}</code></pre>`);
  });
  t = t.replace(/`([^`\n]+)`/g, (all, code) => hold(`<code class="inline-code">${escapeHtml(code)}</code>`));
  t = t.replace(/\\([*_~|`>\\])/g, (all, c) => hold(escapeHtml(c)));
  let h = escapeHtml(t);
  h = h.replace(URL_RE, (url) => {
    let trail = "";
    for (let t; (t = url.match(/(&gt;|&quot;|&#39;|[.,!?)\]:;*_~|])$/)); ) { trail = t[1] + trail; url = url.slice(0, -t[1].length); }
    return hold(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`) + trail;
  });
  h = h.replace(/\|\|([\s\S]+?)\|\|/g, '<span class="spoiler" role="button" tabindex="0" aria-label="Spoiler, tap to show">$1</span>');
  h = h.replace(/\*\*([\s\S]+?)\*\*/g, "<strong>$1</strong>");
  h = h.replace(/__([\s\S]+?)__/g, "<u>$1</u>");
  h = h.replace(/~~([\s\S]+?)~~/g, "<s>$1</s>");
  h = h.replace(/\*(?![\s*])([^*\n]*?[^\s*])\*/g, "<em>$1</em>");
  h = h.replace(/(^|[^\w])_(?![\s_])([^_\n]*?[^\s_])_(?!\w)/g, "$1<em>$2</em>");
  // "> " at the start of a line quotes it. Lines in a row join into one quote.
  if (h.includes("&gt; ")) {
    const out = [];
    let quote = null;
    for (const line of h.split("\n")) {
      const q = line.match(/^&gt; ?(.*)$/);
      if (q && line.startsWith("&gt; ")) { (quote ||= []).push(q[1]); continue; }
      if (quote) { out.push(`<blockquote>${quote.join("\n")}</blockquote>` + line); quote = null; } else out.push(line);
    }
    if (quote) out.push(`<blockquote>${quote.join("\n")}</blockquote>`);
    h = out.join("\n");
  }
  // A code block sits on its own lines; drop the line breaks around it so it doesn't leave gaps.
  h = h.replace(/\n?(\u0000\d+\u0000)\n?/g, (all, tok) => keep[+tok.slice(1, -1)].startsWith("<pre") ? tok : all);
  for (let i = 0; i < 3 && h.includes("\u0000"); i++) h = h.replace(/\u0000(\d+)\u0000/g, (all, k) => keep[+k]);
  return h;
}

// Text for previews (the sidebar, replies, search, notifications): the marks come out
// and spoilers stay hidden.
function plainText(s) {
  const esc = [];
  let t = String(s ?? "").replace(/\\([*_~|`>\\])/g, (all, c) => "\u0001" + (esc.push(c) - 1) + "\u0001");
  t = t.replace(/\|\|[\s\S]*?(\|\||$)/g, "[spoiler]");
  t = t.replace(/```(?:[a-z0-9+#-]{1,20}\n)?([\s\S]*?)(```|$)/gi, "$1");
  t = t.replace(/(\*\*|__|~~)([\s\S]+?)\1/g, "$2").replace(/`([^`\n]+)`/g, "$1");
  t = t.replace(/\*(?![\s*])([^*\n]*?[^\s*])\*/g, "$1").replace(/(^|[^\w])_(?![\s_])([^_\n]*?[^\s_])_(?!\w)/g, "$1$2");
  return t.replace(/^> /gm, "").replace(/\u0001(\d+)\u0001/g, (all, k) => esc[+k]);
}

// Tap a spoiler to show it. Links inside stay closed until it's shown.
document.addEventListener("click", (e) => {
  const sp = e.target.closest?.(".spoiler:not(.shown)");
  if (!sp) return;
  e.preventDefault();
  e.stopPropagation();
  sp.classList.add("shown");
  sp.removeAttribute("role");
  sp.removeAttribute("tabindex");
}, true);
document.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".spoiler:not(.shown)")) { e.preventDefault(); e.target.click(); }
});

function errText(e) {
  const m = (e && (e.message || e.error_description || e.msg)) || String(e);
  if (/Invalid login credentials/i.test(m)) return "Wrong username or password.";
  if (/already registered/i.test(m)) return "That username is taken.";
  if (/row-level security|violates row-level/i.test(m)) return "You can't do that here.";
  if (/Failed to fetch|NetworkError/i.test(m)) return "Can't reach the server. Check your connection.";
  return m;
}

function friendOther(f) {
  return f.requester === S.me.id
    ? { id: f.addressee, name: f.addressee_name }
    : { id: f.requester, name: f.requester_name };
}
const accepted = () => S.friendships.filter((f) => f.status === "accepted");
const incoming = () => S.friendships.filter((f) => f.status === "pending" && f.addressee === S.me.id);
const outgoing = () => S.friendships.filter((f) => f.status === "pending" && f.requester === S.me.id);
function friendByChannel(key) {
  const f = accepted().find((f) => dmKey(f.requester_name, f.addressee_name) === key);
  return f ? friendOther(f) : null;
}
function colorOf(id) {
  if (id === S.me.id) return S.me.color;
  return S.online.get(id)?.color || S.colors.get(id) || "#a2d2ff";
}
// A text channel's row, or null for #global, DMs and unknown keys.
const textChannel = (key) => S.textChannels.find((c) => c.id === key) || null;
// How a chat is named in headers and the message box: "#global", "#memes" or a friend's name.
function chatName(key) {
  if (key === GLOBAL) return "#global";
  if (key.startsWith("ch-")) return "#" + (textChannel(key)?.name || "channel");
  return friendByChannel(key)?.name || "";
}
// Admin actions on someone: a ban, a timeout that hasn't run out, or a voice mute.
function modOf(id) {
  if (S.me && id === S.me.id) return S.me;
  return S.mod.get(id) || null;
}
const timedOut = (p) => !!(p && p.timeout_until && Date.parse(p.timeout_until) > Date.now());
const blocked = (p) => !!(p && (p.banned || timedOut(p)));

// ------------------------------------------------------------------ auth screen
let registering = false;
function showAuth() {
  $("app").hidden = true;
  $("auth").hidden = false;
  setRegistering(false);
  $("auth-submit").disabled = false;
  if ($("auth-discord")) $("auth-discord").disabled = false;
  if (typeof hideInvite === "function") hideInvite();
  $("auth-user").focus();
}
function setRegistering(on) {
  registering = on;
  $("auth-sub").textContent = on ? "Pick a username and password." : "Sign in to chat.";
  $("auth-submit").textContent = on ? "Make account" : "Sign in";
  $("auth-switch-text").textContent = on ? "Have an account?" : "New here?";
  $("auth-switch").textContent = on ? "Sign in" : "Make an account";
  $("auth-pass").autocomplete = on ? "new-password" : "current-password";
  if ($("auth-invite-row")) $("auth-invite-row").hidden = !on || CFG.invites === false;
  $("auth-error").textContent = "";
}
$("auth-switch").onclick = () => setRegistering(!registering);

// Discord sign-in. Supabase sends people to Discord and back here with a session.
$("auth-discord").onclick = async () => {
  $("auth-error").textContent = "";
  $("auth-discord").disabled = true;
  const { error } = await sb.auth.signInWithOAuth({ provider: "discord", options: { redirectTo: location.origin } });
  if (error) { $("auth-error").textContent = errText(error); $("auth-discord").disabled = false; }
};

// If a Discord sign-in came back with an error, show it and tidy the address bar.
function oauthError() {
  const q = new URLSearchParams(location.search), h = new URLSearchParams(location.hash.slice(1));
  const msg = h.get("error_description") || q.get("error_description");
  if (!msg && !h.get("error") && !q.get("error")) return "";
  history.replaceState(null, "", location.pathname);
  if (/database error saving new user/i.test(msg || "")) return "Discord sign-in worked, but Nexus couldn't make a profile for this account.";
  if ((h.get("error") || q.get("error")) === "access_denied") return "Discord sign-in was cancelled.";
  return "Discord sign-in didn't finish: " + (msg || "unknown error");
}

$("auth-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const name = $("auth-user").value.trim();
  const pass = $("auth-pass").value;
  const btn = $("auth-submit");
  $("auth-error").textContent = "";
  if (!/^[A-Za-z0-9_.-]{2,24}$/.test(name)) { $("auth-error").textContent = "Usernames are 2 to 24 letters, numbers, _ - or ."; return; }
  if (pass.length < 6) { $("auth-error").textContent = "Use a password of at least 6 characters."; return; }
  btn.disabled = true;
  try {
    if (registering) {
      const { data: taken } = await sb.from("profiles").select("id").eq("username_key", name.toLowerCase()).maybeSingle();
      if (taken) throw new Error("That username is taken.");
      if (typeof keepInvite === "function") keepInvite($("auth-invite").value);
      const { data, error } = await sb.auth.signUp({ email: loginEmail(name), password: pass, options: { data: { username: name } } });
      if (error) throw error;
      if (!data.session) {
        // No session back from sign-up: try signing straight in before giving up.
        const { error: e2 } = await sb.auth.signInWithPassword({ email: loginEmail(name), password: pass });
        if (e2) throw new Error("Your account was made, but signing in failed: " + errText(e2));
      }
    } else {
      const { error } = await sb.auth.signInWithPassword({ email: loginEmail(name), password: pass });
      if (error) throw error;
    }
    $("auth-pass").value = "";
    btn.textContent = "Signing in";
    return; // start() takes it from here and resets the button if anything fails
  } catch (e) {
    $("auth-error").textContent = errText(e);
  }
  btn.disabled = false;
};

// ------------------------------------------------------------------ start up
let starting = null;
sb.auth.onAuthStateChange((event, session) => {
  if (session?.user && (!S.me || S.me.id !== session.user.id)) {
    // Run outside the auth callback; supabase-js can stall if it is called from inside one.
    const id = session.user.id;
    setTimeout(() => { if (!starting && (!S.me || S.me.id !== id)) starting = start(id).finally(() => { starting = null; }); });
  } else if (!session && S.me) {
    stop();
    showAuth();
  }
});

(async () => {
  const err = oauthError();
  const { data } = await sb.auth.getSession();
  if (!data.session) showAuth();
  if (err) $("auth-error").textContent = err;
})();

async function start(uid) {
  let profile = null, lastError = null;
  for (let i = 0; i < 4 && !profile; i++) {
    const { data, error } = await sb.from("profiles").select("*").eq("id", uid).maybeSingle();
    profile = data;
    lastError = error;
    if (error && error.code === "42501") break; // no table access; waiting won't help
    if (!profile) await new Promise((r) => setTimeout(r, 500));
  }
  if (!profile) {
    await sb.auth.signOut();
    showAuth();
    $("auth-error").textContent = lastError
      ? "Signed in, but your profile couldn't be loaded: " + errText(lastError)
      : "Signed in, but no profile exists for this account.";
    return;
  }
  // New accounts wait at the invite screen until a code lets them in.
  if (profile.approved === false && typeof needInvite === "function") return needInvite(profile);
  S.me = profile;
  $("auth").hidden = true;
  $("app").hidden = false;
  renderMe();
  await loadFriends();
  await loadDmPreviews();
  if (typeof loadChannels === "function") await loadChannels();
  if (typeof loadModState === "function") await loadModState();
  if (typeof loadRoles === "function") { await loadRoles(); renderMe(); }
  if (typeof loadUnread === "function") await loadUnread();
  connectRealtime();
  openView(GLOBAL);
}

function stop() {
  if (typeof leaveVoice === "function") leaveVoice();
  if (S.rt) sb.removeChannel(S.rt);
  S.rt = null;
  S.me = null;
  S.friendships = [];
  S.channels.clear();
  S.textChannels = [];
  S.mod.clear();
  S.reactions.clear();
  S.online.clear();
  S.typing.clear();
  S.replyTo = null;
  S.editing = null;
  $("messages").replaceChildren();
}

// ------------------------------------------------------------------ data loading
async function loadFriends() {
  const { data, error } = await sb.from("friendships").select("*");
  if (error) return toast("Couldn't load friends: " + errText(error), true);
  S.friendships = data;
  renderSidebar();
  if (S.view === "friends") renderFriends();
}

async function loadDmPreviews() {
  const keys = accepted().map((f) => dmKey(f.requester_name, f.addressee_name));
  if (!keys.length) return;
  const { data } = await sb.from("messages").select("*").in("channel", keys).order("id", { ascending: false }).limit(200);
  for (const m of data || []) {
    const c = chan(m.channel);
    if (!c.last || c.last.id < m.id) c.last = m;
  }
  renderSidebar();
}

async function loadReactions(ids) {
  if (!ids.length) return;
  const { data } = await sb.from("reactions").select("*").in("message_id", ids);
  for (const id of ids) S.reactions.set(id, []);
  for (const r of data || []) S.reactions.get(r.message_id)?.push(r);
}

async function loadHistory(key, older = false) {
  const c = chan(key);
  let q = sb.from("messages").select("*").eq("channel", key).order("id", { ascending: false }).limit(PAGE);
  if (S.extras) q = q.is("thread_root", null); // thread replies show in their thread, not here
  if (older && c.messages.length) q = q.lt("id", c.messages[0].id);
  const { data, error } = await q;
  if (error) { toast("Couldn't load messages: " + errText(error), true); return; }
  const page = data.reverse();
  for (const m of page) S.colors.set(m.author_id, m.author_color);
  await loadReactions(page.map((m) => m.id));
  if (older) c.messages = page.concat(c.messages);
  else {
    // Keep anything that arrived live while this page was loading.
    const newest = page.length ? page[page.length - 1].id : 0;
    c.messages = page.concat(c.messages.filter((m) => m.id > newest));
  }
  c.complete = data.length < PAGE;
  c.loaded = true;
  if (c.messages.length) c.last = c.messages[c.messages.length - 1];
}

// ------------------------------------------------------------------ realtime
function presencePayload() {
  const v = typeof voiceMeta === "function" ? voiceMeta() : {};
  return {
    user_id: S.me.id, username: S.me.username, color: S.me.color, sharing: !!v.live, status: S.me.status_text || "",
    avatar: S.me.avatar || "",
    voice: v.voice || "", muted: !!v.muted, deaf: !!v.deaf, live: !!v.live,
  };
}

function connectRealtime() {
  // Same channel name and presence format as the desktop app, so both see each other online.
  const ch = sb.channel("nexus", { config: { presence: { key: S.me.id }, broadcast: { self: false } } });
  ch.on("postgres_changes", { event: "*", schema: "public", table: "messages" }, onMessageChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "reactions" }, onReactionChange)
    .on("postgres_changes", { event: "*", schema: "public", table: "friendships" }, onFriendshipChange);
  // Text channels and admin actions, once their database update has been run.
  if ("voice_muted" in S.me) {
    ch.on("postgres_changes", { event: "*", schema: "public", table: "channels" }, (p) => onChannelChange(p))
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "profiles" }, (p) => onProfileChange(p));
  }
  if (typeof rolesRealtime === "function") rolesRealtime(ch);
  if (typeof serversRealtime === "function") serversRealtime(ch);
  ch
    .on("presence", { event: "sync" }, () => {
      S.online.clear();
      for (const metas of Object.values(ch.presenceState())) {
        for (const p of metas) if (p.user_id) S.online.set(p.user_id, p);
      }
      if (typeof noteAvatar === "function") { for (const p of S.online.values()) noteAvatar(p.user_id, p.avatar); refreshAvatars(); }
      renderOnline();
      renderSidebar();
      if (S.view === "friends") renderFriends();
      else renderHead();
      if (typeof renderVoice === "function") renderVoice();
    })
    .on("broadcast", { event: "typing" }, ({ payload }) => {
      if (!payload || payload.username === S.me.username) return;
      if (!S.typing.has(payload.channel)) S.typing.set(payload.channel, new Map());
      const t = S.typing.get(payload.channel);
      if (payload.active) t.set(payload.username, Date.now() + 6000); else t.delete(payload.username);
      renderTyping();
    });

  let joinedBefore = false;
  ch.subscribe(async (status) => {
    $("conn").classList.toggle("off", status !== "SUBSCRIBED");
    $("conn").title = status === "SUBSCRIBED" ? "Connected" : "Reconnecting";
    if (status === "SUBSCRIBED") {
      await ch.track(presencePayload());
      if (joinedBefore) {
        // Catch up on anything missed while the connection was down.
        await loadFriends();
        for (const [key, c] of S.channels) if (c.loaded) await loadHistory(key);
        if (isChat(S.view)) renderMessages(true);
      }
      joinedBefore = true;
    }
  });
  S.rt = ch;
}

function onMessageChange({ eventType, new: row, old }) {
  if (eventType === "INSERT") {
    const c = chan(row.channel);
    S.colors.set(row.author_id, row.author_color);
    if (c.messages.some((m) => m.id === row.id)) return;
    if (c.loaded) {
      c.messages.push(row);
      c.messages.sort((a, b) => a.id - b.id);
    }
    if (!S.reactions.has(row.id)) S.reactions.set(row.id, []);
    c.last = row;
    const watching = S.view === row.channel && !document.hidden;
    if (row.author_id !== S.me.id && !watching) c.unread++;
    // They stopped typing once the message landed.
    S.typing.get(row.channel)?.delete(row.author_name);
    renderSidebar();
    if (S.view === row.channel) { renderMessages(); renderTyping(); }
  } else if (eventType === "UPDATE") {
    const c = S.channels.get(row.channel);
    const i = c ? c.messages.findIndex((m) => m.id === row.id) : -1;
    if (i >= 0) c.messages[i] = row;
    if (c?.last?.id === row.id) c.last = row;
    if (S.view === row.channel) renderMessages();
    renderSidebar();
  } else if (eventType === "DELETE") {
    for (const [key, c] of S.channels) {
      const i = c.messages.findIndex((m) => m.id === old.id);
      if (i >= 0) {
        c.messages.splice(i, 1);
        if (c.last?.id === old.id) c.last = c.messages[c.messages.length - 1] || null;
        if (S.view === key) renderMessages();
      }
    }
    renderSidebar();
  }
}

function onReactionChange({ eventType, new: row, old }) {
  if (eventType === "INSERT") {
    const list = S.reactions.get(row.message_id) || [];
    if (!list.some((r) => r.user_id === row.user_id && r.emoji === row.emoji)) list.push(row);
    S.reactions.set(row.message_id, list);
  } else if (eventType === "DELETE") {
    const list = S.reactions.get(old.message_id);
    if (list) S.reactions.set(old.message_id, list.filter((r) => !(r.user_id === old.user_id && r.emoji === old.emoji)));
  }
  if (isChat(S.view)) renderMessages();
}

function onFriendshipChange({ eventType, new: row, old }) {
  const key = (r) => r.requester + ":" + r.addressee;
  if (eventType === "DELETE") {
    S.friendships = S.friendships.filter((f) => key(f) !== key(old));
  } else {
    const before = S.friendships.find((f) => key(f) === key(row));
    S.friendships = S.friendships.filter((f) => key(f) !== key(row)).concat(row);
    if (eventType === "INSERT" && row.addressee === S.me.id) toast(`${row.requester_name} sent you a friend request.`);
    if (eventType === "UPDATE" && before?.status === "pending" && row.status === "accepted" && row.requester === S.me.id) {
      toast(`${row.addressee_name} accepted your friend request.`);
    }
  }
  renderSidebar();
  if (S.view === "friends") renderFriends();
  if (S.view.startsWith("dm:") && !friendByChannel(S.view)) openView("friends");
}

// ------------------------------------------------------------------ sidebar and header
function renderMe() {
  $("me-avatar").replaceChildren(avatar(S.me.username, S.me.color, "", true, S.me.id).firstChild);
  $("me-avatar").dataset.uid = S.me.id;
  $("me-name").textContent = S.me.username;
  $("me-name").style.color = S.me.color;
  $("me-status").textContent = S.me.status_text || "Set a status";
  $("admin-box").hidden = !isStaff();
}

function renderSidebar() {
  if (!S.me) return;
  for (const b of document.querySelectorAll(".nav-item")) b.classList.toggle("active", b.dataset.view === S.view);
  const g = chan(GLOBAL).unread;
  $("badge-global").hidden = !g;
  $("badge-global").textContent = g > 99 ? "99+" : g;
  if (typeof renderChannelList === "function") renderChannelList();
  const inc = incoming().length;
  $("badge-friends").hidden = !inc;
  $("badge-friends").textContent = inc;

  const list = $("dm-list");
  const dms = accepted().map((f) => {
    const o = friendOther(f);
    const key = dmKey(f.requester_name, f.addressee_name);
    return { ...o, key, c: chan(key) };
  }).sort((a, b) => (b.c.last?.id || 0) - (a.c.last?.id || 0) || a.name.localeCompare(b.name));

  list.replaceChildren();
  if (!dms.length) list.append(el("div", "empty-note", "Add friends to message them."));
  for (const d of dms) {
    const on = S.online.get(d.id);
    const b = el("button", "dm" + (S.view === d.key ? " active" : "") + (d.c.unread ? " unread" : ""));
    b.append(avatar(d.name, colorOf(d.id), "sm", !!on, d.id));
    const t = el("div", "dm-text");
    t.append(el("span", "dm-name", d.name));
    const last = d.c.last ? (d.c.last.author_id === S.me.id ? "You: " : "") + (plainText(d.c.last.content) || (typeof filesLabel === "function" ? filesLabel(d.c.last) : "")) : "";
    const sub = last || on?.status || "";
    if (sub) t.append(el("span", "dm-sub", sub));
    b.append(t);
    if (d.c.last) {
      const when = el("span", "dm-time", shortAgo(d.c.last.created_at));
      when.title = fmtStamp(d.c.last.created_at);
      b.append(when);
    }
    if (d.c.unread) { const bd = el("span", "badge", d.c.unread > 99 ? "99+" : String(d.c.unread)); b.append(bd); }
    b.onclick = () => openView(d.key);
    list.append(b);
  }

  let total = 0;
  for (const c of S.channels.values()) total += c.unread;
  document.title = (total ? `(${total}) ` : "") + "Nexus";
}

function renderHead() {
  const title = $("head-title"), sub = $("head-sub");
  if (S.view === GLOBAL) { title.textContent = "# global"; sub.textContent = "Everyone on Nexus"; }
  else if (S.view.startsWith("ch-")) { title.textContent = "# " + (textChannel(S.view)?.name || "channel"); sub.textContent = textChannel(S.view)?.topic || ""; }
  else if (S.view === "friends") { title.textContent = "Friends"; sub.textContent = ""; }
  else if (S.view.startsWith("voice:")) { const r = S.view.slice(6); title.textContent = typeof roomLabel === "function" ? roomLabel(r) : r; sub.textContent = voiceSub(r); }
  else {
    const f = friendByChannel(S.view);
    title.textContent = f ? f.name : "Direct message";
    const on = f && S.online.get(f.id);
    sub.textContent = on ? (on.status || "Online") : "Offline";
  }
}

function renderOnline() {
  const list = $("online-list");
  const people = [...S.online.values()].sort((a, b) => a.username.localeCompare(b.username));
  $("online-count").textContent = people.length ? "· " + people.length : "";
  list.replaceChildren();
  for (const p of people) {
    const row = el("div", "member");
    row.dataset.uid = p.user_id;
    row.append(avatar(p.username, p.color, "sm", true, p.user_id));
    const t = el("div", "m-text");
    const n = el("div", "m-name", p.username);
    n.style.color = p.color;
    if (typeof styleName === "function") styleName(n, p.user_id, true);
    t.append(n);
    const s = p.sharing ? "Sharing their screen" : p.voice ? "In voice: " + (typeof roomLabel === "function" ? roomLabel(p.voice) : p.voice) : p.status;
    if (s) t.append(el("div", "m-sub", s));
    row.append(t);
    list.append(row);
  }
}

// ------------------------------------------------------------------ views
async function openView(view) {
  if (S.editing) S.editing = null;
  if (S.view !== view) { clearReply(); if (typeof clearPending === "function") clearPending(); }
  S.view = view;
  $("app").classList.remove("drawer");
  const isFriends = view === "friends", isVoice = view.startsWith("voice:");
  $("chat-view").hidden = isFriends || isVoice;
  $("friends-view").hidden = !isFriends;
  $("voice-view").hidden = !isVoice;
  renderHead();
  renderSidebar();
  if (isFriends) { renderFriends(); return; }
  if (isVoice) { renderVoice(); return; }

  const c = chan(view);
  c.unread = 0;
  renderSidebar();
  $("input").placeholder = "Message " + chatName(view);
  renderLock();
  if (!c.loaded) {
    $("messages").replaceChildren(el("div", "older-note", "Loading messages"));
    await loadHistory(view);
    if (S.view !== view) return;
  }
  renderMessages(true);
  renderTyping();
  if (matchMedia("(pointer: fine)").matches) $("input").focus();
}

for (const b of document.querySelectorAll(".nav-item")) b.onclick = () => openView(b.dataset.view);
$("menu-btn").onclick = () => $("app").classList.add("drawer");
$("scrim").onclick = () => $("app").classList.remove("drawer");
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && S.me && isChat(S.view)) { chan(S.view).unread = 0; renderSidebar(); }
});

let unlockTimer = null;
function renderLock() {
  const banned = S.me.banned, out = !banned && timedOut(S.me);
  const locked = banned || out;
  const wasLocked = $("input").disabled;
  $("composer").classList.toggle("locked", locked);
  $("input").disabled = locked;
  if (banned) $("input").placeholder = "You're banned from posting.";
  else if (out) $("input").placeholder = "You're timed out until " + fmtStamp(S.me.timeout_until) + ".";
  else if (wasLocked && isChat(S.view)) $("input").placeholder = "Message " + chatName(S.view);
  clearTimeout(unlockTimer);
  // Unlock on its own when the timeout runs out (long timeouts get checked again later).
  if (out) unlockTimer = setTimeout(() => { if (S.me && isChat(S.view)) renderLock(); }, Math.min(Date.parse(S.me.timeout_until) - Date.now() + 500, 6 * 3600 * 1000));
}

// ------------------------------------------------------------------ messages
function renderMessages(toBottom = false) {
  const box = $("messages");
  const c = chan(S.view);
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const prevHeight = box.scrollHeight, prevTop = box.scrollTop;

  const frag = document.createDocumentFragment();
  if (c.complete) {
    const intro = typeof welcomeCard === "function" ? welcomeCard(S.view)
      : el("div", "older-note", S.view.startsWith("dm:") ? "This is the start of your messages." : `This is the start of ${chatName(S.view)}.`);
    frag.append(intro);
  } else {
    const more = el("div", "older-note");
    const b = el("button", "link", "Load older messages");
    b.onclick = loadOlder;
    more.append(b);
    frag.append(more);
  }

  let prev = null;
  const mention = new RegExp("@" + S.me.username.replace(/[.\-]/g, "\\$&") + "\\b", "i");
  for (const m of c.messages) {
    const day = fmtDay(m.created_at);
    if (!prev || fmtDay(prev.created_at) !== day) frag.append(el("div", "day", day));
    const grouped = prev && prev.author_id === m.author_id && prev.author_name === m.author_name && !m.reply_to
      && fmtDay(prev.created_at) === day
      && new Date(m.created_at) - new Date(prev.created_at) < 7 * 60 * 1000;
    frag.append(messageNode(m, !grouped, mention));
    prev = m;
  }
  box.replaceChildren(frag);

  if (toBottom || nearBottom) box.scrollTop = box.scrollHeight;
  else if (loadingOlder) box.scrollTop = prevTop + (box.scrollHeight - prevHeight);
  else box.scrollTop = prevTop;
}

function messageNode(m, first, mention) {
  const mine = m.author_id === S.me.id;
  const n = el("div", "msg" + (first ? " first" : ""));
  n.dataset.id = m.id;
  if (!mine && mention.test(m.content)) n.classList.add("mention-me");

  if (m.reply_to) {
    const r = el("div", "msg-reply");
    r.append(el("b", null, "@" + (m.reply_author || "someone")), el("span", null, m.reply_excerpt ? plainText(m.reply_excerpt) : "Original message was deleted"));
    r.onclick = () => jumpTo(m.reply_to);
    n.append(r);
  }
  if (first) {
    const a = avatar(m.author_name, colorOf(m.author_id), "lg", null, m.author_id).firstChild;
    a.dataset.uid = m.author_id || "";
    n.append(a);
    const head = el("div", "msg-head");
    const who = el("span", "msg-author", m.author_name);
    who.dataset.uid = m.author_id || "";
    who.style.color = typeof nameColor === "function" ? nameColor(m.author_id, m.channel) : colorOf(m.author_id);
    if (typeof styleName === "function") styleName(who, m.author_id);
    if (typeof nameBadge === "function") nameBadge(who, m.author_id, m.channel);
    head.append(who, el("span", "msg-time", fmtStamp(m.created_at)));
    n.append(head);
  } else {
    n.append(el("span", "msg-side-time", fmtTime(m.created_at)));
  }

  if (S.editing === m.id) {
    const box = el("div", "edit-box");
    const ta = el("textarea");
    ta.value = m.content;
    ta.rows = Math.min(8, m.content.split("\n").length);
    ta.onkeydown = (e) => {
      if (e.key === "Escape") { S.editing = null; renderMessages(); $("input").focus(); }
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); saveEdit(m, ta.value); }
    };
    box.append(ta, el("small", null, "Enter to save, Esc to cancel"));
    n.append(box);
    setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
  } else {
    if (m.content || m.edited || !msgHasFiles(m)) {
      const body = el("div", "msg-body");
      body.innerHTML = richText(m.content);
      if (m.edited) body.append(el("span", "edited", "(edited)"));
      n.append(body);
    }
  }
  if (msgHasFiles(m)) n.append(filesNode(m));

  const reacts = S.reactions.get(m.id) || [];
  if (reacts.length) {
    const groups = new Map();
    for (const r of reacts) {
      if (!groups.has(r.emoji)) groups.set(r.emoji, []);
      groups.get(r.emoji).push(r);
    }
    const row = el("div", "reacts");
    for (const [emoji, list] of groups) {
      const minePick = list.some((r) => r.user_id === S.me.id);
      const b = el("button", "react" + (minePick ? " mine" : ""));
      b.append(el("span", null, emoji), el("span", null, String(list.length)));
      b.title = list.map((r) => r.user_name).join(", ");
      b.onclick = () => toggleReaction(m.id, emoji);
      row.append(b);
    }
    n.append(row);
  }

  if (!blocked(S.me)) {
    const tools = el("div", "msg-tools");
    const add = (label, fn, cls) => { const b = el("button", cls || null, label); b.onclick = (e) => { e.stopPropagation(); fn(e); }; tools.append(b); };
    add("React", (e) => openEmoji(e.currentTarget, m.id, n));
    add("Reply", () => startReply(m));
    if (mine) add("Edit", () => { S.editing = m.id; renderMessages(); });
    if (mine || canHere("messages", typeof serverOfView === "function" ? serverOfView(m.channel) : undefined)) add("Delete", () => deleteMessage(m), "del");
    n.append(tools);
  }
  // On touch screens, tap a message to show its buttons.
  n.addEventListener("click", (e) => {
    if (matchMedia("(pointer: fine)").matches || e.target.closest("a,button,textarea,[data-uid]")) return;
    const open = n.classList.contains("tools-open");
    document.querySelectorAll(".msg.tools-open").forEach((x) => x.classList.remove("tools-open"));
    if (!open) n.classList.add("tools-open");
  });
  return n;
}

let loadingOlder = false;
async function loadOlder() {
  if (loadingOlder) return;
  loadingOlder = true;
  const key = S.view;
  await loadHistory(key, true);
  if (S.view === key) renderMessages();
  loadingOlder = false;
}
$("messages").addEventListener("scroll", () => {
  const c = S.channels.get(S.view);
  if ($("messages").scrollTop < 40 && c && c.loaded && !c.complete) loadOlder();
});

async function jumpTo(id) {
  const c = chan(S.view);
  while (!c.messages.some((m) => m.id === id) && !c.complete) await loadOlder();
  const node = $("messages").querySelector(`.msg[data-id="${id}"]`);
  if (!node) return toast("That message was deleted.");
  node.scrollIntoView({ block: "center", behavior: "smooth" });
  node.classList.add("flash");
  setTimeout(() => node.classList.remove("flash"), 1400);
}

// ------------------------------------------------------------------ composer
const input = $("input");
function autoGrow() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 200) + "px";
  $("send").disabled = !input.value.trim() && !(typeof pendingFiles === "function" && pendingFiles().length);
}
input.addEventListener("input", () => {
  autoGrow();
  if (input.value.trim() && Date.now() - S.typingSentAt > 3000) sendTyping(true);
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
    e.preventDefault();
    $("composer").requestSubmit();
  } else if (e.key === "Escape") {
    clearReply();
  } else if (e.key === "ArrowUp" && !input.value) {
    const last = [...chan(S.view).messages].reverse().find((m) => m.author_id === S.me.id);
    if (last) { e.preventDefault(); S.editing = last.id; renderMessages(); }
  }
});

function sendTyping(active) {
  if (!S.rt) return;
  S.typingSentAt = active ? Date.now() : 0;
  S.rt.send({ type: "broadcast", event: "typing", payload: { channel: S.view, username: S.me.username, active } });
}

$("composer").onsubmit = async (e) => {
  e.preventDefault();
  const content = input.value.trim();
  const files = typeof pendingFiles === "function" && !F.busy ? pendingFiles() : [];
  if ((!content && !files.length) || !isChat(S.view) || blocked(S.me)) return;
  const channel = S.view;
  const reply_to = S.replyTo?.id ?? null;
  input.value = "";
  autoGrow();
  clearReply();
  sendTyping(false);
  if (files.length) return sendWithFiles(channel, content, reply_to);
  const { data, error } = await sb.from("messages").insert({ channel, content, reply_to }).select().single();
  if (error) {
    toast("Couldn't send: " + errText(error), true);
    if (!input.value) { input.value = content; autoGrow(); }
    return;
  }
  onMessageChange({ eventType: "INSERT", new: data });
};

function startReply(m) {
  S.replyTo = m;
  $("replying").hidden = false;
  $("replying-text").textContent = `Replying to ${m.author_name}`;
  input.focus();
}
function clearReply() {
  S.replyTo = null;
  $("replying").hidden = true;
}
$("replying-cancel").onclick = clearReply;

const msgHasFiles = (m) => typeof hasFiles === "function" && hasFiles(m);

async function saveEdit(m, text) {
  const content = text.trim();
  S.editing = null;
  if (!content && !msgHasFiles(m)) return deleteMessage(m);
  if (content === m.content) { renderMessages(); return; }
  const { data, error } = await sb.from("messages").update({ content }).eq("id", m.id).select().single();
  if (error) toast("Couldn't edit: " + errText(error), true);
  else onMessageChange({ eventType: "UPDATE", new: data });
  renderMessages();
  input.focus();
}

async function deleteMessage(m) {
  if (!confirm("Delete this message?")) return;
  if (msgHasFiles(m)) await deleteAttachment(m);
  const { error } = await sb.from("messages").delete().eq("id", m.id);
  if (error) return toast("Couldn't delete: " + errText(error), true);
  onMessageChange({ eventType: "DELETE", old: { id: m.id } });
}

function renderTyping() {
  const t = S.typing.get(S.view);
  const now = Date.now();
  const names = t ? [...t].filter(([, exp]) => exp > now).map(([n]) => n) : [];
  const box = $("typing");
  if (!names.length) box.textContent = "";
  else if (names.length === 1) box.textContent = `${names[0]} is typing…`;
  else if (names.length < 4) box.textContent = `${names.slice(0, -1).join(", ")} and ${names.at(-1)} are typing…`;
  else box.textContent = "Several people are typing…";
}
setInterval(() => { if (S.me && isChat(S.view)) renderTyping(); }, 2000);

// ------------------------------------------------------------------ reactions
function openEmoji(anchor, messageId, node) {
  const pop = $("emoji-pop");
  pop.replaceChildren();
  for (const e of EMOJI) {
    const b = el("button", null, e);
    b.onclick = () => { closeEmoji(); toggleReaction(messageId, e); };
    pop.append(b);
  }
  pop.hidden = false;
  node.classList.add("tools-open");
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + "px";
  pop.style.top = (r.top - h - 6 > 8 ? r.top - h - 6 : r.bottom + 6) + "px";
  pop.dataset.node = messageId;
}
function closeEmoji() {
  $("emoji-pop").hidden = true;
  document.querySelectorAll(".msg.tools-open").forEach((x) => x.classList.remove("tools-open"));
}
document.addEventListener("click", (e) => {
  if (!$("emoji-pop").hidden && !e.target.closest("#emoji-pop")) closeEmoji();
});

async function toggleReaction(messageId, emoji) {
  const list = S.reactions.get(messageId) || [];
  const mine = list.some((r) => r.user_id === S.me.id && r.emoji === emoji);
  if (mine) {
    const { error } = await sb.from("reactions").delete().match({ message_id: messageId, user_id: S.me.id, emoji });
    if (error) return toast("Couldn't remove that reaction: " + errText(error), true);
    onReactionChange({ eventType: "DELETE", old: { message_id: messageId, user_id: S.me.id, emoji } });
  } else {
    const { error } = await sb.from("reactions").insert({ message_id: messageId, emoji });
    if (error && error.code !== "23505") return toast("Couldn't react: " + errText(error), true);
    onReactionChange({ eventType: "INSERT", new: { message_id: messageId, user_id: S.me.id, user_name: S.me.username, emoji } });
  }
}

// ------------------------------------------------------------------ friends
for (const t of document.querySelectorAll(".tab")) t.onclick = () => { S.friendsTab = t.dataset.tab; renderFriends(); };

function personRow(id, name, sub, online, actions) {
  const row = el("div", "person");
  const pic = avatar(name, colorOf(id), "lg", online, id);
  pic.dataset.uid = id;
  row.append(pic);
  const t = el("div", "p-text");
  const n = el("div", "p-name", name);
  n.dataset.uid = id;
  n.style.color = colorOf(id);
  t.append(n);
  if (sub) t.append(el("div", "p-sub", sub));
  const a = el("div", "p-actions");
  for (const [label, fn, cls] of actions) {
    const b = el("button", "btn small" + (cls ? " " + cls : ""), label);
    b.onclick = fn;
    a.append(b);
  }
  row.append(t, a);
  return row;
}

function renderFriends() {
  for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === S.friendsTab);
  const inc = incoming().length;
  $("badge-pending").hidden = !inc;
  $("badge-pending").textContent = inc;
  const body = $("friends-body");
  body.replaceChildren();
  const tab = S.friendsTab;

  if (tab === "add") {
    body.append(el("p", "add-help", "Type someone's exact Nexus username to send them a friend request."));
    const f = el("form", "add-form");
    const i = el("input");
    i.placeholder = "Username";
    i.spellcheck = false;
    i.autocapitalize = "off";
    i.maxLength = 24;
    const b = el("button", "btn primary", "Send request");
    b.type = "submit";
    f.append(i, b);
    f.onsubmit = async (e) => { e.preventDefault(); if (await sendRequest(i.value.trim())) i.value = ""; };
    body.append(f);
    setTimeout(() => i.focus());
    return;
  }

  if (tab === "pending") {
    const inList = incoming(), outList = outgoing();
    if (!inList.length && !outList.length) body.append(el("div", "f-count", "No pending requests"));
    if (inList.length) {
      body.append(el("div", "f-count", `Incoming · ${inList.length}`));
      for (const f of inList) {
        const o = friendOther(f);
        body.append(personRow(o.id, o.name, "Wants to be friends", null, [
          ["Accept", () => acceptRequest(f), "primary"],
          ["Ignore", () => removeFriend(o)],
        ]));
      }
    }
    if (outList.length) {
      body.append(el("div", "f-count", `Sent · ${outList.length}`));
      for (const f of outList) {
        const o = friendOther(f);
        body.append(personRow(o.id, o.name, "Request sent", null, [["Cancel", () => removeFriend(o)]]));
      }
    }
    return;
  }

  let list = accepted().map(friendOther);
  if (tab === "online") list = list.filter((o) => S.online.has(o.id));
  list.sort((a, b) => a.name.localeCompare(b.name));
  body.append(el("div", "f-count", `${tab === "online" ? "Online" : "All friends"} · ${list.length}`));
  if (!list.length) {
    body.append(el("div", "empty-note", tab === "online" ? "None of your friends are on right now." : "No friends yet. Use Add friend to find people."));
  }
  for (const o of list) {
    const on = S.online.get(o.id);
    const sub = on ? (on.sharing ? "Sharing their screen" : on.status || "Online") : "Offline";
    const key = dmKey(S.me.username, o.name);
    body.append(personRow(o.id, o.name, sub, !!on, [
      ["Message", () => openView(key), "primary"],
      ["Remove", () => { if (confirm(`Remove ${o.name} from your friends?`)) removeFriend(o); }],
    ]));
  }
}

async function sendRequest(name) {
  if (!/^[A-Za-z0-9_.-]{2,24}$/.test(name)) { toast("That isn't a valid username.", true); return false; }
  const { data: target, error } = await sb.from("profiles").select("id, username").eq("username_key", name.toLowerCase()).maybeSingle();
  if (error) { toast(errText(error), true); return false; }
  if (!target) { toast(`No one is called ${name}.`, true); return false; }
  if (target.id === S.me.id) { toast("You can't add yourself.", true); return false; }
  const existing = S.friendships.find((f) => friendOther(f).id === target.id);
  if (existing?.status === "accepted") { toast(`You and ${target.username} are already friends.`); return true; }
  if (existing && existing.addressee === S.me.id) return acceptRequest(existing);
  if (existing) { toast(`You already sent ${target.username} a request.`); return true; }
  const { data, error: e2 } = await sb.from("friendships").insert({ addressee: target.id }).select().single();
  if (e2) { toast("Couldn't send the request: " + errText(e2), true); return false; }
  onFriendshipChange({ eventType: "INSERT", new: data });
  toast(`Request sent to ${target.username}.`);
  return true;
}

async function acceptRequest(f) {
  const { data, error } = await sb.from("friendships").update({ status: "accepted" })
    .match({ requester: f.requester, addressee: S.me.id }).select().single();
  if (error) { toast("Couldn't accept: " + errText(error), true); return false; }
  onFriendshipChange({ eventType: "UPDATE", new: data });
  toast(`You and ${f.requester_name} are friends now.`);
  return true;
}

async function removeFriend(o) {
  const a = S.me.id, b = o.id;
  const { error } = await sb.from("friendships").delete()
    .or(`and(requester.eq.${a},addressee.eq.${b}),and(requester.eq.${b},addressee.eq.${a})`);
  if (error) return toast(errText(error), true);
  for (const f of S.friendships.filter((f) => friendOther(f).id === b)) onFriendshipChange({ eventType: "DELETE", old: f });
}

// ------------------------------------------------------------------ settings
let pickedColor = null;
function openSettings() {
  pickedColor = S.me.color;
  $("set-status").value = S.me.status_text || "";
  $("set-color").value = S.me.color;
  renderSwatches();
  if (typeof renderAvatarField === "function") renderAvatarField();
  if (typeof renderAdminTools === "function") renderAdminTools();
  if (typeof renderVoiceSettings === "function") renderVoiceSettings();
  $("settings").showModal();
}
function renderSwatches() {
  const box = $("swatches");
  box.replaceChildren();
  for (const c of COLORS) {
    const b = el("button", "swatch" + (c.toLowerCase() === pickedColor.toLowerCase() ? " sel" : ""));
    b.type = "button";
    b.style.background = c;
    b.title = c;
    b.onclick = () => { pickedColor = c; $("set-color").value = c; renderSwatches(); };
    box.append(b);
  }
}
$("set-color").oninput = (e) => { pickedColor = e.target.value; renderSwatches(); };
$("open-settings").onclick = openSettings;
$("me-status").onclick = () => { openSettings(); setTimeout(() => $("set-status").focus()); };

$("save-settings").onclick = async () => {
  const status_text = $("set-status").value.trim().slice(0, 80);
  const color = pickedColor;
  const { data, error } = await sb.from("profiles").update({ status_text, color }).eq("id", S.me.id).select().single();
  if (error) return toast("Couldn't save: " + errText(error), true);
  S.me = data;
  renderMe();
  if (S.rt) S.rt.track(presencePayload());
  $("settings").close();
  if (isChat(S.view)) renderMessages();
  toast("Saved.");
};

$("sign-out").onclick = async () => {
  $("settings").close();
  if (S.rt) await S.rt.untrack();
  await sb.auth.signOut();
};

async function setBan(value) {
  const name = $("ban-name").value.trim();
  if (!name) return;
  const { data, error } = await sb.rpc("set_banned", { target: name, value });
  if (error) return toast(errText(error), true);
  toast(data ? `${name} is ${value ? "banned" : "unbanned"}.` : `No one called ${name}, or they're an admin.`, !data);
}
$("ban-btn").onclick = () => setBan(true);
$("unban-btn").onclick = () => setBan(false);

// Keep the profile fresh (for example if an admin bans or unbans you).
setInterval(async () => {
  if (!S.me) return;
  const { data } = await sb.from("profiles").select("*").eq("id", S.me.id).maybeSingle();
  if (data && (data.banned !== S.me.banned || data.is_admin !== S.me.is_admin || data.timeout_until !== S.me.timeout_until)) {
    S.me = data;
    renderMe();
    if (isChat(S.view)) { renderLock(); renderMessages(); }
  }
}, 60000);

// Ctrl or Cmd + B, I or U wraps the selected text in the formatting marks.
function wrapSelection(t, mark) {
  const a = t.selectionStart, b = t.selectionEnd, v = t.value;
  const inner = v.slice(a, b);
  if (inner.startsWith(mark) && inner.endsWith(mark) && inner.length >= mark.length * 2) {
    t.setRangeText(inner.slice(mark.length, inner.length - mark.length), a, b, "select");
  } else {
    t.setRangeText(mark + inner + mark, a, b, "end");
    if (a === b) t.selectionStart = t.selectionEnd = a + mark.length;
  }
  t.dispatchEvent(new Event("input", { bubbles: true }));
}
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  const t = e.target;
  if (!t || (t.id !== "input" && t.id !== "thread-input" && !t.closest?.(".edit-box"))) return;
  const mark = { b: "**", i: "*", u: "__" }[e.key.toLowerCase()];
  if (!mark) return;
  e.preventDefault();
  wrapSelection(t, mark);
});
