// Nexus Chat: custom emoji (:name:) and an emoji button in the message box.
// Custom emoji wait until calls-emoji.sql has been run (the emojis table shows up).
// Their pictures live on Backblaze under emoji/ and use the same daily links as profile pictures.

const EMO = {
  on: false,
  byName: new Map(),   // name -> path
  want: new Set(),     // paths waiting for a link
  timer: null,
};
const EMO_NAME = /^[a-z0-9_]{2,32}$/;
const EMO_TOKEN = /:([a-z0-9_]{2,32}):/g;
const EMO_REACT = /^:([a-z0-9_]{2,32}):$/;
// The message box picker: the reaction set first, then more everyday ones.
const EMOJI_MORE = ["😀", "😁", "😅", "🤣", "🙂", "😉", "😍", "😘", "😋", "😜", "🤪", "🤨", "😐", "😑", "🙄", "😏",
  "😴", "🥱", "😬", "🤯", "😳", "🥺", "😤", "😡", "🤬", "😈", "👻", "🤡", "💩", "🤖", "👋", "👌",
  "✌️", "🤞", "🤝", "👏", "🙌", "💪", "🫶", "👉", "👈", "🧠", "💯", "✨", "⭐", "🌈", "☀️", "🌙",
  "❄️", "💧", "🍕", "🍔", "🍟", "🌮", "🍩", "🍪", "☕", "🍺", "🎮", "🎧", "🎵", "📸", "🚀", "🏆"];

function emojiUrl(name) {
  const path = EMO.byName.get(name);
  if (!path) return null;
  const url = typeof avatarUrl === "function" ? avatarUrl(path) : null;
  if (!url) { EMO.want.add(path); emoSchedule(); }
  return url || null;
}

function emoSchedule() {
  if (EMO.timer) return;
  EMO.timer = setTimeout(emoFlush, 80);
}

async function emoFlush() {
  EMO.timer = null;
  const paths = [...EMO.want].filter((p) => !avatarUrl(p) && !AV.broken.has(p));
  EMO.want.clear();
  if (!paths.length || !S.me) return;
  for (let i = 0; i < paths.length; i += 200) {
    const { data, error } = await sb.functions.invoke("files", { body: { action: "avatar-urls", paths: paths.slice(i, i + 200) } });
    if (error || !data?.urls) { for (const p of paths.slice(i, i + 200)) AV.broken.add(p); continue; }
    if (data.day && data.day !== AV.urls.day) AV.urls = { day: data.day, urls: {} };
    Object.assign(AV.urls.urls, data.urls);
    saveUrls();
  }
  emojiChanged();
}

function emojiImg(name, url) {
  return `<img class="cemoji" src="${escapeHtml(url)}" alt=":${name}:" title=":${name}:" draggable="false" decoding="async">`;
}

// Swap :name: for the picture in text, but never inside a tag or a link.
{
  const before = richText;
  richText = function (s) {
    const h = before(s);
    if (!EMO.on || !EMO.byName.size || !h.includes(":") || h.startsWith("<img class=\"gif-embed\"")) return h;
    let inLink = 0;
    return h.split(/(<[^>]+>)/).map((part) => {
      if (part.startsWith("<")) {
        if (/^<(a|code|pre)\b/i.test(part)) inLink++;
        else if (/^<\/(a|code|pre)>/i.test(part)) inLink = Math.max(0, inLink - 1);
        return part;
      }
      if (inLink) return part;
      return part.replace(EMO_TOKEN, (all, name) => {
        const url = emojiUrl(name);
        return url ? emojiImg(name, url) : all;
      });
    }).join("");
  };
}

// Messages that are only custom emoji (up to 10) show them bigger.
// Custom reactions show their picture.
{
  const before = messageNode;
  messageNode = function (m, first, mention) {
    const n = before(m, first, mention);
    if (!EMO.on || !EMO.byName.size) return n;
    const body = n.querySelector(".msg-body");
    const t = String(m.content || "").trim();
    if (body && t && body.querySelector(".cemoji")) {
      const left = t.replace(EMO_TOKEN, (all, name) => (EMO.byName.has(name) ? "" : all)).trim();
      if (!left && (t.match(EMO_TOKEN) || []).length <= 10) body.classList.add("emoji-only");
    }
    for (const span of n.querySelectorAll(".react > span:first-child")) {
      const k = EMO_REACT.exec(span.textContent);
      const url = k && emojiUrl(k[1]);
      if (url) span.innerHTML = emojiImg(k[1], url);
    }
    return n;
  };
}

function emojiChanged() {
  if (!S.me) return;
  if (isChat(S.view)) renderMessages();
  if ($("settings").open) renderEmojiAdmin();
}

async function loadEmoji() {
  EMO.byName.clear();
  if (!S.me) return;
  const { data, error } = await sb.from("emojis").select("name, path").order("name");
  EMO.on = !error;
  if (error) return;
  for (const e of data || []) EMO.byName.set(e.name, e.path);
  if (typeof PERMS !== "undefined" && !PERMS.some(([k]) => k === "emoji")) PERMS.push(["emoji", "Custom emoji"]);
}

// ------------------------------------------------------------------ the pickers
function pickerButton(label, onPick, title) {
  const b = el("button");
  b.type = "button";
  if (label.url) { b.innerHTML = emojiImg(label.name, label.url); b.classList.add("cemoji-btn"); }
  else b.textContent = label;
  if (title) b.title = title;
  b.onclick = (e) => { e.stopPropagation(); onPick(); };
  return b;
}

function customEmojiButtons(onPick) {
  const out = [];
  for (const name of EMO.byName.keys()) {
    const url = emojiUrl(name);
    if (url) out.push(pickerButton({ name, url }, () => onPick(":" + name + ":"), ":" + name + ":"));
  }
  return out;
}

// Reactions: the usual set, then the custom ones.
{
  const before = openEmoji;
  openEmoji = function (anchor, messageId, node) {
    before(anchor, messageId, node);
    if (!EMO.on || !EMO.byName.size) return;
    const pop = $("emoji-pop");
    const extra = customEmojiButtons((code) => { closeEmoji(); toggleReaction(messageId, code); });
    if (!extra.length) return;
    pop.append(el("div", "emoji-sep", "Nexus"), ...extra);
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + "px";
    pop.style.top = (r.top - h - 6 > 8 ? r.top - h - 6 : r.bottom + 6) + "px";
  };
}

function insertAtCursor(text) {
  const ta = $("input");
  const s = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? ta.value.length;
  const pad = s > 0 && !/\s$/.test(ta.value.slice(0, s)) && text.startsWith(":") ? " " : "";
  const add = pad + text;
  if (ta.value.length + add.length > (ta.maxLength > 0 ? ta.maxLength : 4000)) return;
  ta.value = ta.value.slice(0, s) + add + ta.value.slice(e);
  const at = s + add.length;
  ta.focus();
  ta.setSelectionRange(at, at);
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}

function openComposerEmoji() {
  if (!isChat(S.view) || blocked(S.me)) return;
  if (typeof closeGifs === "function") closeGifs();
  const pop = $("emoji-pop");
  pop.replaceChildren();
  pop.classList.add("wide");
  for (const e of [...EMOJI, ...EMOJI_MORE]) pop.append(pickerButton(e, () => insertAtCursor(e)));
  const extra = customEmojiButtons((code) => insertAtCursor(code));
  if (extra.length) pop.append(el("div", "emoji-sep", "Nexus"), ...extra);
  pop.hidden = false;
  pop.dataset.node = "";
  $("emoji-btn").classList.add("on");
  const r = $("emoji-btn").getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + "px";
  pop.style.top = Math.max(8, r.top - h - 8) + "px";
}

{
  const before = closeEmoji;
  closeEmoji = function () {
    before();
    $("emoji-pop").classList.remove("wide");
    $("emoji-btn").classList.remove("on");
  };
}

$("emoji-btn").onclick = (e) => {
  e.stopPropagation();
  if (!$("emoji-pop").hidden && $("emoji-pop").classList.contains("wide")) closeEmoji();
  else openComposerEmoji();
};

// ------------------------------------------------------------------ Settings: managing custom emoji
function renderEmojiAdmin() {
  const box = $("emoji-admin");
  box.hidden = !EMO.on || !can("emoji");
  if (box.hidden) return;
  const list = $("emoji-list");
  list.replaceChildren();
  if (!EMO.byName.size) list.append(el("div", "emoji-empty", "No custom emoji yet."));
  for (const [name] of EMO.byName) {
    const row = el("div", "emoji-row");
    const pic = el("span", "emoji-pic");
    const url = emojiUrl(name);
    if (url) pic.innerHTML = emojiImg(name, url);
    const rm = el("button", "link danger-text", "Remove");
    rm.type = "button";
    rm.onclick = () => removeEmoji(name);
    row.append(pic, el("span", "emoji-name", ":" + name + ":"), rm);
    list.append(row);
  }
  $("emoji-count").textContent = EMO.byName.size ? `${EMO.byName.size} of 200` : "";
}

{
  const before = renderAdminTools;
  renderAdminTools = function () { before(); renderEmojiAdmin(); };
}

// Pictures that aren't GIFs are shrunk to 128 pixels so they stay small.
function shrinkEmoji(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 128 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.naturalWidth * scale));
      c.height = Math.max(1, Math.round(img.naturalHeight * scale));
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      c.toBlob((b) => {
        if (b && b.type === "image/webp") return resolve(b);
        c.toBlob((p) => (p ? resolve(p) : reject(new Error("that picture couldn't be read"))), "image/png");
      }, "image/webp", 0.92);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("that picture couldn't be read")); };
    img.src = url;
  });
}

async function addEmoji(file) {
  const nameBox = $("emoji-new-name");
  let name = nameBox.value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!name) name = (file.name || "").replace(/\.[^.]+$/, "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);
  if (!EMO_NAME.test(name)) return toast("Give the emoji a name: 2 to 32 letters, numbers or underscores.", true);
  if (EMO.byName.has(name)) return toast(`There's already an emoji called :${name}:.`, true);
  const btn = $("emoji-new");
  btn.disabled = true;
  btn.textContent = "Uploading...";
  let path = null;
  try {
    let blob = file;
    if (file.type !== "image/gif") blob = await shrinkEmoji(file);
    if (blob.size > 256 * 1024) throw new Error(file.type === "image/gif" ? "moving emoji can be up to 256 KB" : "that picture is too big");
    const { data, error } = await sb.functions.invoke("files", { body: { action: "emoji-upload", type: blob.type, size: blob.size } });
    if (error) throw new Error(await fnError(error));
    if (!data?.url) throw new Error(data?.error || "no upload link came back");
    path = data.path;
    await putFile(data.url, blob, blob.type, () => {});
    const { error: e2 } = await sb.rpc("add_emoji", { name, path });
    if (e2) throw new Error(errText(e2));
    EMO.byName.set(name, path);
    path = null;
    nameBox.value = "";
    toast(`Added :${name}:.`);
    emojiChanged();
  } catch (e) {
    toast("Couldn't add the emoji: " + (e.message || e), true);
    if (path) sb.functions.invoke("files", { body: { action: "emoji-delete", path } }).catch(() => {});
  } finally {
    btn.disabled = false;
    btn.textContent = "Upload picture";
  }
}

async function removeEmoji(name) {
  if (!confirm(`Remove :${name}:? Messages that used it go back to showing the name.`)) return;
  const { data: path, error } = await sb.rpc("remove_emoji", { name });
  if (error) return toast("Couldn't remove it: " + errText(error), true);
  EMO.byName.delete(name);
  if (path) sb.functions.invoke("files", { body: { action: "emoji-delete", path } }).catch(() => {});
  emojiChanged();
}

$("emoji-new").onclick = () => $("emoji-file").click();
$("emoji-file").onchange = () => {
  const f = $("emoji-file").files[0];
  $("emoji-file").value = "";
  if (f) addEmoji(f);
};

// ------------------------------------------------------------------ live updates and sign out
function emojiRealtime(ch) {
  if (!EMO.on) return;
  let t = null;
  ch.on("postgres_changes", { event: "*", schema: "public", table: "emojis" }, () => {
    clearTimeout(t);
    t = setTimeout(async () => { await loadEmoji(); emojiChanged(); }, 200);
  });
}

{
  const before = stop;
  stop = function () {
    EMO.on = false;
    EMO.byName.clear();
    EMO.want.clear();
    clearTimeout(EMO.timer);
    EMO.timer = null;
    return before();
  };
}

// Load with the rest of the account, and listen once realtime starts.
{
  const before = loadUnread;
  loadUnread = async function () { await before(); await loadEmoji(); };
}
{
  const before = rolesRealtime;
  rolesRealtime = function (ch) { before(ch); emojiRealtime(ch); };
}
