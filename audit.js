// Nexus Chat: the audit log, a list of what mods and admins did. It sits in Settings for
// admins and anyone with the "Audit log" power. Works once audit.sql has been run.

const AUD = { ready: false, rows: [], more: false, busy: false };
const AUD_PAGE = 50;

async function checkAudit() {
  const { error } = await sb.from("audit_log").select("id").limit(1);
  AUD.ready = !error;
  if (AUD.ready && typeof PERMS !== "undefined" && !PERMS.some(([k]) => k === "audit")) PERMS.push(["audit", "Audit log"]);
}

function auditLength(s) {
  s = Math.max(1, Math.round(Number(s) || 0));
  const unit = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (s < 90) return unit(s, "second");
  if (s < 90 * 60) return unit(Math.round(s / 60), "minute");
  if (s < 36 * 3600) return unit(Math.round(s / 3600), "hour");
  if (s < 14 * 86400) return unit(Math.round(s / 86400), "day");
  return unit(Math.round(s / 604800), "week");
}
function auditWhere(ch) {
  if (!ch) return "";
  if (ch.startsWith("dm:")) return " in a DM";
  return " in " + (chatName(ch) || "a deleted channel");
}
const permLabel = (k) => (typeof PERMS !== "undefined" && PERMS.find(([p]) => p === k)?.[1]) || k;

// What happened, as a sentence after the person's name.
function auditText(r) {
  const x = r.extra || {}, who = r.target_name || "someone", chn = "#" + (r.target_name || "channel");
  switch (r.action) {
    case "ban": return `banned ${who}`;
    case "unban": return `unbanned ${who}`;
    case "timeout": return `timed out ${who} for ${auditLength(x.seconds)}`;
    case "untimeout": return `ended ${who}'s timeout`;
    case "voice_mute": return `muted ${who} in voice`;
    case "voice_unmute": return `unmuted ${who} in voice`;
    case "voice_kick": return `kicked ${who} from voice`;
    case "approve": return `let ${who} in`;
    case "join_invite": return "joined with an invite code";
    case "plus_give": return `gave ${who} Nexus+`;
    case "plus_take": return `took Nexus+ from ${who}`;
    case "user_delete": return `deleted ${who}'s account`;
    case "message_delete": {
      const n = Number(x.count) || 1;
      const what = n === 1 ? `a message by ${who}` : `${n} messages by ${who}`;
      return `deleted ${what}${auditWhere(r.channel)}` + (n === 1 && x.text ? `: "${x.text}"` : "");
    }
    case "channel_create": return `made ${chn}`;
    case "channel_rename": return `renamed #${x.from || "channel"} to ${chn}`;
    case "channel_topic": return x.topic ? `changed the topic of ${chn} to "${x.topic}"` : `cleared the topic of ${chn}`;
    case "channel_category": return x.category ? `moved ${chn} into ${x.category}` : `took ${chn} out of its category`;
    case "channel_delete": return `deleted ${chn}`;
    case "role_create": return `made the role ${who}`;
    case "role_delete": return `deleted the role ${who}`;
    case "role_update": {
      const bits = [];
      if (x.from) bits.push(`renamed it from ${x.from}`);
      if (x.added?.length) bits.push("added " + x.added.map(permLabel).join(", "));
      if (x.removed?.length) bits.push("removed " + x.removed.map(permLabel).join(", "));
      if (x.color) bits.push("changed its color");
      return `changed the role ${who}` + (bits.length ? ": " + bits.join("; ") : "");
    }
    case "role_give": return `gave ${who} the role ${x.role || ""}`.trim();
    case "role_take": return `took the role ${x.role || ""} from ${who}`.replace("  ", " ");
    case "invite_create": {
      const uses = x.uses ? (x.uses === 1 ? "1 person" : `${x.uses} people`) : "anyone";
      return `made the invite code ${who} for ${uses}`;
    }
    case "invite_delete": return `deleted the invite code ${who}`;
    case "emoji_add": return `added the emoji :${who}:`;
    case "emoji_remove": return `removed the emoji :${who}:`;
    default: return r.action.replace(/_/g, " ") + (r.target_name ? " " + who : "");
  }
}

function renderAudit() {
  const list = $("audit-list");
  list.replaceChildren();
  if (!AUD.rows.length) list.append(el("p", "vs-note", AUD.busy ? "Loading" : "Nothing yet. Bans, timeouts, deleted messages and channel, role and invite changes show up here."));
  let day = "";
  for (const r of AUD.rows) {
    const d = fmtDay(r.created_at);
    if (d !== day) { day = d; list.append(el("div", "audit-day", d)); }
    const row = el("div", "audit-row");
    const line = el("div", "audit-line");
    const who = el("b", null, r.actor_name || "Deleted account");
    if (r.actor) who.style.color = colorOf(r.actor);
    line.append(who, " " + auditText(r));
    row.append(el("span", "audit-time", fmtTime(r.created_at)), line);
    list.append(row);
  }
  $("audit-more").hidden = !AUD.more;
}

async function loadAudit(older) {
  if (AUD.busy) return;
  AUD.busy = true;
  if (!older) { AUD.rows = []; renderAudit(); }
  let q = sb.from("audit_log").select("*").order("id", { ascending: false }).limit(AUD_PAGE);
  if (older && AUD.rows.length) q = q.lt("id", AUD.rows[AUD.rows.length - 1].id);
  const { data, error } = await q;
  AUD.busy = false;
  if (error) { toast("Couldn't load the audit log: " + errText(error), true); renderAudit(); return; }
  AUD.rows = AUD.rows.concat(data || []);
  AUD.more = (data || []).length === AUD_PAGE;
  renderAudit();
}

function openAudit() {
  if (!AUD.ready || !can("audit")) return;
  $("audit-dialog").showModal();
  loadAudit(false);
}
$("audit-open").onclick = openAudit;
$("audit-more").onclick = () => loadAudit(true);
$("audit-close").onclick = () => $("audit-dialog").close();

{
  const before = openSettings;
  openSettings = function () {
    before();
    $("audit-admin").hidden = !(AUD.ready && can("audit"));
  };
  $("open-settings").onclick = openSettings;
}
{
  const before = loadUnread;
  loadUnread = async function () { await checkAudit(); await before(); };
}
{
  const before = stop;
  stop = function () { AUD.ready = false; AUD.rows = []; return before(); };
}
