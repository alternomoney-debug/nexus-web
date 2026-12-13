// Nexus Chat: desktop notifications. They only show while Nexus is open in a tab or as an app,
// and never for the chat you're looking at. Do not disturb turns them off.

const NT = { mode: ["all", "dms", "off"].includes(localStorage.getItem("nexus-notify")) ? localStorage.getItem("nexus-notify") : "dms" };
const ntSupported = () => "Notification" in window;
const ntAllowed = () => ntSupported() && Notification.permission === "granted";

function chatLabel(ch) {
  if (ch === GLOBAL) return "#global";
  if (ch.startsWith("ch-")) return "#" + (textChannel(ch)?.name || "channel");
  return "";
}

function previewOf(row) {
  let t = String(row.content || "").trim();
  if (typeof GIF_URL !== "undefined" && GIF_URL.test(t)) return "Sent a GIF";
  t = plainText(t).trim();
  if (t) return t.length > 140 ? t.slice(0, 139) + "…" : t;
  return (typeof filesLabel === "function" && filesLabel(row)) || "Sent a message";
}

function wantsNotice(row) {
  if (!S.me || !row || !row.channel || row.author_id === S.me.id) return false;
  if (!ntAllowed() || NT.mode === "off" || myStateSafe() === "dnd") return false;
  if (document.visibilityState === "visible" && document.hasFocus() && S.view === row.channel) return false;
  if (NT.mode === "all") return true;
  if (row.channel.startsWith("dm:")) return true;
  const mention = new RegExp("@" + S.me.username.replace(/[.\-]/g, "\\$&") + "\\b", "i");
  return mention.test(row.content || "");
}
const myStateSafe = () => (typeof myState === "function" ? myState() : "online");

async function showNotice(row) {
  const where = chatLabel(row.channel);
  const title = (row.author_name || "Someone") + (where ? " in " + where : "");
  const opts = { body: previewOf(row), tag: "nexus-" + row.channel, icon: "icon-192.png", badge: "icon-192.png", data: { channel: row.channel } };
  try {
    const n = new Notification(title, opts);
    n.onclick = () => { try { window.focus(); } catch {} n.close(); if (S.me) openView(row.channel); };
  } catch {
    // Phones only allow notifications through the service worker.
    try { const reg = await navigator.serviceWorker?.getRegistration(); if (reg) await reg.showNotification(title, opts); } catch {}
  }
}

{
  const before = onMessageChange;
  onMessageChange = function (p) {
    before(p);
    if (p?.eventType === "INSERT" && wantsNotice(p.new)) showNotice(p.new);
  };
}

// Clicking a notification shown by the service worker opens that chat.
navigator.serviceWorker?.addEventListener("message", (e) => {
  const ch = e.data?.nexusOpen;
  if (S.me && typeof ch === "string" && isChat(ch) && (!ch.startsWith("dm:") || friendByChannel(ch))) openView(ch);
});

// ------------------------------------------------------------------ Settings
function renderNotifySet() {
  const sel = $("nt-mode");
  sel.value = NT.mode;
  const btn = $("nt-allow"), note = $("nt-state");
  btn.hidden = true;
  if (!ntSupported()) { note.textContent = "This browser can't show notifications."; sel.disabled = true; return; }
  sel.disabled = false;
  if (Notification.permission === "granted") note.textContent = NT.mode === "off" ? "Off." : "On in this browser.";
  else if (Notification.permission === "denied") note.textContent = "Blocked. Allow them for this site in your browser's settings.";
  else { note.textContent = ""; btn.hidden = NT.mode === "off"; }
}

$("nt-mode").onchange = () => {
  NT.mode = $("nt-mode").value;
  localStorage.setItem("nexus-notify", NT.mode);
  renderNotifySet();
};
$("nt-allow").onclick = async () => {
  try { await Notification.requestPermission(); } catch {}
  renderNotifySet();
  if (ntAllowed()) toast("Notifications are on.");
};

{
  const before = openSettings;
  openSettings = function () { before(); renderNotifySet(); if (typeof renderAppSet === "function") renderAppSet(); };
  $("open-settings").onclick = openSettings;
}
