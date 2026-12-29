'use strict';
/* Aturan permainan di server = kode game itu sendiri (Chess_Magic.html) yang dijalankan tanpa layar di sandbox vm.
   Satu sumber aturan untuk enam mode: tidak ada duplikasi, dan server yang memutuskan sah atau tidaknya tiap aksi. */
const fs = require('fs');
const vm = require('vm');

function load(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const a = html.indexOf('<script>\n(function(){'), b = html.indexOf('</script>', a);
  if (a < 0 || b < 0) throw new Error('Skrip game tidak ditemukan di ' + htmlPath);
  const src = html.slice(a + 8, b).replace(/[A-Za-z0-9+/=]{200,}/g, '');     // buang aset base64
  return new vm.Script(src, { filename: 'chess-magic-rules.js' });
}

/* Elemen DOM tiruan: menerima properti/panggilan apa pun tanpa melakukan apa-apa. */
function stub() {
  const store = new Map();
  return new Proxy(function () {}, {
    get(t, k) {
      if (store.has(k)) return store.get(k);
      if (k === Symbol.toPrimitive) return h => (h === 'number' ? 0 : '');
      if (k === Symbol.iterator) return function* () {};
      if (k === 'then') return undefined;
      if (k === 'length') return 0;
      if (k === 'hidden' || k === 'disabled' || k === 'checked') return false;
      if (k === 'contains') return () => false;
      if (k === 'querySelectorAll') return () => [];
      if (k === 'getBoundingClientRect') return () => ({ left: 0, top: 0, right: 400, bottom: 400, width: 400, height: 400 });
      if (k === 'offsetWidth' || k === 'offsetHeight' || k === 'clientWidth' || k === 'clientHeight') return 400;
      const v = stub(); store.set(k, v); return v;
    },
    set(t, k, v) { store.set(k, v); return true; },
    apply() { return stub(); },
    construct() { return stub(); }
  });
}

function createInstance(script) {
  const timers = [];
  let now = 0, tid = 1;
  const ids = new Map();
  const doc = stub();
  doc.getElementById = id => { if (!ids.has(id)) ids.set(id, stub()); return ids.get(id); };
  doc.createElement = () => stub();
  doc.querySelectorAll = () => [];
  doc.querySelector = () => stub();
  doc.hidden = false;
  const head = {};
  const prefs = JSON.stringify({ intro: false, cine: false, sfx: false, music: false, vib: false, premove: false });
  const win = {
    __HEADLESS__: head, console: { log() {}, warn() {}, error: (...x) => console.error('[rules]', ...x) }, document: doc,
    localStorage: { getItem: k => (k === 'caturulti' ? prefs : null), setItem() {}, removeItem() {} },
    navigator: { userAgent: 'server', onLine: true }, innerWidth: 400, innerHeight: 800, devicePixelRatio: 1,
    performance: { now: () => now },
    setTimeout: (f, ms) => { const id = tid++; timers.push({ id, t: now + (ms || 0), f }); return id; },
    clearTimeout: id => { const i = timers.findIndex(x => x.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, removeEventListener() {},
    history: { pushState() {}, back() {}, replaceState() {} }, location: { href: 'http://server/', protocol: 'http:', host: 'server', search: '' },
    MutationObserver: class { observe() {} }, Image: class {}, getComputedStyle: () => stub(),
    atob: s => Buffer.from(s, 'base64').toString('binary'), Blob: class {}, URL: { createObjectURL: () => '', revokeObjectURL() {} }
  };
  win.window = win;
  script.runInContext(vm.createContext(win), { timeout: 3000 });
  const core = head.core;
  if (!core) throw new Error('Game tidak menyediakan antarmuka aturan (MATCH).');

  /* Jalankan semua timer virtual sampai selesai, supaya animasi tidak memakan waktu di server. */
  async function drain() {
    for (let i = 0; i < 20000; i++) {
      await new Promise(setImmediate);
      if (!timers.length) return;
      timers.sort((x, y) => x.t - y.t || x.id - y.id);
      const t = timers.shift();
      now = Math.max(now, t.t);
      t.f();
    }
    timers.length = 0;
  }

  return {
    async start(cfg) { core.start(cfg); await drain(); },
    async apply(side, action, seed) {
      const p = core.apply(side, action, seed);
      let res;
      p.then(r => { res = r; }, e => { res = { ok: false, err: 'Aturan gagal dijalankan.' }; console.error(e); });
      await drain();
      return res || { ok: false, err: 'Aksi tidak selesai.' };
    },
    state: () => JSON.parse(JSON.stringify(core.state())),
    hash: () => core.hash(),
    api: core
  };
}

function engine(htmlPath) {
  const script = load(htmlPath);
  return { create: () => createInstance(script) };
}

module.exports = { engine };
