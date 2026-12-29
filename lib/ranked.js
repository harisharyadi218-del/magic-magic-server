'use strict';
// Rank, RP, rating (Elo), musim, dan leaderboard. Semua dihitung di server.
const RANKS = [
  { name: 'Bronze', min: 0 }, { name: 'Silver', min: 800 }, { name: 'Gold', min: 1200 }, { name: 'Diamond', min: 1600 },
  { name: 'Master', min: 2000 }, { name: 'Gukesh', min: 2300 }, { name: 'Hikaru', min: 2500 }, { name: 'Magnus', min: 2700 }
];
const K = 32, SHIELDS = 3, DAY = 86400000;
const rankIndex = rp => { let i = 0; while (i + 1 < RANKS.length && rp >= RANKS[i + 1].min) i++; return i; };
const rankOf = rp => RANKS[rankIndex(rp)].name;
const expected = (mine, theirs) => 1 / (1 + Math.pow(10, (theirs - mine) / 400));

/* score: 1 menang, 0.5 seri, 0 kalah */
function compute(me, opp, score) {
  const E = expected(me.mmr, opp.mmr);
  const mmr = Math.max(100, me.mmr + Math.round(K * (score - E)));
  let delta;
  if (score === 1) delta = Math.max(1, Math.round(K * (1 - E))) + (me.rp < 800 ? 8 : me.rp < 1200 ? 4 : 0);   // bonus pendakian di rank bawah
  else if (score === 0) delta = -Math.max(1, Math.round(K * E));
  else delta = Math.max(0, Math.round(K * (0.5 - E))) + (me.rp < 1600 ? 2 : 0);
  let rp = Math.max(0, me.rp + delta), shields = me.shields, protectedNow = false;
  const before = rankIndex(me.rp);
  if (score === 0 && rankIndex(rp) < before && shields > 0) { rp = RANKS[before].min; shields--; protectedNow = true; }
  const after = rankIndex(rp);
  if (after > before) shields = SHIELDS;
  else if (after < before) shields = 0;
  return { rp, mmr, shields, protected: protectedNow, delta: rp - me.rp };
}

function create(db, opts = {}) {
  const seasonDays = opts.seasonDays || 90;

  function current() {
    let s = db.get('SELECT * FROM seasons WHERE closed=0 ORDER BY id DESC LIMIT 1');
    if (!s) {
      const now = Date.now();
      db.run('INSERT INTO seasons(starts,ends) VALUES(?,?)', now, now + seasonDays * DAY);
      s = db.get('SELECT * FROM seasons WHERE closed=0 ORDER BY id DESC LIMIT 1');
    }
    return s;
  }
  function closeSeason() {
    const s = current();
    db.tx(() => {
      const list = db.all('SELECT id,rp,s_highest,s_matches,s_wins FROM users WHERE deleted=0 AND s_matches>0 ORDER BY rp DESC, mmr DESC, id');
      list.forEach((u, i) => db.run('INSERT OR REPLACE INTO season_results(season,user_id,rp,highest,matches,wins,position) VALUES(?,?,?,?,?,?,?)', s.id, u.id, u.rp, u.s_highest, u.s_matches, u.s_wins, i + 1));
      // soft reset: rank di atas Bronze dipangkas setengah jarak ke 800; riwayat dan rank tertinggi tidak dihapus
      for (const u of db.all('SELECT id,rp,mmr FROM users WHERE deleted=0')) {
        const rp = u.rp > 800 ? 800 + Math.round((u.rp - 800) * 0.5) : u.rp;
        const mmr = 1000 + Math.round((u.mmr - 1000) * 0.75);
        if (rp !== u.rp) db.run('INSERT INTO rp_log(user_id,match_id,before,after,note,season,at) VALUES(?,?,?,?,?,?,?)', u.id, null, u.rp, rp, 'Reset musim ' + s.id, s.id, Date.now());
        db.run('UPDATE users SET rp=?, mmr=?, shields=0, s_matches=0, s_wins=0, s_highest=? WHERE id=?', rp, mmr, rp, u.id);
      }
      db.run('UPDATE seasons SET closed=1, ends=? WHERE id=?', Date.now(), s.id);
    });
    return current();
  }
  function tick() { if (Date.now() >= current().ends) closeSeason(); }

  /* Dipanggil hanya untuk match ranked online yang sudah divalidasi server, di dalam transaksi. */
  function apply(matchId, wId, bId, winner) {
    const s = current(), now = Date.now();
    const get = id => db.get('SELECT id,rp,mmr,shields,highest_rp,s_highest FROM users WHERE id=?', id);
    const players = { w: get(wId), b: get(bId) };
    const since = now - DAY;
    const recent = db.get(`SELECT COUNT(*) AS n FROM matches WHERE kind='ranked' AND winner IS NOT NULL AND ended>? AND id<>? AND ((w_id=? AND b_id=?) OR (w_id=? AND b_id=?))`,
      since, matchId, wId, bId, bId, wId).n;
    const out = {};
    for (const side of ['w', 'b']) {
      const me = players[side], opp = players[side === 'w' ? 'b' : 'w'];
      const score = winner === 'draw' ? 0.5 : winner === side ? 1 : 0;
      const capped = recent >= 3;       // anti farming: pasangan yang sama maksimal 3 hasil ber-RP per 24 jam
      const r = capped ? { rp: me.rp, mmr: me.mmr, shields: me.shields, protected: false, delta: 0 } : compute(me, opp, score);
      db.run(`UPDATE users SET rp=?, mmr=?, shields=?, highest_rp=MAX(highest_rp,?), s_highest=MAX(s_highest,?),
        r_matches=r_matches+1, r_wins=r_wins+?, r_losses=r_losses+?, r_draws=r_draws+?, s_matches=s_matches+1, s_wins=s_wins+? WHERE id=?`,
        r.rp, r.mmr, r.shields, r.rp, r.rp, score === 1 ? 1 : 0, score === 0 ? 1 : 0, score === 0.5 ? 1 : 0, score === 1 ? 1 : 0, me.id);
      const note = capped ? 'Lawan yang sama lebih dari 3x sehari: tanpa RP' : score === 1 ? 'Menang' : score === 0 ? (r.protected ? 'Kalah (proteksi rank)' : 'Kalah') : 'Seri';
      db.run('INSERT INTO rp_log(user_id,match_id,before,after,note,season,at) VALUES(?,?,?,?,?,?,?)', me.id, matchId, me.rp, r.rp, note, s.id, now);
      out[side] = { before: me.rp, after: r.rp, delta: r.delta, rankBefore: rankOf(me.rp), rankAfter: rankOf(r.rp), protected: r.protected, capped };
    }
    return out;
  }

  function leaderboard(userId, { scope, sort, season, limit }) {
    const cur = current();
    limit = Math.min(100, Math.max(1, limit | 0 || 50));
    const friendsOnly = scope === 'friends';
    const filter = friendsOnly
      ? ` AND (u.id=${+userId} OR u.id IN (SELECT CASE WHEN a=${+userId} THEN b ELSE a END FROM friends WHERE status='accepted' AND (a=${+userId} OR b=${+userId})))`
      : '';
    if (season && season !== cur.id) {
      return { season: season | 0, rows: db.all(`SELECT u.pid,u.username,u.avatar,r.rp,r.highest,r.matches,r.wins,u.mmr AS rating FROM season_results r JOIN users u ON u.id=r.user_id
        WHERE r.season=? AND u.deleted=0${filter} ORDER BY r.position LIMIT ?`, season | 0, limit) };
    }
    const order = sort === 'rating' ? 'u.mmr DESC, u.rp DESC' : sort === 'highest' ? 'u.highest_rp DESC, u.rp DESC' : 'u.rp DESC, u.mmr DESC';
    const rows = db.all(`SELECT u.pid,u.username,u.avatar,u.rp,u.highest_rp AS highest,u.mmr AS rating,u.r_matches AS matches,u.r_wins AS wins FROM users u
      WHERE u.deleted=0 AND u.r_matches>0${filter} ORDER BY ${order}, u.id LIMIT ?`, limit);
    return { season: cur.id, rows };
  }

  return { current, closeSeason, tick, apply, leaderboard, list: () => db.all('SELECT id,starts,ends,closed FROM seasons ORDER BY id DESC LIMIT 12') };
}

module.exports = { create, compute, rankOf, rankIndex, RANKS };
