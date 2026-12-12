// Nexus Chat profile pictures. The picture is stored on Backblaze under avatars/<user id>/
// through the "files" function; profiles.avatar says which one is current.
// Anyone without a picture (or whose picture can't load) keeps the letter circle.
const AV_SIZE = 256;          // pictures are cropped square and shrunk to this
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
function squarePicture(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      if (!side) return reject(new Error("That picture couldn't be read."));
      const out = Math.min(AV_SIZE, side);
      const c = document.createElement("canvas");
      c.width = c.height = out;
      const g = c.getContext("2d");
      g.imageSmoothingQuality = "high";
      g.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, out, out);
      const tryType = (types) => {
        const type = types.shift();
        c.toBlob((b) => {
          if (b && b.type === type && b.size <= AV_MAX) return resolve(b);
          if (types.length) return tryType(types);
          reject(new Error("That picture couldn't be shrunk enough."));
        }, type, 0.9);
      };
      tryType(["image/webp", "image/png", "image/jpeg"]);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That file isn't a picture this browser can open.")); };
    img.src = url;
  });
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

async function uploadAvatar(file) {
  if (!file) return;
  if (!/^image\//.test(file.type)) return toast("Pick a picture for your profile.", true);
  const btn = $("avatar-pick-btn");
  btn.disabled = true;
  btn.textContent = "Uploading...";
  try {
    const blob = await squarePicture(file);
    const { data, error } = await sb.functions.invoke("files", { body: { action: "avatar-upload", type: blob.type, size: blob.size } });
    if (error) throw new Error(await fnError(error));
    if (!data?.url) throw new Error(data?.error || "No upload link came back.");
    await putFile(data.url, blob, blob.type, () => {});
    await setMyAvatar(data.path);
    toast("Profile picture updated.");
  } catch (e) {
    toast("Couldn't change your picture: " + (e?.message || e), true);
  }
  btn.disabled = false;
  btn.textContent = "Upload picture";
}

function renderAvatarField() {
  const box = $("avatar-preview");
  if (!box || !S.me) return;
  box.replaceChildren(avatar(S.me.username, S.me.color, "xl", null, S.me.id).firstChild);
  $("avatar-remove").hidden = !S.me.avatar;
}

$("avatar-pick-btn").onclick = () => $("avatar-pick").click();
$("avatar-pick").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; uploadAvatar(f); };
$("avatar-remove").onclick = async () => {
  try { await setMyAvatar(""); toast("Profile picture removed."); }
  catch (e) { toast("Couldn't remove it: " + (e?.message || e), true); }
};
