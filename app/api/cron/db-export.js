// Vercel Cron entry point for the full-database backup email.
//
// Replaces the old "ping on admin page load, hope 7 days passed" trigger
// (app/js/admin.js maybeRunWeeklyDbExport) with a precise daily schedule —
// see vercel.json for the cron expression.
//
// Both the workbook build AND the SMTP send happen right here in this Node
// function. It used to call the Supabase `weekly-db-export` Edge Function to
// send the mail, but that function kept dying with WORKER_RESOURCE_LIMIT —
// not because it builds the file (it doesn't, this does), but because just
// receiving/relaying the ~5MB base64 attachment and running the SMTP client
// inside Deno's isolate was itself enough to blow the resource ceiling as the
// database grew. A Vercel Node function has real memory/CPU headroom, so it
// builds the workbook, emails it directly via SMTP, and records the last-run
// timestamp — no Edge Function in the path at all.
//
// Vercel automatically sends `Authorization: Bearer <CRON_SECRET>` on
// cron-triggered requests when the CRON_SECRET env var is set — this checks
// that header so the endpoint can't be triggered by anyone else who finds
// the URL.
//
// Required Vercel env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
// CRON_SECRET, SMTP_HOST (defaults to smtp.gmail.com), SMTP_PORT (defaults
// to 465), SMTP_USER, SMTP_PASS (a Gmail App Password), DB_EXPORT_TO.

const XLSX = require("xlsx");
const nodemailer = require("nodemailer");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || "465");
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const DB_EXPORT_TO = process.env.DB_EXPORT_TO;

const LAST_RUN_KEY = "weekly_db_export_last_run";

async function fetchAllRows(table) {
  const pageSize = 1000;
  let from = 0;
  const rows = [];
  while (true) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/${table}?select=*&offset=${from}&limit=${pageSize}`,
      { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } }
    );
    if (!res.ok) throw new Error(`${table}: ${res.status} ${await res.text()}`);
    const data = await res.json();
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

// ---- Yatra registration media (photos + payment screenshots) ----
// Registrations come in through the public register.html page and their
// image files live in the Supabase Storage bucket below (the database only
// holds the paths, so the .xlsx alone doesn't contain the pictures). Each
// daily run emails every file that hasn't been backed up yet — the first run
// sends everything uploaded so far, after that only the new ones — in
// batches that stay under Gmail's 25 MB message limit, and stamps
// media_backed_up_at on a registration only once its mail was accepted.
const MEDIA_BUCKET = "yatra-registrations";
const MEDIA_BATCH_BYTES = 14 * 1024 * 1024; // raw bytes; base64 inflates ~1.37x
const MEDIA_MAX_BATCHES = 6;               // per run; the rest goes out tomorrow

const sbHeaders = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
const safe = (t) => String(t || "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "x";

async function backupRegistrationMedia(transporter, today) {
  const regRes = await fetch(
    `${SUPABASE_URL}/rest/v1/yatra_registrations?select=id,yatra_id,name,phone,photo_path,aadhar_path,payment_path,created_at&media_backed_up_at=is.null&order=created_at.asc&limit=300`,
    { headers: sbHeaders }
  );
  if (!regRes.ok) throw new Error(`registrations: ${regRes.status} ${await regRes.text()}`);
  const regs = await regRes.json();
  if (!regs.length) return { registrations: 0, files: 0, emails: 0 };

  const yRes = await fetch(`${SUPABASE_URL}/rest/v1/yatras?select=id,name`, { headers: sbHeaders });
  const yatraName = Object.fromEntries(((yRes.ok ? await yRes.json() : []) || []).map((y) => [y.id, y.name]));

  const download = async (path) => {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${MEDIA_BUCKET}/${path}`, { headers: sbHeaders });
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  };

  // group registrations into batches by size (a registration's files stay together)
  const batches = [];
  let cur = { regs: [], attachments: [], bytes: 0 };
  for (const r of regs) {
    const files = [];
    try {
      for (const [kind, path] of [["photo", r.photo_path], ["aadhaar", r.aadhar_path], ["payment", r.payment_path]]) {
        if (!path) continue;
        const content = await download(path);
        const ext = (path.match(/\.(\w+)$/) || [, "jpg"])[1];
        files.push({ filename: `${safe(yatraName[r.yatra_id])}_${safe(r.name)}_${r.phone}_${kind}.${ext}`, content });
      }
    } catch (err) {
      console.warn(`media for registration ${r.id} skipped:`, err.message);
      continue; // stays un-stamped, retried tomorrow
    }
    const size = files.reduce((n, f) => n + f.content.length, 0);
    if (cur.regs.length && cur.bytes + size > MEDIA_BATCH_BYTES) {
      batches.push(cur);
      if (batches.length >= MEDIA_MAX_BATCHES) { cur = null; break; }
      cur = { regs: [], attachments: [], bytes: 0 };
    }
    cur.regs.push(r);
    cur.attachments.push(...files);
    cur.bytes += size;
  }
  if (cur && cur.regs.length) batches.push(cur);

  let files = 0, sent = 0;
  for (let i = 0; i < batches.length; i++) {
    const b = batches[i];
    await transporter.sendMail({
      from: SMTP_USER,
      to: DB_EXPORT_TO,
      subject: `NRG Caller — Yatra registration photos, Aadhaar & payment screenshots (${today}) ${i + 1}/${batches.length}`,
      text:
        `Automated daily media backup: the photos, Aadhaar photos and payment screenshots of ${b.regs.length} yatra registration(s) ` +
        `not backed up before. File names are Yatra_Name_Phone_photo/aadhaar/payment.`,
      attachments: b.attachments,
    });
    await fetch(`${SUPABASE_URL}/rest/v1/yatra_registrations?id=in.(${b.regs.map((r) => r.id).join(",")})`, {
      method: "PATCH",
      headers: { ...sbHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ media_backed_up_at: new Date().toISOString() }),
    });
    files += b.attachments.length;
    sent += b.regs.length;
  }
  return { registrations: sent, files, emails: batches.length };
}

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: "unauthorized" });
  }

  try {
    // Two triggers can fire this (Supabase pg_cron at exactly 20:30 IST, and
    // Vercel's cron, which on the Hobby plan runs at an arbitrary minute of
    // the scheduled hour). Whichever comes second must not send a duplicate.
    const force = String((req.query && req.query.force) || "") === "1";
    if (!force) {
      const lr = await fetch(`${SUPABASE_URL}/rest/v1/settings?select=value&key=eq.${LAST_RUN_KEY}`, {
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
      });
      const [row] = lr.ok ? await lr.json() : [];
      const last = row ? Date.parse(row.value) : NaN;
      if (!Number.isNaN(last) && Date.now() - last < 12 * 3600 * 1000) {
        return res.status(200).json({ ok: true, skipped: "already sent in the last 12h" });
      }
    }

    if (!SMTP_USER || !SMTP_PASS) {
      return res.status(500).json({ error: "SMTP_USER/SMTP_PASS Vercel env vars are not set" });
    }
    if (!DB_EXPORT_TO) {
      return res.status(500).json({ error: "DB_EXPORT_TO Vercel env var is not set" });
    }

    const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/list_app_tables`, {
      method: "POST",
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
      body: "{}",
    });
    const tables = await rpcRes.json();

    const wb = XLSX.utils.book_new();
    let rowCount = 0;
    for (const table of tables) {
      let rows = [];
      try {
        rows = await fetchAllRows(table);
      } catch (err) {
        console.warn(`Could not fetch ${table}:`, err.message);
      }
      rowCount += rows.length;
      const aoa = rows.length
        ? [Object.keys(rows[0]), ...rows.map((row) => Object.keys(rows[0]).map((h) => {
            const v = row[h];
            return v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : v;
          }))]
        : [["(empty)"]];
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      XLSX.utils.book_append_sheet(wb, ws, table.slice(0, 31));
    }

    const buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const today = new Date().toISOString().slice(0, 10);

    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });

    await transporter.sendMail({
      from: SMTP_USER,
      to: DB_EXPORT_TO,
      subject: `NRG Caller — Full Database Backup (${today})`,
      text:
        `Automated daily backup from the NRG Caller app.\n\n` +
        `Attached is a full export of every table in the database as of ${today} ` +
        `(${tables.length} tables, ${rowCount} rows total), one sheet per table, in Excel format.`,
      attachments: [{
        filename: `NRG_Caller_Full_DB_${today}.xlsx`,
        content: buffer,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }],
    });

    const lastRunRes = await fetch(`${SUPABASE_URL}/rest/v1/settings?on_conflict=key`, {
      method: "POST",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify({ key: LAST_RUN_KEY, value: new Date().toISOString() }),
    });

    if (!lastRunRes.ok) console.error("could not record last run:", lastRunRes.status, await lastRunRes.text());

    // The database mail is already out and recorded; a media problem is reported
    // but must not undo that (un-stamped registrations simply retry tomorrow).
    let media;
    try {
      media = await backupRegistrationMedia(transporter, today);
    } catch (err) {
      console.error("media backup error:", err);
      media = { error: String(err.message || err) };
    }

    return res.status(200).json({ ok: true, tables: tables.length, rows: rowCount, media });
  } catch (err) {
    console.error("cron db-export error:", err);
    return res.status(500).json({ error: String(err.message || err) });
  }
};

module.exports.config = { maxDuration: 60 };
module.exports.backupRegistrationMedia = backupRegistrationMedia; // exposed for testing
