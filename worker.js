// Toggl Track dashboard as a Cloudflare Worker (port of toggl_dashboard.py).
//
// GET /            last 14 days (cached ~10 min)
// GET /?days=30    1..366 days (days=1 = today's day view)
// GET /?day=2026-09-28  day view for one date within the last 366 days
// GET /?tag=Name   filter every view to entries with that tag ("(no tag)" = untagged)
// GET /?refresh=1  bypass cache
// GET /?sample=1   fake data, no API call
//
// Toggl's API only returns the last ~3 months (API_DAYS). A daily cron copies that window
// into ARCHIVE_KV (no expiry), so older days are read from the archive.
//
// Read-only: only GET requests to Toggl. Token = Worker secret TOGGL_API_TOKEN.
// Protected by Cloudflare Access; the Worker also verifies the Access JWT
// (defense in depth) unless ALLOW_NO_ACCESS="1" (local dev only).

const API = "https://api.track.toggl.com/api/v9";
const DEFAULT_COLOR = "#8a8f98";
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const CACHE_TTL = 600; // seconds, time entries
const PROJECTS_TTL = 86400; // seconds, project names/colors
const API_DAYS = 90; // window Toggl's API serves; older days come from the archive
const MAX_DAYS = 366; // longest range / oldest day the dashboard offers
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86400e3;
const NO_TAG = "(no tag)";

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

export default {
  async fetch(req, env, ctx) {
    if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
    const url = new URL(req.url);
    if (url.pathname === "/favicon.ico") return new Response(null, { status: 404 });
    if (url.pathname !== "/") return new Response("Not found", { status: 404 });

    if (env.ALLOW_NO_ACCESS !== "1") {
      const why = await verifyAccess(req, env);
      if (why) {
        console.log("access denied:", why); // visible in `npx wrangler tail`
        return new Response("Forbidden", { status: 403 });
      }
    }

    const days = clampDays(url.searchParams.get("days"));
    const off = offsetMs(env);
    // "Local" time = UTC ms shifted by offset; read with getUTC*().
    const todayLocal = Math.floor((Date.now() + off) / DAY_MS) * DAY_MS;
    const startLocal = todayLocal - (days - 1) * DAY_MS;
    const endLocal = todayLocal + DAY_MS;
    const apiStartLocal = todayLocal - (API_DAYS - 1) * DAY_MS;
    const day = url.searchParams.has("day") ? parseDay(url.searchParams.get("day"), todayLocal) : days === 1 ? todayLocal : null;
    // Oldest day this view needs (day view compares with the 365 days before it,
    // range view with the same-length period before it).
    const prevStartLocal = startLocal - days * DAY_MS;
    const needLocal = day !== null ? day - 365 * DAY_MS : prevStartLocal;

    let data;
    try {
      if (url.searchParams.get("sample") === "1") {
        // 2 × MAX_DAYS so the longest range also has a previous period to compare with.
        data = { ...sampleData(todayLocal - (2 * MAX_DAYS - 1) * DAY_MS - off, endLocal - off), fetchedAt: Date.now(), cached: false };
      } else {
        if (!env.TOGGL_API_TOKEN) throw new HttpError(500, "TOGGL_API_TOKEN secret not set.");
        // Always API_DAYS; every range is sliced from the same cached fetch.
        data = await getData(env, ctx, apiStartLocal - off, endLocal - off,
          url.searchParams.get("refresh") === "1");
        // Archive is never fatal: without it, old days just show as empty.
        const arch = await loadArchive(env, needLocal < apiStartLocal ? needLocal : null, apiStartLocal, off)
          .catch((e) => ({ entries: [], projects: {}, meta: null, error: e.message }));
        data = mergeArchive(data, arch);
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 502;
      return page(errorHtml(e.message || "Unexpected error", quotaHtml(lastQuota, off)), status >= 500 ? status : 502);
    }

    const all = normalize(data.entries, data.projects, off);
    const quota = quotaHtml(lastQuota, off);
    // Tag filter: applies to the whole page. f.tags = tags offered as filter links (from unfiltered view).
    const tag = (url.searchParams.get("tag") || "").slice(0, 200) || null;
    const allF = tag ? all.filter((r) => (tag === NO_TAG ? !r.tags.length : r.tags.includes(tag))) : all;
    const f = { tag, tags: [] };
    const inView = day !== null ? (r) => r.start >= day && r.start < day + DAY_MS : (r) => r.start >= startLocal;
    f.tags = groupTags(all.filter(inView)).map((t) => t.label);
    const rows = allF.filter(inView);
    // How far back data actually reaches (unfiltered, so a tag with no old entries still counts as covered).
    const dataFrom = all.length ? all[0].start : null;
    if (day !== null) return page(renderDay(rows, allF, day, todayLocal, off, data, quota, f, dataFrom));
    const prev = { start: prevStartLocal, rows: allF.filter((r) => r.start >= prevStartLocal && r.start < startLocal), dataFrom };
    return page(render(rows, startLocal, days, off, data, quota, f, prev));
  },

  // Cron (wrangler.toml [triggers]): copy the API window into the archive.
  // Throws on failure so the run shows as failed in the Cloudflare dashboard.
  async scheduled(event, env, ctx) {
    const r = await syncArchive(env, ctx);
    console.log("archive sync:", JSON.stringify(r));
  },
};

const offsetMs = (env) => Number(env.TOGGL_UTC_OFFSET ?? "7") * 3600e3;

// ---------- data ----------

function clampDays(v) {
  const n = parseInt(v ?? "14", 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), MAX_DAYS) : 14;
}

// "2026-09-28" -> local day start ms, clamped to the cached window (last MAX_DAYS days).
// Invalid -> today.
function parseDay(v, todayLocal) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || "");
  const d = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  if (!Number.isFinite(d)) return todayLocal;
  return Math.min(Math.max(d, todayLocal - (MAX_DAYS - 1) * DAY_MS), todayLocal);
}

// Storage: per-isolate memory, then KV if bound as CACHE_KV (survives across isolates),
// else Cache API (no-op on workers.dev). Values kept STALE_TTL so old data can be shown
// when Toggl refuses (quota used up); freshness is checked via fetchedAt, not storage expiry.
const STALE_TTL = 7 * 86400;
const memCache = new Map();

async function loadStored(env, key, ttl) {
  const m = memCache.get(key);
  if (m && Date.now() - m.fetchedAt < ttl * 1000) return m;
  let d = null;
  if (env.CACHE_KV) d = await env.CACHE_KV.get(key, "json");
  else { const res = await caches.default.match(key); if (res) d = await res.json(); }
  const best = d && (!m || d.fetchedAt > m.fetchedAt) ? d : m;
  if (best) memCache.set(key, best);
  return best || null;
}

function saveStored(env, ctx, key, d) {
  memCache.set(key, d);
  const body = JSON.stringify(d);
  ctx.waitUntil((env.CACHE_KV
    ? env.CACHE_KV.put(key, body, { expirationTtl: STALE_TTL })
    : caches.default.put(key, new Response(body, {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${STALE_TTL}` },
    }))).catch((e) => console.log("cache save failed:", e.message)));
}

// Fresh hit -> cached. Else call Toggl, unless quota is known used up. On failure,
// fall back to old stored data (flagged stale) instead of an error page.
async function cached(env, ctx, key, ttl, refresh, load) {
  const old = await loadStored(env, key, ttl);
  if (old && !refresh && Date.now() - old.fetchedAt < ttl * 1000) return { ...old, cached: true };
  const out = quotaWait();
  if (out) {
    if (old) return { ...old, cached: true, stale: `Toggl API quota used up, resets in ${out}` };
    throw new HttpError(502, `Toggl API quota used up, resets in ${out}. No cached data yet.`);
  }
  try {
    const d = { value: await load(), fetchedAt: Date.now() };
    saveStored(env, ctx, key, d);
    return { ...d, cached: false };
  } catch (e) {
    if (old) return { ...old, cached: true, stale: e.message };
    throw e;
  } finally {
    if (lastQuota?.dirty) { lastQuota.dirty = false; saveStored(env, ctx, QUOTA_KEY, lastQuota); }
  }
}

// Entries: 1 Toggl call per CACHE_TTL for all ranges. Projects: cached PROJECTS_TTL,
// refetched early only when an entry references an unknown project id.
async function getData(env, ctx, startUtc, endUtc, refresh) {
  const token = env.TOGGL_API_TOKEN;
  if (!lastQuota) lastQuota = await loadStored(env, QUOTA_KEY, 0);
  const e = await cached(env, ctx, "https://toggl-cache.internal/v3/entries", CACHE_TTL, refresh,
    () => fetchEntries(token, startUtc, endUtc));
  const pKey = "https://toggl-cache.internal/v3/projects";
  const loadP = () => apiGet("/me/projects", token).then(projectMap);
  // Projects are cosmetic (names/colors): never fail the page over them.
  let p = await cached(env, ctx, pKey, PROJECTS_TTL, false, loadP).catch(() => ({ value: {} }));
  if (!e.stale && e.value.some((x) => x.project_id && !p.value[x.project_id])) {
    p = await cached(env, ctx, pKey, PROJECTS_TTL, true, loadP).catch(() => p);
  }
  return { entries: e.value, projects: p.value, fetchedAt: e.fetchedAt, cached: e.cached, stale: e.stale };
}

// ---------- archive ----------
// ARCHIVE_KV (no expiry): one key per local month with that month's finished entries,
// plus every project name/color ever seen (so deleted projects keep their labels).
// Inside the API window the archive mirrors Toggl (edits/deletes applied on each sync);
// older months are frozen. Entries are trimmed to the fields the dashboard uses.
const ARCHIVE_MONTH = "archive:entries:"; // + "2026-08"
const ARCHIVE_PROJECTS = "archive:projects";
const ARCHIVE_META = "archive:meta"; // { lastSync, windowStart, entries }

const monthKey = (localMs) => { const d = new Date(localMs); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`; };

// Month keys from local ms a to b, inclusive.
function monthsBetween(a, b) {
  const idx = (ms) => { const d = new Date(ms); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
  const out = [];
  for (let i = idx(a); i <= idx(b); i++) out.push(`${Math.floor(i / 12)}-${pad((i % 12) + 1)}`);
  return out;
}

const trimEntry = (e) => ({ id: e.id, start: e.start, duration: e.duration, project_id: e.project_id ?? null,
  description: e.description || "", tags: Array.isArray(e.tags) ? e.tags : [] });
const byStart = (a, b) => Date.parse(a.start) - Date.parse(b.start) || (a.id ?? 0) - (b.id ?? 0);

// Fetch the API window fresh and write it into the archive. Only changed keys are written.
async function syncArchive(env, ctx) {
  const kv = env.ARCHIVE_KV;
  if (!kv) throw new Error("ARCHIVE_KV not bound.");
  if (!env.TOGGL_API_TOKEN) throw new Error("TOGGL_API_TOKEN secret not set.");
  const off = offsetMs(env);
  const todayLocal = Math.floor((Date.now() + off) / DAY_MS) * DAY_MS;
  const winStartLocal = todayLocal - (API_DAYS - 1) * DAY_MS;
  const winStart = winStartLocal - off; // UTC ms
  // Same window/cache key as the page, so this also refreshes the page cache.
  const data = await getData(env, ctx, winStart, todayLocal + DAY_MS - off, true);
  if (data.cached) throw new Error(`Toggl refused refresh (${data.stale}); archive unchanged.`);

  const done = data.entries.filter((e) => e.duration >= 0).map(trimEntry); // skip the running entry
  const months = monthsBetween(winStartLocal, todayLocal);
  const fresh = new Map(months.map((k) => [k, []]));
  for (const e of done) fresh.get(monthKey(Date.parse(e.start) + off))?.push(e);
  const old = await Promise.all(months.map((k) => kv.get(ARCHIVE_MONTH + k, "json")));
  // Guard: an empty API answer must not wipe a populated archive window.
  if (!done.length && old.some((l) => l?.some((e) => Date.parse(e.start) >= winStart))) {
    throw new Error("Toggl returned no entries but the archive has some in the API window; not wiping.");
  }

  let writes = 0;
  for (const [i, k] of months.entries()) {
    const prev = old[i] || [];
    // Before the window: keep archived (API can't see them). Inside: Toggl's current version.
    const next = [...prev.filter((e) => Date.parse(e.start) < winStart), ...fresh.get(k)].sort(byStart);
    if (JSON.stringify(next) === JSON.stringify(prev)) continue;
    await kv.put(ARCHIVE_MONTH + k, JSON.stringify(next));
    writes++;
  }
  const oldP = (await kv.get(ARCHIVE_PROJECTS, "json")) || {};
  const nextP = { ...oldP, ...data.projects };
  if (JSON.stringify(nextP) !== JSON.stringify(oldP)) { await kv.put(ARCHIVE_PROJECTS, JSON.stringify(nextP)); writes++; }
  await kv.put(ARCHIVE_META, JSON.stringify({ lastSync: Date.now(), windowStart: winStart, entries: done.length }));
  return { months, entries: done.length, writes: writes + 1 };
}

// Per-isolate memo for archive reads (old months rarely change).
const archiveMem = new Map();
async function archiveGet(env, key) {
  const m = archiveMem.get(key);
  if (m && Date.now() - m.at < CACHE_TTL * 1000) return m.value;
  const value = await env.ARCHIVE_KV.get(key, "json");
  archiveMem.set(key, { at: Date.now(), value });
  return value;
}

// Sync status always; entries with fromLocal <= start < toLocal only when fromLocal is given.
async function loadArchive(env, fromLocal, toLocal, off) {
  if (!env.ARCHIVE_KV) return { entries: [], projects: {}, meta: null, unbound: true };
  const months = fromLocal === null ? [] : monthsBetween(fromLocal, toLocal);
  const [meta, projects, ...lists] = await Promise.all([archiveGet(env, ARCHIVE_META),
    months.length ? archiveGet(env, ARCHIVE_PROJECTS) : null, ...months.map((k) => archiveGet(env, ARCHIVE_MONTH + k))]);
  const entries = lists.flatMap((l) => l || []).filter((e) => {
    const t = Date.parse(e.start) + off;
    return t >= fromLocal && t < toLocal;
  });
  return { entries, projects: projects || {}, meta };
}

// Archive + live: live wins on duplicate ids (a stale live cache can overlap the archive).
function mergeArchive(data, arch) {
  const live = new Set(data.entries.map((e) => e.id));
  return { ...data, entries: [...arch.entries.filter((e) => !live.has(e.id)), ...data.entries],
    projects: { ...arch.projects, ...data.projects }, archive: arch };
}

// /me/time_entries returns at most ENTRY_CAP entries per call (newest first; seen live:
// exactly 1000 for a ~1030-entry window). Fetch in FETCH_PARTS slices (~12 entries/day ->
// ~550 per 45 days); a slice that still hits the cap is halved again. Deduped by id.
const ENTRY_CAP = 1000;
const FETCH_PARTS = 2;
async function fetchEntries(token, startUtc, endUtc) {
  const slice = async (a, b, depth) => {
    const x = (await apiGet("/me/time_entries", token, {
      // +1s overlap so an entry starting exactly on a slice boundary isn't missed (dedup below).
      start_date: new Date(a).toISOString(), end_date: new Date(b + 1000).toISOString() })) || [];
    if (x.length < ENTRY_CAP) return x;
    if (b - a <= DAY_MS || depth >= 6) throw new HttpError(502, `Toggl returned ${x.length}+ entries for one slice; data would be incomplete.`);
    const mid = a + Math.floor((b - a) / 2);
    return [...await slice(a, mid, depth + 1), ...await slice(mid, b, depth + 1)];
  };
  const step = Math.ceil((endUtc - startUtc) / FETCH_PARTS);
  const parts = [];
  for (let a = startUtc; a < endUtc; a += step) parts.push(await slice(a, Math.min(a + step, endUtc), 0));
  const seen = new Set();
  return parts.flat().filter((e) => !seen.has(e.id) && seen.add(e.id));
}

// Toggl API quota, from response headers of the last real Toggl call
// (X-Toggl-Quota-Remaining / -Resets-In, seconds). Other quota/rate-limit headers kept raw.
const QUOTA_KEY = "https://toggl-cache.internal/v3/quota";
let lastQuota = null; // { fetchedAt, remaining, resetsIn, raw, dirty? }

function readQuota(res) {
  const raw = {};
  for (const [k, v] of res.headers) if (/quota|ratelimit|rate-limit|retry-after/i.test(k)) raw[k] = v;
  const num = (k) => { const v = res.headers.get(k); return v !== null && Number.isFinite(Number(v)) ? Number(v) : null; };
  lastQuota = { fetchedAt: Date.now(), remaining: num("x-toggl-quota-remaining"),
    resetsIn: num("x-toggl-quota-resets-in") ?? num("retry-after"), raw, dirty: true };
}

// "16m" if quota is known used up and not yet reset, else null.
function quotaWait() {
  const q = lastQuota;
  if (!q || q.remaining !== 0 || q.resetsIn === null) return null;
  const left = q.fetchedAt + q.resetsIn * 1000 - Date.now();
  return left > 0 ? `${Math.ceil(left / 60e3)}m` : null;
}

async function apiGet(path, token, params) {
  const qs = params ? "?" + new URLSearchParams(params) : "";
  console.log("toggl GET", path); // each line = 1 Toggl API quota unit
  const res = await fetch(API + path + qs, {
    headers: { Authorization: "Basic " + btoa(`${token}:api_token`), Accept: "application/json" },
  });
  readQuota(res);
  if (!res.ok) {
    const msg = {
      401: "401: token rejected. Check TOGGL_API_TOKEN.",
      402: "402: Toggl API quota used up. Wait for reset.",
      403: "403: token rejected or no access.",
      429: "429: Toggl rate limit hit. Wait a bit and retry.",
    }[res.status] || `Toggl HTTP ${res.status}`;
    throw new HttpError(502, msg);
  }
  return res.json();
}

function projectMap(list) {
  const projects = {};
  for (const p of list || []) projects[p.id] = { name: p.name, color: p.color };
  return projects;
}

function sampleData(startUtc, endUtc) {
  // Clearly fake entries for testing the layout. Seeded PRNG (mulberry32).
  let s = 42;
  const rnd = () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const projects = {
    1: { name: "Project Alpha", color: "#4c78a8" },
    2: { name: "Project Beta", color: "#f58518" },
    3: { name: "Admin", color: "#54a24b" },
  };
  const tasks = ["Task A", "Task B", "Task C", "Meeting", "Review", ""];
  // Tags follow projects (like real data); a few untagged / multi-tag entries.
  const tagOf = { 1: ["Tag X"], 2: ["Tag Y"], 3: ["Tag Z"] };
  const entries = [];
  for (let day = startUtc; day < endUtc; day += DAY_MS) {
    let t = day + 8 * 3600e3;
    for (let i = int(0, 6); i > 0; i--) {
      const secs = int(15, 90) * 60;
      if (t > Date.now()) break; // no future entries; one spanning now = running
      const pid = pick([1, 1, 2, 3, null]);
      entries.push({ start: new Date(t).toISOString(), duration: t + secs * 1000 > Date.now() ? -1 : secs,
        project_id: pid, description: pick(tasks), tags: rnd() < 0.1 ? ["Tag X", "Tag Z"] : tagOf[pid] || [] });
      t += (secs + int(5, 40) * 60) * 1000;
    }
  }
  return { entries, projects };
}

function normalize(entries, projects, off) {
  const now = Date.now();
  return entries.map((e) => {
    const start = Date.parse(e.start);
    const running = e.duration < 0;
    const secs = running ? (now - start) / 1000 : e.duration;
    const pid = e.project_id;
    const p = projects[pid] || {};
    const color = p.color || DEFAULT_COLOR;
    return {
      start: start + off, // local ms
      hours: secs / 3600,
      project: p.name || (pid ? `Project ${pid}` : "(no project)"),
      color: HEX_COLOR.test(color) ? color : DEFAULT_COLOR,
      task: (e.description || "").trim() || "(no description)",
      tags: Array.isArray(e.tags) ? e.tags.filter((t) => typeof t === "string" && t.trim()) : [],
      running,
    };
  }).sort((a, b) => a.start - b.start);
}

// ---------- rendering ----------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pad = (n) => String(n).padStart(2, "0");
const dayKey = (ms) => Math.floor(ms / DAY_MS);
const fmtDate = (ms) => { const d = new Date(ms); return `${pad(d.getUTCDate())} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const fmtTime = (ms) => { const d = new Date(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
const fmtDow = (ms) => DOW[new Date(ms).getUTCDay()];
const fmtShort = (ms) => { const d = new Date(ms); return `${fmtDow(ms)} ${pad(d.getUTCDate())} ${MON[d.getUTCMonth()]}`; };
const fmtIso = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
// Query string for one day's view; today = the "Today" tab.
const dayQuery = (d, todayLocal) => (d === todayLocal ? "days=1" : `day=${fmtIso(d)}`);
// Keep the active tag filter on a link's query string.
const tq = (qs, f) => (f.tag ? `${qs}&tag=${encodeURIComponent(f.tag)}` : qs);

// "23 – 29 Sep 2026", "02 Jul – 29 Sep 2026", "28 Dec 2025 – 03 Jan 2026"
function fmtRange(a, b) {
  const x = new Date(a), y = new Date(b);
  if (x.getUTCFullYear() !== y.getUTCFullYear()) return `${fmtDate(a)} – ${fmtDate(b)}`;
  const head = x.getUTCMonth() === y.getUTCMonth() ? pad(x.getUTCDate()) : `${pad(x.getUTCDate())} ${MON[x.getUTCMonth()]}`;
  return `${head} – ${fmtDate(b)}`;
}

function fmtH(hours) {
  const m = Math.round(hours * 60);
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

// items: [{ label, hours, color?, title? }]
function hbars(items) {
  if (!items.length) return '<p class="muted">No data.</p>';
  const top = Math.max(...items.map((x) => x.hours)) || 1;
  return items.map((x) => hrow(x, top)).join("");
}

function hrow({ label, hours, color, title }, top, extra = "") {
  return `<span class="hrow"><span class="lbl" title="${esc(title || label)}">${esc(label)}</span>` +
    `<span class="track"><span class="fill" style="width:${(hours / top * 100).toFixed(1)}%;background:${color || "var(--accent)"}"></span></span>` +
    `<span class="val">${fmtH(hours)}</span>${extra}</span>`;
}

const pctHtml = (h, total) => `<span class="pct">${(total ? h / total * 100 : 0).toFixed(1)}%</span>`;

// Rows as <details> (no JS; CSP blocks scripts): click a project to list its tasks.
function projectList(projects, total) {
  if (!projects.length) return '<p class="muted">No data.</p>';
  const top = projects[0].hours || 1;
  return projects.map((p) => {
    const tasks = [...p.tasks].sort((a, b) => b[1] - a[1])
      .map(([label, hours]) => ({ label, hours, color: p.color }));
    return `<details class="proj"><summary>${hrow(p, top, pctHtml(p.hours, total))}</summary>` +
      `<div class="sub">${hbars(tasks)}</div></details>`;
  }).join("");
}

// Tag -> project -> task, nested <details>.
function tagList(tags, total) {
  if (!tags.length) return '<p class="muted">No data.</p>';
  const top = tags[0].hours || 1;
  return tags.map((t) => `<details class="proj"><summary>${hrow(t, top, pctHtml(t.hours, total))}</summary>` +
    `<div class="sub">${projectList(t.subs, total)}</div></details>`).join("");
}

// Donut of items [{ label, hours, color }] (inline SVG, no JS). % labels outside for slices >= 4%.
function donut(items, total) {
  if (!total) return '<p class="muted">No data.</p>';
  const R = 36, C = 2 * Math.PI * R;
  let cum = 0;
  const segs = [], labels = [];
  for (const x of items) {
    const frac = x.hours / total, mid = (cum + frac / 2) * 2 * Math.PI - Math.PI / 2;
    const gap = items.length > 1 ? Math.min(0.6, frac * C / 2) : 0;
    segs.push(`<circle class="dseg" r="${R}" cx="50" cy="50" stroke="${x.color || "var(--accent)"}" ` +
      `stroke-dasharray="${(frac * C - gap).toFixed(2)} ${(C - frac * C + gap).toFixed(2)}" stroke-dashoffset="${(-cum * C).toFixed(2)}">` +
      `<title>${esc(x.label)}: ${fmtH(x.hours)} (${(frac * 100).toFixed(1)}%)</title></circle>`);
    if (frac >= 0.04) {
      const lx = 50 + 50 * Math.cos(mid), ly = 50 + 50 * Math.sin(mid);
      const anchor = Math.abs(lx - 50) < 8 ? "middle" : lx > 50 ? "start" : "end";
      labels.push(`<text x="${lx.toFixed(1)}" y="${(ly + 2).toFixed(1)}" text-anchor="${anchor}">${(frac * 100).toFixed(0)}%</text>`);
    }
    cum += frac;
  }
  const legend = items.map((x) => `<span class="lg"><span class="dot" style="background:${x.color || "var(--accent)"}"></span>` +
    `<span class="lbl" title="${esc(x.label)}">${esc(x.label)}</span><span class="val">${fmtH(x.hours)}</span>${pctHtml(x.hours, total)}</span>`).join("");
  return `<svg class="donut" viewBox="-14 -6 128 112" role="img" aria-label="Distribution chart">` +
    `<g transform="rotate(-90 50 50)">${segs.join("")}</g>${labels.join("")}` +
    `<text class="dtot" x="50" y="51" text-anchor="middle">${fmtH(total)}</text>` +
    `<text x="50" y="60" text-anchor="middle">total</text></svg><div class="legend">${legend}</div>`;
}

// List / chart switch: CSS-only (hidden radios + labels) since CSP blocks scripts.
function viewSwitch(title, hint, list, chart) {
  return `<div class="card bd"><input class="vh" type="radio" name="bdv" id="bdv-l" checked><input class="vh" type="radio" name="bdv" id="bdv-c">` +
    `<h2 class="bdh"><span>${title} <span class="muted hint">${hint}</span></span>` +
    `<span class="vsw"><label for="bdv-l">List</label><label for="bdv-c">Chart</label></span></h2>` +
    `<div class="v-list">${list}</div><div class="v-chart">${chart}</div></div>`;
}

// Unfiltered: tags with their projects. Filtered to one tag: just its projects.
function breakdownCard(rows, total, f) {
  if (f.tag) {
    const projects = groupProjects(rows);
    return viewSwitch(`Projects in ${esc(f.tag)}`, "click to see tasks", projectList(projects, total), donut(projects, total));
  }
  const tags = groupTags(rows);
  return viewSwitch("By tag", "click a tag for projects, a project for tasks", tagList(tags, total), donut(tags, total));
}

function quotaHtml(q, off) {
  if (!q) return `<span title="No Toggl call recorded yet">API quota: unknown</span>`;
  const asOf = `as of ${fmtTime(q.fetchedAt + off)}`;
  if (q.remaining === null) {
    const raw = Object.entries(q.raw || {}).map(([k, v]) => `${k}: ${v}`).join(", ");
    return raw ? `API quota: ${esc(raw)} (${asOf})`
      : `<span title="Toggl response had no quota headers">API quota: not reported (${asOf})</span>`;
  }
  let reset = "";
  if (q.resetsIn !== null) {
    const left = q.fetchedAt + q.resetsIn * 1000 - Date.now();
    reset = left > 0 ? ` · resets in ${Math.ceil(left / 60e3)}m` : " · reset since";
  }
  return `API quota: <b>${q.remaining}</b> left${reset} (${asOf})`;
}

const add = (m, k, v) => m.set(k, (m.get(k) || 0) + v);

// One piece per (entry, tag). Multi-tag entry: hours split evenly across its tags,
// so tag totals (list and chart) add up to the real total.
function splitTags(rows) {
  return rows.flatMap((r) => {
    const ts = r.tags.length ? [...new Set(r.tags)] : [NO_TAG];
    return ts.map((tag) => ({ ...r, tag, hours: r.hours / ts.length }));
  });
}

// [{ label, hours, color, subs: [project rows] }], largest first.
// Toggl tags have no color: use the tag's top project's color.
function groupTags(rows) {
  const byTag = new Map();
  for (const p of splitTags(rows)) {
    if (!byTag.has(p.tag)) byTag.set(p.tag, []);
    byTag.get(p.tag).push(p);
  }
  return [...byTag].map(([label, tagRows]) => {
    const subs = groupProjects(tagRows);
    return { label, hours: subs.reduce((a, p) => a + p.hours, 0), color: subs[0].color, subs };
  }).sort((a, b) => b.hours - a.hours);
}

// [{ label, hours, color, tasks: Map(task -> hours) }], largest first.
function groupProjects(rows) {
  const byProject = new Map();
  for (const r of rows) {
    if (!byProject.has(r.project)) byProject.set(r.project, { label: r.project, hours: 0, color: r.color, tasks: new Map() });
    const p = byProject.get(r.project);
    p.hours += r.hours;
    add(p.tasks, r.task, r.hours);
  }
  return [...byProject.values()].sort((a, b) => b.hours - a.hours);
}

// " · archive synced 21 Nov 03:00"; warns when missing, failing or > 2 days old. Empty for sample data.
function archiveStatus(a, off) {
  if (!a) return "";
  const warn = (msg) => ` · <span class="warn">archive: ${esc(msg)}</span>`;
  if (a.unbound) return warn("ARCHIVE_KV not bound, days older than 90 are empty");
  if (a.error) return warn(`read failed (${a.error})`);
  if (!a.meta) return warn("not synced yet, days older than 90 are empty");
  const t = a.meta.lastSync + off, s = `archive synced ${fmtDate(t)} ${fmtTime(t)}`;
  return Date.now() - a.meta.lastSync > 2 * DAY_MS ? warn(`last synced ${fmtDate(t)} ${fmtTime(t)}`) : ` · ${s}`;
}

// days = active range tab (0 = none); self = query string of this view, for refresh.
function headerHtml(days, self, off, data, quota, f) {
  const fetched = data.fetchedAt + off;
  const status = `data ${data.cached ? "cached" : "fetched"} ${fmtDate(fetched)} ${fmtTime(fetched)}` +
    (data.stale ? ` <span class="warn">· old data, Toggl refused refresh: ${esc(data.stale)}</span>` : "") +
    archiveStatus(data.archive, off);
  const rangeLinks = [[1, "Today"], [7, "7d"], [14, "14d"], [30, "30d"], [90, "90d"], [180, "180d"], [365, "365d"]].map(([n, label]) =>
    n === days ? `<b>${label}</b>` : `<a href="?${tq(`days=${n}`, f)}">${label}</a>`).join(" · ");
  const names = f.tag && !f.tags.includes(f.tag) ? [...f.tags, f.tag] : f.tags;
  const tagLinks = [f.tag ? `<a href="?${self}">All</a>` : "<b>All</b>", ...names.map((t) =>
    t === f.tag ? `<b>${esc(t)}</b>` : `<a href="?${self}&tag=${encodeURIComponent(t)}">${esc(t)}</a>`)].join(" · ");
  return `<header><h1>Toggl Dashboard</h1>
<div class="muted">${status} · <a href="?${tq(self, f)}&refresh=1">refresh</a> · ${quota}</div>
<nav class="muted">${rangeLinks}</nav>
${names.length ? `<nav class="muted tagnav">Tag: ${tagLinks}</nav>` : ""}</header>`;
}

// Change vs the previous period: "▲ 1h 20m" / "▼ …" / "±0h 00m".
function deltaHtml(now, before) {
  const d = now - before;
  if (Math.abs(d) < 1 / 60) return `<span class="pct">±0h 00m</span>`;
  return `<span class="pct ${d > 0 ? "up" : "down"}" title="was ${fmtH(before)}">${d > 0 ? "▲" : "▼"} ${fmtH(Math.abs(d))}</span>`;
}

const DOT_COLS = 20; // up to this many columns: dot per point, every date labelled
const TREND_ROWS = 8; // series beyond this fold into one "other" row
const OTHER_KEY = "\u0000other"; // can't collide with a real tag/project name

// One bar row per tag (per project when filtered to one tag), each scaled to its own peak
// so small tags still show their pattern; dashed line = that row's average per column.
// Right side: period total, average per day/week/month, change vs the same-length period before.
// Multi-tag entries split evenly, same as the breakdown, so rows add up to the total.
// Columns: per day up to 59d, per week (Mon start) for 60–179d, per month for 180d+;
// each row is a line chart;
// edge buckets are clipped to the range and their title shows the real span.
// Hovering a column highlights it across rows (CSS :has, see TREND_HL).
function trendCard(rows, prev, startLocal, days, total, f) {
  const keyed = (rs) => (f.tag ? rs.map((r) => ({ ...r, tag: r.project })) : splitTags(rs));
  const cur = keyed(rows), old = keyed(prev.rows);
  const curT = new Map(), oldT = new Map();
  for (const p of cur) add(curT, p.tag, p.hours);
  for (const p of old) add(oldT, p.tag, p.hours);
  const colors = new Map((f.tag ? groupProjects : groupTags)([...rows, ...prev.rows]).map((x) => [x.label, x.color]));
  const order = [...new Set([...curT.keys(), ...oldT.keys()])]
    .sort((a, b) => (curT.get(b) || 0) - (curT.get(a) || 0) || (oldT.get(b) || 0) - (oldT.get(a) || 0));
  const keep = new Set(order.length > TREND_ROWS ? order.slice(0, TREND_ROWS - 1) : order);
  const fold = (k) => (keep.has(k) ? k : OTHER_KEY);
  const series = [...keep];
  if (keep.size < order.length) series.push(OTHER_KEY);

  const end = startLocal + (days - 1) * DAY_MS; // = today
  const unit = days >= 180 ? "month" : days >= 60 ? "week" : "day";
  const bucketOf = (d) => {
    if (unit === "day") return d;
    const x = new Date(d);
    return unit === "week" ? d - ((x.getUTCDay() + 6) % 7) * DAY_MS : Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), 1);
  };
  const cols = [], idx = new Map(); // bucket start -> column index
  for (let d = startLocal; d <= end; d += DAY_MS) {
    const k = bucketOf(d);
    if (!idx.has(k)) { idx.set(k, cols.length); cols.push({ first: d, last: d }); }
    cols[idx.get(k)].last = d;
  }
  const grid = new Map(series.map((s) => [s, new Array(cols.length).fill(0)]));
  const colTot = new Array(cols.length).fill(0);
  for (const p of cur) {
    const i = idx.get(bucketOf(dayKey(p.start) * DAY_MS));
    if (i === undefined) continue;
    grid.get(fold(p.tag))[i] += p.hours;
    colTot[i] += p.hours;
  }
  const sumOf = (m, s) => (s === OTHER_KEY
    ? [...m].filter(([k]) => !keep.has(k)).reduce((a, [, h]) => a + h, 0) : m.get(s) || 0);
  // Average per column (day/week/month); clipped edge weeks/months count as whole columns.
  const avgOf = (h) => h / cols.length;
  const uShort = { day: "day", week: "wk", month: "mo" }[unit];

  const colName = (c) => (unit === "day" ? fmtShort(c.first) : fmtRange(c.first, c.last));
  // Bar cells link to the day view but skip the tab order; the date label row is the focusable link.
  const cell = (i, inner, title, focus = false) => unit === "day"
    ? `<a class="tc" ${focus ? "" : 'tabindex="-1" '}href="?${tq(dayQuery(cols[i].first, end), f)}" title="${title}">${inner}</a>`
    : `<span class="tc" title="${title}">${inner}</span>`;
  const dense = cols.length > DOT_COLS;
  // One row's line (inline SVG, stretched to the row), scaled to its own peak with 8% headroom.
  // Up to DOT_COLS columns each point also gets a dot (HTML, since the stretched SVG would squash circles).
  // Cells come first: the line SVG and avg line follow, so TREND_HL's nth-child counts only cells.
  const plot = (v, color, label) => {
    const top = Math.max(...v, 0.01), y = (h) => h / top * 92;
    const avg = avgOf(v.reduce((a, b) => a + b, 0));
    const cells = v.map((h, i) => cell(i,
      dense ? "" : `<span class="tdot" style="bottom:${y(h).toFixed(1)}%;background:${color}"></span>`,
      `${colName(cols[i])} · ${esc(label)}: ${fmtH(h)}`)).join("");
    const pts = v.map((h, i) => `${i + 0.5},${(100 - y(h)).toFixed(1)}`).join(" ");
    const svg = `<svg class="tline" viewBox="0 0 ${v.length} 100" preserveAspectRatio="none" aria-hidden="true">` +
      `<polygon points="0.5,100 ${pts} ${v.length - 0.5},100" style="fill:${color};opacity:.15"/>` +
      `<polyline points="${pts}" vector-effect="non-scaling-stroke" style="fill:none;stroke:${color};stroke-width:2;stroke-linejoin:round"/></svg>`;
    const avgLine = avg > 0 ? `<span class="tavg" style="bottom:${y(avg).toFixed(1)}%" title="avg ${fmtH(avg)}/${uShort}"></span>` : "";
    return cells + svg + avgLine;
  };
  // Alternate row shading (.alt) so each tag reads as its own band.
  const rowsHtml = series.map((s, n) => {
    const label = s === OTHER_KEY ? `Other (${order.length - keep.size})` : s;
    const color = s === OTHER_KEY ? DEFAULT_COLOR : colors.get(s) || DEFAULT_COLOR;
    const sum = sumOf(curT, s);
    return `<div class="trow${n % 2 ? " alt" : ""}"><span class="lbl" title="${esc(label)}"><span class="dot" style="background:${color}"></span>${esc(label)}</span>` +
      `<span class="tcols">${plot(grid.get(s), color, label)}</span><span class="val">${fmtH(sum)}</span><span class="val muted">${fmtH(avgOf(sum))}</span>` +
      `${deltaHtml(sum, sumOf(oldT, s))}</div>`;
  }).join("");
  const prevTotal = [...oldT.values()].reduce((a, b) => a + b, 0);
  const totRow = `<div class="trow ttot"><span class="lbl">Total</span><span class="tcols">${plot(colTot, "var(--accent)", "Total")}</span>` +
    `<span class="val">${fmtH(total)}</span><span class="val">${fmtH(avgOf(total))}</span>${deltaHtml(total, prevTotal)}</div>`;
  const head = `<div class="trow thead"><span></span><span></span><span>Total</span><span>Avg/${uShort}</span>` +
    `<span title="Change vs ${fmtRange(prev.start, prev.start + (days - 1) * DAY_MS)}">vs prev ${days}d</span></div>`;
  const lblRow = `<div class="trow tlbl"><span></span><span class="tcols">` + cols.map((c, i) => {
    const x = new Date(c.first);
    const t = unit === "day" ? `${pad(x.getUTCDate())}<br>${fmtDow(c.first)}`
      : unit === "week" ? `${pad(x.getUTCDate())}<br>${MON[x.getUTCMonth()]}`
      : `${MON[x.getUTCMonth()]}<br>${String(x.getUTCFullYear()).slice(2)}`;
    // Line mode: narrow columns, so label every other one (counted back from today, so today has one).
    const show = !dense || (cols.length - 1 - i) % 2 === 0;
    return cell(i, show ? t : "", unit === "day" ? `${colName(c)} · click for day view` : colName(c), true);
  }).join("") + `</span><span></span><span></span><span></span></div>`;

  const prevEnd = prev.start + (days - 1) * DAY_MS;
  // Data that starts inside the previous period makes it look smaller than it was.
  const partial = prev.dataFrom !== null && prev.dataFrom >= prev.start + DAY_MS
    ? `<p class="warn hint" style="margin:0 0 8px">Data only goes back to ${fmtDate(prev.dataFrom)}, so the previous period is incomplete.</p>` : "";
  const hint = `each row on its own scale · dashed = average · vs previous ${fmtRange(prev.start, prevEnd)}` +
    (unit === "day" ? " · click a day for details" : "");
  const body = series.length
    ? `<div class="tscroll"><div class="trend" style="min-width:${380 + cols.length * (dense ? 16 : 26)}px">${head}${rowsHtml}${totRow}${lblRow}</div></div>`
    : '<p class="muted">No data.</p>';
  return `<section class="card"><h2>Hours per ${unit} <span class="muted hint">${hint}</span></h2>${partial}${body}</section>`;
}

function render(rows, startLocal, days, off, data, quota, f, prev) {
  const total = rows.reduce((a, r) => a + r.hours, 0);
  const activeDays = new Set(rows.map((r) => dayKey(r.start))).size;
  const end = startLocal + (days - 1) * DAY_MS; // = today

  return `${headerHtml(days, `days=${days}`, off, data, quota, f)}
<section class="kpis">
  <div class="card kpi"><span class="muted">Period (${days}d)</span><b class="sm">${fmtRange(startLocal, end)}</b></div>
  <div class="card kpi"><span class="muted">Total tracked</span><b>${fmtH(total)}</b></div>
  <div class="card kpi"><span class="muted">Avg per active day</span><b>${fmtH(activeDays ? total / activeDays : 0)}</b></div>
  <div class="card kpi"><span class="muted">Entries</span><b>${rows.length}</b></div>
</section>
${trendCard(rows, prev, startLocal, days, total, f)}`;
}

// One day (today via days=1, or ?day=YYYY-MM-DD): timeline + log instead of per-day totals.
function renderDay(rows, all, dayStart, todayLocal, off, data, quota, f, dataFrom) {
  const isToday = dayStart === todayLocal;
  const nowLocal = Date.now() + off;
  const endOf = (r) => r.start + r.hours * 3600e3;
  const total = rows.reduce((a, r) => a + r.hours, 0);
  const projects = groupProjects(rows);

  // Compare with previous 7 days, active days only (so days off don't drag the average down).
  const prev = new Map();
  for (const r of all) if (r.start >= dayStart - 7 * DAY_MS && r.start < dayStart) add(prev, dayKey(r.start), r.hours);
  const avg = prev.size ? [...prev.values()].reduce((a, b) => a + b, 0) / prev.size : 0;
  const diff = total - avg;
  const vsAvg = prev.size
    ? `<span class="${diff >= 0 ? "up" : "down"}">${diff >= 0 ? "+" : "−"}${fmtH(Math.abs(diff))}</span> vs 7d avg ${fmtH(avg)}`
    : "no data in previous 7 days";

  const first = rows[0], lastEnd = rows.length ? Math.max(...rows.map(endOf)) : 0;
  const span = rows.length ? lastEnd - first.start : 0;
  const running = rows.find((r) => r.running);
  const nowKpi = running
    ? `<b class="sm"><span class="live"></span>${esc(running.task)}</b><small class="muted">${esc(running.project)} · ${fmtH(running.hours)} so far</small>`
    : `<b>Idle</b><small class="muted">${rows.length ? `last stopped ${fmtTime(lastEnd)}` : "nothing tracked yet"}</small>`;
  const top = f.tag ? projects[0] : groupTags(rows)[0];
  const topKpi = top
    ? `<b class="sm"><span class="dot" style="background:${top.color}"></span>${esc(top.label)}</b><small class="muted">${fmtH(top.hours)} · ${Math.round(top.hours / total * 100)}% of day</small>`
    : `<b>–</b><small class="muted">nothing tracked</small>`;

  // Timeline window: at least 08–18, widened to fit entries and now; whole hours.
  const hr = (ms) => (ms - dayStart) / 3600e3;
  const h0 = Math.max(0, Math.min(8, rows.length ? Math.floor(hr(first.start)) : 8));
  const h1 = Math.min(24, Math.max(18, Math.ceil(Math.max(hr(lastEnd), isToday ? hr(nowLocal) : 0))));
  const winStart = dayStart + h0 * 3600e3, winMs = (h1 - h0) * 3600e3;
  const pos = (ms) => ((Math.min(Math.max(ms, winStart), winStart + winMs) - winStart) / winMs * 100).toFixed(2);
  const blocks = rows.map((r) => {
    const l = pos(r.start), w = Math.max(pos(endOf(r)) - l, 0.4);
    return `<span class="blk${r.running ? " run" : ""}" style="left:${l}%;width:${w.toFixed(2)}%;background:${r.color}" ` +
      `title="${fmtTime(r.start)}–${r.running ? "now" : fmtTime(endOf(r))} · ${esc(r.project)} · ${esc(r.task)} (${fmtH(r.hours)})"></span>`;
  }).join("");
  const step = h1 - h0 > 12 ? 2 : 1;
  const ticks = Array.from({ length: Math.floor((h1 - h0) / step) + 1 }, (_, i) => h0 + i * step)
    .map((h) => `<span class="tick" style="left:${((h - h0) / (h1 - h0) * 100).toFixed(2)}%">${pad(h)}</span>`).join("");
  const nowMark = isToday && nowLocal >= winStart && nowLocal <= winStart + winMs
    ? `<span class="now" style="left:${pos(nowLocal)}%" title="now ${fmtTime(nowLocal)}"></span>` : "";

  const oldest = todayLocal - (MAX_DAYS - 1) * DAY_MS;
  const prevLink = dayStart > oldest ? `<a href="?${tq(dayQuery(dayStart - DAY_MS, todayLocal), f)}">‹ ${fmtShort(dayStart - DAY_MS)}</a>` : "<span></span>";
  const nextLink = isToday ? "<span></span>" : `<a href="?${tq(dayQuery(dayStart + DAY_MS, todayLocal), f)}">${fmtShort(dayStart + DAY_MS)} ›</a>`;

  return `${headerHtml(isToday ? 1 : 0, dayQuery(dayStart, todayLocal), off, data, quota, f)}
<nav class="daynav">${prevLink}<b>${isToday ? "Today · " : ""}${fmtShort(dayStart)} ${new Date(dayStart).getUTCFullYear()}</b>${nextLink}</nav>
<section class="kpis">
  <div class="card kpi"><span class="muted">Tracked</span><b>${fmtH(total)}</b><small class="muted">${vsAvg}</small></div>
  <div class="card kpi"><span class="muted">Day span</span><b>${rows.length ? `${fmtTime(first.start)} – ${running ? "now" : fmtTime(lastEnd)}` : "–"}</b>` +
    `<small class="muted">${span ? `${Math.round(total * 3600e3 / span * 100)}% of span tracked · ${rows.length} entries` : "&nbsp;"}</small></div>
  ${isToday ? `<div class="card kpi"><span class="muted">Now</span>${nowKpi}</div>`
    : `<div class="card kpi"><span class="muted">Top ${f.tag ? "project" : "tag"}</span>${topKpi}</div>`}
</section>
<section class="card"><h2>Timeline <span class="muted hint">gaps = untracked</span></h2>
  ${rows.length ? `<div class="tl">${blocks}${nowMark}</div><div class="ticks">${ticks}</div>` : `<p class="muted">Nothing tracked ${isToday ? "yet today" : "this day"}.</p>`}
</section>
${dayCompareCard(all, dayStart, isToday, f, dataFrom)}
${breakdownCard(rows, total, f)}`;
}

const COMPARE_ROWS = 8; // tag rows in the day comparison; the rest still count in Total
const TOTAL_KEY = "\u0000total";

// This day per tag (per project when filtered) vs yesterday and vs the average active day
// of the previous 7 / 30 / 365 days. Active day = any tracked time, so days off don't pull
// the averages down (same rule as the Tracked KPI's 7d average).
function dayCompareCard(all, dayStart, isToday, f, dataFrom) {
  const keyed = (rs) => (f.tag ? rs.map((r) => ({ ...r, tag: r.project })) : splitTags(rs));
  const sumBy = (rs) => { const m = new Map(); for (const p of keyed(rs)) add(m, p.tag, p.hours); return m; };
  const before = (n) => all.filter((r) => r.start >= dayStart - n * DAY_MS && r.start < dayStart);
  const dayRows = all.filter((r) => r.start >= dayStart && r.start < dayStart + DAY_MS);
  const cur = sumBy(dayRows), curTotal = dayRows.reduce((a, r) => a + r.hours, 0);
  const bases = [["Yesterday", 1, "the day before"], ["Week avg", 7, "previous 7 days"],
    ["Month avg", 30, "previous 30 days"], ["Year avg", 365, "previous 365 days"]].map(([label, n, what]) => {
    const rs = before(n);
    const days = n === 1 ? 1 : new Set(rs.map((r) => dayKey(r.start))).size; // yesterday: no averaging
    const tip = n === 1 ? fmtShort(dayStart - DAY_MS)
      : `average per active day, ${what} (${fmtRange(dayStart - n * DAY_MS, dayStart - DAY_MS)}), ${days} active days`;
    return { label, tip, m: sumBy(rs), total: rs.reduce((a, r) => a + r.hours, 0), days };
  });
  const val = (b, k) => (b.days ? (k === TOTAL_KEY ? b.total : b.m.get(k) || 0) / b.days : null);

  // Tags of this day first, then the week's usual ones; others only count in Total.
  const week = bases[1];
  const keys = [...new Set([...cur.keys(), ...bases[0].m.keys(), ...week.m.keys()])]
    .sort((a, b) => (cur.get(b) || 0) - (cur.get(a) || 0) || (week.m.get(b) || 0) - (week.m.get(a) || 0))
    .slice(0, COMPARE_ROWS);
  const colors = new Map((f.tag ? groupProjects : groupTags)([...dayRows, ...before(7)]).map((x) => [x.label, x.color]));

  // Coloured cell: big % difference, the period's hours below. Green = more, red = less,
  // grey within ±10%; colour strength grows with the difference (capped at ±150%).
  const cellsOf = (now, k) => bases.map((b) => {
    const v = val(b, k);
    if (v === null) return `<span class="hc" title="no data"><b class="muted">–</b><small>&nbsp;</small></span>`;
    const d = now - v, tip = `${b.label} ${fmtH(v)} · ${d >= 0 ? "+" : "−"}${fmtH(Math.abs(d))}`;
    let txt, bg;
    if (v < 1 / 60) { // nothing in that period: % undefined
      txt = now < 1 / 60 ? "–" : "new";
      bg = now < 1 / 60 ? "var(--hc-same)" : "rgba(22,163,74,.35)";
    } else {
      const p = Math.round(d / v * 100), a = (0.12 + Math.min(Math.abs(p), 150) / 150 * 0.5).toFixed(2);
      txt = `${p > 0 ? "+" : ""}${p}%`;
      bg = Math.abs(p) < 10 ? "var(--hc-same)" : p > 0 ? `rgba(22,163,74,${a})` : `rgba(220,38,38,${a})`;
    }
    return `<span class="hc" style="background:${bg}" title="${tip}"><b>${txt}</b><small>${fmtH(v)}</small></span>`;
  }).join("");
  const row = (label, color, now, k, cls = "") => `<div class="drow${cls}"><span class="lbl" title="${esc(label)}">` +
    `${color ? `<span class="dot" style="background:${color}"></span>` : ""}${esc(label)}</span>` +
    `<span class="dcell"><span class="val">${fmtH(now)}</span></span>${cellsOf(now, k)}</div>`;
  const head = `<div class="drow dhead"><span></span><span>${isToday ? "Today" : "This day"}</span>` +
    bases.map((b) => `<span title="${esc(b.tip)}">${b.label}</span>`).join("") + `</div>`;
  const body = keys.map((k) => row(k, colors.get(k) || DEFAULT_COLOR, cur.get(k) || 0, k)).join("") +
    row("Total", null, curTotal, TOTAL_KEY, " dsum");
  const partial = dataFrom !== null && dataFrom > dayStart - 365 * DAY_MS
    ? `<p class="warn hint" style="margin:0 0 8px">Data only goes back to ${fmtDate(dataFrom)}; averages use the days available.</p>` : "";
  const hint = `% = ${isToday ? "today so far" : "this day"} vs each · green more, red less, grey ±10% · hover for details`;
  return `<div class="card"><h2>Compare <span class="muted hint">${hint}</span></h2>${partial}` +
    `<div class="tablewrap">${keys.length || curTotal ? head + body : '<p class="muted">No data.</p>'}</div></div>`;
}

function errorHtml(msg, quota) {
  return `<header><h1>Toggl Dashboard</h1><div class="muted">${quota}</div></header>
<section class="card"><h2>Error</h2><p>${esc(msg)}</p><p><a href="?refresh=1">Retry</a></p></section>`;
}

function page(body, status = 200) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Toggl Dashboard</title>
<style>${CSS}</style></head>
<body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

// Hovering column N of the trend card highlights column N in every row (and its date label).
// One rule per column; max columns = 29 days / 27 weeks / 13 months.
const TREND_HL = Array.from({ length: 31 }, (_, i) => {
  const n = i + 1, on = `.trend:has(.tc:nth-child(${n}):hover)`;
  return `${on} .tc:nth-child(${n}) { background:rgba(128,128,128,.16); }\n${on} .tlbl .tc:nth-child(${n}) { color:var(--text); font-weight:600; }`;
}).join("\n");

const CSS = `
:root { --bg:#f6f7f9; --card:#fff; --text:#1d2129; --muted:#6b7280; --line:#e5e7eb; --accent:#4c78a8; --stripe:#f3f4f6; --hc-same:rgba(128,128,128,.12); }
@media (prefers-color-scheme: dark) {
  :root { --bg:#111418; --card:#1b1f25; --text:#e6e8eb; --muted:#9aa1ab; --line:#2c323a; --accent:#7aa6d6; --stripe:#22272e; --hc-same:rgba(128,128,128,.18); }
}
* { box-sizing:border-box; }
body { margin:0; padding:24px 16px; background:var(--bg); color:var(--text);
  font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif; }
main { max-width:1100px; margin:0 auto; display:grid; gap:16px; }
h1 { margin:0; font-size:22px; } h2 { margin:0 0 12px; font-size:15px; }
a { color:var(--accent); }
.muted { color:var(--muted); }
.warn { color:#d97706; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; min-width:0; }
.kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:16px; }
.kpi b { display:block; font-size:18px; margin-top:4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
/* Period text is longest: wrap instead of ellipsis on narrow screens. */
.kpi b.sm { white-space:normal; }
/* Per-tag rows. Narrow screens: min-width on .trend makes it scroll; rtl = starts at the latest column (no JS). */
.tscroll { overflow-x:auto; direction:rtl; padding-bottom:4px; }
.trend { direction:ltr; }
.trow { display:grid; grid-template-columns:130px minmax(0,1fr) 64px 64px 86px; gap:8px; align-items:center; padding:8px 0;
  --rowbg:var(--card); background:var(--rowbg); border-radius:6px; }
.trow.alt { --rowbg:var(--stripe); }
/* Name pinned left, total + change pinned right while the bars scroll; shadow covers the grid gap. */
.trow > :not(.tcols) { align-self:stretch; display:flex; align-items:center; }
.trow > :nth-child(n+3) { justify-content:flex-end; }
.trow > :first-child { position:sticky; left:0; z-index:2; padding-left:8px; background:var(--rowbg); box-shadow:8px 0 0 var(--rowbg); border-radius:6px 0 0 6px; }
.trow > :nth-child(n+3) { position:sticky; z-index:2; background:var(--rowbg); box-shadow:-8px 0 0 var(--rowbg); }
.trow > :nth-child(5) { padding-right:8px; border-radius:0 6px 6px 0; }
.trow > :nth-child(3) { right:166px; } .trow > :nth-child(4) { right:94px; } .trow > :nth-child(5) { right:0; }
/* No gap: line points sit at exact column centres. Clipped so strokes never peek past the pinned cells. */
.tcols { position:relative; display:flex; height:56px; border-bottom:1px solid var(--line); overflow:hidden; }
.tline { position:absolute; inset:0; width:100%; height:100%; overflow:visible; pointer-events:none; }
.tavg { position:absolute; left:0; right:0; border-top:1px dashed var(--muted); pointer-events:none; opacity:.8; }
.thead { margin:0 0 -2px; font-size:11px; color:var(--muted); }
.thead .tcols, .thead > :nth-child(2) { height:auto; border:0; }
.tc { position:relative; z-index:1; flex:1 1 0; min-width:0; display:flex; flex-direction:column; justify-content:flex-end; align-items:center;
  border-radius:3px 3px 0 0; color:inherit; text-decoration:none; }
.tdot { position:absolute; left:50%; width:7px; height:7px; margin:0 0 -3.5px -3.5px; border-radius:50%;
  box-shadow:0 0 0 1.5px var(--rowbg); pointer-events:none; }
.ttot { border-top:2px solid var(--line); border-radius:0 0 6px 6px; margin-top:6px; font-weight:600; }
.tlbl .tcols { height:auto; border:0; }
.tlbl .tc { font-size:11px; color:var(--muted); line-height:1.2; text-align:center; padding-top:2px; }
.tlbl a.tc:focus-visible { outline:2px solid var(--accent); }
${TREND_HL}
.hrow { display:grid; grid-template-columns:minmax(0,180px) 1fr auto; gap:8px; align-items:center; margin:6px 0; }
.lbl { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.track { background:var(--line); border-radius:4px; height:12px; overflow:hidden; }
.fill { display:block; height:100%; border-radius:4px; }
.val, .num, .pct { font-variant-numeric:tabular-nums; white-space:nowrap; }
.hint { font-weight:normal; font-size:12px; margin-left:6px; }
.proj > summary { list-style:none; cursor:pointer; border-radius:6px; }
.proj > summary::-webkit-details-marker { display:none; }
.proj > summary:hover { background:var(--line); }
.proj > summary:focus-visible { outline:2px solid var(--accent); }
.proj > summary .hrow { grid-template-columns:minmax(0,180px) 1fr auto 48px; }
.proj > summary .lbl::before { content:"▸ "; color:var(--muted); }
.proj[open] > summary .lbl::before { content:"▾ "; }
.tagnav { font-size:13px; }
.pct { color:var(--muted); text-align:right; }
.sub { margin:2px 0 10px 16px; padding-left:10px; border-left:2px solid var(--line); font-size:13px; }
.tablewrap { overflow-x:auto; }
/* Day comparison: tag | this day | 4 baselines (value over change). */
.drow { display:grid; grid-template-columns:minmax(110px,1fr) repeat(5,minmax(76px,130px)); gap:6px; align-items:center;
  padding:6px 0; border-top:1px solid var(--line); min-width:480px; }
.dhead { border-top:0; padding-top:0; font-size:11px; color:var(--muted); text-align:right; }
.dhead span[title] { cursor:help; text-decoration:underline dotted; }
.dcell { display:flex; flex-direction:column; align-items:flex-end; line-height:1.25; }
.drow > :nth-child(2) { padding-right:6px; }
.hc { display:flex; flex-direction:column; align-items:center; justify-content:center; border-radius:6px; padding:5px 0; line-height:1.25; }
.hc b { font-size:14px; font-variant-numeric:tabular-nums; }
.hc small { font-size:11px; color:var(--muted); font-weight:normal; font-variant-numeric:tabular-nums; }
.dhead { text-align:center; } .dhead > :nth-child(2) { text-align:right; padding-right:6px; }
.dsum { border-top:2px solid var(--line); font-weight:600; }
.num { text-align:right; }
.dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; }
/* Day view */
.daynav { display:flex; justify-content:space-between; align-items:center; gap:8px; }
.daynav b { font-size:16px; text-align:center; }
.kpi small { display:block; margin-top:2px; font-size:12px; }
.up { color:#16a34a; } .down { color:#dc2626; }
.live { display:inline-block; width:9px; height:9px; border-radius:50%; background:#dc2626; margin-right:6px;
  animation:pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 50% { opacity:.3; } }
.tl { position:relative; height:44px; background:var(--line); border-radius:6px; overflow:hidden; }
.blk { position:absolute; top:0; bottom:0; border-right:1px solid var(--card); transition:filter .12s; }
.blk:hover { filter:brightness(1.3); }
.blk.run { background-image:repeating-linear-gradient(45deg,transparent 0 6px,rgba(255,255,255,.25) 6px 12px); }
.now { position:absolute; top:-2px; bottom:-2px; width:2px; margin-left:-1px; background:var(--text); }
.ticks { position:relative; height:18px; margin-top:4px; font-size:11px; color:var(--muted); }
.tick { position:absolute; transform:translateX(-50%); font-variant-numeric:tabular-nums; }
.tick:first-child { transform:none; } .tick:last-child { transform:translateX(-100%); }
/* Breakdown list / chart switch */
.vh { position:absolute; opacity:0; width:1px; height:1px; pointer-events:none; }
.bd { position:relative; }
.bdh { display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
.vsw { display:inline-flex; border:1px solid var(--line); border-radius:6px; overflow:hidden; font-weight:normal; font-size:12px; }
.vsw label { padding:3px 10px; cursor:pointer; color:var(--muted); }
.vsw label:hover { background:var(--line); }
#bdv-l:checked ~ .bdh label[for=bdv-l], #bdv-c:checked ~ .bdh label[for=bdv-c] { background:var(--accent); color:var(--card); }
#bdv-l:focus-visible ~ .bdh label[for=bdv-l], #bdv-c:focus-visible ~ .bdh label[for=bdv-c] { outline:2px solid var(--accent); outline-offset:1px; }
.v-chart { display:none; }
#bdv-c:checked ~ .v-chart { display:block; }
#bdv-c:checked ~ .v-list { display:none; }
.donut { display:block; width:100%; max-width:320px; margin:0 auto; font-size:5px; fill:var(--muted); }
.dseg { fill:none; stroke-width:11; transition:opacity .12s, filter .12s; }
.donut:hover .dseg { opacity:.45; }
.donut .dseg:hover { opacity:1; filter:brightness(1.3); }
.dtot { font-size:9px; font-weight:600; fill:var(--text); font-variant-numeric:tabular-nums; }
.legend { margin-top:8px; }
.lg { display:grid; grid-template-columns:auto minmax(0,1fr) auto 48px; gap:8px; align-items:center; margin:4px 0; }
.lg .dot { margin:0; }
`;

// ---------- Cloudflare Access JWT check ----------

let jwks = null, jwksAt = 0;

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// Returns null if OK, else a short reason (logged, never sent to client).
async function verifyAccess(req, env) {
  const team = env.ACCESS_TEAM_DOMAIN, aud = env.ACCESS_AUD;
  if (!team || !aud) return "ACCESS_TEAM_DOMAIN/ACCESS_AUD not set"; // fail closed
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return "no Cf-Access-Jwt-Assertion header";
  try {
    const [h, p, sig] = token.split(".");
    const dec = new TextDecoder();
    const header = JSON.parse(dec.decode(b64url(h)));
    const claims = JSON.parse(dec.decode(b64url(p)));
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (header.alg !== "RS256") return `alg ${header.alg}`;
    if (!auds.includes(aud)) return "aud mismatch";
    if (claims.iss !== `https://${team}`) return `iss mismatch: got ${claims.iss}`;
    if (!claims.exp || claims.exp * 1000 < Date.now()) return "token expired";
    if (env.ALLOWED_EMAIL && (claims.email || "").toLowerCase() !== env.ALLOWED_EMAIL.toLowerCase()) return "email not allowed";

    if (!jwks || Date.now() - jwksAt > 3600e3) {
      const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
      if (!r.ok) return `certs HTTP ${r.status}`;
      jwks = (await r.json()).keys || [];
      jwksAt = Date.now();
    }
    const jwk = jwks.find((k) => k.kid === header.kid);
    if (!jwk) return "kid not in JWKS";
    const key = await crypto.subtle.importKey("jwk", jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(sig),
      new TextEncoder().encode(`${h}.${p}`));
    return ok ? null : "bad signature";
  } catch (e) {
    return `verify error: ${e.message}`;
  }
}
