'use strict';
// Matchmaking, custom room, undangan, dan jalannya pertandingan (server yang memegang aturan, jam, dan hasil).
const crypto = require('crypto');
const { UserError, VARIANTS, TIME, defaultTc } = require('./util');
const { rankOf } = require('./ranked');

const MAX_PLIES = 600;

function create({ db, hub, social, rules, ranked, opts = {} }) {
  const firstMoveMs = opts.firstMoveMs || 45000, graceMs = opts.graceMs || 60000, inviteMs = opts.inviteMs || 120000;
  const matches = new Map(), userMatch = new Map();
  const queues = new Map(), userQueue = new Map();
  const rooms = new Map(), userRoom = new Map();
  const invites = new Map();

  const code = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 6; i++) s += A[crypto.randomInt(A.length)]; return s; };
  const seed = () => crypto.randomInt(1, 0x7fffffff);
  const pub = id => social.card(social.byId(id));
  const other = s => (s === 'w' ? 'b' : 'w');
  const checkVariant = v => { if (!VARIANTS.includes(v)) throw new UserError('Mode tidak dikenal.'); return v; };

  function busy(uid) { return userMatch.has(uid) ? 'ingame' : userQueue.has(uid) ? 'matchmaking' : null; }
  function assertFree(uid) {
    if (userMatch.has(uid)) throw new UserError('Kamu masih punya pertandingan yang berjalan.');
  }

  /* ---------- Matchmaking ---------- */
  function queueLeave(uid) {
    const key = userQueue.get(uid);
    if (!key) return false;
    userQueue.delete(uid);
    const q = queues.get(key);
    const i = q.findIndex(e => e.uid === uid);
    if (i >= 0) q.splice(i, 1);
    hub.presence(uid);
    return true;
  }
  function queueJoin(uid, variant, isRanked, ip) {
    checkVariant(variant); assertFree(uid); queueLeave(uid); roomLeave(uid);
    const key = variant + (isRanked ? ':r' : ':c');
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push({ uid, ip, since: Date.now() });
    userQueue.set(uid, key);
    hub.presence(uid);
    setImmediate(tickQueue);
  }
  function tickQueue() {
    const now = Date.now();
    for (const [key, q] of queues) {
      const [variant, kind] = key.split(':');
      const isRanked = kind === 'r';
      const range = e => isRanked ? Math.min(600, 100 + 50 * Math.floor((now - e.since) / 5000)) : Infinity;
      for (let i = 0; i < q.length; i++) {
        const a = q[i], am = social.byId(a.uid);
        if (!am) continue;
        let best = -1, bestGap = Infinity;
        for (let j = i + 1; j < q.length; j++) {
          const b = q[j], bm = social.byId(b.uid);
          if (!bm || social.blocked(a.uid, b.uid)) continue;
          if (isRanked && !opts.allowSameIp && a.ip === b.ip) continue;     // cegah farming dari satu jaringan
          const gap = Math.abs(am.mmr - bm.mmr);
          if (gap <= Math.min(range(a), range(b)) && gap < bestGap) { best = j; bestGap = gap; }
        }
        if (best >= 0) {
          const b = q[best];
          q.splice(best, 1); q.splice(i, 1); i--;
          userQueue.delete(a.uid); userQueue.delete(b.uid);
          const [w, bl] = crypto.randomInt(2) ? [a.uid, b.uid] : [b.uid, a.uid];
          start({ variant, tc: defaultTc(variant), kind: isRanked ? 'ranked' : 'casual', w, b: bl }).catch(e => console.error(e));
        }
      }
      for (const e of q) hub.send(e.uid, { ev: 'queue', variant, ranked: isRanked, seconds: Math.floor((now - e.since) / 1000), range: isRanked ? range(e) : null, waiting: q.length });
    }
  }

  /* ---------- Custom room (selalu casual) ---------- */
  function roomView(r) { return { code: r.code, variant: r.variant, tc: r.tc, owner: pub(r.owner).pid, members: r.members.map(pub) }; }
  function roomSync(r) { r.members.forEach(id => hub.send(id, { ev: 'room', room: roomView(r) })); }
  function roomLeave(uid) {
    const c = userRoom.get(uid);
    if (!c) return;
    userRoom.delete(uid);
    const r = rooms.get(c);
    if (!r) return;
    r.members = r.members.filter(x => x !== uid);
    if (r.owner === uid || !r.members.length) {
      r.members.forEach(id => { userRoom.delete(id); hub.send(id, { ev: 'room', room: null, note: 'Room ditutup oleh pemiliknya.' }); });
      rooms.delete(c);
    } else roomSync(r);
  }
  function roomCreate(uid, variant, tc) {
    checkVariant(variant); assertFree(uid); queueLeave(uid); roomLeave(uid);
    let c; do c = code(); while (rooms.has(c));
    const r = { code: c, owner: uid, variant, tc: TIME[tc] ? tc : defaultTc(variant), members: [uid], created: Date.now() };
    rooms.set(c, r); userRoom.set(uid, c);
    return roomView(r);
  }
  function roomJoin(uid, c) {
    const r = rooms.get(String(c || '').trim().toUpperCase());
    if (!r) throw new UserError('Room tidak ditemukan.');
    assertFree(uid);
    if (r.members.includes(uid)) return roomView(r);
    if (r.members.length >= 2) throw new UserError('Room sudah penuh.');
    if (social.blocked(uid, r.owner)) throw new UserError('Kamu tidak bisa masuk ke room ini.');
    queueLeave(uid); roomLeave(uid);
    r.members.push(uid); userRoom.set(uid, r.code);
    roomSync(r);
    return roomView(r);
  }
  function myRoom(uid) { const r = rooms.get(userRoom.get(uid)); if (!r) throw new UserError('Kamu tidak sedang di room.'); return r; }
  function roomSet(uid, variant, tc) {
    const r = myRoom(uid);
    if (r.owner !== uid) throw new UserError('Hanya pemilik room yang bisa mengubah pengaturan.');
    r.variant = checkVariant(variant); if (TIME[tc]) r.tc = tc;
    roomSync(r);
  }
  async function roomStart(uid) {
    const r = myRoom(uid);
    if (r.owner !== uid) throw new UserError('Hanya pemilik room yang bisa memulai.');
    if (r.members.length < 2) throw new UserError('Tunggu lawan masuk dulu.');
    if (r.members.some(x => !hub.online(x) || userMatch.has(x))) throw new UserError('Lawan belum siap.');
    const [a, b] = r.members;
    const [w, bl] = crypto.randomInt(2) ? [a, b] : [b, a];
    rooms.delete(r.code); r.members.forEach(x => userRoom.delete(x));
    await start({ variant: r.variant, tc: r.tc, kind: 'room', w, b: bl });
  }
  function invite(uid, pid, variant, tc) {
    const t = social.need(pid);
    if (!social.areFriends(uid, t.id)) throw new UserError('Hanya teman yang bisa diundang.');
    if (!hub.online(t.id)) throw new UserError('Temanmu sedang offline.');
    if (userMatch.has(t.id)) throw new UserError('Temanmu sedang bermain.');
    const room = userRoom.has(uid) ? roomView(myRoom(uid)) : roomCreate(uid, variant || 'classic', tc);
    for (const v of invites.values()) if (v.from === uid && v.to === t.id && v.expires > Date.now()) throw new UserError('Undangan sudah terkirim, tunggu jawabannya.');
    const id = code(), expires = Date.now() + inviteMs;
    invites.set(id, { from: uid, to: t.id, code: room.code, expires });
    setTimeout(() => {
      const v = invites.get(id);
      if (!v) return;
      invites.delete(id);
      hub.send(v.from, { ev: 'inviteResult', inviteId: id, result: 'expired' });
      hub.send(v.to, { ev: 'inviteGone', inviteId: id });
    }, inviteMs).unref();
    hub.send(t.id, { ev: 'invite', inviteId: id, from: pub(uid), variant: room.variant, expiresIn: inviteMs });
    return room;
  }
  function inviteRespond(uid, id, accept) {
    const v = invites.get(id);
    if (!v || v.to !== uid || v.expires < Date.now()) throw new UserError('Undangan sudah kedaluwarsa.');
    invites.delete(id);
    if (!accept) { hub.send(v.from, { ev: 'inviteResult', inviteId: id, result: 'declined', by: pub(uid).username }); return null; }
    if (!rooms.has(v.code)) throw new UserError('Room undangan sudah ditutup.');
    const room = roomJoin(uid, v.code);
    hub.send(v.from, { ev: 'inviteResult', inviteId: id, result: 'accepted', by: pub(uid).username });
    return room;
  }

  /* ---------- Pertandingan ---------- */
  function payload(m, uid) {
    return {
      id: m.id, variant: m.variant, kind: m.kind, tc: m.tc, seed: m.seed, side: m.w === uid ? 'w' : 'b',
      players: { w: m.cards.w, b: m.cards.b }, log: m.log, turn: m.turn, clock: clockNow(m), tour: m.tour || null,
      opponentOnline: hub.online(m.w === uid ? m.b : m.w), drawOffer: m.draw
    };
  }
  function running(m) { return m.moved[m.turn] > 0; }
  function clockNow(m) {
    const c = { w: m.clock.w, b: m.clock.b, running: null };
    if (!m.ended && running(m)) { c[m.turn] = Math.max(0, c[m.turn] - (Date.now() - m.since)); c.running = m.turn; }
    return c;
  }
  function both(m, msg) { hub.send(m.w, msg); hub.send(m.b, msg); }
  function arm(m) {
    clearTimeout(m.timer);
    if (m.ended) return;
    const turn = m.turn, ply = m.log.length;
    const ms = running(m) ? Math.max(50, m.clock[turn] - (Date.now() - m.since)) : firstMoveMs;
    m.timer = setTimeout(() => {
      m.chain = m.chain.then(() => {
        if (m.ended || m.turn !== turn) return;
        if (running(m)) {
          if (Date.now() - m.since >= m.clock[turn] - 20) { m.clock[turn] = 0; finish(m, other(turn), 'timeout'); }
          else arm(m);
        } else if (m.log.length === ply) finish(m, m.kind === 'tour' ? other(turn) : null, 'noshow');
        else arm(m);
      }).catch(e => console.error(e));
    }, ms);
  }

  async function start({ variant, tc, kind, w, b, tour, onEnd }) {
    queueLeave(w); queueLeave(b); roomLeave(w); roomLeave(b);
    const [base, inc] = TIME[tc] || TIME[defaultTc(variant)];
    const m = {
      id: crypto.randomUUID(), variant, tc, kind, w, b, tour, onEnd, seed: seed(), log: [], turn: 'w', moved: { w: 0, b: 0 },
      clock: { w: base * 1000, b: base * 1000 }, inc: inc * 1000, since: Date.now(), started: Date.now(),
      cards: { w: pub(w), b: pub(b) }, ended: false, draw: null, drawAt: {}, dc: {}, chain: Promise.resolve(), rules: rules.create()
    };
    userMatch.set(w, m.id); userMatch.set(b, m.id); matches.set(m.id, m);
    await m.rules.start({ variant, seed: m.seed });
    for (const uid of [w, b]) { hub.send(uid, { ev: 'matchStart', match: payload(m, uid) }); hub.presence(uid); }
    for (const uid of [w, b]) if (!hub.online(uid)) disconnected(uid);
    arm(m);
    return m;
  }

  function find(uid, id) {
    const m = matches.get(id);
    if (!m || m.ended || (m.w !== uid && m.b !== uid)) throw new UserError('Pertandingan tidak ditemukan.');
    return m;
  }
  const num = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : undefined);
  function clean(a) {
    if (!a || typeof a !== 'object' || !['move', 'buy', 'skill', 'ult', 'reroll', 'spin', 'discard'].includes(a.k)) throw new UserError('Aksi tidak dikenal.');
    const o = { k: a.k };
    for (const f of ['from', 'to', 'i', 'j']) if (num(a[f], -1, 63) !== undefined) o[f] = a[f];
    if (a.target === null) o.target = null; else if (num(a.target, 0, 63) !== undefined) o.target = a.target;
    if (['Q', 'R', 'B', 'N'].includes(a.promo)) o.promo = a.promo;
    if (typeof a.skill === 'string' && /^[a-z_]{1,40}$/.test(a.skill)) o.skill = a.skill;
    return o;
  }

  function action(uid, id, raw) {
    const m = find(uid, id), a = clean(raw), side = m.w === uid ? 'w' : 'b';
    const job = m.chain.then(async () => {
      if (m.ended) throw new UserError('Pertandingan sudah selesai.');
      if (side !== m.turn) throw new UserError('Bukan giliranmu.');
      const spent = running(m) ? Date.now() - m.since : 0;
      if (spent >= m.clock[side]) { m.clock[side] = 0; finish(m, other(side), 'timeout'); throw new UserError('Waktumu habis.'); }
      const s = seed();
      const res = await m.rules.apply(side, a, s);
      if (!res.ok) throw new UserError(res.err || 'Aksi tidak sah.', 'illegal');
      if (m.ended) return;
      m.log.push({ side, a, seed: s });
      if (res.turn !== side) {
        if (running(m)) m.clock[side] = m.clock[side] - (Date.now() - m.since) + m.inc;
        m.moved[side]++; m.turn = res.turn; m.since = Date.now();
        m.draw = null;
      }
      both(m, { ev: 'action', matchId: m.id, seq: m.log.length, side, a, seed: s, hash: res.hash, turn: m.turn, clock: clockNow(m) });
      if (res.over) finish(m, res.over.winner, res.over.reason);
      else if (m.moved.w + m.moved.b >= MAX_PLIES) finish(m, 'draw', 'maxPlies');
      else arm(m);
    });
    m.chain = job.catch(() => {});
    return job;
  }
  function resign(uid, id) {
    const m = find(uid, id);
    finish(m, m.w === uid ? 'b' : 'w', 'resign');
  }
  function draw(uid, id, what) {
    const m = find(uid, id), side = m.w === uid ? 'w' : 'b';
    if (what === 'offer') {
      if (m.draw) throw new UserError('Sudah ada tawaran seri.');
      const last = m.drawAt[side];
      if (last !== undefined && m.log.length - last < 6) throw new UserError('Tunggu beberapa langkah sebelum menawarkan seri lagi.');
      m.draw = side; m.drawAt[side] = m.log.length;
      both(m, { ev: 'draw', matchId: m.id, from: side });
    } else {
      if (!m.draw || m.draw === side) throw new UserError('Tidak ada tawaran seri.');
      if (what === 'accept') finish(m, 'draw', 'agree');
      else { m.draw = null; both(m, { ev: 'draw', matchId: m.id, from: null }); }
    }
  }

  function finish(m, winner, reason) {
    if (m.ended) return;
    m.clock = clockNow(m);
    m.ended = true;
    clearTimeout(m.timer); clearTimeout(m.dc.w); clearTimeout(m.dc.b);
    const short = m.moved.w < 2 || m.moved.b < 2;
    if (short && m.kind !== 'tour' && ['resign', 'disconnect', 'timeout', 'agree'].includes(reason)) { winner = null; reason = 'tooShort'; }
    const plies = m.moved.w + m.moved.b, now = Date.now();
    let rp = null;
    try {
      db.tx(() => {
        db.run('INSERT INTO matches(id,variant,kind,w_id,b_id,winner,reason,started,ended,plies,season,log) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
          m.id, m.variant, m.kind, m.w, m.b, winner, reason, m.started, now, plies, ranked.current().id, JSON.stringify({ seed: m.seed, actions: m.log }));
        if (winner) for (const side of ['w', 'b']) {
          const uid = side === 'w' ? m.w : m.b, win = winner === side ? 1 : 0, dr = winner === 'draw' ? 1 : 0, loss = 1 - win - dr;
          db.run('UPDATE users SET matches=matches+1, wins=wins+?, losses=losses+?, draws=draws+?, xp=xp+? WHERE id=?', win, loss, dr, win ? 30 : dr ? 20 : 10, uid);
        }
        if (winner && m.kind === 'ranked') rp = ranked.apply(m.id, m.w, m.b, winner);
      });
    } catch (e) { console.error('Gagal menyimpan hasil pertandingan:', e); }
    userMatch.delete(m.w); userMatch.delete(m.b); matches.delete(m.id);
    for (const side of ['w', 'b']) {
      const uid = side === 'w' ? m.w : m.b;
      hub.send(uid, { ev: 'matchEnd', matchId: m.id, winner, reason, side, kind: m.kind, rp: rp ? rp[side] : null, clock: m.clock });
      hub.presence(uid);
    }
    if (m.onEnd) m.onEnd(winner, reason, m.turn);
  }

  function disconnected(uid) {
    queueLeave(uid); roomLeave(uid);
    const m = matches.get(userMatch.get(uid));
    if (!m || m.ended) return;
    const side = m.w === uid ? 'w' : 'b', opp = side === 'w' ? m.b : m.w;
    clearTimeout(m.dc[side]);
    m.dc[side] = setTimeout(() => {
      if (m.ended || hub.online(uid)) return;
      finish(m, hub.online(opp) ? other(side) : null, 'disconnect');
    }, graceMs);
    hub.send(opp, { ev: 'opponent', matchId: m.id, online: false, grace: graceMs });
  }
  /* Saat tersambung lagi: lanjutkan pertandingan yang masih berjalan. */
  function connected(uid) {
    const m = matches.get(userMatch.get(uid));
    if (!m || m.ended) return false;
    const side = m.w === uid ? 'w' : 'b';
    clearTimeout(m.dc[side]);
    hub.send(side === 'w' ? m.b : m.w, { ev: 'opponent', matchId: m.id, online: true });
    hub.send(uid, { ev: 'matchStart', match: payload(m, uid), resumed: true });
    return true;
  }

  function history(uid, limit, offset) {
    limit = Math.min(50, Math.max(1, limit | 0 || 20));
    return db.all(`SELECT m.id,m.variant,m.kind,m.winner,m.reason,m.ended,m.plies,m.w_id,m.b_id,u.username AS opp,u.pid AS oppPid,
        (SELECT after-before FROM rp_log r WHERE r.match_id=m.id AND r.user_id=?) AS rpDelta
      FROM matches m JOIN users u ON u.id=CASE WHEN m.w_id=? THEN m.b_id ELSE m.w_id END
      WHERE m.w_id=? OR m.b_id=? ORDER BY m.ended DESC LIMIT ? OFFSET ?`, uid, uid, uid, uid, limit, Math.max(0, offset | 0))
      .map(r => {
        const side = r.w_id === uid ? 'w' : 'b';
        return { id: r.id, variant: r.variant, kind: r.kind, at: r.ended, plies: r.plies, reason: r.reason, side, opponent: r.opp, opponentPid: r.oppPid,
          result: !r.winner ? 'abort' : r.winner === 'draw' ? 'draw' : r.winner === side ? 'win' : 'loss', rpDelta: r.rpDelta };
      });
  }

  return {
    busy, queueJoin, queueLeave, tickQueue, roomCreate, roomJoin, roomLeave, roomSet, roomStart, invite, inviteRespond,
    start, action, resign, draw, disconnected, connected, history, inMatch: uid => userMatch.has(uid), current: uid => userMatch.get(uid) || null,
    stats: () => ({ matches: matches.size, queued: userQueue.size, rooms: rooms.size })
  };
}

module.exports = { create };
