// Volt Rally server. No dependencies: run with  node server.js
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA = path.join(process.env.DATA_DIR || __dirname, 'data.json');
const PAGE = path.join(__dirname, 'public', 'index.html');
const TRACK = 2000, CARS = ['be6', 'kia'], SHORT = { be6: 'BE6', kia: 'EV6' };

/* ---------- storage: online database if configured, otherwise data.json ---------- */
const DB_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
const DB_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const KEY = 'voltrally:data';
if (!DB_URL !== !DB_TOKEN) { console.error('Set BOTH UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.'); process.exit(1); }
const ONLINE = !!DB_URL;
let db = { board: {}, history: [], faces: {} };

async function redis(...command) {
  const r = await fetch(DB_URL, {
    method: 'POST', headers: { Authorization: 'Bearer ' + DB_TOKEN },
    body: JSON.stringify(command), signal: AbortSignal.timeout(8000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
  return j.result;
}
// If loading fails we stop, so that an empty board never overwrites real scores.
async function load() {
  let text = null;
  if (ONLINE) text = await redis('GET', KEY);
  else try { text = fs.readFileSync(DATA, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (text) db = Object.assign(db, JSON.parse(text));
}
let dirty = false, writing = null;
function save() {
  if (!ONLINE) {
    fs.writeFileSync(DATA + '.tmp', JSON.stringify(db));
    fs.renameSync(DATA + '.tmp', DATA);
    return;
  }
  dirty = true;
  if (!writing) writing = flush().finally(() => { writing = null; });
}
// one write at a time, newest data wins, retry until it succeeds
async function flush() {
  while (dirty) {
    dirty = false;
    try { await redis('SET', KEY, JSON.stringify(db)); }
    catch (e) {
      console.error('Database save failed, retrying:', e.message);
      dirty = true;
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}
process.on('SIGTERM', async () => {
  setTimeout(() => process.exit(1), 10000).unref();
  await writing;
  process.exit(0);
});

/* ---------- leaderboard ---------- */
function record(entries) {   // [{name, car, total|null, cpu}]
  const [a, b] = entries.map(e => e.total === null ? Infinity : e.total);
  const win = a === b ? null : a < b ? 0 : 1;
  entries.forEach((e, i) => {
    if (e.cpu) return;
    const id = '$' + e.name.toLowerCase();
    const p = db.board[id] || (db.board[id] = { name: e.name, points: 0, wins: 0, losses: 0, ties: 0, best: null });
    if (win === null) { p.ties++; p.points += 2; }
    else if (win === i) { p.wins++; p.points += 3; }
    else { p.losses++; p.points += 1; }
    if (e.total !== null && (p.best === null || e.total < p.best)) p.best = e.total;
  });
  db.history.unshift({
    at: Date.now(), winner: win === null ? null : entries[win].name,
    line: entries.map(e => `${e.name} (${SHORT[e.car]}) ${e.total === null ? 'DNF' : e.total.toFixed(1) + 's'}`).join(' vs ')
  });
  db.history = db.history.slice(0, 30);
  save();
  return win;
}

/* ---------- course ---------- */
function makeCourse() {
  const obs = [], zones = [], R = Math.random;
  for (let a = 350; a < TRACK - 300; a += 550) zones.push({ from: a + R() * 80, to: a + 230 });
  for (let d = 90; d < TRACK - 60; d += 55 + R() * 30) {
    if (R() < .13) { obs.push({ d, type: 'breaker', lane: -1 }); continue; }
    const lane = Math.floor(R() * 3);
    obs.push({ d, type: ['cone', 'pothole', 'barrier', 'truck'][Math.floor(R() * 4)], lane });
    if (R() < .35) obs.push({ d, type: 'cone', lane: (lane + 1 + Math.floor(R() * 2)) % 3 });
  }
  return { obs, zones };
}

/* ---------- rooms ---------- */
const rooms = new Map();
const send = (res, msg) => res.write('data: ' + JSON.stringify(msg) + '\n\n');
function snapshot(room) {
  return {
    type: 'room', code: room.code, phase: room.phase, round: room.round,
    players: room.players.map(p => ({ name: p.name, car: p.car, online: !!p.stream, ready: p.ready })),
    course: room.course, startsIn: room.startAt ? (room.startAt - Date.now()) / 1000 : 0, result: room.result
  };
}
function broadcast(room) {
  room.touched = Date.now();
  const s = snapshot(room);
  room.players.forEach(p => p.stream && send(p.stream, s));
}
function startRound(room) {
  clearTimeout(room.timer);
  room.round++; room.phase = 'racing'; room.course = makeCourse(); room.result = null;
  room.startAt = Date.now() + 3500;
  room.players.forEach(p => { p.ready = false; p.finish = null; });
  room.timer = setTimeout(() => endRound(room), 5 * 60 * 1000);
  broadcast(room);
}
function endRound(room) {
  if (room.phase !== 'racing') return;
  clearTimeout(room.timer);
  const entries = room.players.map(p => ({
    name: p.name, car: p.car, cpu: false,
    time: p.finish && p.finish.time, pen: p.finish ? p.finish.pen : 0, count: p.finish && p.finish.count,
    total: p.finish ? Math.round((p.finish.time + p.finish.pen) * 10) / 10 : null
  }));
  // nobody finished: abandoned race, not scored
  const win = entries.some(e => e.total !== null) ? record(entries) : null;
  room.phase = 'done'; room.result = { entries, win };
  broadcast(room);
}

/* ---------- requests ---------- */
class Bad extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
function cleanName(n) {
  const s = String(n || '').replace(/\s+/g, ' ').trim().slice(0, 12);
  if (!s) throw new Bad('Enter your name first.');
  if (s.toLowerCase() === 'cpu') throw new Bad('Pick a different name.');
  return s;
}
const num = (v, max) => { if (typeof v !== 'number' || !(v >= 0 && v <= max)) throw new Bad('Bad number.'); return v; };
const counts = c => Object.fromEntries(['crash', 'bump', 'speed', 'flip'].map(k => [k, num(c && c[k], 1000)]));
const checkCar = c => { if (!CARS.includes(c)) throw new Bad('Pick a car.'); return c; };
function seat(body) {
  const room = rooms.get(String(body.code || '').toUpperCase());
  if (!room) throw new Bad('Room not found. It may have expired.', 404);
  const i = room.players.findIndex(p => p.token === body.token);
  if (i < 0) throw new Bad('Not in this room.', 403);
  return [room, room.players[i], i];
}
const newPlayer = (name, car) => ({ name, car, token: crypto.randomBytes(12).toString('hex'), stream: null, ready: false, finish: null });

const api = {
  create(b) {
    const name = cleanName(b.name), car = checkCar(b.car);
    if (rooms.size >= 200) throw new Bad('Server is full, try later.', 503);
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    let code;
    do code = Array.from({ length: 4 }, () => abc[crypto.randomInt(abc.length)]).join(''); while (rooms.has(code));
    const p = newPlayer(name, car);
    rooms.set(code, { code, players: [p], phase: 'lobby', round: 0, course: null, startAt: 0, result: null, timer: null, touched: Date.now() });
    return { code, token: p.token, seat: 0 };
  },
  join(b) {
    const name = cleanName(b.name);
    const room = rooms.get(String(b.code || '').trim().toUpperCase());
    if (!room) throw new Bad('No room with that code.', 404);
    if (room.players.length > 1) throw new Bad('That room already has two players.', 409);
    if (room.players[0].name.toLowerCase() === name.toLowerCase()) throw new Bad('Both players need different names.');
    const p = newPlayer(name, CARS.find(c => c !== room.players[0].car));
    room.players.push(p);
    broadcast(room);
    return { code: room.code, token: p.token, seat: 1 };
  },
  ready(b) {
    const [room, p] = seat(b);
    if (room.phase === 'racing' || b.round !== room.round) return {};
    p.ready = true;
    if (room.players.length === 2 && room.players.every(q => q.ready)) startRound(room); else broadcast(room);
    return {};
  },
  pos(b) {
    const [room, , i] = seat(b);
    const other = room.players[1 - i];
    if (room.phase === 'racing' && b.round === room.round && other && other.stream)
      send(other.stream, { type: 'pos', round: room.round, s: {
        d: num(b.s.d, TRACK), v: num(b.s.v, 300), x: num(b.s.x, 2), pen: num(b.s.pen, 10000),
        stun: Math.max(0, Number(b.s.stun) || 0), flip: !!b.s.flip } });
    return {};
  },
  finish(b) {
    const [room, p] = seat(b);
    if (room.phase !== 'racing' || b.round !== room.round || p.finish) return {};
    p.finish = { time: num(b.time, 600), pen: num(b.pen, 10000), count: counts(b.count) };
    if (room.players.every(q => q.finish)) endRound(room);
    else { clearTimeout(room.timer); room.timer = setTimeout(() => endRound(room), 30000); }  // other driver gets 30s
    return {};
  },
  leave(b) {
    const [room, p] = seat(b);
    clearTimeout(room.timer);
    if (room.phase === 'racing' && room.players.some(q => q.finish)) endRound(room);
    if (p.stream) p.stream.end();
    p.stream = null;
    room.players.forEach(q => q !== p && q.stream && send(q.stream, { type: 'closed', who: p.name }));
    rooms.delete(room.code);
    return {};
  },
  cpu(b) {
    const name = cleanName(b.name), car = checkCar(b.car);
    const entry = (n, c, r, cpu) => ({ name: n, car: c, cpu, total: r.time === null ? null : Math.round((num(r.time, 600) + num(r.pen, 10000)) * 10) / 10 });
    record([entry(name, car, b.me, false), entry('CPU', CARS.find(c => c !== car), b.bot, true)]);
    return {};
  },
  face(b) {
    const car = checkCar(b.car);
    if (typeof b.image !== 'string' || b.image.length > 60000 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(b.image))
      throw new Bad('Could not use that picture.');
    db.faces[car] = b.image; save();
    return {};
  }
};

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(PAGE).pipe(res);
  }
  if (req.method === 'GET' && url.pathname === '/api/data') {
    return json(res, 200, { board: Object.values(db.board), history: db.history, faces: db.faces, storage: ONLINE ? 'online' : 'file' });
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
    let room, p;
    try { [room, p] = seat(Object.fromEntries(url.searchParams)); }
    catch (e) { return json(res, e.status || 400, { error: e.message }); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    if (p.stream) p.stream.end();
    p.stream = res;
    req.on('close', () => { if (p.stream === res) { p.stream = null; broadcast(room); } });
    return broadcast(room);
  }
  const action = url.pathname.slice(5);
  if (req.method === 'POST' && url.pathname.startsWith('/api/') && Object.prototype.hasOwnProperty.call(api, action)) {
    let raw = '';
    req.on('data', d => { raw += d; if (raw.length > 70000) req.destroy(); });
    req.on('end', () => {
      try { json(res, 200, api[action](JSON.parse(raw || '{}') || {})); }
      catch (e) {
        if (!e.status) console.error(e);
        json(res, e.status || 500, { error: e.status ? e.message : 'Server error.' });
      }
    });
    return;
  }
  res.writeHead(404); res.end('Not found');
});

// keep live connections open and drop rooms idle for 30 minutes
setInterval(() => {
  for (const [code, room] of rooms) {
    room.players.forEach(p => p.stream && p.stream.write(': ping\n\n'));
    if (Date.now() - room.touched > 30 * 60 * 1000) {
      clearTimeout(room.timer);
      room.players.forEach(p => p.stream && p.stream.end());
      rooms.delete(code);
    }
  }
}, 20000);

load().then(() => server.listen(PORT, () => {
  console.log('Scores are stored in ' + (ONLINE ? 'the online database.' : DATA));
  console.log('Volt Rally is running.\n  This computer:  http://localhost:' + PORT);
  Object.values(os.networkInterfaces()).flat()
    .filter(n => n && n.family === 'IPv4' && !n.internal)
    .forEach(n => console.log('  Phones on the same Wi-Fi:  http://' + n.address + ':' + PORT));
}), e => { console.error('Could not load saved scores:', e.message); process.exit(1); });
