// Nexus Chat: GIF search. Searches go through the "files" function, which holds the KLIPY key.
// A GIF is sent as a message whose whole text is the GIF's link, and shows as a picture.

const GIF_URL = /^https:\/\/([a-z0-9-]+\.)*klipy\.com\/[^\s"'<>]+\.(gif|webp)(\?[^\s"'<>]*)?$/i;
const GIFS = { q: "", page: 1, more: false, busy: false, timer: null, seq: 0, items: [] };

{
  const before = richText;
  richText = function (s) {
    const t = String(s || "").trim();
    if (GIF_URL.test(t)) {
      return `<img class="gif-embed" src="${escapeHtml(t)}" alt="GIF" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
    }
    return before(s);
  };
}

function gifOpen() { return !$("gif-pop").hidden; }

function openGifs() {
  if (!isChat(S.view) || blocked(S.me)) return;
  if (typeof closeEmoji === "function") closeEmoji();
  const pop = $("gif-pop");
  pop.hidden = false;
  $("gif-btn").classList.add("on");
  $("gif-q").value = GIFS.q;
  if (!GIFS.items.length) gifSearch(true);
  setTimeout(() => $("gif-q").focus());
}

function closeGifs() {
  $("gif-pop").hidden = true;
  $("gif-btn").classList.remove("on");
}

async function gifSearch(fresh) {
  const seq = ++GIFS.seq;
  if (fresh) { GIFS.page = 1; GIFS.items = []; }
  GIFS.busy = true;
  renderGifs(fresh ? "Loading" : "");
  const { data, error } = await sb.functions.invoke("files", { body: { action: "gifs", q: GIFS.q, page: GIFS.page } });
  if (seq !== GIFS.seq) return;
  GIFS.busy = false;
  if (error || !data?.gifs) {
    const msg = error ? await fnError(error) : (data?.error || "GIF search didn't answer.");
    return renderGifs(msg, true);
  }
  GIFS.items.push(...data.gifs.filter((g) => GIF_URL.test(g.url) && GIF_URL.test(g.preview)));
  GIFS.more = !!data.more && GIFS.page < 20;
  renderGifs(GIFS.items.length ? "" : (GIFS.q ? "No GIFs for that." : "Nothing here right now."));
}

function renderGifs(note, bad = false) {
  $("gif-title").textContent = GIFS.q ? "Results" : "Trending";
  const grid = $("gif-grid");
  grid.replaceChildren();
  for (const g of GIFS.items) {
    const b = el("button", "gif-item");
    b.type = "button";
    b.title = g.title || "GIF";
    if (g.w && g.h) b.style.aspectRatio = g.w + " / " + g.h;
    const img = document.createElement("img");
    img.src = g.preview;
    img.alt = g.title || "GIF";
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    b.append(img);
    b.onclick = () => sendGif(g);
    grid.append(b);
  }
  const foot = $("gif-foot");
  foot.replaceChildren();
  if (note) foot.append(el("div", "gif-note" + (bad ? " bad" : ""), note));
  else if (GIFS.more) {
    const more = el("button", "btn small", GIFS.busy ? "Loading" : "More GIFs");
    more.type = "button";
    more.disabled = GIFS.busy;
    more.onclick = () => { GIFS.page++; gifSearch(false); };
    foot.append(more);
  }
}

async function sendGif(g) {
  if (!isChat(S.view) || blocked(S.me) || !GIF_URL.test(g.url)) return;
  const channel = S.view;
  const reply_to = S.replyTo?.id ?? null;
  closeGifs();
  clearReply();
  const { data, error } = await sb.from("messages").insert({ channel, content: g.url, reply_to }).select().single();
  if (error) return toast("Couldn't send the GIF: " + errText(error), true);
  onMessageChange({ eventType: "INSERT", new: data });
}

$("gif-btn").onclick = (e) => { e.stopPropagation(); gifOpen() ? closeGifs() : openGifs(); };
$("gif-q").oninput = () => {
  clearTimeout(GIFS.timer);
  GIFS.timer = setTimeout(() => {
    const q = $("gif-q").value.trim();
    if (q === GIFS.q) return;
    GIFS.q = q;
    gifSearch(true);
  }, 350);
};
$("gif-q").onkeydown = (e) => {
  if (e.key === "Escape") { e.preventDefault(); closeGifs(); $("input").focus(); }
  if (e.key === "Enter") e.preventDefault();
};
document.addEventListener("click", (e) => {
  if (gifOpen() && !e.target.closest("#gif-pop, #gif-btn")) closeGifs();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && gifOpen()) closeGifs(); });

// Close it when the chat changes or someone signs out.
{
  const before = openView;
  openView = async function (v) { if (gifOpen()) closeGifs(); return before(v); };
}
{
  const before = stop;
  stop = function () {
    closeGifs();
    GIFS.q = ""; GIFS.items = []; GIFS.seq++;
    return before();
  };
}
