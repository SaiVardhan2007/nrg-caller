import { supabase } from "./supabaseClient.js";
import { showToast } from "./utils.js";

/* ======================= USER ACTIVITY REPORT (Outward Stock → Activity) =======================
   Pick a user + IST date range → one PDF with:
     summary of every saved batch (place, books, amount, device, network, who realised it),
     devices used, a plain-English timeline (page opens, logins, saves, reviews, realised marks,
     edits/deletes/reassignments by anyone, other changes made from the profile),
     duplicate checks between batches at the same place on the same day,
     and the full book list of every batch.
   Data comes from the user_activity_report() RPC (supabase/user-activity-report.sql). */

const TZ = "Asia/Kolkata";
const $ = (id) => document.getElementById(id);
let wired = false;

// jsPDF's built-in Helvetica only covers Latin-1: drop emoji etc. and use "Rs" for ₹
const clean = (s) => String(s ?? "").replace(/₹/g, "Rs ").replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/[^\x20-\x7E -ÿ]/g, "").replace(/\s+/g, " ").trim();
const rs = (n) => "Rs " + Math.round(Number(n) || 0).toLocaleString("en-IN");
const num = (n) => (Number(n) || 0).toLocaleString("en-IN");
const tFmt = (ts) => new Date(ts).toLocaleTimeString("en-IN", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true }).toUpperCase();
const dFmt = (ts) => new Date(ts).toLocaleDateString("en-IN", { timeZone: TZ, day: "2-digit", month: "short", year: "numeric" });
const dKey = (ts) => new Date(ts).toLocaleDateString("en-CA", { timeZone: TZ });
const localToday = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const longDate = (d) => new Date(d + "T00:00:00").toLocaleDateString("en-IN", { weekday: "long", day: "2-digit", month: "long", year: "numeric" });

const SECTION_NAMES = {
  "book-stock-entry-section": "Book Entry",
  "book-outward-section": "Outward Stock",
  "book-inward-section": "Inward Stock",
  "book-dashboard-section": "Book Dashboard",
  "book-places-section": "Distribution Places",
  "book-savings-user-section": "Tirtha Nidhi",
  "caller-section": "Caller",
};
const sectionName = (s) => SECTION_NAMES[s] || clean(String(s || "").replace(/-section$/, "").replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())) || "Unknown";
const tableName = (t) => clean(String(t || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()));

export function wireUserActivityReport() {
  if (wired) return;
  wired = true;
  $("bo-activity-btn")?.addEventListener("click", openModal);
  $("user-activity-cancel-btn")?.addEventListener("click", () => $("user-activity-modal").classList.remove("active"));
  $("user-activity-download-btn")?.addEventListener("click", download);
}

async function openModal() {
  const modal = $("user-activity-modal");
  const sel = $("user-activity-user");
  $("user-activity-error").classList.add("hidden");
  const today = localToday();
  $("user-activity-from").value = today;
  $("user-activity-to").value = today;
  modal.classList.add("active");
  if (sel.options.length <= 1) {
    const { data, error } = await supabase.from("users").select("user_name").order("user_name");
    if (error) { showError("Couldn't load users: " + error.message); return; }
    const keep = sel.value;
    sel.innerHTML = '<option value="">Select a user…</option>' +
      (data || []).map((u) => `<option value="${u.user_name.replace(/"/g, "&quot;")}">${u.user_name.replace(/</g, "&lt;")}</option>`).join("");
    sel.value = keep;
  }
}

function showError(msg) {
  const el = $("user-activity-error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

async function download() {
  const user = $("user-activity-user").value;
  const from = $("user-activity-from").value;
  const to = $("user-activity-to").value;
  $("user-activity-error").classList.add("hidden");
  if (!user) return showError("Please select a user.");
  if (!from || !to) return showError("Please choose both dates.");
  if (to < from) return showError("The To date is before the From date.");
  if (!(window.jspdf && window.jspdf.jsPDF)) return showError("The PDF library didn't load. Check the internet connection and try again.");

  const btn = $("user-activity-download-btn");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Preparing…";
  try {
    const { data, error } = await supabase.rpc("user_activity_report", { p_user: user, p_from: from, p_to: to });
    if (error) {
      if (/user_activity_report/.test(error.message || "") && /find|exist|schema cache/i.test(error.message)) {
        return showError("The database part of this feature isn't set up yet (run supabase/user-activity-report.sql).");
      }
      return showError(error.message);
    }
    buildPdf(data);
    $("user-activity-modal").classList.remove("active");
    showToast("Activity report downloaded", "success");
  } catch (e) {
    showError("Couldn't build the report: " + (e?.message || e));
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* ---------------- shape the data ---------------- */

function analyse(d) {
  const user = String(d.user?.user_name || "").replace(/\b\w/g, (c) => c.toUpperCase());
  const devMap = new Map((d.devices || []).map((x) => [x.device_id, x]));
  const devLabel = (id) => {
    if (!id) return "Not recorded";
    const x = devMap.get(id);
    if (!x) return "Unknown device";
    const name = clean(x.name);
    const spec = [clean(x.model), clean(x.platform)].filter(Boolean).join(", ");
    return name ? `${name} - ${spec || "device"}` : spec || "Unnamed device";
  };

  // batches = entries saved in one submission (identical created_at)
  const batches = [];
  const byTs = new Map();
  for (const e of d.entries || []) {
    let b = byTs.get(e.created_at);
    if (!b) {
      b = { ts: e.created_at, area: clean(e.sold_area) || "-", event: clean(e.event) || "-", device_id: e.device_id, ip: e.actor_ip, rows: [], ids: new Set() };
      byTs.set(e.created_at, b);
      batches.push(b);
    }
    b.rows.push(e);
    b.ids.add(e.id);
  }
  batches.sort((a, b) => new Date(a.ts) - new Date(b.ts));
  batches.forEach((b, i) => {
    b.no = i + 1;
    b.lines = b.rows.length;
    b.qty = b.rows.reduce((s, r) => s + (Number(r.quantity) || 0), 0);
    b.amount = b.rows.reduce((s, r) => s + (Number(r.sold_price) || 0) * (Number(r.quantity) || 0), 0);
    // grouped by book + price, in order first entered
    const g = new Map();
    for (const r of b.rows) {
      const k = r.name + "|" + (r.language || "") + "|" + (Number(r.sold_price) || 0);
      if (!g.has(k)) g.set(k, { name: clean(r.name), language: clean(r.language), price: Number(r.sold_price) || 0, qty: 0, lines: 0 });
      const x = g.get(k);
      x.qty += Number(r.quantity) || 0;
      x.lines += 1;
    }
    b.books = [...g.values()];
  });
  const batchOfRow = new Map();
  batches.forEach((b) => b.ids.forEach((id) => batchOfRow.set(id, b)));

  // reviews saved together with a batch (same place, within 30 s)
  const reviews = (d.reviews || []).map((r) => ({ ...r, place: clean(r.place), review: clean(r.review) }));
  for (const r of reviews) {
    const b = batches.find((b) => !b.review && Math.abs(new Date(r.created_at) - new Date(b.ts)) < 30000 && (!r.place || r.place === b.area));
    if (b) { b.review = r.review; r.used = true; }
  }

  // changes to this user's entries → kinds, grouped by actor + kind + 10-minute gaps
  const kindOf = (c) => {
    if (c.op === "DELETE") return "delete";
    const ch = c.changes || {};
    if (ch.sold_by) return "move";
    if (ch.realised) return ch.realised.new ? "realised" : "unrealised";
    return "edit";
  };
  const changeGroups = [];
  for (const c of d.changes || []) {
    const kind = kindOf(c);
    const actor = c.actor_name || (c.device_id ? "Unknown login" : null);
    const key = [kind, actor, c.device_id || "", kind === "move" ? `${c.changes.sold_by.old}>${c.changes.sold_by.new}` : ""].join("|");
    const last = changeGroups[changeGroups.length - 1];
    const g = last && last.key === key && new Date(c.ts) - new Date(last.end) < 10 * 60000 ? last : null;
    const fields = Object.keys(c.changes || {}).filter((f) => f !== "updated_at");
    const amt = c.op === "DELETE" ? (Number(c.changes?.sold_price) || 0) * (Number(c.changes?.quantity) || 0) : 0;
    if (g) {
      g.end = c.ts; g.count++; g.amount += amt;
      fields.forEach((f) => g.fields.add(f));
      const b = batchOfRow.get(c.row_pk); if (b) g.batches.add(b.no);
    } else {
      const b = batchOfRow.get(c.row_pk);
      changeGroups.push({ key, kind, actor, device_id: c.device_id, ip: c.actor_ip, start: c.ts, end: c.ts, count: 1, amount: amt, fields: new Set(fields), batches: new Set(b ? [b.no] : []), move: kind === "move" ? c.changes.sold_by : null });
    }
  }
  // per batch: who realised it, when
  for (const b of batches) {
    const rz = changeGroups.filter((g) => g.kind === "realised" && g.batches.has(b.no));
    b.realised = rz.length
      ? rz.map((g) => `${clean(g.actor) || "?"} ${tFmt(g.start)}${g.end !== g.start && tFmt(g.end) !== tFmt(g.start) ? " - " + tFmt(g.end) : ""}`).join("; ")
      : b.rows.every((r) => r.realised) ? "Yes" : b.rows.some((r) => r.realised) ? "Partly" : "Pending";
  }

  // changes this profile made elsewhere (skip its own entry inserts and review inserts, already shown)
  const ownGroups = [];
  for (const c of d.own_changes || []) {
    if (c.table_name === "book_outward_stock" && c.op === "INSERT") continue;
    if (c.table_name === "book_place_reviews" && c.op === "INSERT") continue;
    if (c.table_name === "book_outward_stock" && (d.changes || []).some((x) => x.row_pk === c.row_pk && x.ts === c.ts)) continue;
    const key = c.table_name + "|" + c.op + "|" + (c.device_id || "");
    const last = ownGroups[ownGroups.length - 1];
    if (last && last.key === key && new Date(c.ts) - new Date(last.end) < 10 * 60000) { last.end = c.ts; last.count++; }
    else ownGroups.push({ key, table: c.table_name, op: c.op, device_id: c.device_id, ip: c.actor_ip, start: c.ts, end: c.ts, count: 1 });
  }

  // duplicate check: batches at the same place on the same day
  const checks = [];
  for (let i = 0; i < batches.length; i++) {
    for (let j = i + 1; j < batches.length; j++) {
      const a = batches[i], b = batches[j];
      if (a.area !== b.area || dKey(a.ts) !== dKey(b.ts)) continue;
      const qa = new Map(a.books.map((x) => [x.name + "|" + x.price, x.qty]));
      let overlap = 0;
      for (const x of b.books) overlap += Math.min(qa.get(x.name + "|" + x.price) || 0, x.qty) * x.price;
      const exact = overlap === a.amount && overlap === b.amount && a.qty === b.qty;
      checks.push({
        a, b, overlap, exact,
        text: exact
          ? `Batch ${b.no} (${tFmt(b.ts)}) is an EXACT DUPLICATE of Batch ${a.no} (${tFmt(a.ts)}) at ${a.area}: same books, prices and quantities (${rs(a.amount)} each). One of them is very likely a mistake.`
          : `Batch ${a.no} (${tFmt(a.ts)}, ${rs(a.amount)}) and Batch ${b.no} (${tFmt(b.ts)}, ${rs(b.amount)}) are both at ${a.area} on ${dFmt(a.ts)}. ${rs(overlap)} of Batch ${b.no} is the same book at the same price as Batch ${a.no}; ${rs(b.amount - overlap)} is different. Not a copy, but please confirm both are real sales (place total ${rs(a.amount + b.amount)}).`,
      });
    }
  }

  // timeline
  const tl = [];
  const push = (ts, text, hl) => tl.push({ ts, text, hl });
  const loginsByDev = new Map();
  for (const l of d.logins || []) {
    loginsByDev.set(l.device_id, (loginsByDev.get(l.device_id) || 0) + 1);
    push(l.ts, `${user} ${l.event === "login" ? "logged in" : "opened the app"} on ${devLabel(l.device_id)}${l.ip ? `, network ${l.ip}` : ""}.`);
  }
  for (const a of d.activity || []) {
    if (a.action === "nav_section") push(a.ts, `${user} opened the ${sectionName(a.section)} page.`);
    else push(a.ts, `${user}: ${clean(a.action.replace(/_/g, " "))}${a.section ? " (" + sectionName(a.section) + ")" : ""}${a.target ? ", " + clean(a.target) : ""}.`);
  }
  for (const b of batches) {
    push(b.ts, `${user} saved Batch ${b.no}: ${b.area} (${b.event}), ${b.lines} lines / ${b.qty} books / ${rs(b.amount)}, from ${devLabel(b.device_id)}${b.ip ? `, network ${b.ip}` : ""}.${b.review ? ` Place review typed: "${b.review}".` : ""}`, true);
  }
  for (const r of reviews.filter((r) => !r.used)) push(r.created_at, `${user} wrote a review for ${r.place || "a place"}: "${r.review}".`);
  for (const g of changeGroups) {
    const who = g.actor ? `${clean(g.actor)} (${devLabel(g.device_id)})` : "A direct database change (not made from the app)";
    const bt = g.batches.size ? ` of Batch ${[...g.batches].sort((a, b) => a - b).join(", ")}` : "";
    const n = `${g.count} entr${g.count === 1 ? "y" : "ies"}`;
    let what;
    if (g.kind === "realised") what = `marked ${n}${bt} as realised`;
    else if (g.kind === "unrealised") what = `removed the realised mark from ${n}${bt}`;
    else if (g.kind === "delete") what = `deleted ${n} (${rs(g.amount)})`;
    else if (g.kind === "move") what = `moved ${n}${bt} from "${clean(g.move.old)}" to "${clean(g.move.new)}"`;
    else what = `edited ${[...g.fields].map((f) => f.replace(/_/g, " ")).join(", ")} on ${n}${bt}`;
    push(g.start, `${who} ${what}${g.end !== g.start && tFmt(g.end) !== tFmt(g.start) ? ` (until ${tFmt(g.end)})` : ""}.`, g.kind === "delete" || g.kind === "move");
  }
  for (const g of ownGroups) {
    const verb = g.op === "INSERT" ? "added" : g.op === "UPDATE" ? "changed" : "deleted";
    push(g.start, `${user} ${verb} ${g.count} record${g.count === 1 ? "" : "s"} in ${tableName(g.table)} from ${devLabel(g.device_id)}${g.end !== g.start && tFmt(g.end) !== tFmt(g.start) ? ` (until ${tFmt(g.end)})` : ""}.`);
  }
  tl.sort((a, b) => new Date(a.ts) - new Date(b.ts));

  // devices table
  const entriesByDev = new Map();
  for (const b of batches) entriesByDev.set(b.device_id || "", (entriesByDev.get(b.device_id || "") || 0) + b.lines);
  const devRows = (d.devices || [])
    .filter((x) => loginsByDev.has(x.device_id) || entriesByDev.has(x.device_id) || ownGroups.some((g) => g.device_id === x.device_id))
    .map((x) => [devLabel(x.device_id), clean([x.browser, x.screen].filter(Boolean).join(", ")), dFmt(x.first_seen), String(loginsByDev.get(x.device_id) || 0), String(entriesByDev.get(x.device_id) || 0), clean(x.last_user)]);
  const others = [...new Set(changeGroups.filter((g) => g.actor && g.device_id).map((g) => `${clean(g.actor)} on ${devLabel(g.device_id)}`))];

  return { user, batches, tl, checks, devRows, others, devLabel, multiDay: d.from !== d.to };
}

/* ---------------- draw the PDF ---------------- */

function buildPdf(d) {
  const A = analyse(d);
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const W = doc.internal.pageSize.getWidth();
  const M = 36;
  const HEAD = [47, 62, 85], ALT = [242, 244, 247], HL = [255, 244, 214], TOT = [221, 227, 236];
  let y = 40;

  const heading = (text) => {
    if (y > doc.internal.pageSize.getHeight() - 80) { doc.addPage(); y = 40; }
    doc.setFont("helvetica", "bolditalic"); doc.setFontSize(11); doc.setTextColor(20);
    y += 10; doc.text(text, M, y); y += 5;
  };
  const para = (text, size = 8, color = 40) => {
    doc.setFont("helvetica", "normal"); doc.setFontSize(size);
    if (Array.isArray(color)) doc.setTextColor(...color); else doc.setTextColor(color);
    const lines = doc.splitTextToSize(clean(text), W - 2 * M);
    if (y + lines.length * size * 1.25 > doc.internal.pageSize.getHeight() - 30) { doc.addPage(); y = 40; }
    doc.text(lines, M, y + size); y += lines.length * size * 1.25 + 4;
  };
  const table = (head, body, opts = {}) => {
    doc.autoTable({
      startY: y, head: [head], body, margin: { left: M, right: M },
      theme: "grid",
      styles: { font: "helvetica", fontSize: opts.fs || 7.5, cellPadding: 2.4, lineColor: [200, 204, 210], lineWidth: 0.4, textColor: 30, overflow: "linebreak" },
      headStyles: { fillColor: HEAD, textColor: 255, fontStyle: "bold" },
      alternateRowStyles: { fillColor: ALT },
      columnStyles: opts.cols || {},
      didParseCell: (h) => {
        if (h.section !== "body") return;
        if (opts.totalLast && h.row.index === body.length - 1) { h.cell.styles.fontStyle = "bold"; h.cell.styles.fillColor = TOT; }
        if (opts.hl && opts.hl.has(h.row.index)) h.cell.styles.fillColor = HL;
      },
    });
    y = doc.lastAutoTable.finalY + 10;
  };

  // title
  doc.setFont("helvetica", "bold"); doc.setFontSize(15); doc.setTextColor(20);
  doc.text(`${clean(A.user)}: Activity Report`, W / 2, y, { align: "center" }); y += 14;
  doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.setTextColor(90);
  const range = d.from === d.to ? longDate(d.from) : `${longDate(d.from)} to ${longDate(d.to)}`;
  doc.text(`${range}  |  Role: ${clean(d.user?.role) || "-"}  |  All times IST  |  Generated ${new Date().toLocaleString("en-IN", { timeZone: TZ })}`, W / 2, y, { align: "center" });
  y += 16;

  // summary
  heading("Summary of entries");
  if (!A.batches.length) {
    para(`No book entries were saved under ${A.user} in this period.`);
  } else {
    const body = A.batches.map((b) => [String(b.no), (A.multiDay ? dFmt(b.ts) + " " : "") + tFmt(b.ts), b.area, String(b.lines), String(b.qty), rs(b.amount), A.devLabel(b.device_id), b.ip || "-", b.realised]);
    const tq = A.batches.reduce((s, b) => s + b.qty, 0), ta = A.batches.reduce((s, b) => s + b.amount, 0), tlns = A.batches.reduce((s, b) => s + b.lines, 0);
    body.push(["", "", "Total", num(tlns), num(tq), rs(ta), "", "", ""]);
    table(["Batch", "Saved at", "Place", "Lines", "Books", "Amount", "Device", "Network (IP)", "Realised"], body, {
      totalLast: true, fs: 7,
      cols: { 0: { cellWidth: 28, halign: "center" }, 1: { cellWidth: A.multiDay ? 70 : 52 }, 3: { cellWidth: 28, halign: "center" }, 4: { cellWidth: 30, halign: "center" }, 5: { cellWidth: 48 } },
    });
    // per-place totals when a place has more than one batch
    const byPlace = new Map();
    A.batches.forEach((b) => byPlace.set(b.area, (byPlace.get(b.area) || []).concat(b)));
    const multi = [...byPlace.entries()].filter(([, v]) => v.length > 1);
    if (multi.length) para("Places with more than one batch: " + multi.map(([p, v]) => `${p} = ${rs(v.reduce((s, b) => s + b.amount, 0))} (Batch ${v.map((b) => b.no).join(" + ")})`).join("; ") + ".", 8, 20);
  }

  // devices
  heading("Devices used by this profile");
  if (A.devRows.length) {
    table(["Device", "Browser / screen", "First seen", "Logins / app opens", "Entries saved", "Last profile on device"], A.devRows, { fs: 7 });
  } else para("No device records in this period.");
  if (A.others.length) para("Other logins that changed this user's entries: " + A.others.join("; ") + ".", 7.5, 60);

  // checks
  heading("Duplicate check");
  if (!A.checks.length) para(A.batches.length > 1 ? "No two batches were saved at the same place on the same day, so there is nothing that looks like a double entry." : "Only one batch or none, so there is nothing to compare.");
  else A.checks.forEach((c) => para(c.text, 8, c.exact ? [170, 0, 0] : 20));

  // timeline
  heading("Timeline of activity");
  if (A.tl.length) {
    const hl = new Set(A.tl.map((t, i) => (t.hl ? i : -1)).filter((i) => i >= 0));
    table(["Time", "Activity"], A.tl.map((t) => [(A.multiDay ? dFmt(t.ts) + "\n" : "") + tFmt(t.ts), clean(t.text)]), { hl, cols: { 0: { cellWidth: A.multiDay ? 64 : 58 } } });
  } else para("No activity recorded in this period.");
  const since = d.activity_since ? dKey(d.activity_since) : null;
  if (since && d.from < since) para(`Note: page-open history is only kept for about a week (available from ${dFmt(d.activity_since)}), so page opens before that date are not shown. Logins, saves, edits and deletes are kept for 90 days.`, 7, 110);

  // book lists
  if (A.batches.length) {
    heading("Books entered (grouped by book and price, in the order first entered)");
    for (const b of A.batches) {
      if (y > doc.internal.pageSize.getHeight() - 90) { doc.addPage(); y = 40; }
      doc.setFont("helvetica", "bold"); doc.setFontSize(8.5); doc.setTextColor(20);
      y += 6; doc.text(`Batch ${b.no}: ${A.multiDay ? dFmt(b.ts) + ", " : ""}${tFmt(b.ts)}, ${b.area}`, M, y); y += 4;
      const body = b.books.map((x, i) => [String(i + 1), x.name, x.language || "-", num(x.price), String(x.qty), num(x.price * x.qty)]);
      body.push(["", "Total", "", "", num(b.qty), rs(b.amount)]);
      table(["#", "Book", "Language", "Price", "Qty", "Amount"], body, {
        totalLast: true, fs: 7,
        cols: { 0: { cellWidth: 20, halign: "center" }, 2: { cellWidth: 70 }, 3: { cellWidth: 44, halign: "right" }, 4: { cellWidth: 30, halign: "center" }, 5: { cellWidth: 56, halign: "right" } },
      });
    }
    para("Rs 0 lines are free giveaways. Each batch was saved in one submission, so all its lines share the same time.", 7, 110);
  }

  // page numbers
  const pages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i); doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.setTextColor(130);
    doc.text(`${clean(A.user)}  |  ${range}  |  Page ${i} of ${pages}`, W / 2, doc.internal.pageSize.getHeight() - 16, { align: "center" });
  }
  const safe = clean(A.user).replace(/[^A-Za-z0-9]+/g, "_");
  doc.save(`Activity_${safe}_${d.from}${d.to !== d.from ? "_to_" + d.to : ""}.pdf`);
}

// exported for a headless test render
export const _test = { analyse, buildPdf };
