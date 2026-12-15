import { supabase } from "./supabaseClient.js";
import { showToast, escapeHtml, formatPhone } from "./utils.js";

/* ======================= FOLK YATRAS — Register Links =======================
   One tab per yatra:
     1. the public registration link (app/register.html?y=<yatra id>) with a
        Copy button — anyone with it can register, no login;
     2. the settings the public page needs: poster image (shown at the top of
        the public page), Working cost, Student cost, UPI ID, open/closed;
     3. every registration that came in, with an "Add to Dashboard" button.
        For a phone number that isn't in Master Contacts the same button also
        creates the Master Contact.
   Needs supabase/yatra-register.sql. */

const BUCKET = "yatra-registrations";
const $ = (id) => document.getElementById(id);
const fileUrl = (path) => (path ? supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl : "");

const fmtMoney = (v) => (v == null || v === "" ? "—" : "₹" + Number(v).toLocaleString("en-IN"));
const fmtDob = (d) => {
  if (!d) return "—";
  const [y, m, dd] = String(d).split("-");
  return `${dd}/${m}/${y}`;
};
const fmtWhen = (t) => new Date(t).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "numeric", minute: "2-digit" });

let pane = null;
let yatra = null;
let rows = [];
let masterPhones = new Set();
let dashPhones = new Set();

// short link /r/<code> (rewritten to register.html by vercel.json); falls back
// to the long ?y=<id> form for a yatra that somehow has no code yet
export function registerLink(y) {
  return y.reg_slug ? new URL(`r/${y.reg_slug}`, location.href).href : new URL(`register.html?y=${y.id}`, location.href).href;
}

// Shrinks an image to maxSide px JPEG so uploads stay small (and the daily
// backup email stays under mail size limits).
async function compressImage(file, maxSide, quality) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("Could not read image"))), "image/jpeg", quality));
}

async function loadRegistrations() {
  const { data, error } = await supabase.from("yatra_registrations").select("*").eq("yatra_id", yatra.id).order("created_at", { ascending: false });
  if (error) throw error;
  rows = data || [];
  const phones = rows.map((r) => r.phone);
  masterPhones = new Set();
  dashPhones = new Set();
  if (phones.length) {
    const [{ data: cs }, { data: ps }] = await Promise.all([
      supabase.from("contacts").select("mob_no").in("mob_no", phones),
      supabase.from("yatra_participants").select("phone").eq("yatra_id", yatra.id).in("phone", phones),
    ]);
    (cs || []).forEach((c) => masterPhones.add(c.mob_no));
    (ps || []).forEach((p) => dashPhones.add(p.phone));
  }
}

function rowHtml(r, i) {
  const inDash = dashPhones.has(r.phone);
  const inMaster = masterPhones.has(r.phone);
  const thumb = (path, alt) => (path ? `<img class="yreg-thumb" src="${escapeHtml(fileUrl(path))}" alt="${alt}" data-full="${escapeHtml(fileUrl(path))}" loading="lazy" />` : "—");
  const action = inDash
    ? `<span class="yreg-added">✓ In Dashboard</span>`
    : `<button type="button" class="btn btn-primary btn-sm yreg-add-btn" data-id="${r.id}">${inMaster ? "Add to Dashboard" : "Add to Dashboard + Master Contacts"}</button>`;
  return `<tr data-id="${r.id}">
    <td>${i + 1}</td>
    <td>${escapeHtml(r.name)}${inMaster ? "" : ` <span class="cell-chip yatra-new-tag" title="Not in Master Contacts">🆕 New</span>`}</td>
    <td>${escapeHtml(formatPhone(r.phone))}</td>
    <td>${fmtDob(r.dob)}</td>
    <td>${r.is_coordinator ? "Coordinator (discounted)" : "Regular"}</td>
    <td>${fmtMoney(r.amount)}</td>
    <td>${r.paid == null ? "—" : fmtMoney(r.paid)}</td>
    <td>${r.payment_type}</td>
    <td>${thumb(r.photo_path, "Photo")}</td>
    <td>${thumb(r.aadhar_path, "Aadhaar")}</td>
    <td>${thumb(r.payment_path, "Payment screenshot")}</td>
    <td>${fmtWhen(r.created_at)}</td>
    <td><div class="yreg-actions">${action}<button type="button" class="cell-chip danger yreg-del-btn" data-id="${r.id}" title="Delete registration">🗑</button></div></td>
  </tr>`;
}

function renderRows() {
  const body = $("yreg-tbody");
  if (!body) return;
  const pending = rows.filter((r) => !dashPhones.has(r.phone)).length;
  $("yreg-count").textContent = `${rows.length} registration${rows.length === 1 ? "" : "s"} · ${pending} not yet in Dashboard`;
  body.innerHTML = rows.length
    ? rows.map(rowHtml).join("")
    : `<tr><td colspan="13" class="loading-row">No registrations yet — share the link above.</td></tr>`;
}

async function addToDashboard(id) {
  const r = rows.find((x) => x.id === id);
  if (!r) return;
  const btn = pane.querySelector(`.yreg-add-btn[data-id="${id}"]`);
  if (btn) btn.disabled = true;
  try {
    const { data: existing, error: e0 } = await supabase.from("contacts").select("id,dob").eq("mob_no", r.phone).maybeSingle();
    if (e0) throw e0;
    if (!existing) {
      const { error } = await supabase.from("contacts").insert({
        mob_no: r.phone,
        name: r.name,
        ws: "NA",
        dob: r.dob || null,
      });
      if (error) throw error;
    } else if (!existing.dob && r.dob) {
      await supabase.from("contacts").update({ dob: r.dob }).eq("id", existing.id);
    }
    const { data: onRoster } = await supabase.from("yatra_participants").select("id").eq("yatra_id", yatra.id).eq("phone", r.phone).maybeSingle();
    if (!onRoster) {
      const { error } = await supabase.from("yatra_participants").insert({ yatra_id: yatra.id, name: r.name, phone: r.phone });
      if (error) throw error;
    }
    await supabase.from("yatra_registrations").update({ status: "added", added_at: new Date().toISOString() }).eq("id", id);
    showToast(existing ? `${r.name} added to Dashboard` : `${r.name} added to Dashboard and Master Contacts`, "success");
    await loadRegistrations();
    renderRows();
  } catch (err) {
    showToast("Could not add: " + (err.message || err), "error");
    if (btn) btn.disabled = false;
  }
}

async function deleteRegistration(id) {
  const r = rows.find((x) => x.id === id);
  if (!r || !confirm(`Delete ${r.name}'s registration? Their photo, Aadhaar and payment screenshot are removed too.`)) return;
  const files = [r.photo_path, r.aadhar_path, r.payment_path].filter(Boolean);
  if (files.length) await supabase.storage.from(BUCKET).remove(files);
  const { error } = await supabase.from("yatra_registrations").delete().eq("id", id);
  if (error) return showToast(error.message, "error");
  showToast("Registration deleted", "success");
  await loadRegistrations();
  renderRows();
}

async function saveSettings() {
  const num = (id) => { const v = $(id).value.trim(); return v === "" ? null : Number(v); };
  const fields = {
    reg_cost: num("yreg-cost"),
    reg_discount_cost: num("yreg-discount"),
    reg_discount_msg: $("yreg-msg").value.trim() || null,
    reg_upi_id: $("yreg-upi").value.trim() || null,
    reg_open: $("yreg-open").value === "open",
  };
  if ((fields.reg_cost != null && !(fields.reg_cost >= 0)) || (fields.reg_discount_cost != null && !(fields.reg_discount_cost >= 0))) {
    return showToast("Cost must be a number", "error");
  }
  if (fields.reg_discount_cost != null && (fields.reg_cost == null || fields.reg_discount_cost >= fields.reg_cost)) {
    return showToast("Discounted price must be lower than the trip cost", "error");
  }
  const { error } = await supabase.from("yatras").update(fields).eq("id", yatra.id);
  if (error) return showToast(error.message, "error");
  Object.assign(yatra, fields);
  showToast("Settings saved", "success");
}

function paintPoster() {
  const box = $("yreg-poster-box");
  if (!box) return;
  const url = fileUrl(yatra.reg_poster_path);
  box.innerHTML = url
    ? `<img class="yreg-poster-preview yreg-thumb-big" src="${escapeHtml(url)}" data-full="${escapeHtml(url)}" alt="Poster" />`
    : `<span class="muted-text">No poster yet.</span>`;
  $("yreg-poster-remove-btn").classList.toggle("hidden", !url);
}

async function uploadPoster(file) {
  if (!file) return;
  try {
    const blob = await compressImage(file, 1600, 0.85);
    const path = `posters/${yatra.id}-${Date.now()}.jpg`;
    const { error } = await supabase.storage.from(BUCKET).upload(path, blob, { contentType: "image/jpeg" });
    if (error) throw error;
    const old = yatra.reg_poster_path;
    const { error: ue } = await supabase.from("yatras").update({ reg_poster_path: path }).eq("id", yatra.id);
    if (ue) throw ue;
    yatra.reg_poster_path = path;
    if (old) await supabase.storage.from(BUCKET).remove([old]);
    paintPoster();
    showToast("Poster uploaded", "success");
  } catch (err) {
    showToast("Poster upload failed: " + (err.message || err), "error");
  }
}

async function removePoster() {
  const old = yatra.reg_poster_path;
  if (!old) return;
  const { error } = await supabase.from("yatras").update({ reg_poster_path: null }).eq("id", yatra.id);
  if (error) return showToast(error.message, "error");
  yatra.reg_poster_path = null;
  await supabase.storage.from(BUCKET).remove([old]);
  paintPoster();
  showToast("Poster removed", "success");
}

function wire() {
  if (pane.dataset.wired === "1") return;
  pane.dataset.wired = "1";
  pane.addEventListener("click", (e) => {
    const t = e.target;
    if (t.closest("#yreg-copy-btn")) {
      const input = $("yreg-link");
      input.select();
      const done = () => showToast("Link copied", "success");
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(input.value).then(done, () => { document.execCommand("copy"); done(); });
      else { document.execCommand("copy"); done(); }
    } else if (t.closest("#yreg-open-btn")) window.open($("yreg-link").value, "_blank", "noopener");
    else if (t.closest("#yreg-save-btn")) saveSettings();
    else if (t.closest("#yreg-poster-btn")) $("yreg-poster-file").click();
    else if (t.closest("#yreg-poster-remove-btn")) removePoster();
    else if (t.closest(".yreg-add-btn")) addToDashboard(t.closest(".yreg-add-btn").dataset.id);
    else if (t.closest(".yreg-del-btn")) deleteRegistration(t.closest(".yreg-del-btn").dataset.id);
    else if (t.dataset && t.dataset.full) {
      $("yatra-reg-photo-img").src = t.dataset.full;
      $("yatra-reg-photo-modal").classList.add("active");
    }
  });
  pane.addEventListener("change", (e) => {
    if (e.target.id === "yreg-poster-file") { uploadPoster(e.target.files[0]); e.target.value = ""; }
  });
  const modal = $("yatra-reg-photo-modal");
  $("yatra-reg-photo-close-btn").onclick = () => modal.classList.remove("active");
  modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.remove("active"); });
}

export async function renderRegisterPane(y, container) {
  pane = container;
  yatra = y;
  // settings may have changed since the yatra list was loaded
  const { data: fresh, error: se } = await supabase.from("yatras").select("reg_slug,reg_cost,reg_discount_cost,reg_discount_msg,reg_upi_id,reg_open,reg_poster_path").eq("id", y.id).maybeSingle();
  if (se) {
    pane.innerHTML = `<p class="loading-row">Could not load. Has supabase/yatra-register.sql been run?</p>`;
    return;
  }
  Object.assign(yatra, fresh || {});
  pane.innerHTML = `
    <div class="yreg-panel">
      <div class="yreg-card">
        <h4>Public registration link</h4>
        <p class="muted-text">Anyone with this link can register for ${escapeHtml(yatra.name)} — no login needed.</p>
        <div class="yreg-link-row">
          <input id="yreg-link" type="text" readonly value="${escapeHtml(registerLink(yatra))}" />
          <button id="yreg-copy-btn" type="button" class="btn btn-primary toolbar-btn">Copy Link</button>
          <button id="yreg-open-btn" type="button" class="btn btn-secondary toolbar-btn">Open</button>
        </div>
      </div>
      <div class="yreg-card">
        <h4>Poster</h4>
        <p class="muted-text">Shown at the top of the registration page.</p>
        <div class="yreg-poster-row">
          <div id="yreg-poster-box"></div>
          <div class="yreg-actions">
            <button id="yreg-poster-btn" type="button" class="btn btn-secondary toolbar-btn">⬆ Upload / Replace Poster</button>
            <button id="yreg-poster-remove-btn" type="button" class="btn btn-secondary toolbar-btn hidden">Remove</button>
            <input id="yreg-poster-file" type="file" accept="image/*" class="hidden" />
          </div>
        </div>
      </div>
      <div class="yreg-card">
        <h4>Trip cost, coordinator discount &amp; payment</h4>
        <div class="yreg-settings">
          <label class="field"><span>Trip cost (₹)</span><input id="yreg-cost" type="number" min="0" step="any" value="${yatra.reg_cost ?? ""}" /></label>
          <label class="field"><span>Discounted price for coordinators (₹)</span><input id="yreg-discount" type="number" min="0" step="any" placeholder="Leave empty for no discount" value="${yatra.reg_discount_cost ?? ""}" /></label>
          <label class="field yatra-field-wide" style="grid-column:1/-1"><span>Message shown to coordinators (pop-up)</span><textarea id="yreg-msg" rows="2" placeholder="e.g. Hare Krishna! As a coordinator you get a special price.">${escapeHtml(yatra.reg_discount_msg || "")}</textarea></label>
          <label class="field"><span>UPI ID for payment</span><input id="yreg-upi" type="text" placeholder="name@bank" value="${escapeHtml(yatra.reg_upi_id || "")}" /></label>
          <label class="field"><span>Registrations</span><select id="yreg-open"><option value="open"${yatra.reg_open !== false ? " selected" : ""}>Open</option><option value="closed"${yatra.reg_open === false ? " selected" : ""}>Closed</option></select></label>
          <button id="yreg-save-btn" type="button" class="btn btn-primary toolbar-btn">Save</button>
        </div>
      </div>
      <div class="yreg-card">
        <h4>Registrations <span id="yreg-count" class="muted-text"></span></h4>
        <div class="table-wrap">
          <table class="data-table" id="yreg-table">
            <thead><tr><th>S.No</th><th>Name</th><th>Phone</th><th>DOB</th><th>Type</th><th>Trip Cost</th><th>Paid</th><th>Payment</th><th>Photo</th><th>Aadhaar</th><th>Screenshot</th><th>Registered</th><th>Action</th></tr></thead>
            <tbody id="yreg-tbody"><tr><td colspan="13" class="loading-row">Loading…</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>`;
  wire();
  paintPoster();
  try {
    await loadRegistrations();
    renderRows();
  } catch (err) {
    $("yreg-tbody").innerHTML = `<tr><td colspan="13" class="loading-row">Could not load registrations: ${escapeHtml(err.message || String(err))}</td></tr>`;
  }
}
