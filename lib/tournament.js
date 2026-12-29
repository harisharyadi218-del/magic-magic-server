'use strict';
// Turnamen online sistem gugur (4 atau 8 pemain). Bracket disimpan di memori; piala juara disimpan permanen.
const crypto = require('crypto');
const { UserError, VARIANTS, defaultTc } = require('./util');

function create({ db, hub, social, match, opts = {} }) {
  const tours = new Map(), userTour = new Map();
  const waitMs = opts.waitMs || 60000;
  const code = () => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 6; i++) s += A[crypto.randomInt(A.length)]; return s; };
  const card = id => social.card(social.byId(id) || { pid: '-', username: 'Akun dihapus', avatar: '', rp: 0 });
  const view = t => ({
    code: t.code, variant: t.variant, size: t.size, state: t.state, owner: card(t.owner).pid,
    players: t.players.map(card), champion: t.champion ? card(t.champion).pid : null,
    rounds: t.rounds.map(r => r.map(p => ({ a: card(p.a).pid, an: card(p.a).username, b: card(p.b).pid, bn: card(p.b).username, winner: p.winner ? card(p.winner).pid : null, draws: p.draws, playing: !!p.playing, note: p.note || '' })))
  });
  const sync = t => t.players.forEach(id => { if (userTour.get(id) === t.code) hub.send(id, { ev: 'tour', tour: view(t) }); });

  function mine(uid) { const t = tours.get(userTour.get(uid)); return t ? view(t) : null; }
  function free(uid) {
    const t = tours.get(userTour.get(uid));
    if (!t) { userTour.delete(uid); return; }
    const out = t.rounds.length && t.rounds.flat().some(p => p.winner && (p.a === uid || p.b === uid) && p.winner !== uid);
    if (t.state === 'done' || out) { userTour.delete(uid); return; }
    throw new UserError('Kamu masih terdaftar di turnamen lain.');
  }
  function open(uid, variant, size) {
    if (!VARIANTS.includes(variant)) throw new UserError('Mode tidak dikenal.');
    free(uid);
    if (tours.size > 200) throw new UserError('Server sedang penuh turnamen. Coba nanti.');
    let c; do c = code(); while (tours.has(c));
    const t = { code: c, variant, size: size === 8 ? 8 : 4, owner: uid, players: [uid], rounds: [], state: 'lobby', champion: null, created: Date.now() };
    tours.set(c, t); userTour.set(uid, c);
    return view(t);
  }
  function join(uid, c) {
    const t = tours.get(String(c || '').trim().toUpperCase());
    if (!t || t.state !== 'lobby') throw new UserError('Turnamen tidak ditemukan atau sudah dimulai.');
    if (t.players.includes(uid)) return view(t);
    free(uid);
    if (t.players.length >= t.size) throw new UserError('Turnamen sudah penuh.');
    t.players.push(uid); userTour.set(uid, t.code);
    sync(t);
    return view(t);
  }
  function leave(uid) {
    const t = tours.get(userTour.get(uid));
    if (!t) return;
    if (t.state === 'lobby') {
      userTour.delete(uid);
      t.players = t.players.filter(x => x !== uid);
      if (t.owner === uid || !t.players.length) {
        t.players.forEach(id => { userTour.delete(id); hub.send(id, { ev: 'tour', tour: null, note: 'Turnamen dibatalkan.' }); });
        tours.delete(t.code);
      } else sync(t);
    } else if (t.state === 'running') {
      const p = t.rounds[t.rounds.length - 1].find(x => !x.winner && (x.a === uid || x.b === uid));
      if (p && p.playing) throw new UserError('Selesaikan atau menyerah di pertandinganmu dulu.');
      userTour.delete(uid);
      if (p) { p.note = 'Mundur'; decide(t, p, p.a === uid ? p.b : p.a); }
    } else userTour.delete(uid);
  }
  function start(uid) {
    const t = tours.get(userTour.get(uid));
    if (!t || t.state !== 'lobby') throw new UserError('Tidak ada turnamen yang bisa dimulai.');
    if (t.owner !== uid) throw new UserError('Hanya pembuat turnamen yang bisa memulai.');
    if (t.players.length !== t.size) throw new UserError('Peserta belum lengkap (' + t.players.length + '/' + t.size + ').');
    const order = t.players.slice();
    for (let i = order.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
    t.state = 'running';
    round(t, order);
  }
  function round(t, list) {
    const r = [];
    for (let i = 0; i < list.length; i += 2) r.push({ a: list[i], b: list[i + 1], winner: null, draws: 0, swap: false, playing: false, since: Date.now() });
    t.rounds.push(r);
    sync(t);
    setTimeout(() => r.forEach(p => play(t, p)), 1500);
  }
  /* Mulai pertandingan pasangan; tunggu jika ada yang belum tersambung, lalu nyatakan WO. */
  function play(t, p) {
    if (p.winner || p.playing || t.state !== 'running') return;
    const okA = hub.online(p.a) && !match.inMatch(p.a) && userTour.get(p.a) === t.code;
    const okB = hub.online(p.b) && !match.inMatch(p.b) && userTour.get(p.b) === t.code;
    if (!okA || !okB) {
      if (Date.now() - p.since >= waitMs) { p.note = 'Menang WO'; decide(t, p, okA ? p.a : okB ? p.b : (crypto.randomInt(2) ? p.a : p.b)); }
      else setTimeout(() => play(t, p), 1000);
      return;
    }
    p.playing = true;
    const w = p.swap ? p.b : p.a, b = p.swap ? p.a : p.b;
    match.start({
      variant: t.variant, tc: defaultTc(t.variant), kind: 'tour', w, b, tour: t.code,
      onEnd: (winner, reason, turn) => {
        p.playing = false;
        if (winner === 'draw') {
          p.draws++;
          if (p.draws >= 2) { p.note = 'Seri dua kali: diundi'; decide(t, p, crypto.randomInt(2) ? p.a : p.b); }
          else { p.swap = !p.swap; p.since = Date.now(); p.note = 'Seri, diulang dengan warna ditukar'; sync(t); setTimeout(() => play(t, p), 4000); }
          return;
        }
        const side = winner || (turn === 'w' ? 'b' : 'w');
        decide(t, p, side === 'w' ? w : b);
      }
    }).then(() => sync(t)).catch(e => { console.error(e); p.playing = false; });
  }
  function decide(t, p, winner) {
    if (p.winner) return;
    p.winner = winner;
    const r = t.rounds[t.rounds.length - 1];
    if (r.every(x => x.winner)) {
      if (r.length === 1) {
        t.state = 'done'; t.champion = winner;
        db.run('INSERT INTO trophies(user_id,title,at) VALUES(?,?,?)', winner, 'Juara turnamen ' + t.variant + ' (' + t.size + ' pemain)', Date.now());
        sync(t);
        setTimeout(() => { t.players.forEach(id => { if (userTour.get(id) === t.code) userTour.delete(id); }); tours.delete(t.code); }, 10 * 60000).unref();
      } else setTimeout(() => round(t, r.map(x => x.winner)), 3000);
    }
    sync(t);
  }
  const list = () => [...tours.values()].filter(t => t.state === 'lobby').slice(0, 30).map(t => ({ code: t.code, variant: t.variant, size: t.size, count: t.players.length, owner: card(t.owner).username }));

  return { open, join, leave, start, mine, list };
}

module.exports = { create };
