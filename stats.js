'use strict';
// Simple counters for the owner's dashboard on /admin.
// They live in memory, so they start from zero whenever the server restarts
// (a new deploy, or Render waking it up after a nap): the dashboard shows since when.
// Every event is also written to the server log, which Render keeps for a while.

const STEPS = [
  // key, label on the dashboard
  ['screen_opened', 'شاشات انفتحت'],
  ['player_joined', 'لاعبين دخلوا'],
  ['trial_started', 'بدأوا اللعبة المجانية'],
  ['trial_finished', 'خلّصوها للنهاية'],
  ['paywall_seen', 'وصلوا للقفل'],
  ['buy_qr_scanned', 'مسحوا باركود الشراء'],
  ['code_made', 'رموز طلّعتها'],
  ['unlocked_new', 'فتحوا برمز جديد'],
  ['unlocked_saved', 'رجعوا برمز محفوظ'],
  ['paid_game_started', 'ألعاب مدفوعة بدأت'],
];

const startedAt = Date.now();
const counts = Object.fromEntries(STEPS.map(([k]) => [k, 0]));
let lastAt = null;

function count(key, detail) {
  if (!(key in counts)) return;
  counts[key]++;
  lastAt = Date.now();
  console.log(`[stat] ${key}${detail ? ' ' + detail : ''}`);
}

function snapshot() {
  return {
    startedAt,
    lastAt,
    now: Date.now(),
    steps: STEPS.map(([key, label]) => ({ key, label, value: counts[key] })),
  };
}

module.exports = { count, snapshot };
