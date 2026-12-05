'use strict';
const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const { normalize, cleanText } = require('./util');
const access = require('./access');
const stats = require('./stats');

// الألعاب المتوفرة. لإضافة لعبة جديدة: سوِّ ملف لها بنفس الشكل وأضفها هنا
const GAMES = {
  kaddab: require('./kaddab'),
  outsider: require('./outsider'),
  detective: require('./detective'),
  drawing: require('./drawing'),
};

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;
const MAX_NAME = 14;
// Test players that play on their own, for trying the games without people
const BOT_NAMES = ['بوت سعد', 'بوت نورة', 'بوت فيصل', 'بوت ريم', 'بوت مشاري', 'بوت لولو', 'بوت عبود', 'بوت دانة'];
const PUBLIC = path.join(__dirname, 'Public');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Render sits in front of the server, so the visitor's address comes in a header
app.set('trust proxy', 1);

app.get('/', (req, res) => res.sendFile(path.join(PUBLIC, 'player.html')));
app.get('/host', (req, res) => res.sendFile(path.join(PUBLIC, 'host.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC, 'admin.html')));
app.use(express.static(PUBLIC, { index: false }));

// Secret page for the owner: checks the password before every admin request
function adminOnly(req, res, next) {
  if (!access.enabled()) return res.status(503).json({ error: 'الدفع مو مفعّل: أضف UNLOCK_SECRET و ADMIN_PASSWORD في إعدادات السيرفر.' });
  if (!access.adminReady()) return res.status(503).json({ error: 'السيرفر ما لقى ADMIN_PASSWORD. تأكد من اسمه في Render حرف حرف، واحفظ، وانتظر النشر يخلص.' });
  if (access.adminTries.blocked(req.ip)) return res.status(429).json({ error: 'محاولات كثيرة. جرّب بعد ربع ساعة.' });
  if (!access.adminOk(req.body && req.body.password)) {
    access.adminTries.fail(req.ip);
    return res.status(401).json({ error: 'كلمة المرور غلط.' });
  }
  next();
}
const adminBody = express.json({ limit: '1kb' });

// A new unlock code for each buyer
app.post('/admin/code', adminBody, adminOnly, (req, res) => {
  stats.count('code_made');
  res.json({ code: access.makeCode() });
});

// The numbers for the dashboard
const gameTitles = () => Object.fromEntries(Object.values(GAMES).map((g) => [g.key, g.title]));
app.post('/admin/stats', adminBody, adminOnly, async (req, res) => res.json({ ...(await stats.snapshot()), titles: gameTitles() }));

// Start the numbers from zero (the owner's tests, or a clean start on launch day)
app.post('/admin/stats/reset', adminBody, adminOnly, async (req, res) => {
  try {
    await stats.reset();
    res.json({ ...(await stats.snapshot()), titles: gameTitles() });
  } catch (e) {
    res.status(502).json({ error: 'ما قدرنا نصفّر الأرقام في قاعدة البيانات. جرّب مرة ثانية.' });
  }
});

// The visitor's address behind Render's proxy, for limiting wrong code tries.
// Take the last entry: Render's proxy adds it, while earlier entries come from the visitor
// and can be faked to dodge the limit. Same rule as Express's 'trust proxy' 1 above.
function clientIp(socket) {
  const fwd = String(socket.handshake.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : (socket.handshake.address || '').trim();
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) return a.address;
    }
  }
  return null;
}

// رابط الموقع: على Render ياخذ رابط الموقع، وفي البيت يحوّل localhost إلى عنوان اللابتوب على الواي فاي
function siteUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0].trim();
  const u = new URL(`${proto}://${req.headers.host}`);
  if (['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
    const ip = lanAddress();
    if (ip) u.hostname = ip;
  }
  return u.origin + '/';
}

// الباركود
app.get('/qr', async (req, res) => {
  try {
    let url = siteUrl(req);
    if (req.query.room) url += '?room=' + encodeURIComponent(req.query.room);
    const dataUrl = await QRCode.toDataURL(url, {
      margin: 1,
      width: 520,
      color: { dark: '#1B2A4EFF', light: '#F6E7C8FF' },
    });
    res.json({ url, dataUrl });
  } catch (e) {
    res.status(500).json({ error: 'qr' });
  }
});

// QR code on the locked screen. It points to /buy on this site, which counts the scan
// and then opens WhatsApp to the seller with a ready message.
const buyQrs = new Map(); // link -> image
app.get('/buy-qr', async (req, res) => {
  if (!access.enabled() || !access.buyLink) return res.status(404).json({ error: 'no-link' });
  try {
    const link = new URL('/buy', siteUrl(req)).href;
    if (!buyQrs.has(link)) buyQrs.set(link, await QRCode.toDataURL(link, { margin: 1, width: 360, color: { dark: '#1B2A4EFF', light: '#F6E7C8FF' } }));
    res.json({ dataUrl: buyQrs.get(link) });
  } catch (e) {
    res.status(500).json({ error: 'qr' });
  }
});
app.get('/buy', (req, res) => {
  if (!access.enabled() || !access.buyLink) return res.redirect('/');
  stats.count('buy_qr_scanned');
  res.redirect(access.buyLink);
});

// ===== Rooms: each family gets its own code and its own game =====
const rooms = new Map(); // code -> room

function newCode() {
  let code;
  do code = String(1000 + Math.floor(Math.random() * 9000));
  while (rooms.has(code));
  return code;
}

function createRoom(code) {
  const hostsRoom = 'hosts:' + code;
  let lastSeen = Date.now();

// ===== الجلسة: اللاعبين يدخلون مرة، ويلعبون كل الألعاب =====
const defaults = (schema) => Object.fromEntries(schema.map((s) => [s.key, s.default]));
const session = {
  stage: 'lobby', // lobby | playing
  selected: 'kaddab',
  settings: Object.fromEntries(Object.entries(GAMES).map(([k, g]) => [k, defaults(g.settings)])),
  players: new Map(), // id -> { id, name, score, connected, socketId }
  unlocked: false, // a valid unlock code was entered on this screen
  trialUsed: false, // this screen already played its free paid game
  trialRunning: false, // the game on now is the free one
  lockCounted: false, // this screen's first sight of the lock went into the dashboard
  codePending: false, // the screen said it is about to send a saved code
  owner: false, // the owner's own screen (logged in to /admin on this browser): test bots allowed
  screenCounted: false, // this screen went into the dashboard once
  gameNo: 0, // counts the games played on this screen
  lastGame: null, // the game that just ended, for the players' one-tap rating
};

// Players can rate a game for 20 minutes after it ends, once each
const FEEDBACK_WINDOW = 20 * 60 * 1000;
function noteGameEnd() {
  if (!game || game.phase !== 'final' || (session.lastGame && session.lastGame.no === session.gameNo)) return;
  session.lastGame = {
    no: session.gameNo,
    id: crypto.randomBytes(4).toString('hex'),
    key: session.selected,
    title: GAMES[session.selected].title,
    trial: session.trialRunning,
    at: Date.now(),
    players: new Set([...session.players.values()].filter((p) => !p.bot).map((p) => p.id)),
    moods: new Map(),
    texts: new Set(),
  };
}
function feedbackFor(p) {
  const lg = session.lastGame;
  if (!lg || !lg.players.has(p.id) || Date.now() - lg.at > FEEDBACK_WINDOW) return null;
  return { id: lg.id, game: lg.title, rated: lg.moods.has(p.id), texted: lg.texts.has(p.id) };
}

// Dashboard counts for this room. The owner's own screen doesn't count: those are tests, not customers.
const track = (key) => {
  if (!session.owner) stats.count(key, 'room=' + code);
};
const tokens = new Map(); // رمز سري محفوظ في الجوال -> playerId
let game = null; // اللعبة الشغالة الحين

const ctx = {
  players: () => [...session.players.values()],
  connected: () => [...session.players.values()].filter((p) => p.connected),
  get: (id) => session.players.get(id),
  broadcast: () => broadcast(),
};

// With payments on, a locked screen can only play the paid game; the others show with a lock and open with a code
const visible = (g) => !access.enabled() || session.unlocked || access.isPaid(g.key);
// Test bots: only on the owner's screen once payments are on (always on a home copy without payments)
const botsAllowed = () => !access.enabled() || session.owner;

// For the dashboard: count once per screen the moment it first shows the lock
function noteLock() {
  // A screen about to send its saved code is a returning buyer, not someone stopped by the lock
  if (session.codePending) return;
  if (session.lockCounted || session.stage !== 'lobby' || session.unlocked || !session.trialUsed) return;
  if (!access.isPaid(session.selected)) return;
  session.lockCounted = true;
  track('paywall_seen');
}

function snapshot() {
  noteLock();
  const s = {
    stage: session.stage,
    selected: session.selected,
    maxName: MAX_NAME,
    players: ctx.players().map((p) => ({ id: p.id, name: p.name, score: p.score, connected: p.connected, bot: !!p.bot })),
    bots: botsAllowed(),
  };
  if (access.enabled()) {
    s.paywall = {
      paid: Object.keys(GAMES).filter(access.isPaid),
      unlocked: session.unlocked,
      trial: !session.trialUsed,
      trialRounds: GAMES.kaddab.trialRounds,
      contact: access.contact,
      price: access.price,
      buy: !!access.buyLink,
    };
  }
  if (session.stage === 'lobby') {
    s.games = Object.values(GAMES).map((g) => ({
      key: g.key,
      locked: !visible(g),
      title: g.title,
      tagline: g.tagline,
      howTo: g.howTo || null,
      minPlayers: g.minPlayers,
      maxPlayers: MAX_PLAYERS,
      settings: g.settings,
      values: session.settings[g.key],
    }));
  } else {
    s.game = session.selected;
    s.title = GAMES[session.selected].title;
    s.g = game.snapshot();
  }
  return s;
}

// Each bot asks the game what to do next; a move runs once, after a human-like delay
function driveBots() {
  if (!game || !game.botMove) return;
  for (const p of session.players.values()) {
    if (!p.bot) continue;
    const plan = game.botMove(p);
    if (!plan || p.botKey === plan.key) continue;
    p.botKey = plan.key;
    const current = game;
    setTimeout(() => {
      if (game !== current || !session.players.has(p.id)) return;
      const again = game.botMove(p);
      if (again && again.key === plan.key) game.action(p, again.data, () => {});
    }, plan.delay);
  }
}

function addBot() {
  if (session.players.size >= MAX_PLAYERS) return;
  const taken = new Set(ctx.players().map((p) => p.name));
  const name = BOT_NAMES.find((n) => !taken.has(n));
  if (!name) return;
  const id = 'bot-' + crypto.randomBytes(4).toString('hex');
  session.players.set(id, { id, name, score: 0, connected: true, socketId: null, bot: true });
}

function broadcast() {
  noteGameEnd();
  const s = snapshot();
  io.to(hostsRoom).emit('state', s);
  lastSeen = Date.now();
  for (const p of session.players.values()) {
    if (!p.socketId) continue;
    const me = { id: p.id, name: p.name, score: p.score, g: game ? game.meView(p) : null, fb: feedbackFor(p) };
    io.to(p.socketId).emit('state', { ...s, me });
  }
  driveBots();
}

function startGame(extra = {}) {
  const def = GAMES[session.selected];
  for (const [id, p] of session.players) if (!p.connected) session.players.delete(id);
  for (const [t, id] of tokens) if (!session.players.has(id)) tokens.delete(t);
  for (const p of session.players.values()) {
    p.score = 0;
    p.botKey = null;
  }
  session.gameNo++;
  session.lastGame = null; // a new game closes the rating of the last one
  game = def.create(ctx, { ...session.settings[def.key], ...extra });
  session.stage = 'playing';
  session.trialRunning = !!extra.trial;
  game.start();
}

function endGame() {
  if (game) game.stop();
  game = null;
  session.stage = 'lobby';
  for (const p of session.players.values()) p.score = 0;
  broadcast();
}

function attach(socket) {
  const ack = (cb) => (typeof cb === 'function' ? cb : () => {});
  const isHost = () => socket.rooms.has(hostsRoom);
  const me = () => session.players.get(socket.data.playerId);

  // ----- الشاشة -----
  // The screen says whether this device already used its free game
  socket.on('host:hello', (data) => {
    socket.join(hostsRoom);
    if (data && data.trialUsed) session.trialUsed = true;
    if (data && data.hasCode && !session.unlocked) session.codePending = true;
    // The admin password this browser saved on /admin marks the owner's screen
    if (data && typeof data.owner === 'string' && data.owner && !session.owner && access.adminReady()) {
      const ip = clientIp(socket);
      if (!access.adminTries.blocked(ip)) {
        if (access.adminOk(data.owner)) session.owner = true;
        else access.adminTries.fail(ip);
      }
    }
    if (!session.screenCounted) {
      session.screenCounted = true;
      track('screen_opened');
    }
    socket.emit('state', snapshot());
  });

  // A code typed on the screen, or the one it remembered from last time ({ code, saved: true })
  socket.on('host:unlock', (data, cb) => {
    const reply = ack(cb);
    if (!isHost()) return reply({ error: 'حدّث الصفحة وجرّب مرة ثانية.' });
    session.codePending = false;
    if (!access.enabled() || session.unlocked) return reply({ ok: true });
    const ip = clientIp(socket);
    if (access.codeTries.blocked(ip)) {
      noteLock();
      return reply({ error: 'محاولات كثيرة. جرّب بعد ربع ساعة.' });
    }
    const saved = !!(data && typeof data === 'object' && data.saved);
    const valid = access.checkCode(data && typeof data === 'object' ? data.code : data);
    if (!valid) {
      access.codeTries.fail(ip);
      noteLock(); // a saved code that stopped working: this screen really is at the lock now
      return reply({ error: 'الرمز غلط. تأكد منه وجرّب مرة ثانية.', bad: true });
    }
    session.unlocked = true;
    // A saved code coming back is a buyer playing again: the best sign the game is worth it
    track(saved ? 'unlocked_saved' : 'unlocked_new');
    reply({ ok: true, code: valid });
    broadcast();
  });

  socket.on('host:select', (key) => {
    if (!isHost() || session.stage !== 'lobby' || !GAMES[key] || !visible(GAMES[key])) return;
    session.selected = key;
    broadcast();
  });

  socket.on('host:setting', (data) => {
    if (!isHost() || session.stage !== 'lobby' || !data) return;
    const def = GAMES[data.game];
    const setting = def && def.settings.find((s) => s.key === data.key);
    if (!setting || !setting.options.some((o) => o.value === data.value)) return;
    session.settings[def.key][setting.key] = data.value;
    broadcast();
  });

  socket.on('host:addBot', () => {
    if (!isHost() || session.stage !== 'lobby' || !botsAllowed()) return;
    addBot();
    broadcast();
  });

  socket.on('host:clearBots', () => {
    if (!isHost() || session.stage !== 'lobby') return;
    for (const [id, p] of session.players) if (p.bot) session.players.delete(id);
    broadcast();
  });

  socket.on('host:start', () => {
    if (!isHost() || session.stage !== 'lobby' || !visible(GAMES[session.selected])) return;
    if (ctx.connected().length < GAMES[session.selected].minPlayers) return;
    if (access.isPaid(session.selected) && !session.unlocked) {
      if (session.trialUsed) return; // locked: the screen shows the code box instead
      session.trialUsed = true; // the free game starts now: the fixed sample questions
      track('trial_started');
      return startGame({ trial: true });
    }
    if (access.isPaid(session.selected)) track('paid_game_started');
    startGame();
  });

  socket.on('host:action', (type) => {
    if (!isHost() || !game || typeof type !== 'string') return;
    const before = game.phase;
    game.hostAction(type);
    if (session.trialRunning && before !== 'final' && game && game.phase === 'final') track('trial_finished');
  });

  socket.on('host:end', () => {
    if (!isHost() || session.stage !== 'playing') return;
    endGame();
  });

  // ----- الجوالات -----
  socket.on('player:join', (data, cb) => {
    const reply = ack(cb);
    const token = typeof data?.token === 'string' ? data.token.slice(0, 64) : '';
    const name = cleanText(data?.name, MAX_NAME);
    if (!token) return reply({ error: 'صار خطأ. حدّث الصفحة وجرّب مرة ثانية.' });
    if (!name) return reply({ error: 'اكتب اسمك.' });

    let p = session.players.get(tokens.get(token));
    const nameTaken = ctx.players().some((o) => o !== p && normalize(o.name) === normalize(name));

    if (!p) {
      if (session.stage !== 'lobby') {
        return reply({ error: 'اللعبة بدأت. تقدر تدخل أول ما يرجعون للقائمة.', retry: true });
      }
      if (session.players.size >= MAX_PLAYERS) return reply({ error: `العدد مكتمل (${MAX_PLAYERS} لاعبين).` });
      if (nameTaken) return reply({ error: 'الاسم مأخوذ، اختر غيره.' });
      p = { id: crypto.randomBytes(6).toString('hex'), name, score: 0, connected: true, socketId: socket.id };
      session.players.set(p.id, p);
      tokens.set(token, p.id);
      track('player_joined');
    } else {
      if (session.stage === 'lobby' && name !== p.name) {
        if (nameTaken) return reply({ error: 'الاسم مأخوذ، اختر غيره.' });
        p.name = name;
      }
      const old = p.socketId;
      p.socketId = socket.id;
      p.connected = true;
      if (old && old !== socket.id) io.sockets.sockets.get(old)?.disconnect(true);
    }
    socket.data.playerId = p.id;
    reply({ ok: true, name: p.name });
    broadcast();
  });

  socket.on('player:action', (data, cb) => {
    const reply = ack(cb);
    const p = me();
    if (!p || !game || !data || typeof data.type !== 'string') return reply({ error: 'ما فيه لعبة شغالة.' });
    game.action(p, data, reply);
  });

  // ----- رأي اللاعبين: one mood per player per game, then optional words -----
  socket.on('player:feedback', (data, cb) => {
    const reply = ack(cb);
    const p = me();
    const lg = session.lastGame;
    if (!p || !lg || !data || data.id !== lg.id || !feedbackFor(p)) return reply({ error: 'انتهى وقت التقييم.' });
    const base = { game: lg.key, trial: lg.trial, mine: session.owner };
    if (typeof data.mood === 'string') {
      if (!stats.MOODS.includes(data.mood)) return reply({ error: 'اختر وحدة من الثلاث.' });
      if (!lg.moods.has(p.id)) {
        lg.moods.set(p.id, data.mood);
        stats.rate({ ...base, mood: data.mood });
      }
    } else {
      const text = cleanText(data.text, 200);
      if (!text) return reply({ error: 'اكتب شي قبل.' });
      if (lg.moods.has(p.id) && !lg.texts.has(p.id)) {
        lg.texts.add(p.id);
        stats.comment({ ...base, mood: lg.moods.get(p.id), text });
      }
    }
    reply({ ok: true });
    broadcast();
  });

  socket.on('disconnect', () => {
    const p = me();
    if (!p || p.socketId !== socket.id) return;
    p.connected = false;
    p.socketId = null;
    if (game) game.onDisconnect(p);
    else broadcast();
  });
}

  return { code, attach, get lastSeen() { return lastSeen; } };
}

io.on('connection', (socket) => {
  // The big screen asks for its old room if it still exists, otherwise gets a new one
  socket.on('room:host', (code, cb) => {
    if (typeof cb !== 'function') return;
    if (socket.data.room) return cb({ code: socket.data.room });
    let room = rooms.get(String(code));
    if (!room) {
      room = createRoom(newCode());
      rooms.set(room.code, room);
    }
    socket.data.room = room.code;
    room.attach(socket);
    cb({ code: room.code });
  });

  // A phone joins the room whose code it scanned or typed
  socket.on('room:join', (code, cb) => {
    if (typeof cb !== 'function') return;
    if (socket.data.room) return cb(socket.data.room === String(code) ? { ok: true } : { error: 'حدّث الصفحة عشان تدخل غرفة ثانية.' });
    const room = rooms.get(String(code));
    if (!room) return cb({ error: 'ما لقينا غرفة بهالرمز. تأكد منه من الشاشة.' });
    socket.data.room = room.code;
    room.attach(socket);
    cb({ ok: true });
  });
});

// Forget rooms nobody used for 3 hours
setInterval(() => {
  for (const [code, room] of rooms) {
    if (Date.now() - room.lastSeen > 3 * 60 * 60 * 1000) rooms.delete(code);
  }
}, 10 * 60 * 1000);

server.listen(PORT, () => {
  const ip = lanAddress();
  console.log(`الألعاب شغالة على المنفذ ${PORT}`);
  // Shows up in Render's logs: which payment settings the server found (never their values)
  if (!access.enabled()) console.log('  الدفع: مو مفعّل، كل الألعاب مجانية');
  else console.log(`  الدفع: مفعّل. كلمة مرور صفحة الأدمن: ${access.adminReady() ? 'موجودة' : 'ناقصة'}`);
  if (!stats.saved) console.log('  الأرقام: في الذاكرة بس، تتصفّر مع كل تشغيل');
  else stats.ready.then((ok) => console.log(`  الأرقام: ${ok ? 'محفوظة في قاعدة البيانات' : 'قاعدة البيانات ما ردّت، شيّك على رابطها ومفتاحها'}`));
  console.log(`  الشاشة:   http://localhost:${PORT}/host`);
  if (ip) console.log(`  الجوالات: http://${ip}:${PORT}/  (لازم نفس الواي فاي)`);
});
