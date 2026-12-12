// Nexus Chat: install as an app. Chrome and Edge offer an Install button; on iPhone and iPad
// it's Share, then Add to Home Screen.

const APP = { prompt: null };
const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

if ("serviceWorker" in navigator && location.protocol === "https:") {
  addEventListener("load", () => { navigator.serviceWorker.register("sw.js").catch(() => {}); });
}

addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  APP.prompt = e;
  renderAppSet();
});
addEventListener("appinstalled", () => {
  APP.prompt = null;
  renderAppSet();
  toast("Nexus is installed.");
});

function renderAppSet() {
  const box = $("app-set"), btn = $("install-app"), note = $("install-note");
  if (isStandalone()) { box.hidden = true; return; }
  if (APP.prompt) {
    box.hidden = false; btn.hidden = false;
    note.textContent = "Opens in its own window, with an icon on your desktop or home screen.";
  } else if (isIos()) {
    box.hidden = false; btn.hidden = true;
    note.textContent = "On iPhone or iPad: tap Share, then Add to Home Screen.";
  } else box.hidden = true;
}

$("install-app").onclick = async () => {
  const p = APP.prompt;
  if (!p) return;
  APP.prompt = null;
  try { await p.prompt(); await p.userChoice; } catch {}
  renderAppSet();
};
