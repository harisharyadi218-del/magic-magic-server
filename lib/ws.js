'use strict';
// WebSocket (RFC 6455) minimal tanpa dependensi: teks JSON, ping/pong, close.
const crypto = require('crypto');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX = 64 * 1024;

class Socket {
  constructor(sock) {
    this.s = sock; this.buf = Buffer.alloc(0); this.frags = []; this.fragLen = 0;
    this.open = true; this.alive = true; this.onmessage = null; this.onclose = null;
    sock.setNoDelay(true);
    sock.on('data', d => this._data(d));
    sock.on('close', () => this._closed());
    sock.on('error', () => this._closed());
    sock.on('end', () => this._closed());
  }
  _data(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.open) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; if (b.readUInt32BE(2)) return this.close(1009); len = b.readUInt32BE(6); off = 10; }
      if (!masked) return this.close(1002);
      if (len > MAX) return this.close(1009);
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op === 8) return this.close(1000);
      if (op === 9) { this._frame(10, data.subarray(0, 125)); continue; }
      if (op === 10) { this.alive = true; continue; }
      if (op !== 1 && op !== 0) return this.close(1003);
      this.frags.push(data); this.fragLen += data.length;
      if (this.fragLen > MAX) return this.close(1009);
      if (fin) {
        const text = Buffer.concat(this.frags).toString('utf8');
        this.frags = []; this.fragLen = 0; this.alive = true;
        if (this.onmessage) this.onmessage(text);
      }
    }
  }
  _frame(op, data) {
    if (!this.open) return;
    const n = data.length;
    let h;
    if (n < 126) h = Buffer.from([0x80 | op, n]);
    else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeUInt32BE(n, 6); }
    this.s.write(Buffer.concat([h, data]));
  }
  send(obj) { this._frame(1, Buffer.from(JSON.stringify(obj))); }
  ping() { this._frame(9, Buffer.alloc(0)); }
  close(code) {
    if (!this.open) return;
    const b = Buffer.alloc(2); b.writeUInt16BE(code || 1000);
    this._frame(8, b);
    this.s.end();
    this._closed();
  }
  _closed() {
    if (!this.open) return;
    this.open = false;
    this.s.destroy();
    if (this.onclose) this.onclose();
  }
}

function accept(req, sock) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return null; }
  const sum = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + sum + '\r\n\r\n');
  return new Socket(sock);
}

module.exports = { accept };
