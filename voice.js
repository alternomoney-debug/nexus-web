// Nexus Chat voice rooms and Go Live. Peer to peer: everyone in a room connects
// to everyone else for voice, and a shared screen is only sent to the people who
// click Watch on it. When two people can't reach each other directly (some
// internet providers block it), the connection goes through a relay (TURN)
// server whose login comes from the "files" function.
"use strict";

const VOICE_ROOMS = (CFG.voiceRooms && CFG.voiceRooms.length) ? CFG.voiceRooms : ["Lounge", "Gaming"];
const STUN = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
let ICE = { iceServers: STUN };
let iceUntil = 0;             // when the relay login runs out
const STUCK_MS = 20000;       // after this long without connecting, say so
const WATCHDOG_MS = 15000;    // the caller starts over if nothing connects in this long

// Relay servers come from the function, so their login never sits in the site's code.
async function loadIce() {
  if (Date.now() < iceUntil) return;
  try {
    const call = sb.functions.invoke("files", { body: { action: "ice" } });
    const { data } = await Promise.race([call, new Promise((r) => setTimeout(() => r({}), 5000))]);
    if (Array.isArray(data?.iceServers) && data.iceServers.length) {
      ICE = { iceServers: [...STUN, ...data.iceServers] };
      iceUntil = Date.now() + Math.max(60, Math.min(Number(data.ttl) || 3600, 86400) - 300) * 1000;
    } else iceUntil = Date.now() + 60000;
  } catch { iceUntil = Date.now() + 60000; }
}
const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
const CAN_SHARE = !PHONE && !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
const SCREEN_BITRATE = 2500000;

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
};

const rid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
const roomKey = (r) => r.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const voiceView = (r) => "voice:" + r;
const ICONS = {
  speaker: '<path fill="currentColor" d="M4 9v6h4l5 4V5L8 9zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/>',
  mic: '<path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1A7 7 0 0 0 19 11z"/>',
  micOff: '<path fill="currentColor" d="M19 11h-2a5 5 0 0 1-.7 2.5l1.5 1.5A7 7 0 0 0 19 11zm-4 .2V5a3 3 0 0 0-5.9-.8zM4.3 3 3 4.3l6 6V11a3 3 0 0 0 4.4 2.7l1.6 1.6A5 5 0 0 1 7 11H5a7 7 0 0 0 6 6.9V21h2v-3.1a7 7 0 0 0 3.4-1.4l3.3 3.3 1.3-1.3z"/>',
  screen: '<path fill="currentColor" d="M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-7v2h3v2H7v-2h3v-2H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v9h16V6zm8 1.5 3.5 3.5H13v3h-2v-3H8.5z"/>',
  leave: '<path fill="currentColor" d="M12 9c-1.6 0-3.1.3-4.6.8v3.1a1 1 0 0 1-.6.9 11.5 11.5 0 0 0-2.7 1.9 1 1 0 0 1-1.4 0L.3 13.3a1 1 0 0 1 0-1.4A16.9 16.9 0 0 1 12 7a16.9 16.9 0 0 1 11.7 4.9 1 1 0 0 1 0 1.4l-2.4 2.4a1 1 0 0 1-1.4 0 11.5 11.5 0 0 0-2.7-1.9 1 1 0 0 1-.6-.9V9.8A15 15 0 0 0 12 9z"/>',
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
  return { voice: V.room || "", muted: V.muted, live: !!V.screen };
}
function roomPayload() {
  return { user_id: S.me.id, username: S.me.username, color: S.me.color, sid: V.sid, muted: V.muted, live: !!V.screen };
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
    if (V.room) await leaveVoice();
    try {
      V.ctx = V.ctx || new (window.AudioContext || window.webkitAudioContext)();
      V.ctx.resume?.();
    } catch { V.ctx = null; }
    try {
      V.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      for (const t of V.mic.getAudioTracks()) t.enabled = !V.muted;
      meter("me", V.mic);
    } catch {
      V.mic = null;
      toast("Your mic is blocked, so you joined listening only. Allow the mic for this site to talk.", true);
    }
    await loadIce();
    V.room = room;
    V.sid = rid();
    V.members = new Map();
    V.peerSid = new Map();
    const ch = sb.channel("voice-" + roomKey(room), { config: { presence: { key: S.me.id }, broadcast: { self: false } } });
    ch.on("presence", { event: "sync" }, () => { if (V.ch === ch) syncRoom(); })
      .on("broadcast", { event: "signal" }, ({ payload }) => { if (V.ch === ch) onSignal(payload); });
    V.ch = ch;
    ch.subscribe(async (status) => {
      if (V.ch !== ch) return;
      V.subscribed = status === "SUBSCRIBED";
      if (V.subscribed) await ch.track(roomPayload());
      renderVoice();
    });
    retrack();
    if (S.view !== voiceView(room)) openView(voiceView(room)); else renderVoice();
  } finally {
    V.joining = false;
  }
}

async function leaveVoice() {
  if (!V.room) return;
  stopLive(true);
  for (const id of [...V.watching]) stopWatching(id, true);
  for (const k of [...V.pcs.keys()]) closePc(k);
  const ch = V.ch;
  V.ch = null; V.room = null; V.subscribed = false;
  V.members = new Map(); V.peerSid = new Map(); V.early.clear(); V.spoke.clear(); V.tries.clear();
  if (V.mic) { for (const t of V.mic.getTracks()) t.stop(); V.mic = null; }
  unmeter("me");
  retrack();
  renderVoice();
  if (ch) { try { await ch.untrack(); } catch {} sb.removeChannel(ch); }
}

function syncRoom() {
  const now = new Map();
  for (const metas of Object.values(V.ch.presenceState())) {
    for (const p of metas) if (p.user_id) now.set(p.user_id, p);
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
  const pc = new RTCPeerConnection(ICE);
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
      if (t.kind === "video") init.sendEncodings = [{ maxBitrate: SCREEN_BITRATE, maxFramerate: 30 }];
      c.pc.addTransceiver(t, init);
    }
    await sendOffer(c);
  } catch (e) { console.warn("voice: couldn't send screen to", viewer, e); }
}

async function onSignal(m) {
  if (!m || m.to !== S.me.id || !V.room) return;
  if (m.toSid && m.toSid !== V.sid) return;
  const peer = m.from;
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
    a.muted = !!modOf(c.peer)?.voice_muted;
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
  const a = V.audioEls.get(id);
  if (a) a.muted = !!p?.voice_muted;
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
    return toast("An admin removed you from voice.", true);
  }
  if (S.me.voice_muted && !before.voice_muted) {
    if (!V.muted) { V.muted = true; if (V.mic) for (const t of V.mic.getAudioTracks()) t.enabled = false; retrack(); }
    toast("An admin muted you in voice.", true);
  } else if (!S.me.voice_muted && before.voice_muted) {
    toast("An admin unmuted you. You can turn your mic back on.");
  }
  renderVoice();
}

// ------------------------------------------------------------------ actions
function toggleMute() {
  if (!V.room) return;
  if (!V.mic) return toast("Your mic is blocked. Allow it for this site, then rejoin.", true);
  if (V.muted && S.me.voice_muted) return toast("An admin muted you in voice.", true);
  V.muted = !V.muted;
  for (const t of V.mic.getAudioTracks()) t.enabled = !V.muted;
  retrack();
  renderVoice();
}

async function goLive() {
  if (!V.room || V.screen || !CAN_SHARE) return;
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 }, frameRate: { ideal: 30, max: 30 } },
      // Keeps the voice chat itself out of the shared sound where Chrome supports it.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false, restrictOwnAudio: true },
      systemAudio: "include",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    });
  } catch (e) {
    if (e && e.name !== "NotAllowedError" && e.name !== "AbortError") toast("Couldn't start sharing: " + (e.message || e), true);
    return;
  }
  if (!V.room) { for (const t of s.getTracks()) t.stop(); return; }
  V.screen = s;
  const v = s.getVideoTracks()[0];
  if (v) {
    try { v.contentHint = "motion"; } catch {}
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
  if (p.muted || byAdmin) { const m = el("span", "v-muted"); m.title = byAdmin ? "Muted by an admin" : "Muted"; m.append(icon("micOff", 14)); f.append(m); }
  if (p.live) f.append(el("span", "live-tag", "LIVE"));
  return f;
}

function renderVoiceSide() {
  const list = $("voice-list");
  if (!list) return;
  list.replaceChildren();
  for (const room of VOICE_ROOMS) {
    const b = el("button", "nav-item voice-room" + (S.view === voiceView(room) ? " active" : "") + (V.room === room ? " joined" : ""));
    b.dataset.view = voiceView(room);
    const ico = el("span", "nav-ico");
    ico.append(icon("speaker", 16));
    b.append(ico, el("span", "voice-room-name", room));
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
  $("vb-room").textContent = V.room;
  const mute = $("vb-mute");
  mute.replaceChildren(icon(V.muted || !V.mic ? "micOff" : "mic"));
  mute.classList.toggle("on", V.muted || !V.mic);
  mute.title = V.muted ? "Unmute" : "Mute";
  mute.setAttribute("aria-label", mute.title);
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
    mute.disabled = !V.mic;
    ctl.append(mute);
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
    const join = el("button", "btn primary", V.room ? "Switch to " + room : "Join voice");
    join.prepend(icon("speaker", 16));
    join.onclick = () => joinVoice(room);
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
      t.ondblclick = () => fullscreen(t);
      V.tiles.set(id, t);
    }
    const stream = id === "me" ? V.screen : V.inbound.get(id);
    const v = t.querySelector("video");
    if (v.srcObject !== (stream || null)) { v.srcObject = stream || null; v.play?.()?.catch?.(() => {}); }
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
$("vb-live").onclick = () => (V.screen ? stopLive() : goLive());
$("vb-leave").onclick = leaveVoice;
$("vb-room").onclick = () => V.room && openView(voiceView(V.room));
window.addEventListener("pagehide", () => {
  if (V.screen) for (const t of V.screen.getTracks()) t.stop();
  for (const c of V.pcs.values()) { try { c.pc.close(); } catch {} }
});
