// Nexus Chat voice rooms and Go Live. Everyone in a room connects to everyone
// else for voice, and a shared screen is only sent to the people who click Watch
// on it. Every connection goes through a relay (TURN) server, never straight
// between two computers, so nobody in voice can see anyone else's IP address.
// The relay login comes from the "files" function.
"use strict";

const VOICE_ROOMS = (CFG.voiceRooms && CFG.voiceRooms.length) ? CFG.voiceRooms : ["Lounge", "Gaming"];
let ICE = null;               // relay servers, relay only
let iceUntil = 0;             // when to fetch a fresh relay login
let iceExpires = 0;           // when the current relay login stops working
const STUCK_MS = 20000;       // after this long without connecting, say so
const WATCHDOG_MS = 15000;    // the caller starts over if nothing connects in this long

// Relay servers come from the function, so their login never sits in the site's code.
// Returns false when there's no working relay login, and then voice stays off
// rather than falling back to direct connections that would show people's IPs.
const isTurn = (x) => [].concat((x && x.urls) || []).some((u) => /^turns?:/.test(String(u)));
async function loadIce(force = false) {
  if (!force && ICE && Date.now() < iceUntil) return true;
  try {
    const call = sb.functions.invoke("files", { body: { action: "ice" } });
    const { data, error } = await Promise.race([call, new Promise((r) => setTimeout(() => r({}), 8000))]);
    iceDenied = error?.context?.status === 403;
    const relays = Array.isArray(data?.iceServers) ? data.iceServers.filter(isTurn) : [];
    if (relays.length) {
      const ttl = Math.max(120, Math.min(Number(data.ttl) || 3600, 86400));
      ICE = { iceServers: relays, iceTransportPolicy: "relay" };
      iceExpires = Date.now() + ttl * 1000;
      iceUntil = Date.now() + (ttl - 90) * 1000;
    }
  } catch {}
  return !!ICE && Date.now() < iceExpires;
}
let iceDenied = false;
const RELAY_DOWN = "Voice couldn't reach its relay server, so it stayed off to keep IP addresses private. Try again in a minute.";
// Long calls get a fresh relay login before the old one runs out.
setInterval(() => { if (V.room && Date.now() > iceUntil) loadIce(); }, 30000);
const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const CAN_SHARE = !PHONE && !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
// Go Live quality: height -> size, and how many bits a second each one gets at 30 fps.
const LIVE_RES = { 480: [854, 480, 1200000], 720: [1280, 720, 2500000], 1080: [1920, 1080, 4500000] };
const LIVE_FPS = [15, 30, 60];
function liveSize() {
  const res = LIVE_RES[VP.live.res] ? VP.live.res : 720;
  const fps = LIVE_FPS.includes(VP.live.fps) ? VP.live.fps : 30;
  const [w, h, bits] = LIVE_RES[res];
  return { res, fps, w, h, bitrate: Math.round(bits * (fps >= 60 ? 1.5 : fps <= 15 ? 0.7 : 1)) };
}

const V = {
  room: null,          // room I'm in
  ch: null,            // realtime channel for that room
  sid: null,           // id of this join, so stale signals get dropped
  subscribed: false,
  mic: null,           // my mic stream
  muted: false,
  screen: null,        // my shared screen stream
  members: new Map(),  // user id -> room presence
  peerSid: new Map(),  // user id -> their join id
  pcs: new Map(),      // "kind:user" -> { pc, id, kind, peer, queue, timer }
  early: new Map(),    // pc id -> ICE candidates that arrived before the offer
  watching: new Set(), // sharers I'm watching
  inbound: new Map(),  // sharer id -> MediaStream
  audioEls: new Map(), // user id -> <audio>
  tiles: new Map(),    // "me" or sharer id -> stage tile
  ctx: null,
  meters: new Map(),   // "me" or user id -> analyser
  spoke: new Map(),    // user id -> last time they made sound
  joining: false,
  tries: new Map(),    // user id -> when we first tried to connect (cleared once connected)
  deaf: false,         // hearing nobody (and muted)
  preDeafMuted: false, // whether I was muted before deafening
  gains: new Map(),    // user id -> { src, gain, stream } when their volume goes past 100%
};

// ------------------------------------------------------------------ voice settings
// Kept on this device only: which mic and speaker, the two filters, and how loud each person is.
const VP_KEY = "nexus-voice-prefs";
const VP = (() => {
  const obj = (x) => (x && typeof x === "object" ? x : {});
  const d = { input: "", output: "", noise: true, echo: true, vol: {}, live: { res: 720, fps: 30, audio: true }, svol: {}, smute: {} };
  try {
    const v = obj(JSON.parse(localStorage.getItem(VP_KEY) || "{}"));
    return { ...d, ...v, vol: obj(v.vol), live: { ...d.live, ...obj(v.live) }, svol: obj(v.svol), smute: obj(v.smute) };
  } catch { return d; }
})();
function savePrefs() { try { localStorage.setItem(VP_KEY, JSON.stringify(VP)); } catch {} }
const CAN_PICK_OUTPUT = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
// iPhones and iPads ignore an audio element's volume, so volume there goes through Web Audio.
const NO_EL_VOLUME = /iPhone|iPad|iPod/i.test(navigator.userAgent);
const volOf = (id) => {
  const v = Number(VP.vol[id]);
  return Number.isFinite(v) ? Math.max(0, Math.min(2, v)) : 1;
};
function micConstraints() {
  const a = { echoCancellation: !!VP.echo, noiseSuppression: !!VP.noise, autoGainControl: true };
  if (VP.input) a.deviceId = { ideal: VP.input };
  return a;
}

const rid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
const roomKey = (r) => r.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const voiceView = (r) => "voice:" + r;
// A call in a DM uses the DM's key ("dm:a:b") as its room.
const isCallRoom = (r) => typeof r === "string" && r.startsWith("dm:");
const callFriend = (r) => (isCallRoom(r) && typeof friendByChannel === "function" ? friendByChannel(r) : null);
function roomLabel(r) {
  // Voice channels made in a server are named after their channel.
  if (typeof r === "string" && r.startsWith("ch-")) return S.textChannels.find((c) => c.id === r)?.name || "a voice channel";
  if (!isCallRoom(r)) return r;
  const f = callFriend(r);
  return f ? "Call with " + f.name : "Call";
}
const ICONS = {
  speakerOff: '<path fill="currentColor" d="M4 9v6h4l5 4V5L8 9zm12.6 3 2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4z"/>',
  speaker: '<path fill="currentColor" d="M4 9v6h4l5 4V5L8 9zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/>',
  mic: '<path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1A7 7 0 0 0 19 11z"/>',
  micOff: '<path fill="currentColor" d="M19 11h-2a5 5 0 0 1-.7 2.5l1.5 1.5A7 7 0 0 0 19 11zm-4 .2V5a3 3 0 0 0-5.9-.8zM4.3 3 3 4.3l6 6V11a3 3 0 0 0 4.4 2.7l1.6 1.6A5 5 0 0 1 7 11H5a7 7 0 0 0 6 6.9V21h2v-3.1a7 7 0 0 0 3.4-1.4l3.3 3.3 1.3-1.3z"/>',
  screen: '<path fill="currentColor" d="M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-7v2h3v2H7v-2h3v-2H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v9h16V6zm8 1.5 3.5 3.5H13v3h-2v-3H8.5z"/>',
  leave: '<path fill="currentColor" d="M12 9c-1.6 0-3.1.3-4.6.8v3.1a1 1 0 0 1-.6.9 11.5 11.5 0 0 0-2.7 1.9 1 1 0 0 1-1.4 0L.3 13.3a1 1 0 0 1 0-1.4A16.9 16.9 0 0 1 12 7a16.9 16.9 0 0 1 11.7 4.9 1 1 0 0 1 0 1.4l-2.4 2.4a1 1 0 0 1-1.4 0 11.5 11.5 0 0 0-2.7-1.9 1 1 0 0 1-.6-.9V9.8A15 15 0 0 0 12 9z"/>',
  headset: '<path fill="currentColor" d="M12 3a9 9 0 0 0-9 9v6a3 3 0 0 0 3 3h2v-8H5v-1a7 7 0 0 1 14 0v1h-3v8h2a3 3 0 0 0 3-3v-6a9 9 0 0 0-9-9z"/>',
  headsetOff: '<path fill="currentColor" d="M4.3 3 3 4.3l2.4 2.4A8.9 8.9 0 0 0 3 12v6a3 3 0 0 0 3 3h2v-8H5v-1a7 7 0 0 1 1.8-4.6L16 16.6V21h2c.3 0 .6 0 .9-.1l.8.8 1.3-1.3zM12 5a7 7 0 0 1 7 7v1h-2.2l4 4 .2-1v-4a9 9 0 0 0-14-7.5l1.5 1.4A7 7 0 0 1 12 5z"/>',
  full: '<path fill="currentColor" d="M4 4h6v2H6v4H4zm10 0h6v6h-2V6h-4zM4 14h2v4h4v2H4zm14 0h2v6h-6v-2h4z"/>',
};
function icon(name, size = 18) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("width", size); s.setAttribute("height", size);
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = ICONS[name];
  return s;
}

// What the main "nexus" presence carries, so people outside the room see who's in it.
function voiceMeta() {
  // Who someone is calling in a DM isn't shown to everyone else.
  if (isCallRoom(V.room)) return { voice: "", muted: false, deaf: false, live: false };
  return { voice: V.room || "", muted: V.muted, deaf: V.deaf, live: !!V.screen };
}
function roomPayload() {
  return { user_id: S.me.id, username: S.me.username, color: S.me.color, sid: V.sid, muted: V.muted, deaf: V.deaf, live: !!V.screen };
}
function retrack() {
  if (V.ch && V.subscribed) V.ch.track(roomPayload()).catch?.(() => {});
  if (S.rt && S.me) S.rt.track(presencePayload())?.catch?.(() => {});
}

// ------------------------------------------------------------------ join / leave
async function joinVoice(room) {
  if (V.joining || !S.me) return;
  if (V.room === room) return;
  if (S.me.banned) return toast("Banned accounts can't use voice.", true);
  if (timedOut(S.me)) return toast("You're timed out until " + fmtStamp(S.me.timeout_until) + ", so voice has to wait.", true);
  if (S.me.voice_muted) V.muted = true;
  V.joining = true;
  try {
    if (!(await loadIce())) return toast(iceDenied ? "You can't join voice right now." : RELAY_DOWN, true);
    if (V.room) await leaveVoice();
    try {
      V.ctx = V.ctx || new (window.AudioContext || window.webkitAudioContext)();
      V.ctx.resume?.();
      applyOutputToCtx();
    } catch { V.ctx = null; }
    try {
      V.mic = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
      for (const t of V.mic.getAudioTracks()) t.enabled = !V.muted;
      meter("me", V.mic);
    } catch {
      V.mic = null;
      toast("Your mic is blocked, so you joined listening only. Allow the mic for this site to talk.", true);
    }
    V.room = room;
    V.sid = rid();
    V.members = new Map();
    V.peerSid = new Map();
    // In a DM call, only the friend in that DM gets connected.
    V.only = isCallRoom(room) ? (callFriend(room)?.id || "-") : null;
    openRoomChannel(room, isCallRoom(room));
    retrack();
    if (S.view !== voiceView(room)) openView(voiceView(room)); else renderVoice();
  } finally {
    V.joining = false;
  }
}

// DM calls use a private channel that only the two friends can open (calls-emoji.sql).
// If the private one is turned down, it falls back to a normal one.
function openRoomChannel(room, priv) {
  const config = { presence: { key: S.me.id }, broadcast: { self: false } };
  const ch = priv
    ? sb.channel("call:" + room, { config: { ...config, private: true } })
    : sb.channel((isCallRoom(room) ? "voice-call-" : "voice-") + roomKey(room), { config });
  ch.on("presence", { event: "sync" }, () => { if (V.ch === ch) syncRoom(); })
    .on("broadcast", { event: "signal" }, ({ payload }) => { if (V.ch === ch) onSignal(payload); });
  V.ch = ch;
  ch.subscribe(async (status) => {
    if (V.ch !== ch) return;
    if (priv && !V.subscribed && (status === "CHANNEL_ERROR" || status === "TIMED_OUT")) {
      V.ch = null;
      sb.removeChannel(ch);
      if (V.room === room) openRoomChannel(room, false);
      return;
    }
    V.subscribed = status === "SUBSCRIBED";
    if (V.subscribed) await ch.track(roomPayload());
    renderVoice();
  });
  return ch;
}

async function leaveVoice() {
  if (!V.room) return;
  stopLive(true);
  for (const id of [...V.watching]) stopWatching(id, true);
  for (const k of [...V.pcs.keys()]) closePc(k);
  const ch = V.ch;
  V.ch = null; V.room = null; V.subscribed = false; V.only = null;
  V.members = new Map(); V.peerSid = new Map(); V.early.clear(); V.spoke.clear(); V.tries.clear();
  if (V.mic) { for (const t of V.mic.getTracks()) t.stop(); V.mic = null; }
  unmeter("me");
  closeVolume();
  retrack();
  renderVoice();
  if (ch) { try { await ch.untrack(); } catch {} sb.removeChannel(ch); }
}

function syncRoom() {
  const now = new Map();
  for (const metas of Object.values(V.ch.presenceState())) {
    for (const p of metas) if (p.user_id && (!V.only || p.user_id === S.me.id || p.user_id === V.only)) now.set(p.user_id, p);
  }
  V.members = now;
  // Anyone who left or rejoined gets their old connections closed.
  for (const [k, c] of [...V.pcs]) {
    const p = now.get(c.peer);
    if (!p) closePc(k);
  }
  // Nobody connects to someone who is banned or timed out.
  for (const [k, c] of [...V.pcs]) if (blocked(modOf(c.peer))) closePc(k);
  for (const [id, p] of now) {
    const before = V.peerSid.get(id);
    if (before && p.sid && before !== p.sid) {
      for (const [k, c] of [...V.pcs]) if (c.peer === id) closePc(k);
    }
    if (p.sid) V.peerSid.set(id, p.sid);
  }
  for (const id of [...V.peerSid.keys()]) if (!now.has(id)) V.peerSid.delete(id);
  for (const id of [...V.tries.keys()]) if (!now.has(id)) V.tries.delete(id);
  for (const id of [...V.watching]) {
    const p = now.get(id);
    if (!p || !p.live) stopWatching(id, true);
    else if (!V.pcs.has("screen-in:" + id)) signal(id, { kind: "screen-in", type: "watch" });
  }
  // One audio connection per pair; the smaller user id starts it.
  for (const id of now.keys()) {
    if (id !== S.me.id && S.me.id < id && !V.pcs.has("audio:" + id) && !blocked(modOf(id))) startAudio(id);
  }
  renderVoice();
}

// ------------------------------------------------------------------ connections
function signal(to, msg) {
  if (!V.ch) return;
  V.ch.send({ type: "broadcast", event: "signal", payload: { ...msg, from: S.me.id, fromSid: V.sid, to, toSid: V.peerSid.get(to) || null } });
}

function newPc(kind, peer, id) {
  const key = kind + ":" + peer;
  closePc(key);
  // Relay only, even while a fresh login is being fetched in the background.
  const pc = new RTCPeerConnection(ICE || { iceServers: [], iceTransportPolicy: "relay" });
  const c = { pc, id: id || rid(), kind, peer, queue: [], timer: null, out: [], outTimer: null, watchdog: null };
  V.pcs.set(key, c);
  if (kind === "audio" && !V.tries.has(peer)) {
    V.tries.set(peer, Date.now());
    setTimeout(renderVoice, STUCK_MS + 100);
  }
  const early = V.early.get(c.id);
  if (early) { c.queue.push(...early); V.early.delete(c.id); }
  // Candidates go out in small batches instead of one message each.
  const sendOut = () => {
    clearTimeout(c.outTimer); c.outTimer = null;
    if (!c.out.length || V.pcs.get(key) !== c) return;
    signal(peer, { kind, pcid: c.id, type: "ice", cands: c.out.splice(0) });
  };
  pc.onicecandidate = (e) => {
    if (V.pcs.get(key) !== c) return;
    if (!e.candidate) return sendOut();
    c.out.push(e.candidate.toJSON ? e.candidate.toJSON() : e.candidate);
    if (!c.outTimer) c.outTimer = setTimeout(sendOut, 250);
  };
  pc.onconnectionstatechange = () => {
    if (V.pcs.get(key) !== c) return;
    const st = pc.connectionState;
    clearTimeout(c.timer);
    if (st === "connected") { clearTimeout(c.watchdog); if (kind === "audio") V.tries.delete(peer); }
    if (st === "failed") retry(c);
    else if (st === "disconnected") c.timer = setTimeout(() => { if (V.pcs.get(key) === c && pc.connectionState !== "connected") retry(c); }, 6000);
    renderVoice();
  };
  pc.ontrack = (e) => onTrack(c, e);
  return c;
}

function closePc(key) {
  const c = V.pcs.get(key);
  if (!c) return;
  V.pcs.delete(key);
  clearTimeout(c.timer); clearTimeout(c.outTimer); clearTimeout(c.watchdog);
  try { c.pc.close(); } catch {}
  if (c.kind === "audio") {
    const a = V.audioEls.get(c.peer);
    if (a) { a.srcObject = null; a.remove(); V.audioEls.delete(c.peer); }
    dropGain(c.peer);
    unmeter(c.peer);
  } else if (c.kind === "screen-in") {
    V.inbound.delete(c.peer);
    renderStage();
  }
}

// The side that started a connection starts it again when it drops.
function retry(c) {
  const key = c.kind + ":" + c.peer;
  closePc(key);
  if (!V.room || !V.members.has(c.peer)) return;
  if (Date.now() > iceUntil) loadIce();
  setTimeout(() => {
    if (!V.room || !V.members.has(c.peer) || V.pcs.has(key)) return;
    if (c.kind === "audio" && S.me.id < c.peer) startAudio(c.peer);
    else if (c.kind === "screen-in" && V.watching.has(c.peer)) signal(c.peer, { kind: "screen-in", type: "watch" });
  }, 800);
}

async function sendOffer(c) {
  // If an offer or answer gets lost, nothing would ever happen, so the caller starts over.
  clearTimeout(c.watchdog);
  if (c.kind === "audio") c.watchdog = setTimeout(() => {
    if (V.pcs.get(c.kind + ":" + c.peer) === c && c.pc.connectionState !== "connected") retry(c);
  }, WATCHDOG_MS);
  const o = await c.pc.createOffer();
  await c.pc.setLocalDescription(o);
  signal(c.peer, { kind: c.kind, pcid: c.id, type: "offer", sdp: c.pc.localDescription.sdp });
}

async function flush(c) {
  const q = c.queue.splice(0);
  for (const cand of q) await c.pc.addIceCandidate(cand).catch(() => {});
}

async function startAudio(peer) {
  try {
    const c = newPc("audio", peer);
    const track = V.mic && V.mic.getAudioTracks()[0];
    c.pc.addTransceiver(track || "audio", { direction: "sendrecv" });
    await sendOffer(c);
  } catch (e) { console.warn("voice: couldn't call", peer, e); }
}

async function startScreenTo(viewer) {
  if (!V.screen) return;
  try {
    const c = newPc("screen-out", viewer);
    for (const t of V.screen.getTracks()) {
      const init = { direction: "sendonly", streams: [V.screen] };
      if (t.kind === "video") { const q = liveSize(); init.sendEncodings = [{ maxBitrate: q.bitrate, maxFramerate: q.fps }]; }
      c.pc.addTransceiver(t, init);
    }
    await sendOffer(c);
  } catch (e) { console.warn("voice: couldn't send screen to", viewer, e); }
}

async function onSignal(m) {
  if (!m || m.to !== S.me.id || !V.room) return;
  if (m.toSid && m.toSid !== V.sid) return;
  const peer = m.from;
  if (V.only && peer !== V.only) return;
  if (blocked(modOf(peer))) return;
  // Messages are labelled from the sender's side; flip the screen ones.
  const kind = m.kind === "screen-out" ? "screen-in" : m.kind === "screen-in" ? "screen-out" : "audio";
  const key = kind + ":" + peer;
  let c = V.pcs.get(key);
  try {
    if (m.type === "offer") {
      if (!c || c.id !== m.pcid) c = newPc(kind, peer, m.pcid);
      await c.pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
      if (kind === "audio") {
        const t = c.pc.getTransceivers()[0];
        const track = V.mic && V.mic.getAudioTracks()[0];
        if (t) { t.direction = "sendrecv"; if (track) await t.sender.replaceTrack(track); }
      }
      await flush(c);
      const a = await c.pc.createAnswer();
      await c.pc.setLocalDescription(a);
      signal(peer, { kind, pcid: c.id, type: "answer", sdp: c.pc.localDescription.sdp });
    } else if (m.type === "answer") {
      if (c && c.id === m.pcid && c.pc.signalingState === "have-local-offer") {
        await c.pc.setRemoteDescription({ type: "answer", sdp: m.sdp });
        await flush(c);
      }
    } else if (m.type === "ice") {
      const cands = Array.isArray(m.cands) ? m.cands : m.cand ? [m.cand] : [];
      if (!c || c.id !== m.pcid) {
        if (!V.early.has(m.pcid)) V.early.set(m.pcid, []);
        V.early.get(m.pcid).push(...cands);
      } else if (c.pc.remoteDescription) { for (const x of cands) await c.pc.addIceCandidate(x).catch(() => {}); }
      else c.queue.push(...cands);
    } else if (m.type === "watch") {
      if (V.screen) startScreenTo(peer); else signal(peer, { kind: "screen-out", type: "nolive" });
    } else if (m.type === "unwatch") {
      closePc("screen-out:" + peer);
    } else if (m.type === "nolive") {
      stopWatching(peer, true);
    }
  } catch (e) { console.warn("voice: signal", m.type, e); }
}

function onTrack(c, e) {
  if (V.pcs.get(c.kind + ":" + c.peer) !== c) return;
  if (c.kind === "audio") {
    const s = new MediaStream([e.track]);
    let a = V.audioEls.get(c.peer);
    if (!a) {
      a = document.createElement("audio");
      a.autoplay = true;
      $("voice-audio").append(a);
      V.audioEls.set(c.peer, a);
    }
    a.srcObject = s;
    applyPeerAudio(c.peer);
    a.play?.()?.catch?.(() => {});
    meter(c.peer, s);
  } else if (c.kind === "screen-in") {
    let s = V.inbound.get(c.peer);
    if (!s || s.pcid !== c.id) { s = new MediaStream(); s.pcid = c.id; V.inbound.set(c.peer, s); }
    s.addTrack(e.track);
    renderStage();
  }
}

// ------------------------------------------------------------------ admin actions
// Someone else got banned, timed out or muted: drop or quiet them here too.
function voiceModChanged(id) {
  const p = modOf(id);
  if (blocked(p)) for (const [k, c] of [...V.pcs]) if (c.peer === id) closePc(k);
  applyPeerAudio(id);
  if (V.room && !blocked(p) && V.members.has(id)) syncRoom();
  else renderVoice();
}
// An admin acted on me.
function voiceModSelf(before) {
  if (!V.room) return;
  if (blocked(S.me)) {
    leaveVoice();
    return toast(S.me.banned ? "You were banned, so you left voice." : "You're timed out, so you left voice.", true);
  }
  if (S.me.voice_kick && S.me.voice_kick !== before.voice_kick) {
    leaveVoice();
    return toast("A moderator removed you from voice.", true);
  }
  if (S.me.voice_muted && !before.voice_muted) {
    V.preDeafMuted = true;
    if (!V.muted) { V.muted = true; if (V.mic) for (const t of V.mic.getAudioTracks()) t.enabled = false; retrack(); }
    toast("A moderator muted you in voice.", true);
  } else if (!S.me.voice_muted && before.voice_muted) {
    toast("A moderator unmuted you. You can turn your mic back on.");
  }
  renderVoice();
}

// ------------------------------------------------------------------ actions
function setMicOn() {
  if (V.mic) for (const t of V.mic.getAudioTracks()) t.enabled = !V.muted;
}
function toggleMute() {
  if (!V.room) return;
  // Unmuting while deafened turns both off, like most voice apps.
  if (V.deaf) {
    V.deaf = false;
    V.muted = !V.mic || !!S.me.voice_muted;
    setMicOn(); applyAllAudio(); retrack(); renderVoice();
    if (S.me.voice_muted) toast("A moderator muted you in voice.", true);
    return;
  }
  if (!V.mic) return toast("Your mic is blocked. Allow it for this site, then rejoin.", true);
  if (V.muted && S.me.voice_muted) return toast("A moderator muted you in voice.", true);
  V.muted = !V.muted;
  setMicOn();
  retrack();
  renderVoice();
}

function toggleDeaf() {
  if (!V.room) return;
  if (!V.deaf) {
    V.preDeafMuted = V.muted;
    V.deaf = true;
    V.muted = true;
  } else {
    V.deaf = false;
    V.muted = V.preDeafMuted || !!S.me.voice_muted;
  }
  setMicOn();
  applyAllAudio();
  retrack();
  renderVoice();
}

async function goLive() {
  if (!V.room || V.screen || !CAN_SHARE) return;
  let s;
  const q = liveSize();
  const sound = !!VP.live.audio;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: q.w, max: q.w }, height: { ideal: q.h, max: q.h }, frameRate: { ideal: q.fps, max: q.fps } },
      // Keeps the voice chat itself out of the shared sound where Chrome supports it.
      audio: sound ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false, restrictOwnAudio: true } : false,
      systemAudio: sound ? "include" : "exclude",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    });
  } catch (e) {
    if (e && e.name !== "NotAllowedError" && e.name !== "AbortError") toast("Couldn't start sharing: " + (e.message || e), true);
    return;
  }
  if (!V.room) { for (const t of s.getTracks()) t.stop(); return; }
  V.screen = s;
  V.screenMuted = false;
  const v = s.getVideoTracks()[0];
  if (v) {
    try { v.contentHint = q.fps >= 30 ? "motion" : "detail"; } catch {}
    v.addEventListener("ended", () => { if (V.screen === s) stopLive(); });
  }
  retrack();
  renderVoice();
}

function stopLive(quiet = false) {
  if (!V.screen) return;
  for (const t of V.screen.getTracks()) t.stop();
  V.screen = null;
  for (const [k, c] of [...V.pcs]) if (c.kind === "screen-out") closePc(k);
  if (!quiet) { retrack(); renderVoice(); }
}

function watch(id) {
  if (!V.room || V.watching.has(id)) return;
  V.watching.add(id);
  signal(id, { kind: "screen-in", type: "watch" });
  renderVoice();
}

function stopWatching(id, quiet = false) {
  if (!V.watching.has(id)) return;
  V.watching.delete(id);
  closePc("screen-in:" + id);
  if (!quiet) signal(id, { kind: "screen-in", type: "unwatch" });
  const t = V.tiles.get(id);
  if (t && document.fullscreenElement === t) document.exitFullscreen?.();
  renderVoice();
}

// ------------------------------------------------------------------ speaking light
function meter(id, stream) {
  unmeter(id);
  if (!V.ctx || !stream) return;
  try {
    const src = V.ctx.createMediaStreamSource(stream);
    const an = V.ctx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    V.meters.set(id, { src, an, buf: new Uint8Array(an.fftSize) });
  } catch {}
}
function unmeter(id) {
  const m = V.meters.get(id);
  if (!m) return;
  try { m.src.disconnect(); } catch {}
  V.meters.delete(id);
}
setInterval(() => {
  if (!V.room || !S.me) return;
  const t = Date.now();
  for (const [id, m] of V.meters) {
    if (id === "me" && V.muted) continue;
    m.an.getByteTimeDomainData(m.buf);
    let peak = 0;
    for (const v of m.buf) { const d = Math.abs(v - 128); if (d > peak) peak = d; }
    if (peak > 12) V.spoke.set(id === "me" ? S.me.id : id, t);
  }
  for (const n of document.querySelectorAll("[data-vu]")) {
    n.classList.toggle("speaking", t - (V.spoke.get(n.dataset.vu) || 0) < 350);
  }
}, 120);

// ------------------------------------------------------------------ who is where
// Members of a room: live from the room itself if I'm in it, otherwise from the online list.
function roomMembers(room) {
  if (V.room === room && V.subscribed) {
    const list = [...V.members.values()];
    if (!V.members.has(S.me.id)) list.push(roomPayload());
    return list.map((p) => ({ ...p, color: p.color || colorOf(p.user_id) }));
  }
  const list = [];
  for (const p of S.online.values()) if (p.voice === room && p.user_id !== S.me.id) list.push(p);
  if (V.room === room) list.push(roomPayload());
  return list;
}
const byName = (a, b) => (a.username || "").localeCompare(b.username || "");

function voiceSub(room) {
  const n = roomMembers(room).length;
  if (isCallRoom(room)) {
    const f = callFriend(room);
    if (V.room !== room) return "Voice call";
    return n > 1 ? "In a call" : "Waiting for " + (f ? f.name : "your friend");
  }
  return n ? `${n} in voice` : "Voice channel";
}

// ------------------------------------------------------------------ rendering
function renderVoice() {
  if (!S.me) return;
  renderVoiceSide();
  renderVoiceBar();
  if (S.view.startsWith("voice:")) {
    renderHead();
    renderVoiceView();
    renderStage();
  }
}

function tags(p) {
  const f = document.createDocumentFragment();
  const byAdmin = !!modOf(p.user_id)?.voice_muted;
  if (p.deaf) { const d = el("span", "v-muted"); d.title = "Deafened"; d.append(icon("headsetOff", 14)); f.append(d); }
  else if (p.muted || byAdmin) { const m = el("span", "v-muted"); m.title = byAdmin ? "Muted by an admin" : "Muted"; m.append(icon("micOff", 14)); f.append(m); }
  if (p.live) f.append(el("span", "live-tag", "LIVE"));
  return f;
}

// The voice rooms of the server on screen. Nexus keeps the rooms from the site's settings.
function voiceRoomsHere() {
  const s = typeof currentServer === "function" ? currentServer() : "nexus";
  if (!s) return [];
  const made = S.textChannels.filter((c) => c.kind === "voice" && (c.server_id || "nexus") === s).map((c) => c.id);
  return s === "nexus" ? [...VOICE_ROOMS, ...made] : made;
}

function renderVoiceSide() {
  const list = $("voice-list");
  if (!list) return;
  list.replaceChildren();
  for (const room of voiceRoomsHere()) {
    const b = el("button", "nav-item voice-room" + (S.view === voiceView(room) ? " active" : "") + (V.room === room ? " joined" : ""));
    b.dataset.view = voiceView(room);
    const ico = el("span", "nav-ico");
    ico.append(icon("speaker", 16));
    b.append(ico, el("span", "voice-room-name", roomLabel(room)));
    const made = room.startsWith("ch-") && S.textChannels.find((c) => c.id === room);
    if (made && typeof canHere === "function" && canHere("channels") && typeof openChannelDialog === "function") {
      const edit = el("span", "chan-edit");
      edit.setAttribute("role", "button");
      edit.title = "Edit " + made.name;
      edit.setAttribute("aria-label", edit.title);
      edit.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M4 17.2V20h2.8l8.3-8.3-2.8-2.8zm14.7-8.1a1 1 0 0 0 0-1.4l-2.4-2.4a1 1 0 0 0-1.4 0l-1.6 1.6 2.8 2.8z"/></svg>';
      edit.onclick = (e) => { e.stopPropagation(); openChannelDialog(made); };
      b.append(edit);
    }
    b.onclick = () => {
      openView(voiceView(room));
      if (!V.room) joinVoice(room);
    };
    list.append(b);
    const people = roomMembers(room).sort(byName);
    if (!people.length) continue;
    const box = el("div", "voice-members");
    for (const p of people) {
      const row = el("div", "voice-member");
      row.dataset.vu = p.user_id;
      row.append(avatar(p.username, p.color, "xs", null, p.user_id).firstChild);
      const n = el("span", "vm-name", p.username);
      row.append(n, tags(p));
      box.append(row);
    }
    list.append(box);
  }
}

function renderVoiceBar() {
  const bar = $("voice-bar");
  if (!bar) return;
  bar.hidden = !V.room;
  if (!V.room) return;
  $("vb-state").textContent = V.subscribed ? "Voice connected" : "Connecting";
  $("vb-state").classList.toggle("wait", !V.subscribed);
  $("vb-room").textContent = roomLabel(V.room);
  const mute = $("vb-mute");
  mute.replaceChildren(icon(V.muted || !V.mic ? "micOff" : "mic"));
  mute.classList.toggle("on", V.muted || !V.mic);
  mute.title = V.muted ? "Unmute" : "Mute";
  mute.setAttribute("aria-label", mute.title);
  const deaf = $("vb-deaf");
  deaf.replaceChildren(icon(V.deaf ? "headsetOff" : "headset"));
  deaf.classList.toggle("on", V.deaf);
  deaf.title = V.deaf ? "Undeafen" : "Deafen";
  deaf.setAttribute("aria-label", deaf.title);
  const live = $("vb-live");
  live.hidden = !CAN_SHARE;
  live.replaceChildren(icon("screen"));
  live.classList.toggle("live", !!V.screen);
  live.title = V.screen ? "Stop sharing" : "Go Live";
  live.setAttribute("aria-label", live.title);
  const leave = $("vb-leave");
  if (!leave.firstChild) leave.append(icon("leave"));
}

function renderVoiceView() {
  const room = S.view.slice(6);
  const here = V.room === room;
  const people = roomMembers(room).sort(byName);

  const ctl = $("voice-controls");
  ctl.replaceChildren();
  if (here) {
    const mute = el("button", "btn" + (V.muted ? " active" : ""), V.muted ? "Unmute" : "Mute");
    mute.prepend(icon(V.muted ? "micOff" : "mic", 16));
    mute.onclick = toggleMute;
    mute.disabled = !V.mic && !V.deaf;
    ctl.append(mute);
    const deaf = el("button", "btn" + (V.deaf ? " active" : ""), V.deaf ? "Undeafen" : "Deafen");
    deaf.prepend(icon(V.deaf ? "headsetOff" : "headset", 16));
    deaf.onclick = toggleDeaf;
    ctl.append(deaf);
    if (CAN_SHARE) {
      const live = el("button", "btn" + (V.screen ? " live" : ""), V.screen ? "Stop sharing" : "Go Live");
      live.prepend(icon("screen", 16));
      live.onclick = () => (V.screen ? stopLive() : goLive());
      ctl.append(live);
    }
    const leave = el("button", "btn danger", "Leave");
    leave.prepend(icon("leave", 16));
    leave.onclick = leaveVoice;
    ctl.append(leave);
  } else {
    const join = el("button", "btn primary", isCallRoom(room) ? "Join call" : V.room ? "Switch to " + roomLabel(room) : "Join voice");
    join.prepend(icon("speaker", 16));
    // A DM call rings the friend again rather than joining quietly.
    join.onclick = () => (isCallRoom(room) && typeof startCall === "function" ? startCall(room) : joinVoice(room));
    ctl.append(join);
  }

  const grid = $("voice-people");
  grid.replaceChildren();
  grid.classList.toggle("strip", $("stage").childElementCount > 0);
  if (!people.length) {
    grid.append(el("div", "voice-empty", "Nobody's here yet."));
    return;
  }
  for (const p of people) {
    const me = p.user_id === S.me.id;
    const card = el("div", "voice-card");
    card.dataset.vu = p.user_id;
    if (here && !me) {
      card.classList.add("adjustable");
      card.tabIndex = 0;
      card.title = "Volume for " + p.username;
      card.onclick = (e) => { if (!e.target.closest("button")) openVolume(p.user_id, p.username, card); };
      card.onkeydown = (e) => {
        if (e.target === card && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openVolume(p.user_id, p.username, card); }
      };
    }
    const av = avatar(p.username, p.color, "xl", null, p.user_id).firstChild;
    card.append(av);
    const name = el("div", "vc-name");
    name.append(el("span", "", me ? p.username + " (you)" : p.username), tags(p));
    card.append(name);
    if (here && !me) {
      const peerState = V.pcs.get("audio:" + p.user_id)?.pc.connectionState;
      const since = V.tries.get(p.user_id);
      const stuck = since && Date.now() - since > STUCK_MS;
      if (peerState !== "connected" && (peerState || since)) {
        card.append(el("div", "vc-sub" + (stuck ? " bad" : ""), stuck ? "Couldn't connect, still trying" : "Connecting"));
      }
      const vol = Math.round(volOf(p.user_id) * 100);
      if (vol !== 100) card.append(el("div", "vc-sub vc-vol", "Volume " + vol + "%"));
    }
    if (here && !me && p.live) {
      const w = V.watching.has(p.user_id);
      const b = el("button", "btn small" + (w ? "" : " primary"), w ? "Stop watching" : "Watch");
      b.onclick = () => (w ? stopWatching(p.user_id) : watch(p.user_id));
      card.append(b);
    } else if (!here && p.live) {
      card.append(el("div", "vc-sub", "Join to watch"));
    }
    grid.append(card);
  }
}

function nameOf(id) {
  if (id === "me") return "Your screen";
  const p = V.members.get(id) || S.online.get(id);
  return p ? p.username : "Someone";
}

function renderStage() {
  const stage = $("stage");
  if (!stage || !S.me) return;
  const onRoom = V.room && S.view === voiceView(V.room);
  const want = onRoom ? [...(V.screen ? ["me"] : []), ...V.watching] : [];
  for (const [id, t] of [...V.tiles]) {
    if (!want.includes(id)) { t.querySelector("video").srcObject = null; t.remove(); V.tiles.delete(id); }
  }
  for (const id of want) {
    let t = V.tiles.get(id);
    if (!t) {
      t = el("div", "tile");
      const v = document.createElement("video");
      v.autoplay = true; v.playsInline = true;
      if (id === "me") v.muted = true;
      const bar = el("div", "tile-bar");
      bar.append(el("span", "tile-name", nameOf(id)));
      if (id === "me") liveOwnControls(bar);
      else streamControls(bar, id, v);
      const full = el("button", "icon-btn");
      full.title = "Full screen"; full.setAttribute("aria-label", "Full screen");
      full.append(icon("full", 16));
      full.onclick = (e) => { e.stopPropagation(); fullscreen(t); };
      bar.append(full);
      if (id !== "me") {
        const x = el("button", "btn small", "Stop watching");
        x.onclick = (e) => { e.stopPropagation(); stopWatching(id); };
        bar.append(x);
      }
      t.append(v, el("div", "tile-wait", "Connecting"), bar);
      t.ondblclick = (e) => { if (!e.target.closest(".tile-bar")) fullscreen(t); };
      t.refresh = () => bar.refresh?.();
      V.tiles.set(id, t);
    }
    const stream = id === "me" ? V.screen : V.inbound.get(id);
    const v = t.querySelector("video");
    if (v.srcObject !== (stream || null)) { v.srcObject = stream || null; v.play?.()?.catch?.(() => {}); }
    t.refresh?.();
    t.classList.toggle("waiting", !stream);
    stage.append(t);
  }
  stage.hidden = !want.length;
  stage.dataset.n = String(Math.min(want.length, 4));
  $("voice-people").classList.toggle("strip", want.length > 0);
}

function fullscreen(t) {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else t.requestFullscreen?.().catch?.(() => {});
}

// ------------------------------------------------------------------ wiring
$("vb-mute").onclick = toggleMute;
$("vb-deaf").onclick = toggleDeaf;
$("vb-live").onclick = () => (V.screen ? stopLive() : goLive());
$("vb-leave").onclick = leaveVoice;
$("vb-room").onclick = () => V.room && openView(voiceView(V.room));
window.addEventListener("pagehide", () => {
  if (V.screen) for (const t of V.screen.getTracks()) t.stop();
  for (const c of V.pcs.values()) { try { c.pc.close(); } catch {} }
});

// ------------------------------------------------------------------ how loud each person is
// Up to 100% the audio element handles it. Past 100% (or on iPhone, which ignores
// the element's volume) the sound goes through Web Audio with a gain, and the
// element stays muted but attached, which browsers need for the sound to flow.
function applyPeerAudio(id) {
  const a = V.audioEls.get(id);
  if (!a) return;
  const vol = V.deaf || modOf(id)?.voice_muted ? 0 : volOf(id);
  const ctxSink = !VP.output || !!(V.ctx && V.ctx.setSinkId);
  const boost = !!V.ctx && ctxSink && vol > 0 && (vol > 1 || (NO_EL_VOLUME && vol !== 1));
  if (boost && a.srcObject) {
    let g = V.gains.get(id);
    if (!g || g.stream !== a.srcObject) {
      dropGain(id);
      try {
        const src = V.ctx.createMediaStreamSource(a.srcObject);
        const gain = V.ctx.createGain();
        src.connect(gain);
        gain.connect(V.ctx.destination);
        g = { src, gain, stream: a.srcObject };
        V.gains.set(id, g);
      } catch { g = null; }
    }
    if (g) {
      g.gain.gain.value = vol;
      a.muted = true;
      a.volume = 1;
      setSink(a);
      return;
    }
  }
  dropGain(id);
  a.muted = vol === 0;
  a.volume = Math.min(1, vol);
  setSink(a);
}
function dropGain(id) {
  const g = V.gains.get(id);
  if (!g) return;
  try { g.src.disconnect(); } catch {}
  try { g.gain.disconnect(); } catch {}
  V.gains.delete(id);
}
function applyAllAudio() {
  for (const id of V.audioEls.keys()) applyPeerAudio(id);
}
function setSink(a) {
  if (!CAN_PICK_OUTPUT || !a.setSinkId) return;
  const want = VP.output || "";
  if ((a.sinkId || "") !== want) a.setSinkId(want).catch?.(() => {});
}
function applyOutputToCtx() {
  if (!V.ctx || !V.ctx.setSinkId) return;
  const want = VP.output || "";
  if ((V.ctx.sinkId || "") !== want) V.ctx.setSinkId(want).catch?.(() => {});
}

let volPop = null;
function openVolume(id, name, card) {
  closeVolume();
  const pop = el("div", "vol-pop");
  pop.id = "vol-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Volume for " + name);
  const head = el("div", "vol-head");
  head.append(el("span", "vol-name", name));
  const pct = el("span", "vol-pct");
  head.append(pct);
  const range = document.createElement("input");
  range.type = "range"; range.min = "0"; range.max = "200"; range.step = "5";
  range.className = "vol-range";
  range.setAttribute("aria-label", "Volume for " + name);
  const reset = el("button", "btn small", "Reset");
  reset.type = "button";
  const show = () => {
    const v = Math.round(volOf(id) * 100);
    range.value = String(v);
    pct.textContent = v + "%";
    reset.disabled = v === 100;
  };
  const set = (v) => {
    if (v === 100) delete VP.vol[id]; else VP.vol[id] = v / 100;
    savePrefs();
    applyPeerAudio(id);
    show();
  };
  range.oninput = () => set(Number(range.value));
  range.onchange = () => renderVoice();
  reset.onclick = () => { set(100); renderVoice(); };
  pop.append(head, range, reset);
  document.body.append(pop);
  show();
  // Sits under the card, kept on screen.
  const r = card.getBoundingClientRect();
  const w = pop.offsetWidth || 240, h = pop.offsetHeight || 110;
  let left = r.left + r.width / 2 - w / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  let top = r.bottom + 8;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
  pop.style.left = left + "px";
  pop.style.top = top + "px";
  volPop = { pop, id };
  range.focus();
}
function closeVolume() {
  if (!volPop) return;
  volPop.pop.remove();
  volPop = null;
  renderVoice();
}
document.addEventListener("pointerdown", (e) => {
  if (volPop && !e.target.closest("#vol-pop") && !e.target.closest(".voice-card.adjustable")) closeVolume();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && volPop) closeVolume(); });

// ------------------------------------------------------------------ settings: mic, speaker, test
async function fillDevices() {
  const inSel = $("vs-input"), outSel = $("vs-output");
  if (!inSel) return;
  let list = [];
  try { list = await navigator.mediaDevices.enumerateDevices(); } catch {}
  const fill = (sel, kind, word, chosen) => {
    const devs = list.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
    sel.replaceChildren();
    const def = document.createElement("option");
    def.value = ""; def.textContent = "Default";
    sel.append(def);
    devs.forEach((d, i) => {
      const o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || word + " " + (i + 1);
      sel.append(o);
    });
    // A device that's unplugged right now still shows, so the choice isn't lost.
    if (chosen && !devs.some((d) => d.deviceId === chosen)) {
      const o = document.createElement("option");
      o.value = chosen; o.textContent = "Saved " + word.toLowerCase() + " (not plugged in)";
      sel.append(o);
    }
    sel.value = chosen || "";
  };
  fill(inSel, "audioinput", "Microphone", VP.input);
  if (CAN_PICK_OUTPUT) fill(outSel, "audiooutput", "Speaker", VP.output);
  $("vs-noblank").hidden = list.some((d) => d.kind === "audioinput" && d.label) || !list.some((d) => d.kind === "audioinput");
}

function renderVoiceSettings() {
  renderLiveSettings();
  if (!$("vs-input")) return;
  $("vs-output-row").hidden = !CAN_PICK_OUTPUT;
  $("vs-output-note").hidden = CAN_PICK_OUTPUT;
  $("vs-noise").checked = !!VP.noise;
  $("vs-echo").checked = !!VP.echo;
  renderMicTest();
  fillDevices();
}

// Switch the mic I'm talking on without leaving the room.
async function restartMic() {
  if (!V.room) return;
  let s;
  try {
    s = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
  } catch (e) {
    return toast("Couldn't switch the mic: " + ((e && e.message) || e), true);
  }
  if (!V.room) { for (const t of s.getTracks()) t.stop(); return; }
  const old = V.mic;
  V.mic = s;
  if (!old && !S.me.voice_muted && !V.deaf && V.muted) V.muted = false;
  setMicOn();
  const track = s.getAudioTracks()[0] || null;
  for (const c of V.pcs.values()) {
    if (c.kind !== "audio") continue;
    const sender = (c.pc.getTransceivers && c.pc.getTransceivers()[0]?.sender) || (c.pc.getSenders && c.pc.getSenders()[0]);
    if (sender) { try { await sender.replaceTrack(track); } catch {} }
  }
  if (old) for (const t of old.getTracks()) t.stop();
  meter("me", s);
  retrack();
  renderVoice();
}

const MT = { stream: null, ctx: null, an: null, buf: null, timer: null, starting: false };
async function startMicTest() {
  if (MT.stream || MT.starting) return;
  MT.starting = true;
  renderMicTest();
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
    if (!$("settings").open) { for (const t of s.getTracks()) t.stop(); return; }
    MT.stream = s;
    try {
      MT.ctx = MT.ctx || V.ctx || new (window.AudioContext || window.webkitAudioContext)();
      MT.ctx.resume?.();
      MT.src = MT.ctx.createMediaStreamSource(s);
      MT.an = MT.ctx.createAnalyser();
      MT.an.fftSize = 1024;
      MT.src.connect(MT.an);
      MT.buf = new Uint8Array(MT.an.fftSize);
    } catch { MT.an = null; }
    MT.timer = setInterval(drawLevel, 60);
    fillDevices();
  } catch (e) {
    toast(e && e.name === "NotAllowedError" ? "Your mic is blocked. Allow it for this site to test it." : "Couldn't open the mic: " + ((e && e.message) || e), true);
  } finally {
    MT.starting = false;
    renderMicTest();
  }
}
function stopMicTest() {
  clearInterval(MT.timer); MT.timer = null;
  if (MT.src) { try { MT.src.disconnect(); } catch {} MT.src = null; }
  if (MT.stream) for (const t of MT.stream.getTracks()) t.stop();
  MT.stream = null; MT.an = null;
  const bar = $("vs-level");
  if (bar) bar.style.setProperty("--level", "0");
  renderMicTest();
}
function drawLevel() {
  if (!MT.an) return;
  MT.an.getByteTimeDomainData(MT.buf);
  let sum = 0;
  for (const v of MT.buf) { const d = (v - 128) / 128; sum += d * d; }
  const rms = Math.sqrt(sum / MT.buf.length);
  const level = Math.min(1, rms * 4);
  $("vs-level").style.setProperty("--level", level.toFixed(3));
}
function renderMicTest() {
  const b = $("vs-test");
  if (!b) return;
  b.textContent = MT.stream ? "Stop test" : MT.starting ? "Opening mic" : "Test mic";
  b.disabled = MT.starting;
  $("vs-level").classList.toggle("on", !!MT.stream);
}

async function micPrefsChanged() {
  savePrefs();
  if (MT.stream) { stopMicTest(); startMicTest(); }
  if (V.room) await restartMic();
}

if ($("vs-input")) {
  $("vs-input").onchange = () => { VP.input = $("vs-input").value; micPrefsChanged(); };
  $("vs-output").onchange = () => { VP.output = $("vs-output").value; savePrefs(); applyOutputToCtx(); applyAllAudio(); };
  $("vs-noise").onchange = () => { VP.noise = $("vs-noise").checked; micPrefsChanged(); };
  $("vs-echo").onchange = () => { VP.echo = $("vs-echo").checked; micPrefsChanged(); };
  $("vs-test").onclick = () => (MT.stream ? stopMicTest() : startMicTest());
  $("settings").addEventListener("close", stopMicTest);
  navigator.mediaDevices?.addEventListener?.("devicechange", () => { if ($("settings").open) fillDevices(); });
}

// ------------------------------------------------------------------ Go Live controls
// On my own stream: turn its sound off and on, and change the quality while live.
function liveOwnControls(bar) {
  const snd = el("button", "icon-btn tile-snd");
  snd.type = "button";
  snd.onclick = (e) => { e.stopPropagation(); toggleStreamSound(); };
  const res = el("select", "tile-sel");
  res.setAttribute("aria-label", "Stream quality");
  for (const r of Object.keys(LIVE_RES)) { const o = document.createElement("option"); o.value = r; o.textContent = r + "p"; res.append(o); }
  const fps = el("select", "tile-sel");
  fps.setAttribute("aria-label", "Frame rate");
  for (const f of LIVE_FPS) { const o = document.createElement("option"); o.value = String(f); o.textContent = f + " fps"; fps.append(o); }
  const pick = () => setLiveQuality(Number(res.value), Number(fps.value));
  res.onchange = pick; fps.onchange = pick;
  for (const x of [res, fps]) x.onclick = (e) => e.stopPropagation();
  bar.append(snd, res, fps);
  bar.refresh = () => {
    const has = !!V.screen && V.screen.getAudioTracks().length > 0;
    snd.hidden = !has;
    snd.replaceChildren(icon(V.screenMuted ? "speakerOff" : "speaker", 16));
    snd.classList.toggle("on", !!V.screenMuted);
    snd.title = V.screenMuted ? "Turn stream sound on" : "Turn stream sound off";
    snd.setAttribute("aria-label", snd.title);
    const q = liveSize();
    res.value = String(q.res); fps.value = String(q.fps);
  };
}

function toggleStreamSound() {
  if (!V.screen) return;
  V.screenMuted = !V.screenMuted;
  for (const t of V.screen.getAudioTracks()) t.enabled = !V.screenMuted;
  V.tiles.get("me")?.refresh();
}

async function setLiveQuality(res, fps) {
  VP.live = { ...VP.live, res, fps };
  savePrefs();
  renderLiveSettings();
  const q = liveSize();
  const v = V.screen && V.screen.getVideoTracks()[0];
  if (v) {
    try { await v.applyConstraints({ width: { ideal: q.w, max: q.w }, height: { ideal: q.h, max: q.h }, frameRate: { ideal: q.fps, max: q.fps } }); } catch {}
    try { v.contentHint = q.fps >= 30 ? "motion" : "detail"; } catch {}
  }
  for (const c of V.pcs.values()) {
    if (c.kind !== "screen-out") continue;
    for (const t of c.pc.getTransceivers ? c.pc.getTransceivers() : []) {
      const snd = t.sender;
      if (!snd || !snd.track || snd.track.kind !== "video" || !snd.getParameters) continue;
      try {
        const prm = snd.getParameters();
        if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
        prm.encodings[0].maxBitrate = q.bitrate;
        prm.encodings[0].maxFramerate = q.fps;
        await snd.setParameters(prm);
      } catch {}
    }
  }
  V.tiles.get("me")?.refresh();
}

// On someone else's stream: its own volume and mute, kept apart from their mic.
const streamVol = (id) => { const v = Number(VP.svol[id]); return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1; };
function streamControls(bar, id, video) {
  const mute = el("button", "icon-btn tile-snd");
  mute.type = "button";
  const range = document.createElement("input");
  range.type = "range"; range.min = "0"; range.max = "100"; range.step = "5";
  range.className = "tile-vol";
  range.setAttribute("aria-label", "Stream volume");
  const apply = () => {
    const muted = !!VP.smute[id];
    video.muted = muted;
    video.volume = streamVol(id);
    range.value = String(Math.round(streamVol(id) * 100));
    mute.replaceChildren(icon(muted || streamVol(id) === 0 ? "speakerOff" : "speaker", 16));
    mute.classList.toggle("on", muted);
    mute.title = muted ? "Unmute stream" : "Mute stream";
    mute.setAttribute("aria-label", mute.title);
    range.title = "Stream volume " + range.value + "%";
  };
  mute.onclick = (e) => {
    e.stopPropagation();
    if (VP.smute[id]) delete VP.smute[id]; else VP.smute[id] = true;
    // Unmuting at 0% would still be silent, so it comes back at half.
    if (!VP.smute[id] && streamVol(id) === 0) VP.svol[id] = 0.5;
    savePrefs(); apply();
  };
  range.oninput = () => {
    const v = Number(range.value) / 100;
    if (v === 1) delete VP.svol[id]; else VP.svol[id] = v;
    if (v > 0 && VP.smute[id]) delete VP.smute[id];
    savePrefs(); apply();
  };
  range.onclick = (e) => e.stopPropagation();
  bar.append(mute, range);
  bar.refresh = apply;
  apply();
}

function renderLiveSettings() {
  const box = $("live-set");
  if (!box) return;
  box.hidden = !CAN_SHARE;
  const q = liveSize();
  $("ls-res").value = String(q.res);
  $("ls-fps").value = String(q.fps);
  $("ls-audio").checked = !!VP.live.audio;
}
if ($("ls-res")) {
  $("ls-res").onchange = () => setLiveQuality(Number($("ls-res").value), Number($("ls-fps").value));
  $("ls-fps").onchange = () => setLiveQuality(Number($("ls-res").value), Number($("ls-fps").value));
  $("ls-audio").onchange = () => { VP.live = { ...VP.live, audio: $("ls-audio").checked }; savePrefs(); };
}
