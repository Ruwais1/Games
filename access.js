'use strict';
// Paid access: one-time unlock codes for Al-Kaddab.
// A code is signed with UNLOCK_SECRET, so the server can check it without a database.
// Until UNLOCK_SECRET is set on the server, every game stays free.
//
// Settings (environment variables on Render):
//   UNLOCK_SECRET   long random text that signs the codes. NEVER change it: every sold code would stop working.
//   ADMIN_PASSWORD  password for the /admin page that makes new codes.
//   PAY_CONTACT     what buyers see on the locked screen, e.g. a WhatsApp number.
//   BLOCKED_CODES   codes to switch off (a code that leaked), separated by commas.
//   PRICE           the price in riyals shown on the screen (10 if not set).
//   NEXT_PRICE      the price after the launch offer (15 if not set). Set it to 0 to end the offer.
const crypto = require('crypto');
const { env } = require('./util');

const SECRET = env('UNLOCK_SECRET');
// Spaces around a value pasted into Render's settings are a common slip, so ignore them
const ADMIN_PASSWORD = env('ADMIN_PASSWORD').trim();
const CONTACT = env('PAY_CONTACT').trim();
const PAID_GAMES = new Set(['kaddab']); // each host device gets one free game of these

// Price shown on the screen. While NEXT_PRICE is higher, it shows as a launch offer.
const num = (v, d) => {
  const n = Number(String(v).replace(/[٠-٩]/g, (x) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(x))).trim());
  return String(v).trim() !== '' && Number.isFinite(n) && n >= 0 ? n : d;
};
const PRICE = num(env('PRICE'), 10);
const NEXT_PRICE = num(env('NEXT_PRICE'), 15);
const price = PRICE > 0 ? { now: PRICE, later: NEXT_PRICE > PRICE ? NEXT_PRICE : null } : null;

// 32 letters and digits without 0, O, 1 and I, so a code read out loud can't be mistyped
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ID_LEN = 5; // random part
const MAC_LEN = 7; // signature part: 35 bits, so guessing a valid code is hopeless

// Accept the code however it was typed: small letters, spaces, dashes, Arabic digits
function clean(input) {
  return String(input || '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '');
}

function sign(id) {
  const mac = crypto.createHmac('sha256', SECRET).update('kaddab:' + id).digest();
  let out = '';
  for (let i = 0; i < MAC_LEN; i++) out += ALPHABET[mac[i] % 32];
  return out;
}

const format = (raw) => raw.match(/.{1,4}/g).join('-');

// A Saudi mobile number inside PAY_CONTACT becomes a WhatsApp link with a ready message,
// shown as a QR code on the locked screen. Any other contact text just shows as text.
function buyLink(contact) {
  const d = contact.replace(/[٠-٩]/g, (x) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(x))).replace(/\D/g, '');
  const m = d.match(/^(?:00966|966|0)?(5\d{8})$/);
  const text = price ? `هلا، أبي رمز فتح الكذّاب (${price.now.toLocaleString('ar-SA')} ريال)` : 'هلا، أبي رمز فتح الكذّاب';
  return m ? `https://wa.me/966${m[1]}?text=${encodeURIComponent(text)}` : null;
}
const BLOCKED = new Set(env('BLOCKED_CODES').split(',').map(clean).filter(Boolean));

function makeCode() {
  let id = '';
  for (const b of crypto.randomBytes(ID_LEN)) id += ALPHABET[b % 32];
  return format(id + sign(id));
}

// Returns the code written neatly if it is real and not blocked, otherwise null
function checkCode(input) {
  if (!SECRET) return null;
  const raw = clean(input);
  if (raw.length !== ID_LEN + MAC_LEN || [...raw].some((c) => !ALPHABET.includes(c))) return null;
  const id = raw.slice(0, ID_LEN);
  const given = Buffer.from(raw.slice(ID_LEN));
  const real = Buffer.from(sign(id));
  if (!crypto.timingSafeEqual(given, real) || BLOCKED.has(raw)) return null;
  return format(raw);
}

function adminOk(password) {
  if (!SECRET || !ADMIN_PASSWORD || typeof password !== 'string') return false;
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(password.trim()), hash(ADMIN_PASSWORD));
}

// Wrong tries per address, so nobody can sit and guess codes or the admin password
function limiter(max, minutes) {
  const tries = new Map(); // address -> { count, until }
  setInterval(() => {
    for (const [k, t] of tries) if (Date.now() > t.until) tries.delete(k);
  }, 10 * 60 * 1000).unref();
  return {
    blocked(key) {
      const t = tries.get(key);
      return !!t && Date.now() < t.until && t.count >= max;
    },
    fail(key) {
      const t = tries.get(key);
      if (!t || Date.now() > t.until) tries.set(key, { count: 1, until: Date.now() + minutes * 60 * 1000 });
      else t.count++;
    },
  };
}

module.exports = {
  enabled: () => !!SECRET,
  adminReady: () => !!SECRET && !!ADMIN_PASSWORD,
  isPaid: (game) => !!SECRET && PAID_GAMES.has(game),
  contact: CONTACT,
  price,
  buyLink: buyLink(CONTACT),
  makeCode,
  checkCode,
  adminOk,
  codeTries: limiter(10, 15),
  adminTries: limiter(5, 15),
};
