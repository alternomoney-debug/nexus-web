// Nexus Chat "files" function: hands out short-lived Backblaze B2 links.
// Uploads and downloads go straight between the browser and B2. The B2 key
// stays in this function's secrets: B2_KEY_ID, B2_APP_KEY, B2_BUCKET, B2_ENDPOINT.
// Everyone gets checked against the same rules as the chat itself, using
// their own Supabase sign-in.
import { createClient } from "npm:@supabase/supabase-js@2";
import { AwsV4Signer } from "npm:aws4fetch@1.0.20";
import { createHash } from "node:crypto";

const SITE = "https://nexus.raddwastaken.art";
const MAX = 100 * 1024 * 1024; // biggest file allowed
const PLUS_MAX = 250 * 1024 * 1024; // biggest file for Nexus+
const BIG = 10 * 1024 * 1024; // over this goes in big/ (deleted after 2 days), the rest in small/ (7 days)

const env = (k: string) => (Deno.env.get(k) ?? "").trim();
const endpoint = env("B2_ENDPOINT").replace(/^https?:\/\//, "").replace(/\/+$/, "");
const region = endpoint.split(".")[1] ?? "";
const bucket = env("B2_BUCKET");
const keys = { accessKeyId: env("B2_KEY_ID"), secretAccessKey: env("B2_APP_KEY"), service: "s3", region };
const objectUrl = (path: string) => `https://${endpoint}/${bucket}/${path}`;

const headers = {
  "Access-Control-Allow-Origin": SITE,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
const fail = (error: string, status = 400) => reply({ error }, status);

// Links to a channel's files live under big/ or small/, then the channel with ":" as "~".
const CHANNEL = /^(global|ch-[0-9a-f]{12}|dm:[a-z0-9_.-]+:[a-z0-9_.-]+)$/;
const PATH = /^(big|small)\/(global|ch-[0-9a-f]{12}|dm~[a-z0-9_.-]+~[a-z0-9_.-]+)\/[0-9a-f-]{36}(\.[a-z0-9]{1,10})?$/;
// Profile pictures live under avatars/<user id>/ and are kept until replaced.
const AVATAR = /^avatars\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(webp|png|jpg|gif)$/;
const AVATAR_TYPES: Record<string, string> = { "image/webp": "webp", "image/png": "png", "image/jpeg": "jpg" };
const AVATAR_MAX = 1024 * 1024;
const GIF_MAX = 3 * 1024 * 1024; // moving profile pictures, Nexus+ only
// Custom emoji live under emoji/ and are kept until someone with the emoji power removes them.
const EMOJI = /^emoji\/[0-9a-f-]{36}\.(png|webp|gif)$/;
const EMOJI_TYPES: Record<string, string> = { "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
const EMOJI_MAX = 256 * 1024;

async function presign(method: string, path: string, seconds: number, query: Record<string, string> = {}, signHeaders: Record<string, string> = {}, datetime?: string) {
  const url = new URL(objectUrl(path));
  url.searchParams.set("X-Amz-Expires", String(seconds));
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const s = new AwsV4Signer({ ...keys, method, url: url.toString(), headers: signHeaders, signQuery: true, allHeaders: true, datetime });
  return (await s.sign()).url.toString();
}

async function b2(method: string, url: string, body?: string, extra: Record<string, string> = {}) {
  const s = new AwsV4Signer({ ...keys, method, url, body, headers: extra });
  const signed = await s.sign();
  return fetch(signed.url, { method, headers: signed.headers, body });
}

// Let the website upload straight to the bucket. Done once each time the function starts.
let corsReady = false;
async function ensureCors() {
  if (corsReady) return;
  const xml = `<CORSConfiguration><CORSRule><AllowedOrigin>${SITE}</AllowedOrigin>` +
    `<AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod>` +
    `<AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3600</MaxAgeSeconds></CORSRule></CORSConfiguration>`;
  const extra = { "Content-Type": "application/xml", "Content-MD5": createHash("md5").update(xml).digest("base64") };
  const r = await b2("PUT", `https://${endpoint}/${bucket}?cors`, xml, extra);
  corsReady = true;
  // A key without bucket settings access can't do this. Uploads then only work if
  // the bucket already allows the site.
  if (!r.ok) corsNote = `Backblaze wouldn't let this key allow uploads from the site (${r.status}).`;
}
let corsNote = "";

// Relay (TURN) servers for voice when people can't reach each other directly.
// Metered: secrets METERED_APP (the part before .metered.live) and METERED_KEY.
// Cloudflare instead: secrets CF_TURN_KEY_ID and CF_TURN_TOKEN.
let relayCache: { at: number; value: { iceServers: unknown[]; ttl: number } } | null = null;
async function relayServers() {
  if (relayCache && Date.now() - relayCache.at < 30 * 60 * 1000) return relayCache.value;
  let iceServers: any[] = [];
  let ttl = 3600;
  const cfId = env("CF_TURN_KEY_ID"), cfToken = env("CF_TURN_TOKEN");
  const mApp = env("METERED_APP").replace(/^https?:\/\//, "").replace(/\.metered\.live.*$/, ""), mKey = env("METERED_KEY");
  if (cfId && cfToken) {
    ttl = 86400;
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfId)}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl }),
    });
    if (r.ok) {
      const j = await r.json();
      iceServers = Array.isArray(j.iceServers) ? j.iceServers : j.iceServers ? [j.iceServers] : [];
    }
  } else if (mApp && mKey) {
    const r = await fetch(`https://${encodeURIComponent(mApp)}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(mKey)}`);
    if (r.ok) {
      const j = await r.json();
      iceServers = Array.isArray(j) ? j : Array.isArray(j.iceServers) ? j.iceServers : [];
    }
  }
  // Keep only relay entries, and skip port 53, which some browsers stall on.
  iceServers = iceServers
    .map((x) => ({ ...x, urls: (Array.isArray(x.urls) ? x.urls : [x.urls]).filter((u: string) => typeof u === "string" && /^turns?:/.test(u) && !/:53(\?|$)/.test(u)) }))
    .filter((x) => x.urls.length && x.username && x.credential);
  const value = { iceServers, ttl };
  if (iceServers.length) relayCache = { at: Date.now(), value };
  return value;
}

// Files in messages this person can read. message_files (from files-multi.sql) also looks
// inside messages with several files; before that SQL is run, only single files are found.
type FileRow = { path: string; name: string; expires_at: string; gone: boolean; author_id: string | null };
async function filesByPath(sb: any, paths: string[]): Promise<{ files: FileRow[]; error?: string }> {
  const { data, error } = await sb.rpc("message_files", { paths });
  if (!error) return { files: data ?? [] };
  const { data: rows, error: e2 } = await sb.from("messages").select("author_id, attachment").in("attachment->>path", paths);
  if (e2) return { files: [], error: e2.message };
  return {
    files: (rows ?? []).filter((r: any) => r.attachment?.path).map((r: any) => ({
      path: r.attachment.path, name: r.attachment.name, expires_at: r.attachment.expires_at,
      gone: !!r.attachment.gone, author_id: r.author_id,
    })),
  };
}

// Nexus+ (free perks an admin hands out). False until roles.sql has been run.
async function hasPlus(sb: any, id: string): Promise<boolean> {
  const { data, error } = await sb.from("profiles").select("plus").eq("id", id).maybeSingle();
  return !error && !!data?.plus;
}

// GIF search through KLIPY. The key stays in this function's secrets (KLIPY_KEY).
const KLIPY = /^https:\/\/([a-z0-9-]+\.)*klipy\.com\/[^\s"'<>]+$/;
let trending: { at: number; page: number; value: unknown } | null = null;
function pickFile(file: any, sizes: string[]) {
  for (const s of sizes) {
    for (const kind of ["gif", "webp"]) {
      const f = file?.[s]?.[kind];
      if (f && typeof f.url === "string" && KLIPY.test(f.url)) return { url: f.url, w: Number(f.width) || 0, h: Number(f.height) || 0 };
    }
  }
  return null;
}
async function searchGifs(q: string, page: number) {
  const key = env("KLIPY_KEY");
  const kind = q ? "search" : "trending";
  const params = new URLSearchParams({ page: String(page), per_page: "24", locale: "en" });
  if (q) params.set("q", q);
  const r = await fetch(`https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs/${kind}?${params}`, { headers: { Accept: "application/json" } });
  if (r.status === 401 || r.status === 403) return { error: "The GIF key was turned down. Check KLIPY_KEY.", status: 502 };
  if (r.status === 429) return { error: "Too many GIF searches right now. Try again in a bit.", status: 429 };
  if (!r.ok) return { error: `GIF search isn't answering (${r.status}).`, status: 502 };
  const j = await r.json().catch(() => null);
  const list: any[] = Array.isArray(j?.data?.data) ? j.data.data : [];
  const gifs = [];
  for (const g of list) {
    const full = pickFile(g?.file, ["md", "hd", "sm"]);
    const small = pickFile(g?.file, ["sm", "xs", "md"]);
    if (!full || !small) continue;
    gifs.push({ id: String(g.id ?? ""), title: String(g.title ?? "").slice(0, 120), url: full.url, preview: small.url, w: full.w, h: full.h });
  }
  return { gifs, more: !!j?.data?.has_next };
}


// ---------------------------------------------------------------- link previews
// Reads a page's title, description and picture (Open Graph tags) for the card under a link.
const previewCache = new Map<string, { at: number; data: unknown }>();
const PRIVATE_V4 = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^(22[4-9]|2[3-5]\d)\./];
function privateIp(ip: string) {
  if (ip.includes(":")) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
    return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
  }
  return PRIVATE_V4.some((re) => re.test(ip));
}
async function safeUrl(raw: string): Promise<URL | null> {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || (u.port && u.port !== "80" && u.port !== "443")) return null;
  const host = u.hostname.toLowerCase();
  // No bare addresses and no names that only mean something on a local network.
  if (!host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[") || /\.(local|localhost|internal|lan|home|arpa)$/.test(host)) return null;
  try {
    const ips = [...await Deno.resolveDns(host, "A").catch(() => []), ...await Deno.resolveDns(host, "AAAA").catch(() => [])];
    if (ips.some(privateIp)) return null;
  } catch { /* lookups aren't available here; the checks above still apply */ }
  return u;
}
function decodeEntities(s: string) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39|nbsp);/gi, (all, e) => {
    const k = e.toLowerCase();
    if (k[0] === "#") {
      const n = k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    }
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " } as Record<string, string>)[k] ?? all;
  });
}
function metaTags(html: string) {
  const out: Record<string, string> = {};
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attr = (n: string) => tag.match(new RegExp(`\\b${n}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    const key = attr("property") ?? attr("name");
    const val = attr("content");
    if (!key || !val) continue;
    const k = (key[2] ?? key[3] ?? key[4] ?? "").toLowerCase();
    if (k && !(k in out)) out[k] = decodeEntities(val[2] ?? val[3] ?? val[4] ?? "").trim();
  }
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (t) out["<title>"] = decodeEntities(t[1]).replace(/\s+/g, " ").trim();
  return out;
}
async function linkPreview(raw: string) {
  const hit = previewCache.get(raw);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.data;
  let u = await safeUrl(raw);
  if (!u) return null;
  let res: Response | null = null;
  for (let hop = 0; hop < 4; hop++) {
    res = await fetch(u, {
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
      headers: { "user-agent": "NexusChat-LinkPreview/1.0 (+https://nexus.raddwastaken.art)", accept: "text/html,application/xhtml+xml" },
    });
    if (res.status < 300 || res.status >= 400) break;
    const next = res.headers.get("location");
    await res.body?.cancel();
    if (!next) return null;
    u = await safeUrl(new URL(next, u).href);
    if (!u) return null;
    res = null;
  }
  if (!res || !res.ok || !/text\/html|application\/xhtml/i.test(res.headers.get("content-type") ?? "")) { await res?.body?.cancel(); return null; }
  // Only the top of the page is needed.
  const reader = res.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < 400_000) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); size += value.length;
    if (new TextDecoder().decode(value).includes("</head>")) break;
  }
  await reader.cancel().catch(() => {});
  const buf = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { buf.set(c, at); at += c.length; }
  const m = metaTags(new TextDecoder().decode(buf).slice(0, 400_000));
  const pick = (...keys: string[]) => keys.map((k) => m[k]).find((v) => v) ?? "";
  const title = pick("og:title", "twitter:title", "<title>").slice(0, 200);
  const description = pick("og:description", "twitter:description", "description").slice(0, 350);
  let image = pick("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src");
  try { image = image ? new URL(image, u).href : ""; } catch { image = ""; }
  if (!image.startsWith("https://")) image = "";
  const color = /^#[0-9a-f]{6}$/i.test(m["theme-color"] ?? "") ? m["theme-color"] : "";
  const data = title || description || image ? {
    url: raw, site: pick("og:site_name").slice(0, 80) || u.hostname.replace(/^www\./, ""),
    title, description, image, big: /summary_large_image|player/.test(m["twitter:card"] ?? "") || /video/.test(m["og:type"] ?? ""), color,
  } : null;
  if (previewCache.size > 500) previewCache.clear();
  previewCache.set(raw, { at: Date.now(), data });
  return data;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return fail("Use POST.", 405);
  if (!endpoint || !bucket || !keys.accessKeyId || !keys.secretAccessKey) return fail("The Backblaze secrets aren't set on this function yet.", 500);

  const auth = req.headers.get("Authorization") ?? "";
  const apikey = req.headers.get("apikey") || env("SUPABASE_ANON_KEY");
  const sb = createClient(env("SUPABASE_URL"), apikey, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: who } = await sb.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  const me = who?.user;
  if (!me) return fail("Sign in first.", 401);

  let body: any;
  try { body = await req.json(); } catch { return fail("Bad request."); }

  try {
    if (body.action === "upload") {
      const channel = String(body.channel ?? "");
      const size = Number(body.size);
      const type = String(body.type || "application/octet-stream").slice(0, 100);
      if (!CHANNEL.test(channel)) return fail("Unknown chat.");
      if (!Number.isInteger(size) || size < 1) return fail("That file is empty.");
      const [{ data: ok }, { data: banned }, plus] = await Promise.all([
        sb.rpc("can_use_channel", { ch: channel }),
        sb.rpc("is_banned"),
        hasPlus(sb, me.id),
      ]);
      if (size > (plus ? PLUS_MAX : MAX)) return fail(plus ? "Files can be up to 250 MB." : "Files can be up to 100 MB.");
      if (!ok || banned) return fail("You can't post files in this chat.", 403);
      await ensureCors();
      const ext = (String(body.name ?? "").toLowerCase().match(/\.([a-z0-9]{1,10})$/) ?? [])[0] ?? "";
      const path = `${size > BIG ? "big" : "small"}/${channel.replaceAll(":", "~")}/${crypto.randomUUID()}${ext}`;
      // The size is part of the signature, so the upload has to match what was asked for.
      const url = await presign("PUT", path, 900, {}, { "content-type": type, "content-length": String(size) });
      return reply({ path, url, type, note: corsNote || undefined });
    }

    if (body.action === "read") {
      const paths: string[] = (Array.isArray(body.paths) ? body.paths : []).filter((p: unknown) => typeof p === "string" && PATH.test(p)).slice(0, 100);
      if (!paths.length) return reply({ urls: {} });
      // Only files in messages this person can read, and not expired.
      const found = await filesByPath(sb, paths);
      if (found.error) return fail(found.error, 500);
      const urls: Record<string, string> = {};
      const now = Date.now();
      for (const a of found.files) {
        if (!a.path || a.gone || Date.parse(a.expires_at) < now) continue;
        const name = String(a.name || "file").replace(/["\\\r\n]/g, "_");
        urls[a.path] = await presign("GET", a.path, 3600, {
          "response-content-disposition": `${body.download ? "attachment" : "inline"}; filename="${name}"`,
        });
      }
      return reply({ urls });
    }

    if (body.action === "delete") {
      const path = String(body.path ?? "");
      if (!PATH.test(path)) return fail("Unknown file.");
      const found = await filesByPath(sb, [path]);
      if (found.error) return fail(found.error, 500);
      const msg = found.files.find((f) => f.path === path);
      if (!msg) return fail("Unknown file.", 404);
      if (msg.author_id !== me.id) {
        const { data: admin } = await sb.rpc("is_admin");
        if (!admin) return fail("Only the sender can delete that file.", 403);
      }
      const r = await b2("DELETE", objectUrl(path));
      if (!r.ok && r.status !== 404) return fail(`Backblaze couldn't delete it (${r.status}).`, 502);
      return reply({ ok: true });
    }

    if (body.action === "ice") {
      // Banned, timed out, or not let in with an invite yet: no relay login, so no voice.
      const { data: banned } = await sb.rpc("is_banned");
      if (banned) return fail("You can't join voice right now.", 403);
      return reply(await relayServers());
    }

    if (body.action === "avatar-upload") {
      const size = Number(body.size);
      const gif = body.type === "image/gif";
      const ext = gif ? "gif" : AVATAR_TYPES[String(body.type ?? "")];
      if (!ext) return fail("Profile pictures have to be WebP, PNG or JPEG.");
      if (gif && !(await hasPlus(sb, me.id))) return fail("Moving profile pictures come with Nexus+.", 403);
      if (!Number.isInteger(size) || size < 1) return fail("That picture is empty.");
      if (size > (gif ? GIF_MAX : AVATAR_MAX)) return fail(gif ? "Moving profile pictures can be up to 3 MB." : "Profile pictures can be up to 1 MB.");
      const { data: banned } = await sb.rpc("is_banned");
      if (banned) return fail("You can't change your profile picture right now.", 403);
      await ensureCors();
      const path = `avatars/${me.id}/${crypto.randomUUID()}.${ext}`;
      const url = await presign("PUT", path, 900, {}, { "content-type": String(body.type), "content-length": String(size) });
      return reply({ path, url, note: corsNote || undefined });
    }

    if (body.action === "avatar-urls") {
      const paths: string[] = [...new Set<string>((Array.isArray(body.paths) ? body.paths : []).filter((p: unknown) => typeof p === "string" && (AVATAR.test(p) || EMOJI.test(p))))].slice(0, 200);
      // Signed as of the start of today (UTC), so a picture keeps the same link all day
      // and the browser can reuse its copy instead of downloading it again.
      const day = new Date().toISOString().slice(0, 10);
      const datetime = day.replaceAll("-", "") + "T000000Z";
      const urls: Record<string, string> = {};
      for (const p of paths) {
        urls[p] = await presign("GET", p, 2 * 86400, { "response-cache-control": "private, max-age=86400" }, {}, datetime);
      }
      return reply({ urls, day });
    }

    if (body.action === "avatar-delete") {
      const path = String(body.path ?? "");
      if (!AVATAR.test(path) || !path.startsWith(`avatars/${me.id}/`)) return fail("That isn't one of your pictures.", 403);
      const { data: prof } = await sb.from("profiles").select("avatar").eq("id", me.id).maybeSingle();
      if (prof?.avatar === path) return fail("That's your current picture.");
      const r = await b2("DELETE", objectUrl(path));
      if (!r.ok && r.status !== 404) return fail(`Backblaze couldn't delete it (${r.status}).`, 502);
      return reply({ ok: true });
    }

    // After an admin deletes an account, its old profile picture goes too.
    if (body.action === "avatar-purge") {
      const path = String(body.path ?? "");
      if (!AVATAR.test(path)) return fail("Unknown picture.");
      const { data: admin } = await sb.rpc("is_admin");
      if (!admin) return fail("Only admins can do that.", 403);
      const { data: owner } = await sb.from("profiles").select("id").eq("id", path.split("/")[1]).maybeSingle();
      if (owner) return fail("That account still exists.");
      const r = await b2("DELETE", objectUrl(path));
      if (!r.ok && r.status !== 404) return fail(`Backblaze couldn't delete it (${r.status}).`, 502);
      return reply({ ok: true });
    }

    if (body.action === "emoji-upload") {
      const size = Number(body.size);
      const ext = EMOJI_TYPES[String(body.type ?? "")];
      if (!ext) return fail("Emoji have to be PNG, WebP or GIF.");
      if (!Number.isInteger(size) || size < 1) return fail("That picture is empty.");
      if (size > EMOJI_MAX) return fail("Emoji can be up to 256 KB.");
      const { data: ok } = await sb.rpc("has_perm", { p: "emoji" });
      if (!ok) return fail("You don't have permission to do that.", 403);
      await ensureCors();
      const path = `emoji/${crypto.randomUUID()}.${ext}`;
      const url = await presign("PUT", path, 900, {}, { "content-type": String(body.type), "content-length": String(size) });
      return reply({ path, url, note: corsNote || undefined });
    }

    // After an emoji is removed (or failed to save), its picture goes too.
    if (body.action === "emoji-delete") {
      const path = String(body.path ?? "");
      if (!EMOJI.test(path)) return fail("Unknown picture.");
      const { data: ok } = await sb.rpc("has_perm", { p: "emoji" });
      if (!ok) return fail("You don't have permission to do that.", 403);
      const { data: used } = await sb.from("emojis").select("name").eq("path", path).maybeSingle();
      if (used) return fail("That picture is still an emoji.");
      const r = await b2("DELETE", objectUrl(path));
      if (!r.ok && r.status !== 404) return fail(`Backblaze couldn't delete it (${r.status}).`, 502);
      return reply({ ok: true });
    }

    if (body.action === "preview") {
      const urls = (Array.isArray(body.urls) ? body.urls : []).map(String).filter((x: string) => x.length <= 2000).slice(0, 5);
      const previews = await Promise.all(urls.map((x: string) => linkPreview(x).catch(() => null)));
      return reply({ previews });
    }

    if (body.action === "gifs") {
      if (!env("KLIPY_KEY")) return fail("GIF search isn't turned on yet.", 503);
      const { data: banned } = await sb.rpc("is_banned");
      if (banned) return fail("You can't search GIFs right now.", 403);
      const q = String(body.q ?? "").trim().slice(0, 80);
      const page = Math.min(20, Math.max(1, Math.floor(Number(body.page) || 1)));
      if (!q && trending && trending.page === page && Date.now() - trending.at < 10 * 60 * 1000) return reply(trending.value);
      const out: any = await searchGifs(q, page);
      if (out.error) return fail(out.error, out.status);
      if (!q) trending = { at: Date.now(), page, value: out };
      return reply(out);
    }

    return fail("Unknown action.");
  } catch (e) {
    return fail(String((e as Error)?.message ?? e), 500);
  }
});
