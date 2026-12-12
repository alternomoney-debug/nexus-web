// Nexus Chat: voice calls in DMs. A call uses the same voice code as the voice channels,
// with the DM's key as its room. The calls table (calls-emoji.sql) is how the other person
// gets rung, and only the two friends in the DM can see it.

const CALL = {
  on: false,
  open: new Map(),   // DM key -> open call row
  ring: null,        // { row, timer, stopSound } while someone is calling me
  wait: null,        // timer while I wait for my friend to pick up
  rejoin: null,      // timer after joining a call that was already open
};
const RING_MS = 45000;
const PHONE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.6 21 3 13.4 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z"/></svg>';

async function loadCalls() {
  CALL.open.clear();
  CALL.on = false;
  if (!S.me) return;
  const since = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
  const { data, error } = await sb.from("calls").select("*").is("ended_at", null).gt("started_at", since);
  if (error) return;
  CALL.on = true;
  for (const c of data || []) CALL.open.set(c.channel, c);
  // A call that started ringing a moment ago still rings after a reload.
  for (const c of CALL.open.values()) maybeRing(c);
}

const othersInCall = () => [...V.members.keys()].filter((id) => id !== S.me.id).length;
const callName = (ch) => callFriend(ch)?.name || "Your friend";

// ------------------------------------------------------------------ live changes
function onCallChange(p) {
  const row = p?.new;
  if (!row || !row.channel || !S.me) return;
  if (row.ended_at) {
    if (CALL.open.get(row.channel)?.id === row.id) CALL.open.delete(row.channel);
    if (CALL.ring?.row.id === row.id) hideRing();
  } else {
    CALL.open.set(row.channel, row);
    if (!row.rang_at) {
      if (CALL.ring?.row.id === row.id) hideRing();
      // They said no while I was waiting.
      if (row.ringer === S.me.id && V.room === row.channel && !othersInCall()) {
        toast(callName(row.channel) + " can't talk right now.");
        leaveVoice();
      }
    } else maybeRing(row);
  }
  callsChanged();
}

function maybeRing(row) {
  if (!row.rang_at || row.ended_at || row.ringer === S.me.id || V.room === row.channel) return;
  const left = RING_MS - (Date.now() - Date.parse(row.rang_at));
  if (left <= 0) return;
  showRing(row, left);
}

// ------------------------------------------------------------------ being called
function showRing(row, left) {
  if (CALL.ring?.row.id === row.id && CALL.ring.row.rang_at === row.rang_at) return;
  hideRing();
  const box = $("call-ring");
  const f = callFriend(row.channel);
  const who = f ? f.name : row.ringer_name || "Someone";
  const av = $("ring-avatar");
  av.replaceChildren(avatar(who, colorOf(row.ringer), "xl", null, row.ringer).firstChild);
  $("ring-name").textContent = who;
  box.hidden = false;
  CALL.ring = { row, timer: setTimeout(hideRing, left), stopSound: ringSound() };
}

function hideRing() {
  if (!CALL.ring) return;
  clearTimeout(CALL.ring.timer);
  CALL.ring.stopSound();
  CALL.ring = null;
  $("call-ring").hidden = true;
}

// A soft two-note ring. Browsers may keep it quiet until the page has been clicked once.
function ringSound() {
  let ctx = null, timer = null;
  try {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    const beep = () => {
      if (!ctx || ctx.state === "closed") return;
      const t = ctx.currentTime;
      for (const [f, at] of [[740, 0], [988, 0.22]]) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t + at);
        g.gain.exponentialRampToValueAtTime(0.12, t + at + 0.03);
        g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.2);
        o.connect(g).connect(ctx.destination);
        o.start(t + at);
        o.stop(t + at + 0.22);
      }
    };
    ctx.resume?.();
    beep();
    timer = setInterval(beep, 2000);
  } catch {}
  return () => { clearInterval(timer); try { ctx && ctx.close(); } catch {} };
}

$("ring-accept").onclick = () => {
  const row = CALL.ring?.row;
  hideRing();
  if (row) joinVoice(row.channel);
};
$("ring-decline").onclick = async () => {
  const row = CALL.ring?.row;
  hideRing();
  if (row) await sb.rpc("decline_call", { call_id: row.id });
};

// ------------------------------------------------------------------ calling someone
async function startCall(ch) {
  if (!CALL.on || !ch.startsWith("dm:") || blocked(S.me)) return;
  if (V.room === ch) return openView(voiceView(ch));
  const open = CALL.open.get(ch);
  if (open) {
    // Join the call that's going. If nobody is in it after a few seconds, ring them.
    await joinVoice(ch);
    if (V.room !== ch) return;
    clearTimeout(CALL.rejoin);
    CALL.rejoin = setTimeout(() => { if (V.room === ch && !othersInCall()) ring(ch); }, 5000);
    return;
  }
  if (!(await ring(ch))) return;
  await joinVoice(ch);
}

async function ring(ch) {
  const { data, error } = await sb.rpc("start_call", { ch });
  if (error) { toast("Couldn't start the call: " + errText(error), true); return false; }
  if (data) CALL.open.set(ch, data);
  clearTimeout(CALL.wait);
  CALL.wait = setTimeout(() => {
    if (V.room === ch && !othersInCall()) {
      toast(callName(ch) + " didn't pick up.");
      leaveVoice();
    }
  }, RING_MS);
  callsChanged();
  return true;
}

$("call-btn").onclick = () => { if (S.view.startsWith("dm:")) startCall(S.view); };

// Leaving a call nobody else is in ends it.
{
  const before = leaveVoice;
  leaveVoice = async function () {
    const room = V.room;
    const alone = !!room && !othersInCall();
    await before();
    if (!isCallRoom(room)) return;
    clearTimeout(CALL.wait);
    clearTimeout(CALL.rejoin);
    const open = CALL.open.get(room);
    if (alone && open && CALL.on && S.me) {
      CALL.open.delete(room);
      await sb.rpc("end_call", { call_id: open.id });
    }
    // Back to the chat with that friend.
    if (S.me && S.view === voiceView(room)) openView(room);
    callsChanged();
  };
}

// Once my friend joins, stop waiting.
{
  const before = syncRoom;
  syncRoom = function () {
    before();
    if (isCallRoom(V.room) && othersInCall()) { clearTimeout(CALL.wait); clearTimeout(CALL.rejoin); }
  };
}

// ------------------------------------------------------------------ the call button in a DM
function renderCallBtn() {
  const b = $("call-btn");
  const dm = !!S.me && CALL.on && S.view.startsWith("dm:") && !!friendByChannel(S.view);
  b.hidden = !dm;
  if (!dm) return;
  const open = CALL.open.get(S.view);
  const here = V.room === S.view;
  const live = !!open && !here;
  b.innerHTML = PHONE_ICON;
  if (live) b.append(el("span", null, "Join call"));
  b.classList.toggle("live", live);
  b.classList.toggle("on", here);
  b.title = here ? "Back to the call" : live ? "Join the call" : "Start a voice call";
  b.setAttribute("aria-label", b.title);
}

function callsChanged() {
  if (!S.me) return;
  renderCallBtn();
  if (S.view.startsWith("voice:")) renderHead();
}

{
  const before = renderHead;
  renderHead = function () { before(); renderCallBtn(); };
}

// ------------------------------------------------------------------ start up and sign out
// Hang up before signing out, while the account can still end the call.
{
  const before = $("sign-out").onclick;
  $("sign-out").onclick = async (e) => {
    if (isCallRoom(V.room)) { try { await leaveVoice(); } catch {} }
    return before(e);
  };
}
{
  const before = loadUnread;
  loadUnread = async function () { await before(); await loadCalls(); };
}
{
  const before = rolesRealtime;
  rolesRealtime = function (ch) {
    before(ch);
    if (CALL.on) ch.on("postgres_changes", { event: "*", schema: "public", table: "calls" }, onCallChange);
  };
}
{
  const before = stop;
  stop = function () {
    const room = V.room, open = room && CALL.open.get(room);
    if (open && isCallRoom(room) && !othersInCall()) Promise.resolve(sb.rpc("end_call", { call_id: open.id })).catch(() => {});
    hideRing();
    clearTimeout(CALL.wait);
    clearTimeout(CALL.rejoin);
    CALL.open.clear();
    CALL.on = false;
    return before();
  };
}
