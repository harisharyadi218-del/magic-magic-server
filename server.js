#!/usr/bin/env node
'use strict';
/* Server Chess Magic: menyajikan game, akun, teman, matchmaking, ranked, turnamen. Tanpa dependensi (Node >= 22.13).
   Jalankan:  node server.js
   Admin:     node server.js admin reset-password <username> | admin end-season */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { UserError } = require('./lib/util');
const ws = require('./lib/ws');
const dbLib = require('./lib/db');
const authLib = require('./lib/auth');
const socialLib = require('./lib/social');
const rankedLib = require('./lib/ranked');
const rulesLib = require('./lib/rules');
const matchLib = require('./lib/match');
const tourLib = require('./lib/tournament');

const VERSION = '2.0.0';

function createServer(cfg = {}) {
  const env = process.env;
  const gamePath = cfg.gamePath || env.GAME_FILE || path.join(__dirname, '..', 'Chess_Magic.html');
  const db = dbLib.open(cfg.dbFile || env.DB_FILE || path.join(__dirname, 'data', 'chessmagic.db'));
  const rules = rulesLib.engine(gamePath);
  const page = fs.readFileSync(gamePath);

  const conns = new Map();       // uid -> Set<socket>
  const ipCount = new Map();
  let social, match, tour;
  const hub = {
    send(uid, msg) { const set = conns.get(uid); if (set) for (const c of set) c.send(msg); },
    online: uid => conns.has(uid),
    status: uid => (!conns.has(uid) ? 'offline' : match.busy(uid) || 'online'),
    presence(uid) { const status = hub.status(uid), u = social.byId(uid); if (u) for (const f of social.friendIds(uid)) hub.send(f, { ev: 'presence', pid: u.pid, status }); }
  };
  const auth = authLib.create(db, { limits: cfg.limits });
  const ranked = rankedLib.create(db, { seasonDays: cfg.seasonDays || +env.SEASON_DAYS || 90 });
  social = socialLib.create(db, hub);
  match = matchLib.create({ db, hub, social, rules, ranked, opts: Object.assign({ allowSameIp: env.ALLOW_SAME_IP === '1' }, cfg.match) });
  tour = tourLib.create({ db, hub, social, match, opts: cfg.tour });
  ranked.current();

  const me = uid => {
    const u = db.get('SELECT must_change,name_changed FROM users WHERE id=?', uid);
    return Object.assign(social.profile(uid, uid), { mustChangePassword: !!u.must_change, nameChangedAt: u.name_changed, season: ranked.current() });
  };
  function attach(c, uid, token) {
    if (c.uid && c.uid !== uid) detach(c);
    c.uid = uid; c.token = token;
    if (!conns.has(uid)) conns.set(uid, new Set());
    conns.get(uid).add(c);
    hub.presence(uid);
    setImmediate(() => {
      match.connected(uid);
      const t = tour.mine(uid);
      if (t) c.send({ ev: 'tour', tour: t });
    });
  }
  function detach(c) {
    const uid = c.uid;
    if (!uid) return;
    c.uid = null; c.token = null;
    const set = conns.get(uid);
    if (!set) return;
    set.delete(c);
    if (!set.size) { conns.delete(uid); match.disconnected(uid); hub.presence(uid); }
  }
  function kick(uid, keep) { for (const c of [...(conns.get(uid) || [])]) if (c !== keep) { c.send({ ev: 'signedOut' }); detach(c); } }

  const open = {
    ping: () => ({ t: Date.now(), version: VERSION }),
    async register(c, m) { const r = await auth.register(m, c.ip); attach(c, r.userId, r.token); return { token: r.token, me: me(r.userId) }; },
    async login(c, m) { const r = await auth.login(m, c.ip); attach(c, r.userId, r.token); return { token: r.token, me: me(r.userId) }; },
    resume(c, m) {
      const uid = auth.resume(m.token);
      if (!uid) throw new UserError('Sesi berakhir, silakan masuk lagi.', 'session');
      attach(c, uid, m.token);
      return { me: me(uid) };
    }
  };
  const authed = {
    logout(c) { auth.logout(c.token); detach(c); return {}; },
    me: c => ({ me: me(c.uid) }),
    async changePassword(c, m) { const r = await auth.changePassword(c.uid, m); c.token = r.token; kick(c.uid, c); return r; },
    async changeUsername(c, m) { await auth.changeUsername(c.uid, m); return { me: me(c.uid) }; },
    setAvatar(c, m) {
      if (typeof m.avatar !== 'string' || m.avatar.length > 120 || !/^[{}"a-z0-9:,\-]*$/.test(m.avatar)) throw new UserError('Avatar tidak valid.');
      db.run('UPDATE users SET avatar=? WHERE id=?', m.avatar, c.uid);
      return { me: me(c.uid) };
    },
    async deleteAccount(c, m) {
      if (match.inMatch(c.uid)) throw new UserError('Selesaikan pertandinganmu dulu.');
      const uid = c.uid, friends = social.friendIds(uid);
      tour.leave(uid);
      await auth.deleteAccount(uid, m);
      kick(uid, c); detach(c);
      friends.forEach(f => hub.send(f, { ev: 'friends' }));
      return {};
    },
    profile: (c, m) => ({ profile: social.profile(c.uid, m.pid ? social.need(m.pid).id : c.uid) }),
    history: (c, m) => ({ rows: match.history(c.uid, m.limit, m.offset) }),
    rpHistory: c => ({ rows: db.all('SELECT before,after,note,season,at FROM rp_log WHERE user_id=? ORDER BY at DESC, id DESC LIMIT 50', c.uid) }),
    friends: c => social.list(c.uid),
    friendAdd: (c, m) => social.add(c.uid, m.query),
    friendRespond: (c, m) => social.respond(c.uid, m.pid, !!m.accept),
    friendCancel: (c, m) => social.cancel(c.uid, m.pid),
    friendRemove: (c, m) => social.remove(c.uid, m.pid),
    block: (c, m) => social.block(c.uid, m.pid),
    unblock: (c, m) => social.unblock(c.uid, m.pid),
    queue: (c, m) => match.queueJoin(c.uid, m.variant, !!m.ranked, c.ip),
    queueCancel: c => { match.queueLeave(c.uid); return {}; },
    roomCreate: (c, m) => ({ room: match.roomCreate(c.uid, m.variant, m.tc) }),
    roomJoin: (c, m) => ({ room: match.roomJoin(c.uid, m.code) }),
    roomLeave: c => { match.roomLeave(c.uid); return {}; },
    roomSet: (c, m) => match.roomSet(c.uid, m.variant, m.tc),
    roomStart: c => match.roomStart(c.uid),
    invite: (c, m) => ({ room: match.invite(c.uid, m.pid, m.variant, m.tc) }),
    inviteRespond: (c, m) => ({ room: match.inviteRespond(c.uid, m.inviteId, !!m.accept) }),
    sync: c => { match.connected(c.uid); return {}; },
    current: c => ({ matchId: match.current(c.uid) }),
    action: (c, m) => match.action(c.uid, m.matchId, m.a),
    resign: (c, m) => match.resign(c.uid, m.matchId),
    draw: (c, m) => match.draw(c.uid, m.matchId, m.what),
    leaderboard: (c, m) => ranked.leaderboard(c.uid, m),
    seasons: () => ({ current: ranked.current(), list: ranked.list(), ranks: rankedLib.RANKS }),
    tourCreate: (c, m) => ({ tour: tour.open(c.uid, m.variant, m.size) }),
    tourJoin: (c, m) => ({ tour: tour.join(c.uid, m.code) }),
    tourLeave: c => tour.leave(c.uid),
    tourStart: c => tour.start(c.uid),
    tourGet: c => ({ tour: tour.mine(c.uid), list: tour.list() })
  };

  async function onMessage(c, text) {
    const now = Date.now();
    const rate = cfg.msgRate || 20;
    c.budget = Math.min(rate * 3, c.budget + (now - c.last) / 1000 * rate); c.last = now;
    if (--c.budget < 0) { c.send({ ev: 'error', err: 'Terlalu banyak permintaan.' }); return c.close(1008); }
    let m;
    try { m = JSON.parse(text); } catch (e) { return c.close(1003); }
    if (!m || typeof m.t !== 'string') return;
    const fn = Object.hasOwn(open, m.t) ? open[m.t] : Object.hasOwn(authed, m.t) ? authed[m.t] : null;
    try {
      if (!fn) throw new UserError('Permintaan tidak dikenal.');
      if (!Object.hasOwn(open, m.t) && !c.uid) throw new UserError('Silakan masuk dulu.', 'session');
      const data = await fn(c, m);
      c.send({ id: m.id, ok: true, data: data || {} });
    } catch (e) {
      if (!(e instanceof UserError)) console.error(e);
      c.send({ id: m.id, ok: false, err: e instanceof UserError ? e.message : 'Terjadi kesalahan di server.', code: e.code });
    }
  }

  const ipOf = req => {
    const peer = req.socket.remoteAddress || '';
    const fwd = req.headers['x-forwarded-for'];
    if (fwd && /^(::1|127\.|::ffff:127\.)/.test(peer)) return String(fwd).split(',').pop().trim();   // reverse proxy lokal
    return peer;
  };

  function handler(req, res) {
    const url = req.url.split('?')[0];
    const head = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (url === '/api/health') {
      res.writeHead(200, Object.assign(head, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }));
      return res.end(JSON.stringify({ ok: true, name: 'chess-magic', version: VERSION }));
    }
    if (req.method === 'GET' && (url === '/' || url === '/index.html' || url === '/Chess_Magic.html')) {
      res.writeHead(200, Object.assign(head, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': page.length, 'Cache-Control': 'no-cache' }));
      return res.end(page);
    }
    res.writeHead(404, head); res.end('Not found');
  }

  const tlsCert = env.TLS_CERT, tlsKey = env.TLS_KEY;
  const server = tlsCert && tlsKey ? https.createServer({ cert: fs.readFileSync(tlsCert), key: fs.readFileSync(tlsKey) }, handler) : http.createServer(handler);
  const all = new Set();
  server.on('upgrade', (req, sock) => {
    if (req.url.split('?')[0] !== '/ws') return sock.destroy();
    const ip = ipOf(req);
    if ((ipCount.get(ip) || 0) >= (cfg.maxPerIp || 30)) return sock.destroy();
    const c = ws.accept(req, sock);
    if (!c) return;
    c.ip = ip; c.uid = null; c.budget = (cfg.msgRate || 20) * 3; c.last = Date.now();
    ipCount.set(ip, (ipCount.get(ip) || 0) + 1); all.add(c);
    c.onmessage = t => { onMessage(c, t); };
    c.onclose = () => { all.delete(c); ipCount.set(ip, ipCount.get(ip) - 1); detach(c); };
  });

  const timers = [
    setInterval(() => match.tickQueue(), 1000),
    setInterval(() => ranked.tick(), 60000),
    setInterval(() => { for (const c of all) { if (!c.alive) { c.close(1001); continue; } c.alive = false; c.ping(); } }, cfg.heartbeatMs || 15000)
  ];

  return {
    server, db, auth, ranked, match,
    listen: (port, host) => new Promise(res => server.listen(port, host, () => res(server.address().port))),
    close: () => new Promise(res => { timers.forEach(clearInterval); for (const c of [...all]) c.close(1001); server.close(() => res()); server.closeAllConnections(); })
  };
}

module.exports = { createServer };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === 'admin') {
    const db = dbLib.open(process.env.DB_FILE || path.join(__dirname, 'data', 'chessmagic.db'));
    (async () => {
      if (args[1] === 'reset-password' && args[2]) {
        const temp = await authLib.create(db).adminReset(args[2]);
        console.log('Password sementara untuk ' + args[2] + ': ' + temp + '\nMinta pemain segera menggantinya.');
      } else if (args[1] === 'end-season') {
        const s = rankedLib.create(db, { seasonDays: +process.env.SEASON_DAYS || 90 }).closeSeason();
        console.log('Musim baru dimulai: #' + s.id + ', berakhir ' + new Date(s.ends).toISOString());
      } else console.log('Perintah: admin reset-password <username> | admin end-season');
      db.close();
    })().catch(e => { console.error(e.message); process.exit(1); });
  } else {
    const app = createServer();
    app.listen(+process.env.PORT || 8080, process.env.HOST || '0.0.0.0').then(port => {
      console.log('Chess Magic server ' + VERSION + ' berjalan di ' + (process.env.TLS_CERT ? 'https' : 'http') + '://localhost:' + port);
      if (!process.env.TLS_CERT) console.log('Catatan: untuk internet publik pakai HTTPS (reverse proxy, atau TLS_CERT dan TLS_KEY).');
    });
  }
}
