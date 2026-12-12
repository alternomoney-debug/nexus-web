// Nexus Chat: Online, Idle and Do not disturb, plus a status that can clear itself.
// The state rides along in presence, so it needs no database change.

const ST = {
  state: ["online", "idle", "dnd"].includes(localStorage.getItem("nexus-state")) ? localStorage.getItem("nexus-state") : "online",
  away: false,          // gone idle by itself after a while with no activity
  last: Date.now(),
  timer: null,
};
const ST_STATES = [["online", "Online", ""], ["idle", "Idle", "Shows you're away"], ["dnd", "Do not disturb", "No desktop notifications"]];
const ST_CLEAR = [["0", "Don't clear"], ["30", "30 minutes"], ["60", "1 hour"], ["240", "4 hours"], ["day", "Today"]];
const ST_AWAY_MS = 10 * 60 * 1000;
const ST_LABEL = { idle: "Idle", dnd: "Do not disturb" };

function myState() { return ST.state === "online" && ST.away ? "idle" : ST.state; }
function stateOf(uid) {
  if (S.me && uid === S.me.id) return myState();
  const p = S.online.get(uid);
  return p ? (["idle", "dnd"].includes(p.state) ? p.state : "online") : null;
}

{
  const before = presencePayload;
  presencePayload = function () { return { ...before(), state: myState() }; };
}

function stTrack() {
  if (S.rt && S.me) Promise.resolve(S.rt.track(presencePayload())).catch(() => {});
  paintDots();
}

// ------------------------------------------------------------------ the dots
// Every green dot next to an avatar turns yellow for Idle and red for Do not disturb.
function paintDots() {
  if (!S.me) return;
  for (const d of document.querySelectorAll(".avatar-wrap > .dot.on")) {
    const uid = d.parentElement.querySelector(".avatar")?.dataset.uid;
    const s = uid ? stateOf(uid) : null;
    d.classList.toggle("idle", s === "idle");
    d.classList.toggle("dnd", s === "dnd");
    d.title = s ? ST_LABEL[s] || "Online" : "";
  }
}
{
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; paintDots(); });
  }).observe(document.body, { childList: true, subtree: true });
}

// People who are idle or busy with no status of their own say so in the Online list.
{
  const before = renderOnline;
  renderOnline = function () {
    before();
    for (const row of document.querySelectorAll("#online-list .member[data-uid]")) {
      const s = stateOf(row.dataset.uid);
      if (ST_LABEL[s] && !row.querySelector(".m-sub")) row.querySelector(".m-text")?.append(el("div", "m-sub", ST_LABEL[s]));
    }
  };
}

// ------------------------------------------------------------------ going idle by itself
function stActive() {
  ST.last = Date.now();
  if (ST.away) { ST.away = false; stTrack(); }
}
for (const ev of ["pointerdown", "keydown", "focus"]) window.addEventListener(ev, stActive, true);
{
  let t = 0;
  window.addEventListener("pointermove", () => { if (Date.now() - t > 5000) { t = Date.now(); stActive(); } }, true);
}
function stTick() {
  if (!S.me) return;
  if (!ST.away && ST.state === "online" && Date.now() - ST.last > ST_AWAY_MS) { ST.away = true; stTrack(); }
  stExpire();
}

// ------------------------------------------------------------------ a status that clears itself
function stUntil() { return Number(localStorage.getItem("nexus-status-until") || 0); }
async function stExpire() {
  const until = stUntil();
  if (!until || Date.now() < until || !S.me) return;
  localStorage.removeItem("nexus-status-until");
  // Only clear it if it's still the status that was set with a timer.
  if ((S.me.status_text || "") !== (localStorage.getItem("nexus-status-text") || "")) return;
  await saveStatusText("");
}

async function saveStatusText(text) {
  const { data, error } = await sb.from("profiles").update({ status_text: text }).eq("id", S.me.id).select().single();
  if (error) { toast("Couldn't save your status: " + errText(error), true); return false; }
  Object.assign(S.me, data);
  renderMe();
  stTrack();
  return true;
}

function clearAt(v) {
  if (v === "0") return 0;
  if (v === "day") { const d = new Date(); d.setHours(23, 59, 59, 999); return d.getTime(); }
  return Date.now() + Number(v) * 60000;
}

// ------------------------------------------------------------------ the status menu
function openStatusMenu() {
  if (!S.me) return;
  const pop = $("status-pop");
  const list = $("st-states");
  list.replaceChildren();
  for (const [key, label, note] of ST_STATES) {
    const b = el("button", "st-state" + (ST.state === key ? " on" : ""));
    b.type = "button";
    b.dataset.state = key;
    b.append(el("span", "dot on" + (key === "online" ? "" : " " + key)), el("span", "st-name", label));
    if (note) b.append(el("span", "st-note", note));
    b.onclick = (e) => { e.stopPropagation(); setState(key); };
    list.append(b);
  }
  $("st-text").value = S.me.status_text || "";
  const sel = $("st-clear");
  if (!sel.options.length) for (const [v, label] of ST_CLEAR) sel.append(new Option(label, v));
  sel.value = "0";
  const left = stUntil() - Date.now();
  $("st-left").textContent = S.me.status_text && left > 0 ? "Clears in " + (left > 3600000 ? Math.round(left / 3600000) + " h" : Math.max(1, Math.round(left / 60000)) + " min") : "";
  pop.hidden = false;
  const r = $("me").getBoundingClientRect();
  pop.style.left = Math.max(8, r.left) + "px";
  pop.style.bottom = Math.max(8, innerHeight - r.top + 6) + "px";
  setTimeout(() => $("st-text").focus());
}
function closeStatusMenu() { $("status-pop").hidden = true; }

function setState(key) {
  ST.state = key;
  localStorage.setItem("nexus-state", key);
  for (const b of document.querySelectorAll(".st-state")) b.classList.toggle("on", b.dataset.state === key);
  ST.last = Date.now();
  ST.away = false;
  stTrack();
}

async function saveStatusMenu() {
  const text = $("st-text").value.trim().slice(0, 80);
  const at = text ? clearAt($("st-clear").value) : 0;
  const keepTimer = text && $("st-clear").value === "0" && text === (S.me.status_text || "") && stUntil() > Date.now();
  if (!(await saveStatusText(text))) return;
  if (!keepTimer) {
    if (at) { localStorage.setItem("nexus-status-until", String(at)); localStorage.setItem("nexus-status-text", text); }
    else { localStorage.removeItem("nexus-status-until"); localStorage.removeItem("nexus-status-text"); }
  }
  closeStatusMenu();
}

$("me-status").onclick = (e) => { e.stopPropagation(); $("status-pop").hidden ? openStatusMenu() : closeStatusMenu(); };
$("st-save").onclick = saveStatusMenu;
$("st-remove").onclick = async () => {
  if (await saveStatusText("")) { localStorage.removeItem("nexus-status-until"); localStorage.removeItem("nexus-status-text"); closeStatusMenu(); }
};
$("st-more").onclick = () => { closeStatusMenu(); openSettings(); };
$("st-text").onkeydown = (e) => {
  if (e.key === "Enter") { e.preventDefault(); saveStatusMenu(); }
  if (e.key === "Escape") { e.preventDefault(); closeStatusMenu(); }
};
document.addEventListener("click", (e) => {
  if (!$("status-pop").hidden && !e.target.closest("#status-pop, #me-status")) closeStatusMenu();
});

// A status typed in Settings has no timer.
$("set-status").addEventListener("change", () => { localStorage.removeItem("nexus-status-until"); localStorage.removeItem("nexus-status-text"); });

// ------------------------------------------------------------------ start and stop
{
  const before = loadUnread;
  loadUnread = async function () {
    await before();
    ST.last = Date.now();
    ST.away = false;
    clearInterval(ST.timer);
    ST.timer = setInterval(stTick, 30000);
    await stExpire();
  };
}
{
  const before = stop;
  stop = function () {
    clearInterval(ST.timer);
    ST.timer = null;
    closeStatusMenu();
    return before();
  };
}

// Your own avatar at the bottom left shows your state too.
{
  const before = renderMe;
  renderMe = function () {
    before();
    const wrap = $("me-avatar");
    if (!wrap.querySelector(":scope > .dot")) wrap.append(el("span", "dot on me-avatar-dot"));
    paintDots();
  };
}
