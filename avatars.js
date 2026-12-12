// Nexus Chat profile pictures. The picture is stored on Backblaze under avatars/<user id>/
// through the "files" function; profiles.avatar says which one is current.
// Anyone without a picture (or whose picture can't load) keeps the letter circle.
const AV_SIZE = 256;          // the cropped square is shrunk to this
const AV_MAX = 1024 * 1024;   // what the function accepts after shrinking
const AV_STORE = "nexus-avatar-urls";

const AV = {
  paths: new Map(),     // user id -> avatar path ("" = none) for people not in presence
  asked: new Set(),     // user ids already looked up
  needIds: new Set(),
  needPaths: new Set(),
  broken: new Set(),    // paths whose picture failed to load
  timer: null,
  busy: false,
  urls: loadUrls(),     // { day, urls: { path: url } }
};

function avToday() { return new Date().toISOString().slice(0, 10); }
function loadUrls() {
  try {
    const v = JSON.parse(localStorage.getItem(AV_STORE) || "null");
    if (v && v.day === avToday() && v.urls) return v;
  } catch {}
  return { day: avToday(), urls: {} };
}
function saveUrls() {
  try { localStorage.setItem(AV_STORE, JSON.stringify(AV.urls)); } catch {}
}

// The current picture path for a person, or undefined if we don't know yet.
function avatarOf(uid) {
  if (!uid) return "";
  if (S.me && uid === S.me.id) return S.me.avatar || "";
  const p = S.online.get(uid);
  if (p && typeof p.avatar === "string") return p.avatar;
  return AV.paths.get(uid);
}

function avatarUrl(path) {
  if (AV.urls.day !== avToday()) AV.urls = { day: avToday(), urls: {} };
  return AV.urls.urls[path];
}

function letterOf(a) {
  if (a.dataset.letter === undefined) a.dataset.letter = a.textContent;
  return a.dataset.letter;
}
function showLetter(a) {
  const letter = letterOf(a);
  if (a.querySelector("img")) a.replaceChildren(letter);
  a.classList.remove("has-img");
}

// Called by avatar() for every circle drawn with a user id.
function applyAvatar(a, uid) {
  a.dataset.uid = uid;
  letterOf(a);
  const path = avatarOf(uid);
  if (path === undefined) { if (!AV.asked.has(uid)) { AV.needIds.add(uid); avSchedule(); } return showLetter(a); }
  if (!path || AV.broken.has(path)) return showLetter(a);
  const url = avatarUrl(path);
  if (!url) { AV.needPaths.add(path); avSchedule(); return showLetter(a); }
  const cur = a.querySelector("img");
  if (cur && cur.dataset.path === path) return;
  const img = document.createElement("img");
  img.alt = "";
  img.draggable = false;
  img.decoding = "async";
  img.dataset.path = path;
  img.onerror = () => {
    AV.broken.add(path);
    delete AV.urls.urls[path];
    saveUrls();
    refreshAvatars();
  };
  img.src = url;
  a.replaceChildren(img);
  a.classList.add("has-img");
}

function refreshAvatars() {
  for (const a of document.querySelectorAll(".avatar[data-uid]")) applyAvatar(a, a.dataset.uid);
}

function avSchedule() {
  if (AV.timer) return;
  AV.timer = setTimeout(avFlush, 60);
}

async function avFlush() {
  AV.timer = null;
  if (AV.busy) return avSchedule();
  AV.busy = true;
  try {
    const ids = [...AV.needIds];
    AV.needIds.clear();
    if (ids.length) {
      for (const id of ids) AV.asked.add(id);
      for (let i = 0; i < ids.length; i += 100) {
        const { data, error } = await sb.from("profiles").select("id, avatar").in("id", ids.slice(i, i + 100));
        // Before the profile picture SQL is run there's no avatar column: everyone keeps their letter.
        for (const id of ids.slice(i, i + 100)) if (!AV.paths.has(id)) AV.paths.set(id, "");
        if (!error) for (const r of data || []) AV.paths.set(r.id, r.avatar || "");
      }
      for (const id of ids) { const p = avatarOf(id); if (p && !avatarUrl(p)) AV.needPaths.add(p); }
    }
    const paths = [...AV.needPaths].filter((p) => !avatarUrl(p) && !AV.broken.has(p));
    AV.needPaths.clear();
    for (let i = 0; i < paths.length; i += 200) {
      const { data, error } = await sb.functions.invoke("files", { body: { action: "avatar-urls", paths: paths.slice(i, i + 200) } });
      if (error || !data?.urls) { for (const p of paths.slice(i, i + 200)) AV.broken.add(p); continue; }
      if (data.day && data.day !== AV.urls.day) AV.urls = { day: data.day, urls: {} };
      Object.assign(AV.urls.urls, data.urls);
      saveUrls();
    }
  } catch {}
  AV.busy = false;
  refreshAvatars();
}

// When someone's presence brings a new picture, forget the old lookup.
function noteAvatar(uid, path) {
  if (typeof path !== "string") return;
  AV.paths.set(uid, path);
  AV.asked.add(uid);
}

// ------------------------------------------------------------------ changing your own picture
// Draw the chosen square of the picture and shrink it to AV_SIZE.
function encodeSquare(img, sx, sy, side) {
  return new Promise((resolve, reject) => {
    const out = Math.max(1, Math.min(AV_SIZE, Math.round(side)));
    const c = document.createElement("canvas");
    c.width = c.height = out;
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, sx, sy, side, side, 0, 0, out, out);
    const tryType = (types) => {
      const type = types.shift();
      c.toBlob((b) => {
        if (b && b.type === type && b.size <= AV_MAX) return resolve(b);
        if (types.length) return tryType(types);
        reject(new Error("That picture couldn't be shrunk enough."));
      }, type, 0.9);
    };
    tryType(["image/webp", "image/png", "image/jpeg"]);
  });
}

function openPicture(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      if (!img.naturalWidth || !img.naturalHeight) { URL.revokeObjectURL(url); return reject(new Error("That picture couldn't be read.")); }
      resolve({ img, url });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That file isn't a picture this browser can open.")); };
    img.src = url;
  });
}

// Crop box: cx, cy is the picture point in the middle of the box (in picture pixels),
// zoom 1 means the short side just fills the box.
const CROP = { img: null, url: "", w: 0, h: 0, cx: 0, cy: 0, zoom: 1, pts: new Map(), pinch: null, saving: false };
const CROP_MAX_ZOOM = 6;

function cropBox() { return $("crop-stage").getBoundingClientRect().width || 1; }
function cropScale() { return (cropBox() / Math.min(CROP.w, CROP.h)) * CROP.zoom; }
function cropClamp() {
  CROP.zoom = Math.min(CROP_MAX_ZOOM, Math.max(1, CROP.zoom));
  const half = Math.min(CROP.w, CROP.h) / (2 * CROP.zoom);
  CROP.cx = Math.min(CROP.w - half, Math.max(half, CROP.cx));
  CROP.cy = Math.min(CROP.h - half, Math.max(half, CROP.cy));
}
function cropDraw() {
  if (!CROP.img) return;
  cropClamp();
  const d = cropBox(), k = cropScale();
  const el = $("crop-img");
  el.style.width = CROP.w + "px";
  el.style.height = CROP.h + "px";
  el.style.transform = `translate(${d / 2 - CROP.cx * k}px, ${d / 2 - CROP.cy * k}px) scale(${k})`;
  $("crop-zoom").value = String(CROP.zoom);
}
// Zoom to a new level while keeping the picture point under (px, py) in place.
function cropZoomAt(zoom, px, py) {
  const d = cropBox(), k = cropScale();
  const sx = CROP.cx + (px - d / 2) / k, sy = CROP.cy + (py - d / 2) / k;
  CROP.zoom = Math.min(CROP_MAX_ZOOM, Math.max(1, zoom));
  const k2 = cropScale();
  CROP.cx = sx - (px - d / 2) / k2;
  CROP.cy = sy - (py - d / 2) / k2;
  cropDraw();
}
function cropLocal(e) {
  const r = $("crop-stage").getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}
function cropPinchState() {
  const [a, b] = [...CROP.pts.values()];
  return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
}

async function startCrop(file) {
  if (!file) return;
  if (!/^image\//.test(file.type)) return toast("Pick a picture for your profile.", true);
  let pic;
  try { pic = await openPicture(file); }
  catch (e) { return toast("Couldn't change your picture: " + (e?.message || e), true); }
  closeCrop();
  Object.assign(CROP, { img: pic.img, url: pic.url, w: pic.img.naturalWidth, h: pic.img.naturalHeight, zoom: 1, saving: false });
  CROP.cx = CROP.w / 2;
  CROP.cy = CROP.h / 2;
  CROP.pts.clear();
  CROP.pinch = null;
  $("crop-img").src = pic.url;
  $("crop-save").disabled = false;
  $("crop-save").textContent = "Save";
  $("crop-dialog").showModal();
  cropDraw();
  requestAnimationFrame(cropDraw);
}

function closeCrop() {
  if (CROP.url) URL.revokeObjectURL(CROP.url);
  CROP.img = null;
  CROP.url = "";
  CROP.pts.clear();
  CROP.pinch = null;
  $("crop-stage").classList.remove("grabbing");
  $("crop-img").removeAttribute("src");
}

async function saveCrop() {
  if (!CROP.img || CROP.saving) return;
  cropClamp();
  const side = Math.min(CROP.w, CROP.h) / CROP.zoom;
  const sx = Math.min(CROP.w - side, Math.max(0, CROP.cx - side / 2));
  const sy = Math.min(CROP.h - side, Math.max(0, CROP.cy - side / 2));
  CROP.saving = true;
  const btn = $("crop-save");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const blob = await encodeSquare(CROP.img, sx, sy, side);
    await uploadAvatar(blob);
    $("crop-dialog").close();
  } catch (e) {
    toast("Couldn't change your picture: " + (e?.message || e), true);
    btn.disabled = false;
    btn.textContent = "Save";
  }
  CROP.saving = false;
}

{
  const stage = $("crop-stage");
  stage.addEventListener("pointerdown", (e) => {
    if (!CROP.img) return;
    e.preventDefault();
    try { stage.setPointerCapture(e.pointerId); } catch {}
    CROP.pts.set(e.pointerId, cropLocal(e));
    CROP.pinch = CROP.pts.size === 2 ? cropPinchState() : null;
    stage.classList.add("grabbing");
  });
  stage.addEventListener("pointermove", (e) => {
    const prev = CROP.pts.get(e.pointerId);
    if (!prev || !CROP.img) return;
    const now = cropLocal(e);
    CROP.pts.set(e.pointerId, now);
    if (CROP.pts.size === 1) {
      const k = cropScale();
      CROP.cx -= (now.x - prev.x) / k;
      CROP.cy -= (now.y - prev.y) / k;
      cropDraw();
    } else if (CROP.pts.size === 2 && CROP.pinch) {
      const p = cropPinchState(), k = cropScale();
      // move with the fingers, then zoom around where they are
      CROP.cx -= (p.mx - CROP.pinch.mx) / k;
      CROP.cy -= (p.my - CROP.pinch.my) / k;
      cropZoomAt(CROP.zoom * (p.dist / CROP.pinch.dist), p.mx, p.my);
      CROP.pinch = p;
    }
  });
  const lift = (e) => {
    if (!CROP.pts.delete(e.pointerId)) return;
    CROP.pinch = CROP.pts.size === 2 ? cropPinchState() : null;
    if (!CROP.pts.size) stage.classList.remove("grabbing");
  };
  stage.addEventListener("pointerup", lift);
  stage.addEventListener("pointercancel", lift);
  stage.addEventListener("wheel", (e) => {
    if (!CROP.img) return;
    e.preventDefault();
    const p = cropLocal(e);
    cropZoomAt(CROP.zoom * Math.exp(-e.deltaY * 0.0015), p.x, p.y);
  }, { passive: false });
  stage.addEventListener("keydown", (e) => {
    if (!CROP.img) return;
    const step = 20 / cropScale(), d = cropBox();
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (moves[e.key]) { CROP.cx += moves[e.key][0]; CROP.cy += moves[e.key][1]; cropDraw(); }
    else if (e.key === "+" || e.key === "=") cropZoomAt(CROP.zoom * 1.15, d / 2, d / 2);
    else if (e.key === "-") cropZoomAt(CROP.zoom / 1.15, d / 2, d / 2);
    else return;
    e.preventDefault();
  });
  $("crop-zoom").addEventListener("input", (e) => { const d = cropBox(); cropZoomAt(Number(e.target.value), d / 2, d / 2); });
  $("crop-save").onclick = saveCrop;
  $("crop-dialog").addEventListener("close", closeCrop);
  $("crop-dialog").addEventListener("cancel", (e) => { if (CROP.saving) e.preventDefault(); });
  window.addEventListener("resize", () => { if (CROP.img) cropDraw(); });
}

async function setMyAvatar(path) {
  const { data: old, error } = await sb.rpc("set_avatar", { path });
  if (error) throw new Error(errText(error));
  S.me.avatar = path;
  if (old && old !== path) sb.functions.invoke("files", { body: { action: "avatar-delete", path: old } }).catch(() => {});
  renderMe();
  renderAvatarField();
  if (S.rt) S.rt.track(presencePayload());
  refreshAvatars();
}

// blob is the already cropped and shrunk picture.
async function uploadAvatar(blob) {
  const btn = $("avatar-pick-btn");
  btn.disabled = true;
  btn.textContent = "Uploading...";
  try {
    const { data, error } = await sb.functions.invoke("files", { body: { action: "avatar-upload", type: blob.type, size: blob.size } });
    if (error) throw new Error(await fnError(error));
    if (!data?.url) throw new Error(data?.error || "No upload link came back.");
    await putFile(data.url, blob, blob.type, () => {});
    await setMyAvatar(data.path);
    toast("Profile picture updated.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Upload picture";
  }
}

function renderAvatarField() {
  const box = $("avatar-preview");
  if (!box || !S.me) return;
  box.replaceChildren(avatar(S.me.username, S.me.color, "xl", null, S.me.id).firstChild);
  $("avatar-remove").hidden = !S.me.avatar;
}

$("avatar-pick-btn").onclick = () => $("avatar-pick").click();
$("avatar-pick").onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  // Nexus+ people can use a moving GIF as it is (no cropping, so the movement stays).
  if (f.type === "image/gif" && S.me?.plus) {
    if (f.size > 3 * 1024 * 1024) return toast("Moving profile pictures can be up to 3 MB.", true);
    return uploadAvatar(f).catch((err) => toast(errText(err), true));
  }
  startCrop(f);
};
$("avatar-remove").onclick = async () => {
  try { await setMyAvatar(""); toast("Profile picture removed."); }
  catch (e) { toast("Couldn't remove it: " + (e?.message || e), true); }
};
