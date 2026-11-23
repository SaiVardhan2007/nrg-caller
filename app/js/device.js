// Permanent per-device id — see supabase/device-tracking.sql.
//
// IPs can't identify a phone (everyone on the same Wi-Fi shares one, mobile
// IPs rotate), so the first time the app runs on a device we generate a
// random id and keep it in three places — localStorage, a long-lived cookie,
// and IndexedDB — so clearing one of them doesn't lose it. It is NOT tied to
// the logged-in user: logging out and in as someone else keeps the same id,
// which is exactly what lets us see "same phone, different profiles".
//
// supabaseClient.js sends it on every request as `x-app-device` (recorded by
// the audit trigger), and logDeviceSession() records each login/app-open with
// the phone model so admins can name devices later (Admin → Devices).

const LS_KEY = "nrg_device_id";
const COOKIE_KEY = "nrg_did";
const IDB_NAME = "nrg_device";
const IDB_STORE = "kv";

const VALID = /^[A-Za-z0-9-]{8,64}$/;

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function readLs() {
  try { return localStorage.getItem(LS_KEY); } catch { return null; }
}
function writeLs(id) {
  try { localStorage.setItem(LS_KEY, id); } catch { /* storage blocked */ }
}
function readCookie() {
  const m = document.cookie.match(new RegExp(`(?:^|; )${COOKIE_KEY}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : null;
}
function writeCookie(id) {
  // ~10 years; browsers may cap it (Safari ~1 year), it's refreshed every load.
  document.cookie = `${COOKIE_KEY}=${encodeURIComponent(id)}; max-age=315360000; path=/; SameSite=Lax`;
}

function idb(mode, fn) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        try {
          const tx = req.result.transaction(IDB_STORE, mode);
          const r = fn(tx.objectStore(IDB_STORE));
          tx.oncomplete = () => resolve(r && "result" in r ? r.result : null);
          tx.onerror = () => resolve(null);
        } catch { resolve(null); }
      };
    } catch { resolve(null); }
  });
}
const readIdb = () => idb("readonly", (s) => s.get("id"));
const writeIdb = (id) => idb("readwrite", (s) => s.put(id, "id"));

// Sync best guess available immediately (localStorage/cookie); the async
// IndexedDB check below can recover an id if both of those were cleared.
let deviceId = [readLs(), readCookie()].find((v) => v && VALID.test(v)) || null;

const ready = (async () => {
  let id = deviceId;
  if (!id) {
    const fromIdb = await readIdb();
    id = fromIdb && VALID.test(fromIdb) ? fromIdb : newId();
  }
  deviceId = id;
  writeLs(id);
  writeCookie(id);
  writeIdb(id);
  return id;
})();

export function deviceIdReady() {
  return ready;
}

export function getDeviceIdSync() {
  return deviceId;
}

// Phone model / platform / browser — best effort. Android Chrome exposes the
// real model via User-Agent Client Hints; iPhones only say "iPhone".
async function collectInfo() {
  const ua = navigator.userAgent || "";
  const info = {
    ua: ua.slice(0, 400),
    screen: `${screen.width}x${screen.height}@${Math.round((window.devicePixelRatio || 1) * 100) / 100}`,
    standalone: window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true,
  };

  try {
    const uad = navigator.userAgentData;
    if (uad?.getHighEntropyValues) {
      const hev = await uad.getHighEntropyValues(["model", "platformVersion", "fullVersionList"]);
      if (hev.model) info.model = hev.model;
      if (hev.platform) info.platform = `${hev.platform}${hev.platformVersion ? " " + hev.platformVersion.split(".")[0] : ""}`;
      const brand = (hev.fullVersionList || uad.brands || [])
        .find((b) => !/Not.?A.?Brand|Chromium/i.test(b.brand));
      if (brand) info.browser = `${brand.brand} ${String(brand.version).split(".")[0]}`;
    }
  } catch { /* not supported */ }

  if (!info.platform) {
    let m;
    if ((m = ua.match(/Android ([\d.]+)/))) info.platform = `Android ${m[1].split(".")[0]}`;
    else if ((m = ua.match(/(iPhone|iPad).*?OS (\d+)/))) info.platform = `iOS ${m[2]}`;
    else if (/Windows/.test(ua)) info.platform = "Windows";
    else if (/Mac OS X/.test(ua)) info.platform = "macOS";
    else if (/Linux/.test(ua)) info.platform = "Linux";
  }
  if (!info.model) {
    let m;
    if ((m = ua.match(/(iPhone|iPad)/))) info.model = m[1];
    else if ((m = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/)) && m[1] !== "K") info.model = m[1].trim();
  }
  if (!info.browser) {
    let m;
    if ((m = ua.match(/(Edg|OPR|SamsungBrowser|Firefox|CriOS|Chrome)\/(\d+)/))) info.browser = `${m[1]} ${m[2]}`;
    else if (/Safari/.test(ua)) info.browser = "Safari";
  }
  return info;
}

// One device_logins row per (page load, user). event: 'login' | 'app_open'.
const loggedThisLoad = new Set();
export async function logDeviceSession(user, event = "app_open") {
  if (!user?.id || loggedThisLoad.has(user.id)) return;
  loggedThisLoad.add(user.id);
  try {
    const [id, info] = await Promise.all([ready, collectInfo()]);
    const { supabase } = await import("./supabaseClient.js");
    const { error } = await supabase.from("device_logins").insert({
      device_id: id,
      user_id: String(user.id),
      user_name: user.user_name,
      event,
      info,
    });
    if (error) console.warn("device log failed:", error.message);
  } catch (err) {
    console.warn("device log failed:", err.message);
  }
}
