'use strict';
// Teman, permintaan, blokir, dan profil publik. Klien selalu merujuk pemain lewat Player ID (pid), bukan id internal.
const { UserError } = require('./util');
const { rankOf } = require('./ranked');

const PUB = 'id,pid,username,avatar,rp,highest_rp,mmr,xp,created,matches,wins,losses,draws,r_matches,r_wins,r_losses,r_draws';
const level = xp => Math.floor(Math.sqrt(xp / 100)) + 1;
const card = u => ({ pid: u.pid, username: u.username, avatar: u.avatar, rp: u.rp, rank: rankOf(u.rp), level: level(u.xp || 0) });

function create(db, hub) {
  const sent = new Map();       // uid -> [waktu permintaan] (anti spam)
  const cooldown = new Map();   // "dari>ke" -> waktu boleh meminta lagi
  const pair = (x, y) => (x < y ? [x, y] : [y, x]);
  const row = (x, y) => db.get('SELECT * FROM friends WHERE a=? AND b=?', ...pair(x, y));
  const byId = id => db.get(`SELECT ${PUB} FROM users WHERE id=? AND deleted=0`, id);
  const byPid = pid => db.get(`SELECT ${PUB} FROM users WHERE pid=? AND deleted=0`, String(pid || '').toUpperCase());
  const blocked = (x, y) => !!db.get('SELECT 1 FROM blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)', x, y, y, x);
  const poke = (...ids) => ids.forEach(id => hub.send(id, { ev: 'friends' }));
  const need = pid => { const u = byPid(pid); if (!u) throw new UserError('Pemain tidak ditemukan.'); return u; };
  const areFriends = (x, y) => { const r = row(x, y); return !!r && r.status === 'accepted'; };
  const friendIds = uid => db.all("SELECT CASE WHEN a=? THEN b ELSE a END AS id FROM friends WHERE status='accepted' AND (a=? OR b=?)", uid, uid, uid).map(r => r.id);

  return {
    byId, byPid, blocked, areFriends, friendIds, card, need,
    list(uid) {
      const out = { friends: [], incoming: [], outgoing: [], blocked: [] };
      for (const r of db.all('SELECT * FROM friends WHERE a=? OR b=? ORDER BY created DESC', uid, uid)) {
        const u = byId(r.a === uid ? r.b : r.a);
        if (!u) continue;
        if (r.status === 'accepted') out.friends.push(Object.assign(card(u), { status: hub.status(u.id) }));
        else (r.requester === uid ? out.outgoing : out.incoming).push(card(u));
      }
      out.blocked = db.all('SELECT u.pid,u.username FROM blocks b JOIN users u ON u.id=b.blocked_id WHERE b.user_id=? AND u.deleted=0', uid);
      const order = { online: 0, matchmaking: 1, ingame: 2, offline: 3 };
      out.friends.sort((x, y) => order[x.status] - order[y.status] || x.username.localeCompare(y.username));
      return out;
    },
    add(uid, query) {
      const q = String(query || '').trim();
      if (!q) throw new UserError('Masukkan username atau Player ID.');
      const target = /^cm-/i.test(q) ? byPid(q) : db.get(`SELECT ${PUB} FROM users WHERE uname_lc=? AND deleted=0`, q.toLowerCase());
      if (!target) throw new UserError('Pemain tidak ditemukan.');
      if (target.id === uid) throw new UserError('Kamu tidak bisa menambahkan diri sendiri.');
      if (blocked(uid, target.id)) throw new UserError('Permintaan tidak bisa dikirim ke pemain ini.');
      const r = row(uid, target.id);
      if (r) {
        if (r.status === 'accepted') throw new UserError('Kalian sudah berteman.');
        if (r.requester === uid) throw new UserError('Permintaan sudah dikirim, tunggu jawabannya.');
        db.run("UPDATE friends SET status='accepted' WHERE a=? AND b=?", ...pair(uid, target.id));
        poke(uid, target.id);
        return { accepted: true, user: card(target) };
      }
      const now = Date.now();
      const list = (sent.get(uid) || []).filter(t => now - t < 86400000);
      if (list.length >= 20) throw new UserError('Batas 20 permintaan per hari sudah tercapai.');
      if ((cooldown.get(uid + '>' + target.id) || 0) > now) throw new UserError('Tunggu beberapa menit sebelum mengirim permintaan lagi ke pemain ini.');
      db.run('INSERT INTO friends(a,b,status,requester,created) VALUES(?,?,?,?,?)', ...pair(uid, target.id), 'pending', uid, now);
      list.push(now); sent.set(uid, list);
      hub.send(target.id, { ev: 'friendRequest', from: card(byId(uid)) });
      poke(uid, target.id);
      return { accepted: false, user: card(target) };
    },
    respond(uid, pid, accept) {
      const u = need(pid), r = row(uid, u.id);
      if (!r || r.status !== 'pending' || r.requester === uid) throw new UserError('Permintaan tidak ditemukan.');
      if (accept) db.run("UPDATE friends SET status='accepted' WHERE a=? AND b=?", ...pair(uid, u.id));
      else { db.run('DELETE FROM friends WHERE a=? AND b=?', ...pair(uid, u.id)); cooldown.set(u.id + '>' + uid, Date.now() + 600000); }
      poke(uid, u.id);
    },
    cancel(uid, pid) {
      const u = need(pid), r = row(uid, u.id);
      if (!r || r.status !== 'pending' || r.requester !== uid) throw new UserError('Permintaan tidak ditemukan.');
      db.run('DELETE FROM friends WHERE a=? AND b=?', ...pair(uid, u.id));
      cooldown.set(uid + '>' + u.id, Date.now() + 600000);
      poke(uid, u.id);
    },
    remove(uid, pid) {
      const u = need(pid);
      db.run('DELETE FROM friends WHERE a=? AND b=?', ...pair(uid, u.id));
      poke(uid, u.id);
    },
    block(uid, pid) {
      const u = need(pid);
      if (u.id === uid) throw new UserError('Tidak bisa memblokir diri sendiri.');
      db.run('DELETE FROM friends WHERE a=? AND b=?', ...pair(uid, u.id));
      db.run('INSERT OR IGNORE INTO blocks(user_id,blocked_id) VALUES(?,?)', uid, u.id);
      poke(uid, u.id);
    },
    unblock(uid, pid) {
      const u = need(pid);
      db.run('DELETE FROM blocks WHERE user_id=? AND blocked_id=?', uid, u.id);
      poke(uid);
    },
    profile(viewer, userId) {
      const u = byId(userId);
      if (!u) throw new UserError('Pemain tidak ditemukan.');
      const r = viewer === userId ? null : row(viewer, userId);
      const own = viewer === userId;
      return Object.assign(card(u), {
        self: own,
        relation: own ? 'self' : !r ? 'none' : r.status === 'accepted' ? 'friend' : r.requester === viewer ? 'outgoing' : 'incoming',
        status: own || (r && r.status === 'accepted') ? hub.status(userId) : undefined,
        highestRp: u.highest_rp, highestRank: rankOf(u.highest_rp), rating: u.mmr, created: u.created,
        matches: u.matches, wins: u.wins, losses: u.losses, draws: u.draws,
        winRate: u.matches ? Math.round(100 * u.wins / u.matches) : 0,
        ranked: { matches: u.r_matches, wins: u.r_wins, losses: u.r_losses, draws: u.r_draws, winRate: u.r_matches ? Math.round(100 * u.r_wins / u.r_matches) : 0 },
        trophies: db.all('SELECT title,at FROM trophies WHERE user_id=? ORDER BY at DESC LIMIT 20', userId),
        seasons: db.all('SELECT season,rp,highest,matches,wins,position FROM season_results WHERE user_id=? ORDER BY season DESC LIMIT 12', userId)
      });
    }
  };
}

module.exports = { create, level };
