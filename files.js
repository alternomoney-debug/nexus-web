// ------------------------------------------------------------------ file sharing
// Files live on Backblaze. The "files" function hands out short-lived links,
// only to people who can read the chat the file was posted in.
const FILE_MAX = 100 * 1024 * 1024;
const FILE_BIG = 10 * 1024 * 1024;
const F = { pending: [], urls: new Map(), wait: [], timer: null, busy: false };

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
    if (file.size > FILE_MAX) { toast(`${file.name} is over 100 MB, the most one file can be.`, true); continue; }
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

// Upload each file, then post it. The typed text and reply go with the first file.
async function sendWithFiles(channel, content, reply_to) {
  F.busy = true;
  $("attach").disabled = true;
  let text = content, reply = reply_to;
  for (const p of [...F.pending]) {
    try {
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
      const attachment = { path: res.data.path, name: p.file.name, type: res.data.type, size: p.file.size, ...dims };
      const { data, error } = await sb.from("messages").insert({ channel, content: text, reply_to: reply, attachment }).select().single();
      if (error) throw error;
      text = ""; reply = null;
      removePending(p);
      onMessageChange({ eventType: "INSERT", new: data });
    } catch (e) {
      p.progress = null;
      toast(`Couldn't send ${p.file.name}: ${errText(e)}`, true);
      if (text && !input.value) input.value = text;
      break;
    }
    renderPending();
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
function attachmentNode(m) {
  const a = m.attachment;
  const box = el("div", "att");
  if (isGone(a)) {
    box.classList.add("att-gone");
    box.append(el("span", "att-name", a.name), el("span", "att-note", "This file expired and was deleted."));
    return box;
  }
  const kind = fileKind(a.type);
  const note = el("div", "att-note");
  note.append(el("span", null, `${a.name}, ${fmtSize(a.size)}, ${expiresText(a.expires_at)}`));
  const dl = el("button", "link", "Download");
  dl.type = "button";
  dl.onclick = (e) => { e.stopPropagation(); downloadFile(a); };
  note.append(dl);

  const fill = (node, attr) => {
    const now = cachedUrl(a.path);
    if (now) { node[attr] = now; return; }
    fileUrl(a.path).then((url) => {
      if (url) node[attr] = url;
      else box.replaceChildren(el("span", "att-note", "Couldn't load this file."));
    });
  };
  const shape = (node) => {
    if (a.w && a.h) { node.style.aspectRatio = `${a.w} / ${a.h}`; node.style.width = Math.min(a.w, 420) + "px"; }
  };

  if (kind === "image") {
    const img = el("img", "att-media");
    img.alt = a.name;
    img.loading = "lazy";
    shape(img);
    fill(img, "src");
    img.onclick = (e) => { e.stopPropagation(); if (img.src) openLightbox(img.src, a.name); };
    box.append(img, note);
  } else if (kind === "video") {
    const v = el("video", "att-media");
    v.controls = true;
    v.preload = "metadata";
    v.playsInline = true;
    shape(v);
    fill(v, "src");
    box.append(v, note);
  } else if (kind === "audio") {
    const card = el("div", "att-card");
    const au = el("audio");
    au.controls = true;
    au.preload = "metadata";
    fill(au, "src");
    card.append(el("span", "att-name", a.name), au);
    box.append(card, note);
  } else {
    const card = el("div", "att-card att-file");
    const ext = (a.name.match(/\.([a-z0-9]{1,4})$/i)?.[1] || "file").toUpperCase();
    const info = el("div", "att-info");
    info.append(el("span", "att-name", a.name), el("span", "att-meta", `${fmtSize(a.size)}, ${expiresText(a.expires_at)}`));
    const get = el("button", "att-get", "Download");
    get.type = "button";
    get.onclick = (e) => { e.stopPropagation(); downloadFile(a); };
    card.append(el("div", "att-icon", ext), info, get);
    box.append(card);
  }
  return box;
}

function openLightbox(src, name) {
  $("lightbox-img").src = src;
  $("lightbox-img").alt = name;
  $("lightbox").hidden = false;
}
$("lightbox").onclick = () => { $("lightbox").hidden = true; $("lightbox-img").removeAttribute("src"); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("lightbox").hidden) $("lightbox").onclick(); });

// Delete the stored file along with its message.
async function deleteAttachment(m) {
  const a = m.attachment;
  if (!a || isGone(a)) return;
  await sb.functions.invoke("files", { body: { action: "delete", path: a.path } }).catch(() => {});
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
