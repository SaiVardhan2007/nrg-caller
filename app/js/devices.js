// Admin → Devices: one row per phone/browser (permanent id from device.js),
// with every profile that has logged in on it, and an editable name.
// Data comes from the device_report()/device_history() RPCs in
// supabase/device-tracking.sql (aggregated server-side, so this is one small
// request per visit).
import { supabase } from "./supabaseClient.js";
import { showToast } from "./utils.js";

let devices = [];
let wired = false;

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function fmt(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: true });
}

function phoneLabel(d) {
  return [d.model, d.platform, d.browser].filter(Boolean).join(" · ") || "Unknown";
}

function render() {
  const body = document.getElementById("devices-table-body");
  const q = document.getElementById("devices-search").value.trim().toLowerCase();
  const multiOnly = document.getElementById("devices-multi-only").checked;

  const rows = devices.filter((d) => {
    if (multiOnly && (d.users || []).length < 2) return false;
    if (!q) return true;
    const hay = [d.name, d.model, d.platform, d.browser, d.last_ip, d.device_id, ...(d.users || []).map((u) => u.user_name)]
      .join(" ").toLowerCase();
    return hay.includes(q);
  });

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="9" class="empty-row">${devices.length ? "No devices match." : "No devices recorded yet — they appear as people open the app."}</td></tr>`;
    return;
  }

  body.innerHTML = rows.map((d, i) => {
    const users = d.users || [];
    const multi = users.length > 1;
    const chips = users.map((u) =>
      `<span class="device-user-chip${multi ? " multi" : ""}" title="Opened ${u.opens}× · ${u.changes} changes · last ${esc(fmt(u.last))}">${esc(u.user_name || "?")} <small>(${u.opens})</small></span>`
    ).join(" ");
    return `<tr data-id="${esc(d.device_id)}"${multi ? ' class="device-row-multi"' : ""}>
      <td>${i + 1}</td>
      <td class="device-name-cell">
        <input type="text" class="device-name-input" value="${esc(d.name)}" placeholder="Set name…" maxlength="80" />
        <button type="button" class="btn btn-secondary btn-sm device-name-save">Save</button>
      </td>
      <td>${esc(phoneLabel(d))}${d.screen ? `<br><small class="muted">${esc(d.screen)}</small>` : ""}</td>
      <td>${chips || "—"}${multi ? '<br><small class="device-multi-note">⚠ more than one profile</small>' : ""}</td>
      <td>${esc(fmt(d.last_seen))}<br><small class="muted">${esc(d.last_user || "")}</small></td>
      <td>${esc(d.last_ip || "")}${d.ip_count > 1 ? `<br><small class="muted">${d.ip_count} IPs total</small>` : ""}</td>
      <td>${esc(fmt(d.first_seen))}</td>
      <td><code class="device-id-code" title="${esc(d.device_id)}">${esc(d.device_id.slice(0, 8))}</code></td>
      <td><button type="button" class="btn btn-secondary btn-sm device-history-btn">History</button></td>
    </tr>`;
  }).join("");
}

async function load() {
  const body = document.getElementById("devices-table-body");
  body.innerHTML = `<tr><td colspan="9" class="loading-row">Loading…</td></tr>`;
  const { data, error } = await supabase.rpc("device_report");
  if (error) {
    body.innerHTML = `<tr><td colspan="9" class="empty-row">Could not load devices: ${esc(error.message)}</td></tr>`;
    return;
  }
  devices = Array.isArray(data) ? data : [];
  render();
}

async function saveName(row) {
  const id = row.dataset.id;
  const input = row.querySelector(".device-name-input");
  const name = input.value.trim() || null;
  const btn = row.querySelector(".device-name-save");
  btn.disabled = true;
  const { error } = await supabase.from("devices").update({ name }).eq("device_id", id);
  btn.disabled = false;
  if (error) {
    showToast("Could not save name: " + error.message, "error");
    return;
  }
  const d = devices.find((x) => x.device_id === id);
  if (d) d.name = name;
  showToast("Device name saved", "success");
}

async function openHistory(row) {
  const id = row.dataset.id;
  const d = devices.find((x) => x.device_id === id);
  const modal = document.getElementById("device-history-modal");
  const body = document.getElementById("device-history-body");
  document.getElementById("device-history-title").textContent =
    `Device History — ${d?.name || phoneLabel(d || {})} (${id.slice(0, 8)})`;
  body.innerHTML = `<tr><td colspan="5" class="loading-row">Loading…</td></tr>`;
  modal.classList.add("active");

  const { data, error } = await supabase.rpc("device_history", { p_device_id: id });
  if (error) {
    body.innerHTML = `<tr><td colspan="5" class="empty-row">Could not load: ${esc(error.message)}</td></tr>`;
    return;
  }
  const rows = Array.isArray(data) ? data : [];
  body.innerHTML = rows.length
    ? rows.map((h, i) => `<tr><td>${i + 1}</td><td>${esc(fmt(h.ts))}</td><td>${esc(h.user_name)}</td><td>${h.event === "login" ? "Login" : "App opened"}</td><td>${esc(h.ip || "")}</td></tr>`).join("")
    : `<tr><td colspan="5" class="empty-row">No history.</td></tr>`;
}

function wire() {
  if (wired) return;
  wired = true;
  document.getElementById("devices-search").addEventListener("input", render);
  document.getElementById("devices-multi-only").addEventListener("change", render);
  document.getElementById("devices-table-body").addEventListener("click", (e) => {
    const row = e.target.closest("tr[data-id]");
    if (!row) return;
    if (e.target.closest(".device-name-save")) saveName(row);
    else if (e.target.closest(".device-history-btn")) openHistory(row);
  });
  document.getElementById("devices-table-body").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.classList.contains("device-name-input")) saveName(e.target.closest("tr[data-id]"));
  });
  const modal = document.getElementById("device-history-modal");
  document.getElementById("device-history-close").addEventListener("click", () => modal.classList.remove("active"));
  modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.remove("active"); });
}

export function initDevices() {
  wire();
  load();
}
