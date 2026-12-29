'use strict';
// Akun: hanya username + password. Password di-hash dengan scrypt + salt acak; token sesi disimpan sebagai SHA-256.
const crypto = require('crypto');
const { promisify } = require('util');
const { UserError } = require('./util');

const scrypt = promisify(crypto.scrypt);
const N = 32768, R = 8, P = 1, KEYLEN = 32, MAXMEM = 96 * 1024 * 1024;
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const DAY = 86400000;
const RENAME_DAYS = 30;

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return ['scrypt', N, R, P, salt.toString('base64'), key.toString('base64')].join('$');
}
async function verifyPassword(pw, stored) {
  const [kind, n, r, p, salt, hash] = String(stored).split('$');
  if (kind !== 'scrypt') return false;
  const want = Buffer.from(hash, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), want.length, { N: +n, r: +r, p: +p, maxmem: MAXMEM });
  return crypto.timingSafeEqual(want, got);
}
const sha = t => crypto.createHash('sha256').update(t).digest('hex');

function checkName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new UserError('Username harus 3–16 karakter: huruf, angka, atau garis bawah.');
}
function checkPassword(pw, name) {
  if (typeof pw !== 'string' || pw.length < 8) throw new UserError('Password minimal 8 karakter.');
  if (pw.length > 72) throw new UserError('Password maksimal 72 karakter.');
  if (name && pw.toLowerCase() === name.toLowerCase()) throw new UserError('Password tidak boleh sama dengan username.');
}
function newPid() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += A[crypto.randomInt(A.length)];
  return 'CM-' + s;
}

function create(db, opts = {}) {
  const limits = Object.assign({ userFails: 5, ipFails: 30, lockMs: 5 * 60000, windowMs: 15 * 60000, regPerHour: 5 }, opts.limits);
  const fails = new Map();   // kunci -> {n, first, until}
  const regs = new Map();    // ip -> [waktu]
  let dummy = null;          // hash tiruan: waktu respons sama untuk username yang tidak ada

  function locked(key, max) {
    const f = fails.get(key);
    if (!f) return 0;
    const now = Date.now();
    if (f.until && f.until > now) return f.until - now;
    if (now - f.first > limits.windowMs || (f.until && f.until <= now)) fails.delete(key);
    return 0;
  }
  function fail(key, max) {
    const now = Date.now();
    let f = fails.get(key);
    if (!f || now - f.first > limits.windowMs) { f = { n: 0, first: now, until: 0 }; fails.set(key, f); }
    if (++f.n >= max) f.until = now + limits.lockMs;
  }
  function session(userId, remember) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    db.run('INSERT INTO sessions(token_hash,user_id,created,expires) VALUES(?,?,?,?)', sha(token), userId, now, now + (remember ? 30 * DAY : DAY / 2));
    db.run('DELETE FROM sessions WHERE expires<?', now);
    return token;
  }

  return {
    async register({ username, password, confirm, tos, privacy, remember }, ip) {
      const now = Date.now();
      const list = (regs.get(ip) || []).filter(t => now - t < 3600000);
      if (list.length >= limits.regPerHour) throw new UserError('Terlalu banyak pendaftaran dari jaringan ini. Coba lagi nanti.');
      checkName(username);
      checkPassword(password, username);
      if (password !== confirm) throw new UserError('Konfirmasi password tidak sama.');
      if (tos !== true) throw new UserError('Kamu harus menyetujui Ketentuan Layanan.');
      if (privacy !== true) throw new UserError('Kamu harus menyetujui Kebijakan Privasi.');
      const lc = username.toLowerCase();
      if (db.get('SELECT 1 FROM users WHERE uname_lc=?', lc)) throw new UserError('Username sudah dipakai.');
      const pass = await hashPassword(password);
      let id;
      for (let i = 0; ; i++) {
        try {
          id = Number(db.run('INSERT INTO users(pid,username,uname_lc,pass,created) VALUES(?,?,?,?,?)', newPid(), username, lc, pass, now).lastInsertRowid);
          break;
        } catch (e) {
          if (/uname_lc/.test(e.message)) throw new UserError('Username sudah dipakai.');
          if (i > 3) throw e;
        }
      }
      list.push(now); regs.set(ip, list);
      return { userId: id, token: session(id, remember) };
    },

    async login({ username, password, remember }, ip) {
      if (typeof username !== 'string' || typeof password !== 'string' || password.length > 72 || username.length > 32) throw new UserError('Username atau password salah.');
      const lc = username.toLowerCase();
      const uk = 'u:' + lc + '|' + ip, ik = 'ip:' + ip;
      const wait = Math.max(locked(uk, limits.userFails), locked(ik, limits.ipFails));
      if (wait) throw new UserError('Terlalu banyak percobaan login. Coba lagi dalam ' + Math.ceil(wait / 60000) + ' menit.', 'locked');
      const u = db.get('SELECT id,pass FROM users WHERE uname_lc=? AND deleted=0', lc);
      if (!dummy) dummy = await hashPassword(crypto.randomBytes(12).toString('hex'));
      const ok = await verifyPassword(password, u ? u.pass : dummy);
      if (!u || !ok) { fail(uk, limits.userFails); fail(ik, limits.ipFails); throw new UserError('Username atau password salah.'); }
      fails.delete(uk);
      return { userId: u.id, token: session(u.id, remember) };
    },

    resume(token) {
      if (typeof token !== 'string' || token.length > 100) return null;
      const s = db.get('SELECT s.user_id AS id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>? AND u.deleted=0', sha(token), Date.now());
      return s ? s.id : null;
    },
    logout(token) { if (typeof token === 'string') db.run('DELETE FROM sessions WHERE token_hash=?', sha(token)); },

    async changePassword(userId, { old, password, confirm }) {
      const u = db.get('SELECT username,pass FROM users WHERE id=?', userId);
      if (typeof old !== 'string' || !(await verifyPassword(old, u.pass))) throw new UserError('Password lama salah.');
      checkPassword(password, u.username);
      if (password !== confirm) throw new UserError('Konfirmasi password tidak sama.');
      db.run('UPDATE users SET pass=?, must_change=0 WHERE id=?', await hashPassword(password), userId);
      db.run('DELETE FROM sessions WHERE user_id=?', userId);
      return { token: session(userId, true) };
    },

    async changeUsername(userId, { username, password }) {
      const u = db.get('SELECT username,uname_lc,pass,name_changed FROM users WHERE id=?', userId);
      if (typeof password !== 'string' || !(await verifyPassword(password, u.pass))) throw new UserError('Password salah.');
      checkName(username);
      const left = u.name_changed + RENAME_DAYS * DAY - Date.now();
      if (left > 0) throw new UserError('Username hanya bisa diganti tiap ' + RENAME_DAYS + ' hari. Tunggu ' + Math.ceil(left / DAY) + ' hari lagi.');
      const lc = username.toLowerCase();
      if (lc !== u.uname_lc && db.get('SELECT 1 FROM users WHERE uname_lc=?', lc)) throw new UserError('Username sudah dipakai.');
      db.run('UPDATE users SET username=?, uname_lc=?, name_changed=? WHERE id=?', username, lc, Date.now(), userId);
    },

    async deleteAccount(userId, { password }) {
      const u = db.get('SELECT pass FROM users WHERE id=?', userId);
      if (typeof password !== 'string' || !(await verifyPassword(password, u.pass))) throw new UserError('Password salah.');
      db.tx(() => {
        db.run('DELETE FROM sessions WHERE user_id=?', userId);
        db.run('DELETE FROM friends WHERE a=? OR b=?', userId, userId);
        db.run('DELETE FROM blocks WHERE user_id=? OR blocked_id=?', userId, userId);
        db.run('DELETE FROM rp_log WHERE user_id=?', userId);
        db.run('DELETE FROM season_results WHERE user_id=?', userId);
        db.run('DELETE FROM trophies WHERE user_id=?', userId);
        // baris disisakan sebagai penanda anonim agar riwayat lawan tetap utuh
        db.run(`UPDATE users SET deleted=1, username='Akun dihapus', uname_lc=?, pid=?, pass='', avatar='', rp=0, highest_rp=0, r_matches=0, s_matches=0 WHERE id=?`,
          '#' + userId, '#' + userId, userId);
      });
    },

    /* Pemulihan oleh admin (tidak ada email): buat password sementara. */
    async adminReset(username) {
      const u = db.get('SELECT id FROM users WHERE uname_lc=? AND deleted=0', String(username).toLowerCase());
      if (!u) throw new UserError('Akun tidak ditemukan.');
      const temp = crypto.randomBytes(9).toString('base64url');
      db.run('UPDATE users SET pass=?, must_change=1 WHERE id=?', await hashPassword(temp), u.id);
      db.run('DELETE FROM sessions WHERE user_id=?', u.id);
      return temp;
    }
  };
}

module.exports = { create };
