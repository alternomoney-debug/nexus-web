// Nexus Chat: threads. Any message can start a thread; its replies open in the side panel
// and stay out of the main chat. The message shows how many replies it has.

const TH = { root: null, replies: [], loading: false, rendering: false, of: new Map() };

function threadMention() {
  return new RegExp("@" + S.me.username.replace(/[.\-]/g, "\\$&") + "\\b", "i");
}

async function openThread(root) {
  if (!S.extras || !root || root.thread_root) return;
  TH.root = root;
  TH.replies = [];
  TH.loading = true;
  openPanel("thread");
  renderThread();
  const { data, error } = await sb.from("messages").select("*").eq("thread_root", root.id).order("id").limit(500);
  if (TH.root?.id !== root.id) return;
  TH.loading = false;
  if (error) { toast("Couldn't load the thread: " + errText(error), true); return; }
  for (const m of data) { S.colors.set(m.author_id, m.author_color); TH.of.set(m.id, root.id); }
  await loadReactions(data.map((m) => m.id).filter((id) => !S.reactions.has(id)));
  if (TH.root?.id !== root.id) return;
  // Keep anything that arrived live while this was loading.
  const seen = new Set(data.map((m) => m.id));
  TH.replies = data.concat(TH.replies.filter((m) => !seen.has(m.id)));
  renderThread(true);
  if (matchMedia("(pointer: fine)").matches && !$("thread-input").disabled) $("thread-input").focus();
}

function renderThread(toBottom = false) {
  if (!TH.root || !S.me) return;
  const list = $("panel-list");
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const prevTop = list.scrollTop;
  const mention = threadMention();
  TH.rendering = true;
  const frag = document.createDocumentFragment();
  try {
    const rootNode = messageNode(TH.root, true, mention);
    rootNode.classList.add("thread-root");
    frag.append(rootNode);
    const n = TH.replies.length;
    frag.append(el("div", "thread-sep", TH.loading ? "Loading replies" : n ? (n === 1 ? "1 reply" : n + " replies") : "No replies yet. Start the thread."));
    let prev = null;
    for (const m of TH.replies) {
      const grouped = prev && prev.author_id === m.author_id && new Date(m.created_at) - new Date(prev.created_at) < 7 * 60 * 1000;
      frag.append(messageNode(m, !grouped, mention));
      prev = m;
    }
  } finally { TH.rendering = false; }
  // Replying to one message and starting threads happen in the main chat.
  for (const b of frag.querySelectorAll(".msg-tools > button")) if (b.textContent === "Reply" || b.textContent === "Thread") b.remove();
  list.replaceChildren(frag);
  list.scrollTop = toBottom || nearBottom ? list.scrollHeight : prevTop;
  renderThreadLock();
}

function renderThreadLock() {
  const locked = blocked(S.me);
  $("thread-input").disabled = locked;
  $("thread-input").placeholder = locked ? "You can't post right now." : "Reply in the thread";
  $("thread-send").disabled = locked || !$("thread-input").value.trim();
}

async function sendThreadReply() {
  const root = TH.root;
  const content = $("thread-input").value.trim();
  if (!root || !content || blocked(S.me)) return;
  $("thread-input").value = "";
  threadGrow();
  const { data, error } = await sb.from("messages").insert({ channel: root.channel, content, thread_root: root.id }).select().single();
  if (error) {
    toast("Couldn't send: " + errText(error), true);
    if (!$("thread-input").value) { $("thread-input").value = content; threadGrow(); }
    return;
  }
  onMessageChange({ eventType: "INSERT", new: data });
}

function threadGrow() {
  const t = $("thread-input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 160) + "px";
  $("thread-send").disabled = blocked(S.me) || !t.value.trim();
}
$("thread-input").addEventListener("input", threadGrow);
$("thread-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
    e.preventDefault();
    sendThreadReply();
  }
});
$("thread-form").onsubmit = (e) => { e.preventDefault(); sendThreadReply(); };

// ------------------------------------------------------------------ the main chat side
{
  const before = messageNode;
  messageNode = function (m, first, mention) {
    const n = before(m, first, mention);
    if (!S.extras || m.thread_root || TH.rendering) return n;
    if (m.thread_count > 0) {
      const link = el("button", "thread-link");
      link.type = "button";
      link.append(el("b", null, m.thread_count === 1 ? "1 reply" : m.thread_count + " replies"));
      if (m.thread_last) link.append(el("span", null, "Last reply " + fmtStamp(m.thread_last)));
      link.onclick = (e) => { e.stopPropagation(); openThread(m); };
      const reacts = n.querySelector(":scope > .reacts");
      reacts ? reacts.before(link) : n.querySelector(":scope > .msg-tools") ? n.querySelector(":scope > .msg-tools").before(link) : n.append(link);
    }
    const tools = n.querySelector(":scope > .msg-tools");
    if (tools) {
      const b = el("button", null, "Thread");
      b.onclick = (e) => { e.stopPropagation(); openThread(m); };
      const del = tools.querySelector(".del");
      del ? del.before(b) : tools.append(b);
    }
    return n;
  };
}

// New replies go to the open thread, never into the main chat.
{
  const before = onMessageChange;
  onMessageChange = function (p) {
    const row = p.new, old = p.old;
    if ((p.eventType === "INSERT" || p.eventType === "UPDATE") && row?.thread_root) {
      TH.of.set(row.id, row.thread_root);
      S.colors.set(row.author_id, row.author_color);
      if (TH.root?.id === row.thread_root) {
        const i = TH.replies.findIndex((m) => m.id === row.id);
        if (i >= 0) TH.replies[i] = row;
        else { TH.replies.push(row); TH.replies.sort((a, b) => a.id - b.id); }
        if (!S.reactions.has(row.id)) S.reactions.set(row.id, []);
        renderThread(row.author_id === S.me?.id);
      }
      return;
    }
    before(p);
    if (p.eventType === "UPDATE" && row && TH.root?.id === row.id) { TH.root = row; renderThread(); }
    if (p.eventType === "DELETE" && old) {
      if (TH.root?.id === old.id) { closePanel(); toast("The thread's first message was deleted."); }
      else if (TH.replies.some((m) => m.id === old.id)) { TH.replies = TH.replies.filter((m) => m.id !== old.id); renderThread(); }
    }
  };
}

// Edits, the edit box and reactions redraw the open thread too.
{
  const before = renderMessages;
  renderMessages = function (toBottom) {
    before(toBottom);
    if (TH.root) renderThread();
  };
}

// Search results and pins can point into a thread.
{
  const before = hitNode;
  hitNode = function (m, find, showChat) {
    if (m.thread_root) TH.of.set(m.id, m.thread_root);
    return before(m, find, showChat);
  };
}
{
  const before = jumpTo;
  jumpTo = async function (id) {
    const rootId = TH.of.get(id);
    if (!rootId) return before(id);
    if (TH.root?.id !== rootId) {
      const { data } = await sb.from("messages").select("*").eq("id", rootId).maybeSingle();
      if (!data) return toast("That message was deleted.");
      await openThread(data);
    }
    const node = $("panel-list").querySelector(`.msg[data-id="${id}"]`);
    if (!node) return toast("That message was deleted.");
    node.scrollIntoView({ block: "center", behavior: "smooth" });
    node.classList.add("flash");
    setTimeout(() => node.classList.remove("flash"), 1400);
  };
}

// The side panel holds a thread, pins or search, one at a time.
{
  const before = openPanel;
  openPanel = function (kind) {
    before(kind);
    const thread = kind === "thread";
    $("thread-form").hidden = !thread;
    $("side-panel").classList.toggle("thread-open", thread);
    if (thread) $("panel-title").textContent = "Thread";
    else TH.root = null;
  };
}
{
  const before = closePanel;
  closePanel = function () {
    before();
    TH.root = null;
    TH.replies = [];
    $("thread-form").hidden = true;
    $("side-panel").classList.remove("thread-open");
  };
  $("panel-close").onclick = closePanel;
}
{
  const before = openView;
  openView = async function (view) {
    if (TH.root && view !== TH.root.channel) closePanel();
    return before(view);
  };
}
{
  const before = renderLock;
  renderLock = function () { before(); if (TH.root) renderThreadLock(); };
}
