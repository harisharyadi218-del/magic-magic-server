'use strict';
// Penyimpanan SQLite bawaan Node (node:sqlite).
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, pid TEXT NOT NULL UNIQUE, username TEXT NOT NULL, uname_lc TEXT NOT NULL UNIQUE,
  pass TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, name_changed INTEGER NOT NULL DEFAULT 0,
  must_change INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0,
  rp INTEGER NOT NULL DEFAULT 0, mmr INTEGER NOT NULL DEFAULT 1000, highest_rp INTEGER NOT NULL DEFAULT 0, shields INTEGER NOT NULL DEFAULT 0,
  r_matches INTEGER NOT NULL DEFAULT 0, r_wins INTEGER NOT NULL DEFAULT 0, r_losses INTEGER NOT NULL DEFAULT 0, r_draws INTEGER NOT NULL DEFAULT 0,
  s_matches INTEGER NOT NULL DEFAULT 0, s_wins INTEGER NOT NULL DEFAULT 0, s_highest INTEGER NOT NULL DEFAULT 0,
  matches INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0, draws INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS friends(a INTEGER NOT NULL, b INTEGER NOT NULL, status TEXT NOT NULL, requester INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(a,b));
CREATE TABLE IF NOT EXISTS blocks(user_id INTEGER NOT NULL, blocked_id INTEGER NOT NULL, PRIMARY KEY(user_id,blocked_id));
CREATE TABLE IF NOT EXISTS matches(
  id TEXT PRIMARY KEY, variant TEXT NOT NULL, kind TEXT NOT NULL, w_id INTEGER, b_id INTEGER, winner TEXT, reason TEXT,
  started INTEGER NOT NULL, ended INTEGER NOT NULL, plies INTEGER NOT NULL, season INTEGER NOT NULL, log TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS m_w ON matches(w_id, ended);
CREATE INDEX IF NOT EXISTS m_b ON matches(b_id, ended);
CREATE TABLE IF NOT EXISTS rp_log(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, match_id TEXT, before INTEGER NOT NULL, after INTEGER NOT NULL, note TEXT NOT NULL, season INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS rp_u ON rp_log(user_id, at);
CREATE TABLE IF NOT EXISTS seasons(id INTEGER PRIMARY KEY AUTOINCREMENT, starts INTEGER NOT NULL, ends INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS season_results(season INTEGER NOT NULL, user_id INTEGER NOT NULL, rp INTEGER NOT NULL, highest INTEGER NOT NULL, matches INTEGER NOT NULL, wins INTEGER NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(season,user_id));
CREATE TABLE IF NOT EXISTS trophies(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, title TEXT NOT NULL, at INTEGER NOT NULL);
`;

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000;');
  db.exec(SCHEMA);
  const cache = new Map();
  const st = sql => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
  return {
    get: (sql, ...p) => st(sql).get(...p),
    all: (sql, ...p) => st(sql).all(...p),
    run: (sql, ...p) => st(sql).run(...p),
    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const r = fn(); db.exec('COMMIT'); return r; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    close: () => db.close()
  };
}

module.exports = { open };
