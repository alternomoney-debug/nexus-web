// Look: role-colored names and badges, welcome cards at the start of chats,
// and the "Active now" panel on the Messages side.

// ------------------------------------------------------------------ names and badges
// In Nexus a name takes the color of the person's top role. Nexus+ people keep their own two colors.
function nameColor(uid, ch) {
  const own = colorOf(uid);
  if (!uid || (typeof R !== "undefined" && R.plus.get(uid)?.color2)) return own;
  const s = typeof serverOfView === "function" ? serverOfView(ch) : NEXUS;
  if (s !== NEXUS || typeof rolesOf !== "function") return own;
  return rolesOf(uid)[0]?.color || own;
}

// The small tag beside a name in chat: Owner or Mod in a private server, the top role in Nexus.
function nameBadge(node, uid, ch) {
  if (!uid) return;
  const s = typeof serverOfView === "function" ? serverOfView(ch) : NEXUS;
  if (!s) return;
  if (s !== NEXUS) {
    const srv = serverById(s);
    if (srv?.owner === uid) node.append(el("span", "role-tag owner", "Owner"));
    else if (SV.members.get(s)?.get(uid)?.is_mod) node.append(el("span", "role-tag", "Mod"));
    return;
  }
  const top = typeof rolesOf === "function" ? rolesOf(uid)[0] : null;
  if (top) {
    const tag = el("span", "role-tag", top.name);
    tag.style.setProperty("--rc", top.color);
    node.append(tag);
  }
}

// ------------------------------------------------------------------ welcome cards
const longDay = (iso) => new Date(iso).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });

function welcomeCard(view) {
  const card = el("div", "welcome");
  const ico = el("div", "welcome-ico");
  let title, sub, meta = "";
  if (view.startsWith("dm:")) {
    const f = accepted().map(friendOther).find((o) => dmKey(S.me.username, o.name) === view);
    const name = f?.name || chatName(view);
    ico.append(avatar(name, colorOf(f?.id), "xl", S.online.has(f?.id), f?.id).firstChild);
    ico.classList.add("pic");
    title = name;
    sub = `This is the start of your messages with ${name}.`;
  } else if (view === GLOBAL) {
    ico.textContent = "#";
    title = "Welcome to Nexus";
    sub = "This is the start of #global, where everyone on Nexus talks.";
  } else {
    const c = textChannel(view);
    const s = serverById(serverOfView(view));
    ico.textContent = "#";
    if (s && s.id !== NEXUS) ico.style.setProperty("--srv", s.color);
    title = "Welcome to #" + (c?.name || "channel");
    sub = `This is the start of #${c?.name || "this channel"}` + (s && s.id !== NEXUS ? ` in ${s.name}.` : ".");
    if (c?.topic) meta = c.topic;
    else if (c?.created_at) meta = "Made " + longDay(c.created_at);
  }
  card.append(ico, el("h3", "welcome-title", title), el("p", "welcome-sub", sub));
  if (meta) card.append(el("p", "welcome-meta", meta));
  return card;
}

// ------------------------------------------------------------------ Active now (Messages side)
function friendRows() {
  return accepted().map((f) => {
    const o = friendOther(f);
    const key = dmKey(f.requester_name, f.addressee_name);
    return { ...o, key, on: S.online.get(o.id), c: chan(key) };
  });
}

function renderActive(box) {
  box.replaceChildren();
  const rows = friendRows();
  const online = rows.filter((r) => r.on).sort((a, b) => a.name.localeCompare(b.name));

  // Friends in voice, grouped by room.
  const rooms = new Map();
  for (const r of online) {
    const v = r.on.voice;
    if (!v || v.startsWith("dm:")) continue;
    if (!rooms.has(v)) rooms.set(v, []);
    rooms.get(v).push(r);
  }
  if (rooms.size) {
    box.append(el("div", "act-label", "In voice"));
    for (const [room, people] of rooms) {
      const label = roomLabel(room);
      const reach = label !== "a voice channel";
      const card = el(reach ? "button" : "div", "act-card act-voice");
      const top = el("div", "act-card-top");
      top.append(el("span", "act-live"), el("span", "act-room", label));
      const faces = el("div", "act-faces");
      for (const p of people.slice(0, 6)) faces.append(avatar(p.name, colorOf(p.id), "sm", true, p.id).firstChild);
      const names = el("div", "act-sub", people.map((p) => p.name).join(", ") + (people.some((p) => p.on.sharing) ? " · sharing a screen" : ""));
      card.append(top, faces, names);
      if (reach) { card.title = "Open " + label; card.onclick = () => openView(voiceView(room)); }
      box.append(card);
    }
  }

  // Who's online.
  box.append(el("div", "act-label", online.length ? `Online · ${online.length}` : "Online"));
  if (!online.length) box.append(el("div", "act-empty", "None of your friends are on right now."));
  for (const r of online) {
    const b = el("button", "act-person");
    b.append(avatar(r.name, colorOf(r.id), "sm", true, r.id));
    const t = el("div", "act-text");
    t.append(el("span", "act-name", r.name));
    const s = r.on.sharing ? "Sharing their screen" : r.on.voice ? "In voice: " + roomLabel(r.on.voice) : r.on.status;
    if (s) t.append(el("span", "act-sub", s));
    b.append(t);
    b.onclick = () => openView(r.key);
    box.append(b);
  }

  // Latest DMs.
  const recent = rows.filter((r) => r.c.last).sort((a, b) => (b.c.last.id || 0) - (a.c.last.id || 0)).slice(0, 4);
  if (recent.length) {
    box.append(el("div", "act-label", "Recent messages"));
    for (const r of recent) {
      const b = el("button", "act-card act-dm" + (r.c.unread ? " unread" : ""));
      const top = el("div", "act-card-top");
      top.append(avatar(r.name, colorOf(r.id), "sm", !!r.on, r.id), el("span", "act-name", r.name));
      const when = el("span", "act-when", shortAgo(r.c.last.created_at));
      when.title = fmtStamp(r.c.last.created_at);
      top.append(when);
      const m = r.c.last;
      const text = (m.author_id === S.me.id ? "You: " : "") + (plainText(m.content) || (typeof filesLabel === "function" ? filesLabel(m) : ""));
      b.append(top, el("div", "act-msg", text));
      b.onclick = () => openView(r.key);
      box.append(b);
    }
  }
  return online.length;
}

{
  const before = renderOnline;
  renderOnline = function () {
    const home = SV.current === null && S.me;
    if (!home) { before(); return; }
    $("members-title").textContent = "Active now";
    const n = renderActive($("online-list"));
    $("online-count").textContent = "";
    if (S.view === "friends") renderActive($("home-panel"));
    return n;
  };
}
{
  // The DM list's last messages feed the panel, so redraw it with the sidebar.
  const before = renderSidebar;
  renderSidebar = function () {
    before();
    if (SV.current === null && S.me) renderOnline();
  };
}
