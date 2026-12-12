// ------------------------------------------------------------------ file sharing
// Files live on Backblaze. The "files" function hands out short-lived links,
// only to people who can read the chat the file was posted in.
const FILE_MAX = 100 * 1024 * 1024;
const FILE_BIG = 10 * 1024 * 1024;
const F = { pending: [], urls: new Map(), wait: [], timer: null, busy: false, multi: false };

function pendingFiles() { return F.pending; }

function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return Math.round(n / 1024) + " KB";
  return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + " MB";
}
function expiresText(iso) {
  const left = Date.parse(iso) - Date.now();
  const days = Math.round(left / 86400000), hours = Math.round(left / 3600000);
  if (days >= 2) return `deletes in ${days} days`;
  if (hours >= 2) return `deletes in ${hours} hours`;
  return "deletes within the hour";
}
const fileKind = (type) => /^image\//.test(type) ? "image" : /^video\//.test(type) ? "video" : /^audio\//.test(type) ? "audio" : "file";
const isGone = (a) => a.gone || !a.path || Date.parse(a.expires_at) <= Date.now();
const MEDIA = (a) => !isGone(a) && (fileKind(a.type) === "image" || fileKind(a.type) === "video");

// A message's files: new messages keep a list, older ones a single file.
function filesOf(m) {
  if (Array.isArray(m.attachments) && m.attachments.length) return m.attachments;
  return m.attachment ? [m.attachment] : [];
}
function hasFiles(m) { return filesOf(m).length > 0; }
function filesLabel(m) {
  const n = filesOf(m).length;
  return n > 1 ? `Sent ${n} files` : n ? "Sent a file" : "";
}

async function fnError(error, data) {
  if (data && data.error) return data.error;
  try { const j = await error.context.json(); if (j.error) return j.error; } catch {}
  return errText(error);
}

// ---------------------------------------------------------------- picking files
function addFiles(list) {
  if (!isChat(S.view) || blocked(S.me) || F.busy) return;
  for (const file of list) {
    if (!file.size) { toast(`${file.name} is empty.`, true); continue; }
    const most = S.me?.plus ? 250 : 100;
    if (file.size > most * 1024 * 1024) { toast(`${file.name} is over ${most} MB, the most one file can be.`, true); continue; }
    if (F.pending.length >= 10) { toast("You can send up to 10 files at once.", true); break; }
    const p = { file, progress: null, thumb: null };
    if (fileKind(file.type) === "image") p.thumb = URL.createObjectURL(file);
    F.pending.push(p);
  }
  renderPending();
  autoGrow();
  input.focus();
}
function removePending(p) {
  if (p.thumb) URL.revokeObjectURL(p.thumb);
  F.pending.splice(F.pending.indexOf(p), 1);
}
function clearPending() {
  if (F.busy) return;
  for (const p of [...F.pending]) removePending(p);
  renderPending();
  autoGrow();
}

function renderPending() {
  const box = $("pending-files");
  box.hidden = !F.pending.length;
  box.replaceChildren(...F.pending.map((p) => {
    const row = el("div", "pf");
    if (p.thumb) { const img = el("img", "pf-thumb"); img.src = p.thumb; img.alt = ""; row.append(img); }
    else row.append(el("div", "pf-thumb pf-icon", (p.file.name.match(/\.([a-z0-9]{1,4})$/i)?.[1] || "file").toUpperCase()));
    const info = el("div", "pf-info");
    info.append(el("span", "pf-name", p.file.name),
      el("span", "pf-meta", `${fmtSize(p.file.size)}, deletes after ${p.file.size > FILE_BIG ? "2" : "7"} days`));
    if (p.progress !== null) {
      const bar = el("div", "pf-bar"), fill = el("span");
      fill.style.width = Math.round(p.progress * 100) + "%";
      bar.append(fill);
      info.append(bar);
    }
    row.append(info);
    if (!F.busy) {
      const x = el("button", "pf-remove", "Remove");
      x.type = "button";
      x.onclick = () => { removePending(p); renderPending(); autoGrow(); };
      row.append(x);
    }
    return row;
  }));
}

// Width and height of pictures and videos, so the chat keeps their space while they load.
function fileSize2d(file) {
  const kind = fileKind(file.type);
  if (kind !== "image" && kind !== "video") return Promise.resolve({});
  return new Promise((done) => {
    const url = URL.createObjectURL(file);
    const finish = (w, h) => { URL.revokeObjectURL(url); done(w && h ? { w, h } : {}); };
    setTimeout(() => finish(), 3000);
    if (kind === "image") {
      const img = new Image();
      img.onload = () => finish(img.naturalWidth, img.naturalHeight);
      img.onerror = () => finish();
      img.src = url;
    } else {
      const v = document.createElement("video");
      v.preload = "metadata";
      v.onloadedmetadata = () => finish(v.videoWidth, v.videoHeight);
      v.onerror = () => finish();
      v.src = url;
    }
  });
}

function putFile(url, file, type, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", url);
    x.setRequestHeader("Content-Type", type);
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => (x.status >= 200 && x.status < 300 ? resolve() : reject(new Error(`the upload failed (${x.status})`)));
    x.onerror = () => reject(new Error("the upload didn't go through"));
    x.send(file);
  });
}

// Has files-multi.sql been run? Before it, several files go out as one message each.
async function multiReady() {
  if (F.multi) return true;
  const { error } = await sb.from("messages").select("attachments").limit(1);
  F.multi = !error;
  return F.multi;
}

// Upload one waiting file to Backblaze. Once uploaded it isn't uploaded again on a retry.
async function uploadOne(channel, p) {
  if (p.done) return p.done;
  p.progress = 0;
  renderPending();
  const type = p.file.type || "application/octet-stream";
  const [dims, res] = await Promise.all([
    fileSize2d(p.file),
    sb.functions.invoke("files", { body: { action: "upload", channel, name: p.file.name, type, size: p.file.size } }),
  ]);
  if (res.error || !res.data || res.data.error) throw new Error(await fnError(res.error, res.data));
  try {
    await putFile(res.data.url, p.file, res.data.type, (x) => { p.progress = x; renderPending(); });
  } catch (e) {
    throw new Error(res.data.note ? `${e.message}. ${res.data.note}` : e.message);
  }
  p.progress = 1;
  p.done = { path: res.data.path, name: p.file.name, type: res.data.type, size: p.file.size, ...dims };
  renderPending();
  return p.done;
}

// Upload several at a time. Stops starting new ones after the first problem.
async function uploadAll(channel, list) {
  let next = 0, failed = null;
  const worker = async () => {
    while (!failed && next < list.length) {
      const p = list[next++];
      try { await uploadOne(channel, p); }
      catch (e) { if (!failed) failed = { p, e }; p.progress = null; }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (failed) throw failed;
  return list.map((p) => p.done);
}

// Send the waiting files. With files-multi.sql run, they all go in one message with the text.
// Before it, each file is its own message and the text and reply go with the first.
async function sendWithFiles(channel, content, reply_to) {
  F.busy = true;
  $("attach").disabled = true;
  const list = [...F.pending];
  let text = content, reply = reply_to;
  const post = async (row, done) => {
    const { data, error } = await sb.from("messages").insert({ channel, content: text, reply_to: reply, ...row }).select().single();
    if (error) throw { e: error };
    text = ""; reply = null;
    for (const p of done) removePending(p);
    onMessageChange({ eventType: "INSERT", new: data });
    renderPending();
  };
  try {
    if (list.length > 1 && await multiReady()) {
      const attachments = await uploadAll(channel, list);
      await post({ attachments }, list);
    } else {
      for (const p of list) {
        try { await uploadOne(channel, p); } catch (e) { throw { p, e }; }
        await post({ attachment: p.done }, [p]);
      }
    }
  } catch (x) {
    const why = errText(x?.e ?? x);
    toast(x?.p ? `Couldn't send ${x.p.file.name}: ${why}` : `Couldn't send: ${why}`, true);
    for (const p of F.pending) if (!p.done) p.progress = null;
    if (text && !input.value) input.value = text;
  }
  F.busy = false;
  $("attach").disabled = false;
  renderPending();
  autoGrow();
}

// ---------------------------------------------------------------- links
const URL_LIFE = 50 * 60 * 1000;
function fileUrl(path, download = false) {
  const key = (download ? "d:" : "v:") + path;
  const hit = F.urls.get(key);
  if (hit && hit.exp > Date.now()) return Promise.resolve(hit.url);
  if (download) return fetchUrls([path], true).then(() => F.urls.get(key)?.url || null);
  return new Promise((done) => {
    F.wait.push([path, done]);
    if (!F.timer) F.timer = setTimeout(flushUrls, 30);
  });
}
function cachedUrl(path) {
  const hit = F.urls.get("v:" + path);
  return hit && hit.exp > Date.now() ? hit.url : null;
}
async function fetchUrls(paths, download) {
  for (let i = 0; i < paths.length; i += 100) {
    const { data, error } = await sb.functions.invoke("files", { body: { action: "read", paths: paths.slice(i, i + 100), download } });
    if (error || !data || data.error) continue;
    for (const [p, url] of Object.entries(data.urls || {})) F.urls.set((download ? "d:" : "v:") + p, { url, exp: Date.now() + URL_LIFE });
  }
}
async function flushUrls() {
  F.timer = null;
  const batch = F.wait.splice(0);
  await fetchUrls([...new Set(batch.map((b) => b[0]))], false);
  for (const [p, done] of batch) done(cachedUrl(p));
}
async function downloadFile(a) {
  const url = await fileUrl(a.path, true);
  if (!url) return toast("Couldn't get that file.", true);
  const link = document.createElement("a");
  link.href = url;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
}

// ---------------------------------------------------------------- showing files
function downloadButton(a, cls, label) {
  const b = el("button", cls, label);
  b.type = "button";
  b.onclick = (e) => { e.stopPropagation(); downloadFile(a); };
  return b;
}
function fillUrl(a, node, attr, onFail) {
  const now = cachedUrl(a.path);
  if (now) { node[attr] = now; return; }
  fileUrl(a.path).then((url) => { if (url) node[attr] = url; else onFail(); });
}

// One file on its own, as before.
function fileNode(a) {
  const box = el("div", "att");
  if (isGone(a)) {
    box.classList.add("att-gone");
    box.append(el("span", "att-name", a.name), el("span", "att-note", "This file expired and was deleted."));
    return box;
  }
  const kind = fileKind(a.type);
  const note = el("div", "att-note");
  note.append(el("span", null, `${a.name}, ${fmtSize(a.size)}, ${expiresText(a.expires_at)}`), downloadButton(a, "link", "Download"));
  const failed = () => box.replaceChildren(el("span", "att-note", "Couldn't load this file."));
  const shape = (node) => {
    if (a.w && a.h) { node.style.aspectRatio = `${a.w} / ${a.h}`; node.style.width = Math.min(a.w, 420) + "px"; }
  };

  if (kind === "image") {
    const img = el("img", "att-media");
    img.alt = a.name;
    img.loading = "lazy";
    shape(img);
    fillUrl(a, img, "src", failed);
    img.onclick = (e) => { e.stopPropagation(); openLightbox([a], 0); };
    box.append(img, note);
  } else if (kind === "video") {
    const v = el("video", "att-media");
    v.controls = true;
    v.preload = "metadata";
    v.playsInline = true;
    shape(v);
    fillUrl(a, v, "src", failed);
    box.append(v, note);
  } else if (kind === "audio") {
    const card = el("div", "att-card");
    const au = el("audio");
    au.controls = true;
    au.preload = "metadata";
    fillUrl(a, au, "src", failed);
    card.append(el("span", "att-name", a.name), au);
    box.append(card, note);
  } else {
    const card = el("div", "att-card att-file");
    const ext = (a.name.match(/\.([a-z0-9]{1,4})$/i)?.[1] || "file").toUpperCase();
    const info = el("div", "att-info");
    info.append(el("span", "att-name", a.name), el("span", "att-meta", `${fmtSize(a.size)}, ${expiresText(a.expires_at)}`));
    card.append(el("div", "att-icon", ext), info, downloadButton(a, "att-get", "Download"));
    box.append(card);
  }
  return box;
}

// How many pictures go in each row of the grid, top to bottom.
const GRID_ROWS = { 2: [2], 3: [1, 2], 4: [2, 2], 5: [2, 3], 6: [3, 3], 7: [1, 3, 3], 8: [2, 3, 3], 9: [3, 3, 3], 10: [1, 3, 3, 3] };
const DL_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M11 4h2v8.2l3.6-3.6L18 10l-6 6-6-6 1.4-1.4 3.6 3.6zM5 18h14v2H5z"/></svg>';

function mediaGrid(media) {
  const grid = el("div", "att-grid");
  const images = media.filter((a) => fileKind(a.type) === "image");
  let i = 0;
  for (const n of GRID_ROWS[media.length] || [media.length]) {
    const row = el("div", "att-row");
    row.style.gridTemplateColumns = `repeat(${n}, 1fr)`;
    if (n === 1) row.classList.add("att-row-wide");
    for (const a of media.slice(i, i + n)) {
      const cell = el("div", "att-cell");
      const failed = () => cell.replaceChildren(el("span", "att-cell-note", "Couldn't load this file."));
      if (fileKind(a.type) === "image") {
        const img = el("img");
        img.alt = a.name;
        img.loading = "lazy";
        fillUrl(a, img, "src", failed);
        img.onclick = (e) => { e.stopPropagation(); openLightbox(images, images.indexOf(a)); };
        cell.append(img);
      } else {
        const v = el("video");
        v.controls = true;
        v.preload = "metadata";
        v.playsInline = true;
        fillUrl(a, v, "src", failed);
        cell.append(v);
      }
      const dl = downloadButton(a, "att-cell-dl", "");
      dl.innerHTML = DL_ICON;
      dl.title = "Download " + a.name;
      dl.setAttribute("aria-label", dl.title);
      cell.append(dl);
      row.append(cell);
    }
    i += n;
    grid.append(row);
  }
  return grid;
}

// All of a message's files: pictures and videos in a grid, anything else below as cards.
function filesNode(m) {
  const list = filesOf(m);
  if (list.length === 1) return fileNode(list[0]);
  const box = el("div", "att att-many");
  const media = list.filter(MEDIA);
  if (media.length > 1) {
    box.append(mediaGrid(media));
    const soon = media.reduce((x, a) => (Date.parse(a.expires_at) < Date.parse(x.expires_at) ? a : x));
    const total = media.reduce((t, a) => t + (a.size || 0), 0);
    box.append(el("div", "att-note", `${media.length} files, ${fmtSize(total)}, ${expiresText(soon.expires_at)}`));
  }
  for (const a of list) if (media.length < 2 || !media.includes(a)) box.append(fileNode(a));
  return box;
}

// Full size view. With several pictures, arrows (or a swipe) go between them.
const LB = { list: [], i: 0, x: null };
function showLightbox() {
  const a = LB.list[LB.i];
  const img = $("lightbox-img");
  img.removeAttribute("src");
  img.alt = a.name;
  fillUrl(a, img, "src", () => toast("Couldn't load that picture.", true));
  const many = LB.list.length > 1;
  $("lb-prev").hidden = $("lb-next").hidden = $("lb-count").hidden = !many;
  $("lb-count").textContent = `${LB.i + 1} of ${LB.list.length}`;
}
function openLightbox(list, i) {
  LB.list = list;
  LB.i = Math.max(0, i);
  showLightbox();
  $("lightbox").hidden = false;
}
function stepLightbox(d) {
  if (LB.list.length < 2) return;
  LB.i = (LB.i + d + LB.list.length) % LB.list.length;
  showLightbox();
}
function closeLightbox() {
  $("lightbox").hidden = true;
  $("lightbox-img").removeAttribute("src");
  LB.list = [];
}
$("lightbox").onclick = closeLightbox;
$("lb-prev").onclick = (e) => { e.stopPropagation(); stepLightbox(-1); };
$("lb-next").onclick = (e) => { e.stopPropagation(); stepLightbox(1); };
$("lightbox").addEventListener("touchstart", (e) => { LB.x = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
$("lightbox").addEventListener("touchend", (e) => {
  if (LB.x === null) return;
  const dx = e.changedTouches[0].clientX - LB.x;
  LB.x = null;
  if (Math.abs(dx) > 50) { e.preventDefault(); stepLightbox(dx < 0 ? 1 : -1); }
});
document.addEventListener("keydown", (e) => {
  if ($("lightbox").hidden) return;
  if (e.key === "Escape") closeLightbox();
  else if (e.key === "ArrowLeft") stepLightbox(-1);
  else if (e.key === "ArrowRight") stepLightbox(1);
});

// Delete the stored files along with their message.
async function deleteAttachment(m) {
  for (const a of filesOf(m)) {
    if (isGone(a)) continue;
    await sb.functions.invoke("files", { body: { action: "delete", path: a.path } }).catch(() => {});
  }
}

// ---------------------------------------------------------------- ways in
$("attach").onclick = () => $("file-pick").click();
$("file-pick").onchange = (e) => { addFiles([...e.target.files]); e.target.value = ""; };
input.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
});
{
  const view = $("chat-view"), zone = $("drop-zone");
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  view.addEventListener("dragenter", (e) => { if (!hasFiles(e) || !isChat(S.view)) return; depth++; zone.hidden = false; });
  view.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; zone.hidden = true; } });
  view.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
  view.addEventListener("drop", (e) => {
    depth = 0;
    zone.hidden = true;
    if (!hasFiles(e)) return;
    e.preventDefault();
    addFiles([...e.dataTransfer.files]);
  });
}
