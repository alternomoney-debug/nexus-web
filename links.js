// Nexus Chat: link previews. A card with the page's title, description and picture shows
// under a message with a link. The server reads the page (the "files" function), so the
// site never sees who is looking. Put a link in <angle brackets> to send it without a card.

const LP = { cache: new Map(), queue: new Set(), timer: null, off: false };
const LP_KEY = "nexus-previews";
const LP_DAY = 24 * 3600 * 1000;
try {
  for (const [u, v] of JSON.parse(localStorage.getItem(LP_KEY) || "[]")) if (Date.now() - v.at < LP_DAY) LP.cache.set(u, v);
} catch {}
function lpSave() {
  try { localStorage.setItem(LP_KEY, JSON.stringify([...LP.cache].filter(([, v]) => v.keep).slice(-150))); } catch {}
}

// The links that get a card: not in code, not in a spoiler, not in <brackets>, at most 3.
function previewLinks(m) {
  const t = String(m.content || "");
  if (!t || m.poll || msgHasFiles(m)) return [];
  if (typeof GIF_URL !== "undefined" && GIF_URL.test(t.trim())) return [];
  const bare = t.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]+`/g, " ").replace(/\|\|[\s\S]*?\|\|/g, " ");
  const out = [];
  for (const hit of bare.matchAll(/(<)?(https?:\/\/[^\s<>]+)/g)) {
    if (hit[1]) continue;
    let url = hit[2];
    while (/[.,!?)\]:;*_~|]$/.test(url)) url = url.slice(0, -1);
    if (url.length > 2000 || out.includes(url)) continue;
    if (typeof GIF_URL !== "undefined" && GIF_URL.test(url)) continue;
    out.push(url);
    if (out.length === 3) break;
  }
  return out;
}

function fillEmbed(box, d) {
  if (!d) { box.remove(); return; }
  box.replaceChildren();
  if (d.color) box.style.setProperty("--embed", d.color);
  box.append(el("div", "embed-site", d.site || ""));
  if (d.title) {
    const a = el("a", "embed-title", d.title);
    a.href = d.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    box.append(a);
  }
  if (d.description) box.append(el("div", "embed-desc", d.description));
  if (d.image) {
    const img = el("img", d.big ? "embed-big" : "embed-thumb");
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.onerror = () => img.remove();
    if (d.big) img.onclick = () => window.open(d.url, "_blank", "noopener");
    img.src = d.image;
    box.append(img);
  }
}

function lpQueue(url) {
  LP.queue.add(url);
  clearTimeout(LP.timer);
  LP.timer = setTimeout(lpFetch, 60);
}
async function lpFetch() {
  const urls = [...LP.queue].slice(0, 5);
  for (const u of urls) LP.queue.delete(u);
  if (LP.queue.size) LP.timer = setTimeout(lpFetch, 60);
  if (!urls.length || !S.me) return;
  const { data, error } = await sb.functions.invoke("files", { body: { action: "preview", urls } });
  let previews = data?.previews;
  if (error || !Array.isArray(previews)) {
    const why = error ? await fnError(error, data) : data?.error || "";
    // The files function hasn't been updated yet: no cards until it is.
    if (/Unknown action/i.test(why)) { LP.off = true; for (const b of document.querySelectorAll(".embed")) b.remove(); return; }
    previews = urls.map(() => null);
    urls.forEach((u) => LP.cache.set(u, { at: Date.now(), data: null, keep: false }));
  } else {
    urls.forEach((u, i) => LP.cache.set(u, { at: Date.now(), data: previews[i] || null, keep: true }));
    lpSave();
  }
  const list = $("messages");
  const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  urls.forEach((u, i) => {
    for (const box of document.querySelectorAll(".embed")) if (box.dataset.url === u) fillEmbed(box, previews[i] || null);
  });
  if (stick) list.scrollTop = list.scrollHeight;
}

{
  const before = messageNode;
  messageNode = function (m, first, mention) {
    const n = before(m, first, mention);
    if (LP.off || S.editing === m.id) return n;
    const urls = previewLinks(m);
    if (!urls.length) return n;
    let after = n.querySelector(":scope > .msg-body");
    if (!after) return n;
    for (const url of urls) {
      const hit = LP.cache.get(url);
      if (hit && !hit.data && (hit.keep || Date.now() - hit.at < 5 * 60 * 1000)) continue;
      const box = el("div", "embed");
      box.dataset.url = url;
      if (hit?.data) fillEmbed(box, hit.data); else lpQueue(url);
      after.after(box);
      after = box;
    }
    return n;
  };
}
