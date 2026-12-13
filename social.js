// Nexus Chat: profile cards with bios, pinned messages, message search,
// and unread counts that are still there after a reload.
// Bios, pins and saved unread counts wait until social.sql has been run ("bio" shows up on profiles).
// Search and profile cards work either way.

const SOC = {
  cache: new Map(),   // user id -> { p: profile row, at: ms }
  sent: new Map(),    // chat key -> newest message id already marked as read
  timers: new Map(),  // chat key -> timeout for the next mark
  panel: null,        // "pins" | "search" | null
  panelView: null,    // the chat the panel was opened for
  cardFor: null,      // user id shown on the profile card
};
const socialOn = () => !!S.me && "bio" in S.me;
const canPinIn = (ch) => socialOn() && !blocked(S.me) && (ch.startsWith("dm:") || canHere("messages", typeof serverOfView === "function" ? serverOfView(ch) : undefined));

// ------------------------------------------------------------------ unread counts that last
async function loadUnread() {
  if (!socialOn()) return;
  const { data, error } = await sb.rpc("unread_counts");
  if (error) return;
  for (const r of data || []) chan(r.channel).unread = r.unread;
  renderSidebar();
}

function markRead(key) {
  if (!socialOn() || !isChat(key)) return;
  const id = chan(key).last?.id;
  if (!id || id <= (SOC.sent.get(key) || 0)) return;
  clearTimeout(SOC.timers.get(key));
  SOC.timers.set(key, setTimeout(async () => {
    if (!S.me) return;
    const upto = chan(key).last?.id || id;
    if (upto <= (SOC.sent.get(key) || 0)) return;
    SOC.sent.set(key, upto);
    const { error } = await sb.rpc("mark_read", { ch: key, upto });
    if (error) SOC.sent.delete(key);
  }, 600));
}

{
  const before = openView;
  openView = async function (view) {
    await before(view);
    if (S.view === view && !document.hidden) markRead(view);
    closeCard();
    if (SOC.panel && SOC.panelView !== view) {
      if (SOC.panel === "pins" && isChat(view)) renderPins();
      else if (SOC.panel === "search" && $("search-scope").value === "all" && isChat(view)) SOC.panelView = view;
      else closePanel();
    }
  };
}
{
  const before = onMessageChange;
  onMessageChange = function (p) {
    before(p);
    const row = p.new;
    if (p.eventType === "INSERT" && row && S.view === row.channel && !document.hidden) markRead(row.channel);
    if (p.eventType === "UPDATE" && row && SOC.panel === "pins" && row.channel === SOC.panelView) renderPins();
  };
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && S.me && isChat(S.view)) markRead(S.view);
});

// ------------------------------------------------------------------ header tools
{
  const before = renderHead;
  renderHead = function () {
    before();
    $("head-tools").hidden = !S.me || !isChat(S.view);
    $("pins-btn").hidden = !socialOn();
  };
}

// ------------------------------------------------------------------ side panel (pins and search)
function openPanel(kind) {
  SOC.panel = kind;
  SOC.panelView = S.view;
  $("side-panel").style.top = document.querySelector(".main-head").offsetHeight + "px";
  $("side-panel").hidden = false;
  $("pins-btn").classList.toggle("on", kind === "pins");
  $("search-scope").hidden = kind !== "search";
  $("panel-title").textContent = kind === "pins" ? "Pinned messages" : "Search";
}
function closePanel() {
  SOC.panel = null;
  SOC.panelView = null;
  $("side-panel").hidden = true;
  $("pins-btn").classList.remove("on");
}
$("panel-close").onclick = closePanel;
$("pins-btn").onclick = () => (SOC.panel === "pins" ? closePanel() : renderPins());

const panelNote = (text) => el("div", "panel-note", text);

function hitNode(m, find, showChat) {
  const row = el("div", "hit");
  row.tabIndex = 0;
  row.append(avatar(m.author_name, colorOf(m.author_id), "xs", null, m.author_id));
  const head = el("div", "hit-head");
  const who = el("span", "hit-author", m.author_name || "Deleted account");
  who.style.color = colorOf(m.author_id);
  head.append(who, el("span", "hit-meta", (showChat ? chatName(m.channel) + " · " : "") + fmtStamp(m.created_at)));
  const body = el("div", "hit-body");
  const text = plainText(m.content) || (typeof filesLabel === "function" ? filesLabel(m) : "");
  let h = escapeHtml(text);
  if (find) {
    const re = new RegExp(escapeHtml(find).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    h = h.replace(re, (x) => `<mark>${x}</mark>`);
  }
  body.innerHTML = h;
  row.append(head, body);
  const go = async () => {
    if (S.view !== m.channel) await openView(m.channel);
    if (matchMedia("(max-width: 760px)").matches) closePanel();
    jumpTo(m.id);
  };
  row.onclick = (e) => { if (!e.target.closest("button")) go(); };
  row.onkeydown = (e) => { if (e.key === "Enter") go(); };
  return row;
}

async function renderPins() {
  const view = S.view;
  if (!isChat(view)) return;
  openPanel("pins");
  const list = $("panel-list");
  const { data, error } = await sb.from("messages").select("*").eq("channel", view)
    .not("pinned_at", "is", null).order("pinned_at", { ascending: false }).limit(50);
  if (SOC.panel !== "pins" || S.view !== view) return;
  list.replaceChildren();
  if (error) return list.append(panelNote("Couldn't load pins: " + errText(error)));
  if (!data.length) {
    list.append(panelNote("Nothing is pinned in " + chatName(view) + " yet."));
    if (canPinIn(view)) list.append(panelNote("Pin a message from the buttons that show when you hover it."));
    return;
  }
  for (const m of data) {
    const row = hitNode(m, "", false);
    const foot = el("div", "hit-foot");
    foot.append(el("span", null, "Pinned by " + (m.pinned_by || "someone")));
    if (canPinIn(view)) {
      const b = el("button", "link", "Unpin");
      b.type = "button";
      b.onclick = () => setPin(m, false);
      foot.append(b);
    }
    row.append(foot);
    list.append(row);
  }
}

// ------------------------------------------------------------------ search
const likeEscape = (s) => s.replace(/[\\%_]/g, "\\$&");

async function runSearch() {
  const raw = $("search-input").value.trim();
  if (!raw || !S.me) return;
  if (SOC.panel !== "search") openPanel("search");
  SOC.panelView = S.view;
  const all = $("search-scope").value === "all";
  const who = raw.match(/(?:^|\s)from:(\S+)/i)?.[1] || "";
  const find = raw.replace(/(?:^|\s)from:\S+/gi, " ").trim();
  const list = $("panel-list");
  list.replaceChildren(panelNote("Searching"));
  let q = sb.from("messages").select("*").order("id", { ascending: false }).limit(40);
  if (!all) q = q.eq("channel", S.view);
  if (find) q = q.ilike("content", "%" + likeEscape(find) + "%");
  if (who) q = q.ilike("author_name", likeEscape(who));
  const { data, error } = await q;
  if (SOC.panel !== "search") return;
  list.replaceChildren();
  if (error) return list.append(panelNote("Couldn't search: " + errText(error)));
  const where = all ? "anywhere you can see" : "in " + chatName(S.view);
  if (!data.length) return list.append(panelNote(`No messages match "${raw}" ${where}.`));
  list.append(panelNote(data.length === 40 ? `The newest 40 matches ${where}.` : `${data.length} ${data.length === 1 ? "match" : "matches"} ${where}.`));
  for (const m of data) list.append(hitNode(m, find, all));
}
$("search-form").onsubmit = (e) => { e.preventDefault(); runSearch(); };
$("search-scope").onchange = () => { if ($("search-input").value.trim()) runSearch(); };
$("search-input").onkeydown = (e) => {
  if (e.key === "Escape") { $("search-input").value = ""; if (SOC.panel === "search") closePanel(); $("search-input").blur(); }
};

// ------------------------------------------------------------------ pins on messages
async function setPin(m, value) {
  const { data, error } = await sb.rpc("set_pin", { msg: m.id, value });
  if (error) return toast(errText(error), true);
  const c = S.channels.get(m.channel);
  const row = c?.messages.find((x) => x.id === m.id);
  for (const r of [m, row]) if (r) Object.assign(r, value ? { pinned_at: data || new Date().toISOString(), pinned_by: r.pinned_by || S.me.username } : { pinned_at: null, pinned_by: null });
  toast(value ? "Pinned. Find it under the pin at the top." : "Unpinned.");
  if (S.view === m.channel) renderMessages();
  if (SOC.panel === "pins" && SOC.panelView === m.channel) renderPins();
}

{
  const before = messageNode;
  messageNode = function (m, first, mention) {
    const n = before(m, first, mention);
    if (!socialOn()) return n;
    if (m.pinned_at) {
      n.classList.add("pinned");
      const tag = el("div", "msg-pin", "Pinned" + (m.pinned_by ? " by " + m.pinned_by : ""));
      tag.onclick = (e) => { e.stopPropagation(); renderPins(); };
      n.insertBefore(tag, n.querySelector(".reacts, .msg-tools"));
    }
    const tools = n.querySelector(".msg-tools");
    if (tools && canPinIn(m.channel)) {
      const b = el("button", null, m.pinned_at ? "Unpin" : "Pin");
      b.onclick = (e) => { e.stopPropagation(); setPin(m, !m.pinned_at); };
      tools.insertBefore(b, tools.querySelector(".del"));
    }
    return n;
  };
}

// ------------------------------------------------------------------ profile cards
async function fetchProfile(uid, fresh = false) {
  const hit = SOC.cache.get(uid);
  if (hit && !fresh && Date.now() - hit.at < 30000) return hit.p;
  const cols = "id, username, color, status_text, created_at, avatar, is_admin"
    + (socialOn() ? ", bio" : "") + (S.me && "plus" in S.me ? ", plus, color2" : "");
  const { data } = await sb.from("profiles").select(cols).eq("id", uid).maybeSingle();
  if (data) SOC.cache.set(uid, { p: data, at: Date.now() });
  return data;
}

function closeCard() {
  SOC.cardFor = null;
  $("pcard").hidden = true;
}

async function openCard(uid, anchor) {
  if (!uid || !S.me) return;
  if (SOC.cardFor === uid && !$("pcard").hidden) return closeCard();
  SOC.cardFor = uid;
  const p = uid === S.me.id ? { ...S.me } : await fetchProfile(uid);
  if (SOC.cardFor !== uid) return;
  if (!p) { closeCard(); return toast("That account doesn't exist anymore.", true); }
  drawCard(p);
  placeCard(anchor);
}

function drawCard(p) {
  const pc = $("pcard");
  const uid = p.id;
  const me = uid === S.me.id;
  const plus = typeof R !== "undefined" ? R.plus.get(uid) : null;
  const color2 = plus?.color2 || (me ? S.me.color2 : null);
  pc.replaceChildren();
  const top = el("div", "pcard-top");
  top.style.background = color2 ? `linear-gradient(120deg, ${p.color}, ${color2})` : p.color;
  pc.append(top);
  const on = S.online.get(uid);
  const pic = avatar(p.username, p.color, "xl", !!on, uid);
  pic.classList.add("pcard-pic");
  pc.append(pic);

  const body = el("div", "pcard-body");
  const name = el("div", "pcard-name", p.username);
  name.style.color = p.color;
  if (typeof styleName === "function") styleName(name, uid);
  body.append(name);
  const status = on ? (on.sharing ? "Sharing their screen" : on.voice ? "In voice: " + on.voice : on.status || "Online") : (p.status_text ? p.status_text + " · Offline" : "Offline");
  body.append(el("div", "pcard-sub", status));

  const tags = el("div", "pcard-roles");
  if (p.is_admin) { const t = el("span", "role-tag", "Admin"); t.style.setProperty("--rc", "#9cc4f2"); tags.append(t); }
  if (typeof rolesOf === "function") for (const r of rolesOf(uid)) { const t = el("span", "role-tag", r.name); t.style.setProperty("--rc", r.color); tags.append(t); }
  if (plus) tags.append(el("span", "plus-tag", "Nexus+"));
  if (tags.childElementCount) body.append(tags);

  if (p.bio) {
    body.append(el("div", "pcard-label", "About me"));
    const bio = el("div", "pcard-bio");
    bio.innerHTML = richText(p.bio);
    body.append(bio);
  } else if (me && socialOn()) {
    body.append(el("div", "pcard-label", "About me"), el("div", "pcard-empty", "You haven't written anything yet."));
  }
  if (p.created_at) {
    body.append(el("div", "pcard-label", "Member since"));
    body.append(el("div", "pcard-since", new Date(p.created_at).toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" })));
  }

  const acts = el("div", "pcard-actions");
  const btn = (label, fn, cls = "") => { const b = el("button", "btn small " + cls, label); b.type = "button"; b.onclick = fn; acts.append(b); return b; };
  if (me) {
    btn("Edit profile", () => { closeCard(); openSettings(); setTimeout(() => (socialOn() ? $("set-bio") : $("set-status")).focus()); }, "primary");
  } else {
    const f = S.friendships.find((x) => friendOther(x).id === uid);
    if (f?.status === "accepted") btn("Message", () => { closeCard(); openView(dmKey(S.me.username, p.username)); }, "primary");
    else if (f && f.addressee === S.me.id) btn("Accept friend request", async () => { if (await acceptRequest(f)) drawCard(p); }, "primary");
    else if (f) btn("Request sent", () => {}).disabled = true;
    else btn("Add friend", async () => { if (await sendRequest(p.username)) drawCard(p); }, "primary");
  }
  body.append(acts);
  pc.append(body);
}

function placeCard(anchor) {
  const pc = $("pcard");
  pc.hidden = false;
  if (matchMedia("(max-width: 760px)").matches) { pc.style.left = pc.style.top = ""; return; }
  const r = anchor.getBoundingClientRect();
  const w = pc.offsetWidth || 300, h = pc.offsetHeight || 320;
  let left = r.right + 10;
  if (left + w > innerWidth - 8) left = r.left - w - 10;
  left = Math.max(8, Math.min(left, innerWidth - w - 8));
  const top = Math.max(8, Math.min(r.top, innerHeight - h - 8));
  pc.style.left = left + "px";
  pc.style.top = top + "px";
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-uid]");
  if (t && t.dataset.uid && !e.target.closest("button:not([data-uid])") && !t.closest("#pcard")) {
    e.stopPropagation();
    return openCard(t.dataset.uid, t);
  }
  if (!$("pcard").hidden && !e.target.closest("#pcard")) closeCard();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("pcard").hidden) closeCard();
  else if (SOC.panel && !e.target.closest("input, textarea")) closePanel();
});
// Fresh details next time a card opens after someone changes theirs.
{
  const before = onProfileChange;
  onProfileChange = function (p) {
    before(p);
    if (p?.new?.id) SOC.cache.delete(p.new.id);
  };
}

// ------------------------------------------------------------------ Settings: About me
function renderBio() {
  $("set-bio-row").hidden = !socialOn();
  if (!socialOn()) return;
  $("set-bio").value = S.me.bio || "";
  bioCount();
}
function bioCount() {
  const n = $("set-bio").value.length;
  $("set-bio-count").textContent = n > 150 ? `${190 - n} left` : "";
}
$("set-bio").oninput = bioCount;
{
  const open = openSettings;
  openSettings = function () { open(); renderBio(); };
  $("open-settings").onclick = openSettings;
}
{
  const save = $("save-settings").onclick;
  $("save-settings").onclick = async () => {
    if (socialOn()) {
      const bio = $("set-bio").value.trim().slice(0, 190);
      if (bio !== (S.me.bio || "")) {
        const { data, error } = await sb.from("profiles").update({ bio }).eq("id", S.me.id).select().single();
        if (error) return toast("Couldn't save: " + errText(error), true);
        S.me = data;
      }
    }
    return save();
  };
}

// Signing out forgets everything above, so the next account starts clean.
{
  const before = stop;
  stop = function () {
    before();
    for (const t of SOC.timers.values()) clearTimeout(t);
    SOC.timers.clear();
    SOC.sent.clear();
    SOC.cache.clear();
    closeCard();
    closePanel();
    $("search-input").value = "";
  };
}
