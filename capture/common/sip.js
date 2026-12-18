'use strict';
/**
 * Minimal SIP message handling for the recorder (copied from test/siprec-sim, kept separate on purpose:
 * the test tool must not share code — and bugs — with the code it tests).
 */
const dgram = require('dgram');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const COMPACT = { i: 'call-id', l: 'content-length', v: 'via', f: 'from', t: 'to', m: 'contact', c: 'content-type', k: 'supported' };

const rand = (bytes = 6) => crypto.randomBytes(bytes).toString('hex');
const newBranch = () => `z9hG4bK${rand(8)}`;
const newTag = () => rand(5);

/** @returns {{isRequest:boolean, method?:string, uri?:string, status?:number, reason?:string, headers:Map<string,string[]>, body:string}} */
function parseMessage(text) {
  const split = text.indexOf('\r\n\r\n');
  const head = split >= 0 ? text.slice(0, split) : text;
  const body = split >= 0 ? text.slice(split + 4) : '';
  const lines = head.split('\r\n');
  const start = lines.shift();
  const msg = { headers: new Map(), body };
  const resp = /^SIP\/2\.0\s+(\d{3})\s*(.*)$/.exec(start);
  if (resp) {
    msg.isRequest = false;
    msg.status = Number(resp[1]);
    msg.reason = resp[2];
  } else {
    const req = /^([A-Z]+)\s+(\S+)\s+SIP\/2\.0$/.exec(start);
    if (!req) throw new Error(`bad SIP start line: ${start}`);
    msg.isRequest = true;
    msg.method = req[1];
    msg.uri = req[2];
  }
  let last = null;
  for (const line of lines) {
    if (/^[ \t]/.test(line) && last) { // folded header
      const vals = msg.headers.get(last);
      vals[vals.length - 1] += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    let name = line.slice(0, colon).trim().toLowerCase();
    name = COMPACT[name] || name;
    const value = line.slice(colon + 1).trim();
    if (!msg.headers.has(name)) msg.headers.set(name, []);
    // Via/Contact/Record-Route may be comma-joined; keep each value separately
    if (['via', 'record-route', 'route'].includes(name)) {
      for (const v of value.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)) msg.headers.get(name).push(v.trim());
    } else msg.headers.get(name).push(value);
    last = name;
  }
  return msg;
}

const header = (msg, name) => (msg.headers.get(name.toLowerCase()) || [])[0];
const headers = (msg, name) => msg.headers.get(name.toLowerCase()) || [];
const cseqOf = (msg) => {
  const m = /^(\d+)\s+([A-Z]+)/.exec(header(msg, 'cseq') || '');
  return m ? { seq: Number(m[1]), method: m[2] } : null;
};
const branchOf = (via) => (/;branch=([^;\s]+)/i.exec(via || '') || [])[1];
const tagOf = (value) => (/;tag=([^;\s>]+)/i.exec(value || '') || [])[1];
const uriOf = (value) => {
  const m = /<([^>]+)>/.exec(value || '');
  return m ? m[1] : (value || '').split(';')[0].trim();
};

/** Splits a multipart body into [{type, headers, content}] parts. */
function parseMultipart(contentType, body) {
  const b = /boundary="?([^";]+)"?/i.exec(contentType || '');
  if (!b) return [{ type: (contentType || '').split(';')[0].trim(), content: body }];
  const parts = [];
  for (const chunk of body.split(`--${b[1]}`)) {
    if (!chunk.trim() || chunk.startsWith('--')) continue;
    const text = chunk.replace(/^\r\n/, '');
    const sep = text.indexOf('\r\n\r\n');
    if (sep < 0) continue;
    const hdrs = {};
    for (const line of text.slice(0, sep).split('\r\n')) {
      const c = line.indexOf(':');
      if (c > 0) hdrs[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
    }
    parts.push({
      type: (hdrs['content-type'] || '').split(';')[0].trim(),
      headers: hdrs,
      content: text.slice(sep + 4).replace(/\r\n$/, ''),
    });
  }
  return parts;
}

/**
 * @param {string} startLine
 * @param {Array<[string,string]>} hdrs
 * @param {string} [body]
 */
function build(startLine, hdrs, body = '') {
  const lines = [startLine];
  for (const [k, v] of hdrs) if (v !== undefined && v !== null) lines.push(`${k}: ${v}`);
  lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

/** Builds a response to a request, copying the dialog headers. */
function buildResponse(req, status, reason, { toTag, extra = [], body = '' } = {}) {
  let to = header(req, 'to');
  if (toTag && !tagOf(to)) to = `${to};tag=${toTag}`;
  const hdrs = [
    ...headers(req, 'via').map((v) => ['Via', v]),
    ['From', header(req, 'from')],
    ['To', to],
    ['Call-ID', header(req, 'call-id')],
    ['CSeq', header(req, 'cseq')],
    ...extra,
  ];
  return build(`SIP/2.0 ${status} ${reason}`, hdrs, body);
}

/** Frames SIP messages out of a TCP byte stream using Content-Length. */
class StreamFramer {
  constructor(onMessage) {
    this.buf = Buffer.alloc(0);
    this.onMessage = onMessage;
  }
  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      while (this.buf.length >= 2 && this.buf[0] === 0x0d && this.buf[1] === 0x0a) this.buf = this.buf.subarray(2); // keepalive CRLFs
      const end = this.buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = this.buf.toString('utf8', 0, end);
      const cl = /^(?:content-length|l)\s*:\s*(\d+)/im.exec(head);
      const total = end + 4 + (cl ? Number(cl[1]) : 0);
      if (this.buf.length < total) return;
      const text = this.buf.toString('utf8', 0, total);
      this.buf = this.buf.subarray(total);
      this.onMessage(text);
    }
  }
}

/**
 * Client-side SIP transport (one UDP socket or one TCP connection to the target),
 * shared by all simulated calls, like an SBC's trunk to the recorder.
 * Emits 'message' (msg) and 'error'.
 */
class ClientTransport extends EventEmitter {
  constructor({ transport, target, localIp, localPort = 0 }) {
    super();
    this.transport = transport;
    this.target = target;
    this.localIp = localIp;
    this.localPort = localPort;
  }

  start() {
    return new Promise((resolve, reject) => {
      const deliver = (text) => {
        let msg;
        try { msg = parseMessage(text); } catch (err) { this.emit('error', err); return; }
        this.emit('message', msg);
      };
      if (this.transport === 'udp') {
        this.sock = dgram.createSocket('udp4');
        this.sock.on('message', (b) => deliver(b.toString('utf8')));
        this.sock.once('error', reject);
        this.sock.bind(this.localPort, this.localIp, () => {
          this.localPort = this.sock.address().port;
          this.sock.removeListener('error', reject);
          this.sock.on('error', (e) => this.emit('error', e));
          resolve();
        });
      } else {
        const framer = new StreamFramer(deliver);
        this.sock = net.connect({ host: this.target.host, port: this.target.port, localAddress: this.localIp });
        this.sock.setNoDelay(true);
        this.sock.on('data', (c) => framer.push(c));
        this.sock.once('error', reject);
        this.sock.once('connect', () => {
          this.localPort = this.sock.localPort;
          this.sock.removeListener('error', reject);
          this.sock.on('error', (e) => this.emit('error', e));
          this.sock.on('close', () => this.emit('close'));
          resolve();
        });
      }
    });
  }

  send(text) {
    if (this.transport === 'udp') this.sock.send(Buffer.from(text), this.target.port, this.target.host);
    else this.sock.write(text);
  }

  close() {
    if (!this.sock) return;
    if (this.transport === 'udp') this.sock.close();
    else this.sock.end();
  }
}

module.exports = {
  parseMessage, parseMultipart, build, buildResponse, header, headers, cseqOf, branchOf, tagOf, uriOf,
  StreamFramer, ClientTransport, rand, newBranch, newTag,
};
