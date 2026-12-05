'use strict';
// Simple counters for the owner's dashboard on /admin.
//
// Where they're kept:
//   - With UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN set (a free Upstash Redis database),
//     every count is also saved there, so the numbers survive the server sleeping or a new deploy.
//   - Without them, the numbers live in memory and start from zero on every restart.
// Every event is also written to the server log as a "[stat]" line.
// Saving never blocks or breaks a game: if the database can't be reached, the game goes on.
const { env } = require('./util');

const STEPS = [
  // key, label on the dashboard
  ['screen_opened', 'شاشات انفتحت'],
  ['player_joined', 'لاعبين دخلوا'],
  ['trial_started', 'بدأوا اللعبة المجانية'],
  ['trial_finished', 'خلّصوها للنهاية'],
  ['paywall_seen', 'وصلوا للقفل'],
  ['buy_qr_scanned', 'فتحوا واتساب الشراء'], // the buy QR on the screen, or "أبيها" on a phone
  ['code_made', 'رموز طلّعتها'],
  ['unlocked_new', 'فتحوا برمز جديد'],
  ['unlocked_saved', 'رجعوا برمز محفوظ'],
  ['paid_game_started', 'ألعاب مدفوعة بدأت'],
];

const STORE_URL = env('UPSTASH_REDIS_REST_URL').trim().replace(/\/+$/, '');
const STORE_TOKEN = env('UPSTASH_REDIS_REST_TOKEN').trim();
const saved = !!(STORE_URL && STORE_TOKEN && typeof fetch === 'function');
const KEY = 'kaddab:stats'; // one hash: a field per step, plus _since and _last
// Player feedback at the end of a game
const MOODS = ['love', 'good', 'meh'];
const FB_KEY = 'kaddab:feedback'; // hash: "game:mood" or "game-trial:mood" -> count
const FB_LOG = 'kaddab:feedback-log'; // list of entries as JSON, newest first
const FB_KEEP = 200;

const startedAt = Date.now();
let since = startedAt; // counting since: the server start, or the last reset
const counts = Object.fromEntries(STEPS.map(([k]) => [k, 0]));
let lastAt = null;
let fbCounts = {};
let fbLog = [];

// Several commands in one request to Upstash's REST API; returns their results in order
async function store(commands) {
  const res = await fetch(STORE_URL + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + STORE_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands.map((c) => c.map(String))),
    signal: AbortSignal.timeout(5000),
  });
  const out = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(out)) throw new Error((out && out.error) || 'HTTP ' + res.status);
  const bad = out.find((r) => r && r.error);
  if (bad) throw new Error(bad.error);
  return out.map((r) => r.result);
}

// Say it in the log when saving fails, but not more than once a minute
let lastReport = 0;
function report(e) {
  if (Date.now() - lastReport < 60 * 1000) return;
  lastReport = Date.now();
  console.log('[stat] ما قدرنا نحفظ الأرقام في قاعدة البيانات: ' + e.message);
}

// The first start ever marks since when the numbers are counted
const ready = saved
  ? store([['HSETNX', KEY, '_since', startedAt]]).then(() => true, (e) => (report(e), false))
  : Promise.resolve(false);

function count(key, detail) {
  if (!(key in counts)) return;
  counts[key]++;
  lastAt = Date.now();
  console.log(`[stat] ${key}${detail ? ' ' + detail : ''}`);
  if (saved) store([['HINCRBY', KEY, key, 1], ['HSET', KEY, '_last', lastAt]]).catch(report);
}

// ----- Feedback -----
// rate: one tap on a mood. comment: the optional words after it.
// The owner's own screen goes into the list (marked mine), so he can see a test arrive,
// but never into the counts.
const fbField = (e) => `${e.game}${e.trial ? '-trial' : ''}:${e.mood}`;
function remember(entry) {
  const e = { at: Date.now(), ...entry };
  fbLog.unshift(e);
  if (fbLog.length > FB_KEEP) fbLog.length = FB_KEEP;
  return [['LPUSH', FB_LOG, JSON.stringify(e)], ['LTRIM', FB_LOG, 0, FB_KEEP - 1]];
}
function rate(e) {
  if (!MOODS.includes(e.mood)) return;
  const cmds = remember({ type: 'mood', ...e });
  console.log(`[stat] feedback ${fbField(e)}${e.mine ? ' (owner)' : ''}`);
  if (!e.mine) {
    fbCounts[fbField(e)] = (fbCounts[fbField(e)] || 0) + 1;
    cmds.push(['HINCRBY', FB_KEY, fbField(e), 1]);
  }
  if (saved) store(cmds).catch(report);
}
function comment(e) {
  const cmds = remember({ type: 'text', ...e });
  console.log(`[stat] comment ${e.game}${e.mine ? ' (owner)' : ''}`);
  if (saved) store(cmds).catch(report);
}
const parseLog = (list) =>
  (Array.isArray(list) ? list : [])
    .map((x) => { try { return JSON.parse(x); } catch (e) { return null; } })
    .filter(Boolean);

function fromMemory() {
  return {
    saved: false,
    startedAt: since,
    lastAt,
    now: Date.now(),
    steps: STEPS.map(([key, label]) => ({ key, label, value: counts[key] })),
    feedback: { counts: { ...fbCounts }, log: fbLog.slice(0, 50) },
  };
}

// The numbers for the dashboard: from the database when there is one, so they include
// everything since the first start; from memory otherwise
async function snapshot() {
  if (!saved) return fromMemory();
  try {
    const [raw, fbRaw, log] = await store([['HGETALL', KEY], ['HGETALL', FB_KEY], ['LRANGE', FB_LOG, 0, 49]]);
    const hash = (r) => {
      const h = {};
      if (Array.isArray(r)) for (let i = 0; i + 1 < r.length; i += 2) h[r[i]] = r[i + 1];
      else Object.assign(h, r || {});
      return h;
    };
    const h = hash(raw);
    const fb = Object.fromEntries(Object.entries(hash(fbRaw)).map(([k, v]) => [k, Number(v) || 0]));
    return {
      saved: true,
      startedAt: Number(h._since) || startedAt,
      lastAt: Number(h._last) || null,
      now: Date.now(),
      steps: STEPS.map(([key, label]) => ({ key, label, value: Number(h[key]) || 0 })),
      feedback: { counts: fb, log: parseLog(log) },
    };
  } catch (e) {
    report(e);
    return { ...fromMemory(), storeError: true };
  }
}

// Start the numbers from zero, e.g. after the owner's own tests. Throws if the database refuses.
async function reset() {
  for (const k of Object.keys(counts)) counts[k] = 0;
  lastAt = null;
  fbCounts = {};
  fbLog = [];
  since = Date.now();
  console.log('[stat] reset');
  if (saved) await store([['DEL', KEY], ['DEL', FB_KEY], ['DEL', FB_LOG], ['HSET', KEY, '_since', since]]);
}

module.exports = { count, snapshot, reset, rate, comment, MOODS, saved, ready };
