// Nexus Chat text channels: #global plus any channels an admin makes.
// Everyone signed in can read and post in all of them. Only admins can make,
// rename, reorder and delete channels, and #global always stays.
"use strict";

let channelsReady = false; // the channels table exists (its database update has been run)
let categoriesReady = false; // channels have a category (extras.sql has been run)
const closedCats = new Set(JSON.parse(localStorage.getItem("nexus-cats-closed") || "[]"));

async function loadChannels() {
  const { data, error } = await sb.from("channels").select("*").order("position").order("created_at");
  channelsReady = !error;
  categoriesReady = data?.length ? "category" in data[0] : !error && !(await sb.from("channels").select("category").limit(1)).error;
  S.textChannels = (data || []).filter((c) => c.id !== GLOBAL);
  renderSidebar();
}

function sortChannels() {
  S.textChannels.sort((a, b) => a.position - b.position || String(a.created_at).localeCompare(String(b.created_at)));
}

function onChannelChange({ eventType, new: row, old }) {
  if (eventType === "DELETE") {
    const gone = S.textChannels.find((c) => c.id === old.id);
    S.textChannels = S.textChannels.filter((c) => c.id !== old.id);
    S.channels.delete(old.id);
    if (typeof V !== "undefined" && V.room === old.id && typeof leaveVoice === "function") leaveVoice();
    if (S.view === old.id || S.view === "voice:" + old.id) {
      const srv = gone?.server_id || "nexus";
      if (srv !== "nexus" && typeof openServer === "function") openServer(srv); else openView(GLOBAL);
      toast(`${gone?.kind === "voice" ? "" : "#"}${gone?.name || old.name || "That channel"} was deleted.`);
    }
  } else if (row && row.id !== GLOBAL) {
    const i = S.textChannels.findIndex((c) => c.id === row.id);
    if (i >= 0) S.textChannels[i] = row; else S.textChannels.push(row);
    sortChannels();
    if (S.view === row.id || S.view === "voice:" + row.id) {
      renderHead();
      if (!$("input").disabled) $("input").placeholder = "Message #" + row.name;
    }
  }
  renderSidebar();
  if (typeof renderVoiceSide === "function") renderVoiceSide();
}

// Channel names: lowercase, spaces become dashes, only letters, numbers, - and _.
const channelSlug = (s) => s.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_-]/g, "").slice(0, 24);

// The server on screen and its channels of one kind, in sidebar order.
const hereServer = () => (typeof currentServer === "function" ? currentServer() : "nexus") || "nexus";
const serversOn = () => typeof SV !== "undefined" && SV.ready;
function serverChannels(kind = "text", server = hereServer()) {
  return S.textChannels.filter((c) => (c.server_id || "nexus") === server && (c.kind || "text") === kind);
}

// Channels with no category come first, then each category in the order its first channel sits.
function channelGroups() {
  const groups = new Map([["", []]]);
  for (const c of serverChannels("text")) {
    const k = categoriesReady ? c.category || "" : "";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  return groups;
}

function renderChannelList() {
  const list = $("chan-list");
  if (!list) return;
  list.replaceChildren();
  for (const [cat, chans] of channelGroups()) {
    const closed = !!cat && closedCats.has(cat);
    if (cat) {
      const h = el("button", "cat-head" + (closed ? " closed" : ""));
      h.type = "button";
      h.setAttribute("aria-expanded", String(!closed));
      h.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M7 9l5 5 5-5z"/></svg>';
      h.append(el("span", null, cat));
      h.onclick = () => {
        if (closedCats.has(cat)) closedCats.delete(cat); else closedCats.add(cat);
        localStorage.setItem("nexus-cats-closed", JSON.stringify([...closedCats]));
        renderChannelList();
      };
      list.append(h);
    }
    for (const c of chans) {
      // A closed category still shows the channel you're in and ones with new messages.
      if (closed && S.view !== c.id && !chan(c.id).unread) continue;
      list.append(channelButton(c));
    }
  }
  if (canHere("channels") && channelsReady) {
    const add = el("button", "nav-item chan-add");
    add.append(el("span", "hash", "+"), el("span", "chan-name", "Add channel"));
    add.onclick = () => openChannelDialog(null);
    list.append(add);
  }
}

function channelButton(c) {
  {
    const unread = chan(c.id).unread;
    const b = el("button", "nav-item chan-item" + (S.view === c.id ? " active" : "") + (unread ? " unread" : ""));
    b.dataset.view = c.id;
    b.append(el("span", "hash", "#"), el("span", "chan-name", c.name));
    if (unread) b.append(el("span", "badge", unread > 99 ? "99+" : String(unread)));
    b.onclick = () => openView(c.id);
    if (canHere("channels")) {
      const edit = el("span", "chan-edit");
      edit.setAttribute("role", "button");
      edit.title = "Edit #" + c.name;
      edit.setAttribute("aria-label", edit.title);
      edit.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M4 17.2V20h2.8l8.3-8.3-2.8-2.8zm14.7-8.1a1 1 0 0 0 0-1.4l-2.4-2.4a1 1 0 0 0-1.4 0l-1.6 1.6 2.8 2.8z"/></svg>';
      edit.onclick = (e) => { e.stopPropagation(); openChannelDialog(c); };
      b.append(edit);
    }
    return b;
  }
}

// ------------------------------------------------------------------ admin dialog
let editingChannel = null;

function chanKind() { return document.querySelector('input[name="chan-kind"]:checked')?.value || "text"; }
function syncKind() {
  const voice = (editingChannel ? editingChannel.kind : chanKind()) === "voice";
  $("chan-title").textContent = editingChannel ? "Edit " + (voice ? "" : "#") + editingChannel.name : voice ? "New voice channel" : "New text channel";
  $("chan-topic").closest("label").hidden = voice;
  $("chan-cat-row").hidden = voice || !categoriesReady;
  document.querySelector("#chan-form .chan-input .hash").textContent = voice ? "\u{1F50A}" : "#";
}
for (const r of document.querySelectorAll('input[name="chan-kind"]')) r.onchange = syncKind;

function openChannelDialog(c) {
  editingChannel = c;
  $("chan-name").value = c ? c.name : "";
  $("chan-topic").value = c ? c.topic : "";
  $("chan-kind-row").hidden = !!c || !serversOn();
  if (!c) document.querySelector('input[name="chan-kind"][value="text"]').checked = true;
  syncKind();
  $("chan-cat").value = c ? c.category || "" : "";
  $("chan-cats").replaceChildren(...[...new Set(serverChannels("text").map((x) => x.category).filter(Boolean))].map((x) => new Option(x)));
  $("chan-save").textContent = c ? "Save" : "Make channel";
  $("chan-order").hidden = !c;
  $("chan-delete").hidden = !c;
  if (c) {
    const same = serverChannels(c.kind || "text", c.server_id || "nexus");
    const i = same.findIndex((x) => x.id === c.id);
    $("chan-up").disabled = i <= 0;
    $("chan-down").disabled = i < 0 || i >= same.length - 1;
  }
  $("chan-error").textContent = "";
  $("channel-dialog").showModal();
  $("chan-name").focus();
}

$("chan-name").addEventListener("input", (e) => {
  const v = channelSlug(e.target.value);
  if (v !== e.target.value) e.target.value = v;
});

async function saveChannel() {
  const name = channelSlug($("chan-name").value).replace(/^[-_]+/, "");
  const topic = $("chan-topic").value.trim();
  if (!name) { $("chan-error").textContent = "Give the channel a name."; return; }
  $("chan-save").disabled = true;
  const c = editingChannel;
  const kind = c ? c.kind || "text" : chanKind();
  let { data, error } = c
    ? await sb.rpc("update_channel", { id: c.id, name, topic })
    : serversOn()
      ? await sb.rpc("create_channel", { name, topic, server: hereServer(), kind })
      : await sb.rpc("create_channel", { name, topic });
  if (Array.isArray(data)) data = data[0];
  const category = kind === "voice" ? "" : $("chan-cat").value.trim().replace(/\s+/g, " ");
  if (!error && categoriesReady && kind !== "voice" && category !== (data.category || "")) {
    const r = await sb.rpc("set_channel_category", { id: data.id, category });
    if (r.error) {
      onChannelChange({ eventType: c ? "UPDATE" : "INSERT", new: data });
      editingChannel = data;
      error = r.error;
    } else data = r.data;
  }
  $("chan-save").disabled = false;
  if (error) { $("chan-error").textContent = errText(error); return; }
  // Show it right away; the live update will say the same thing.
  onChannelChange({ eventType: c ? "UPDATE" : "INSERT", new: data });
  $("channel-dialog").close();
  const label = (kind === "voice" ? "" : "#") + data.name;
  if (!c && kind !== "voice") openView(data.id);
  toast(c ? `Saved ${label}.` : `Made ${label}.`);
}

async function moveChannel(step) {
  const c = editingChannel;
  const list = serverChannels(c.kind || "text", c.server_id || "nexus");
  const i = list.findIndex((x) => x.id === c.id);
  const j = i + step;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  const ids = list.map((x) => x.id);
  const { error } = await sb.rpc("set_channel_order", { ids });
  if (error) { $("chan-error").textContent = errText(error); return; }
  ids.forEach((id, k) => { const x = S.textChannels.find((y) => y.id === id); if (x) x.position = k + 1; });
  sortChannels();
  renderSidebar();
  if (typeof renderVoiceSide === "function") renderVoiceSide();
  $("chan-up").disabled = j <= 0;
  $("chan-down").disabled = j >= list.length - 1;
}

async function deleteChannel() {
  const c = editingChannel;
  const voice = c?.kind === "voice";
  if (!c || !confirm(voice ? `Delete the ${c.name} voice channel?` : `Delete #${c.name}? Every message in it goes too, and this can't be undone.`)) return;
  const { error } = await sb.rpc("delete_channel", { id: c.id });
  if (error) { $("chan-error").textContent = errText(error); return; }
  $("channel-dialog").close();
  onChannelChange({ eventType: "DELETE", old: { id: c.id, name: c.name } });
  toast(`Deleted ${voice ? "" : "#"}${c.name}.`);
}

$("chan-save").onclick = saveChannel;
$("chan-form").addEventListener("submit", (e) => { if (e.submitter?.id !== "chan-cancel") { e.preventDefault(); saveChannel(); } });
$("chan-up").onclick = () => moveChannel(-1);
$("chan-down").onclick = () => moveChannel(1);
$("chan-delete").onclick = deleteChannel;
