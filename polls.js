// Nexus Chat: polls. A poll is a message with a question and 2 to 10 answers.
// Works once extras.sql has been run; until then the poll button stays hidden.

const POLL = { votes: new Map(), asked: new Set(), queue: new Set(), timer: null };

// Turned on at sign-in when the database has the new message columns (extras.sql).
S.extras = false;
async function checkExtras() {
  const { error } = await sb.from("messages").select("thread_root, poll").limit(1);
  S.extras = !error;
}

// ------------------------------------------------------------------ votes
function queueVotes(id) {
  if (POLL.asked.has(id)) return;
  POLL.asked.add(id);
  POLL.queue.add(id);
  clearTimeout(POLL.timer);
  POLL.timer = setTimeout(fetchVotes);
}
async function fetchVotes() {
  const ids = [...POLL.queue];
  POLL.queue.clear();
  if (!ids.length || !S.me) return;
  const { data, error } = await sb.from("poll_votes").select("*").in("message_id", ids);
  if (error) { for (const id of ids) POLL.asked.delete(id); return; }
  for (const id of ids) POLL.votes.set(id, []);
  for (const v of data || []) POLL.votes.get(v.message_id)?.push(v);
  pollRefresh(ids);
}
function pollRefresh(ids) {
  if (!S.me || !isChat(S.view)) return;
  const shown = new Set(chan(S.view).messages.map((m) => m.id));
  if (ids.some((id) => shown.has(id))) renderMessages();
  else if (typeof renderThread === "function") renderThread();
}

function onVoteChange({ eventType, new: row, old }) {
  if (eventType === "INSERT") {
    const list = POLL.votes.get(row.message_id);
    if (!list) return;
    if (!list.some((v) => v.user_id === row.user_id && v.option === row.option)) list.push(row);
    pollRefresh([row.message_id]);
  } else if (eventType === "DELETE" && old) {
    const list = POLL.votes.get(old.message_id);
    if (!list) return;
    POLL.votes.set(old.message_id, list.filter((v) => !(v.user_id === old.user_id && v.option === old.option)));
    pollRefresh([old.message_id]);
  }
}

async function castVote(m, i) {
  if (blocked(S.me)) return;
  const list = POLL.votes.get(m.id) || [];
  const mine = new Set(list.filter((v) => v.user_id === S.me.id).map((v) => v.option));
  let picks;
  if (m.poll.multi) { mine.has(i) ? mine.delete(i) : mine.add(i); picks = [...mine]; }
  else picks = mine.has(i) && mine.size === 1 ? [] : [i];
  const before = list.slice();
  // Show it right away; the live update says the same thing.
  POLL.votes.set(m.id, list.filter((v) => v.user_id !== S.me.id).concat(picks.map((o) => ({ message_id: m.id, user_id: S.me.id, user_name: S.me.username, option: o }))));
  pollRefresh([m.id]);
  const { error } = await sb.rpc("vote", { msg: m.id, picks });
  if (error) {
    POLL.votes.set(m.id, before);
    pollRefresh([m.id]);
    toast("Couldn't vote: " + errText(error), true);
  }
}

// ------------------------------------------------------------------ how a poll looks
function pollNode(m) {
  const p = m.poll;
  const list = POLL.votes.get(m.id);
  if (!list) queueVotes(m.id);
  const votes = list || [];
  const voters = new Set(votes.map((v) => v.user_id)).size;
  const box = el("div", "poll");
  box.append(el("div", "poll-q", p.question), el("div", "poll-sub", p.multi ? "Pick as many as you like" : "Pick one"));
  const opts = el("div", "poll-opts");
  p.options.forEach((text, i) => {
    const who = votes.filter((v) => v.option === i);
    const mine = who.some((v) => v.user_id === S.me.id);
    const pct = voters ? Math.round((who.length / voters) * 100) : 0;
    const b = el("button", "poll-opt" + (mine ? " mine" : ""));
    b.type = "button";
    b.disabled = blocked(S.me);
    const bar = el("span", "poll-bar");
    bar.style.width = pct + "%";
    b.append(bar, el("span", "poll-check"), el("span", "poll-text", text), el("span", "poll-count", list ? `${who.length} · ${pct}%` : ""));
    if (who.length) b.title = who.map((v) => v.user_name).join(", ");
    b.setAttribute("aria-pressed", String(mine));
    b.onclick = (e) => { e.stopPropagation(); castVote(m, i); };
    opts.append(b);
  });
  box.append(opts, el("div", "poll-foot", list ? (voters === 1 ? "1 vote" : `${voters} votes`) : "Loading votes"));
  return box;
}

{
  const before = messageNode;
  messageNode = function (m, first, mention) {
    const n = before(m, first, mention);
    if (!m.poll || !m.poll.options) return n;
    if (S.editing === m.id) S.editing = null;
    const body = n.querySelector(":scope > .msg-body, :scope > .edit-box");
    const card = pollNode(m);
    if (body) body.replaceWith(card); else n.append(card);
    // A poll's question can't be edited, so it has no Edit button.
    for (const b of n.querySelectorAll(".msg-tools > button")) if (b.textContent === "Edit") b.remove();
    return n;
  };
}
// ------------------------------------------------------------------ making a poll
function pollRow(value = "") {
  const row = el("div", "poll-row");
  const i = el("input");
  i.maxLength = 80;
  i.placeholder = "Answer " + ($("poll-opts").children.length + 1);
  i.value = value;
  const x = el("button", "icon-btn poll-x", "×");
  x.type = "button";
  x.title = "Remove this answer";
  x.setAttribute("aria-label", x.title);
  x.onclick = () => { row.remove(); renumberPoll(); };
  row.append(i, x);
  $("poll-opts").append(row);
  renumberPoll();
  return i;
}
function renumberPoll() {
  const rows = [...$("poll-opts").children];
  rows.forEach((r, k) => {
    r.querySelector("input").placeholder = "Answer " + (k + 1);
    r.querySelector(".poll-x").hidden = rows.length <= 2;
  });
  $("poll-add").hidden = rows.length >= 10;
}

function openPollDialog() {
  if (!S.extras || !isChat(S.view) || blocked(S.me)) return;
  $("poll-q").value = "";
  $("poll-opts").replaceChildren();
  pollRow(); pollRow();
  $("poll-multi").checked = false;
  $("poll-error").textContent = "";
  $("poll-dialog").showModal();
  $("poll-q").focus();
}

async function postPoll() {
  const question = $("poll-q").value.trim();
  const options = [...$("poll-opts").querySelectorAll("input")].map((i) => i.value.trim()).filter(Boolean);
  if (!question) { $("poll-error").textContent = "Ask a question first."; return; }
  if (options.length < 2) { $("poll-error").textContent = "Give it at least 2 answers."; return; }
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) { $("poll-error").textContent = "Two answers are the same."; return; }
  const channel = S.view;
  $("poll-post").disabled = true;
  const { data, error } = await sb.from("messages")
    .insert({ channel, content: question, poll: { question, options, multi: $("poll-multi").checked } }).select().single();
  $("poll-post").disabled = false;
  if (error) { $("poll-error").textContent = errText(error); return; }
  $("poll-dialog").close();
  POLL.votes.set(data.id, []);
  POLL.asked.add(data.id);
  onMessageChange({ eventType: "INSERT", new: data });
}

$("poll-btn").onclick = openPollDialog;
$("poll-add").onclick = () => { if ($("poll-opts").children.length < 10) pollRow().focus(); };
$("poll-post").onclick = postPoll;
$("poll-form").addEventListener("submit", (e) => { if (e.submitter?.id !== "poll-cancel") { e.preventDefault(); postPoll(); } });

// ------------------------------------------------------------------ wiring
{
  const before = renderHead;
  renderHead = function () {
    before();
    $("poll-btn").hidden = !S.me || !S.extras || !isChat(S.view);
  };
}
{
  const before = loadUnread;
  loadUnread = async function () { await checkExtras(); await before(); };
}
{
  const before = rolesRealtime;
  rolesRealtime = function (ch) {
    before(ch);
    if (S.extras) ch.on("postgres_changes", { event: "*", schema: "public", table: "poll_votes" }, onVoteChange);
  };
}
{
  const before = stop;
  stop = function () {
    POLL.votes.clear();
    POLL.asked.clear();
    POLL.queue.clear();
    clearTimeout(POLL.timer);
    S.extras = false;
    if ($("poll-dialog").open) $("poll-dialog").close();
    return before();
  };
}
