'use strict';
/**
 * IPTrade recorder control session (FID-REC-GEN-01): a 4-byte little-endian body length,
 * then one UTF-8 VRCOMMAND document. The turret opens the TCP connection and sends every
 * command; the reply repeats its TRANSID. Encryption fields are ignored, as the specification
 * leaves them unimplemented.
 */
const xml2js = require('xml2js');

const MAX_BODY = 1024 * 1024;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function attr(node, name) {
  const a = node && node.$;
  if (!a) return null;
  const k = Object.keys(a).find((x) => x.toLowerCase() === name.toLowerCase());
  return k == null ? null : a[k];
}

/** A tag's text, whether xml2js returned a string or a node with attributes. */
function textOf(node) {
  if (node == null) return null;
  if (typeof node === 'string' || typeof node === 'number') return String(node).trim();
  if (typeof node === 'object' && node._ != null) return String(node._).trim();
  return null;
}

function child(node, name) {
  if (!node || typeof node !== 'object') return undefined;
  const k = Object.keys(node).find((x) => x !== '$' && x !== '_' && x.toLowerCase() === name.toLowerCase());
  return k ? node[k] : undefined;
}

function list(node) {
  if (node == null) return [];
  return Array.isArray(node) ? node : [node];
}

/** One CALL element as plain fields. Missing tags stay null. */
function callOf(node) {
  const src = child(node, 'SRCURI');
  const dst = child(node, 'DSTURI');
  const ref = child(node, 'CALLREF');
  const type = textOf(child(node, 'TYPE'));
  return {
    sipCallId: textOf(child(node, 'SIPCALLID')),
    srcUri: textOf(src),
    srcName: attr(src, 'DISPLAYNAME'),
    dstUri: textOf(dst),
    dstName: attr(dst, 'DISPLAYNAME'),
    direction: textOf(child(node, 'SIPCALLDIRECTION')),
    deviceId: textOf(child(node, 'DEVICEID')),
    callRef: textOf(ref),
    callRefAdded: attr(ref, 'added'),
    slot: textOf(child(node, 'SLOT')),
    talk: textOf(child(node, 'TALK')),
    suid: textOf(child(node, 'SUID')),
    type: type || textOf(child(node, 'CALLTYPE')),
    ctiOnly: textOf(child(node, 'CTIONLY')) === '1',
    bridgeId: textOf(child(node, 'BRIDGEID')),
    turretId: textOf(child(node, 'TURRETID')),
    callState: textOf(child(node, 'CALLSTATE')),
  };
}

/**
 * @param {Buffer} body
 * @returns {Promise<{id:string, transid:string, passive:boolean, src:{stid:string|null,suid:string|null,recid:string|null,chanid:string|null}, mode:string|null, clientType:string|null, channels:object[], calls:object[], codec:string|null, timestamp:string|null, reason:string|null, tag:{name:string|null,type:string|null,value:string|null}|null}>}
 */
async function parse(body) {
  const xml = body.toString('utf8').replace(/^\uFEFF/, '');
  let doc;
  try {
    doc = await xml2js.parseStringPromise(xml, { explicitArray: false, attrkey: '$', charkey: '_', trim: true });
  } catch {
    const err = new Error('parse');
    err.code = 'VRC!E0001';
    throw err;
  }
  const cmd = child(doc, 'VRCOMMAND');
  if (!cmd || typeof cmd !== 'object') {
    const err = new Error('structure');
    err.code = 'VRC!E0002';
    throw err;
  }
  const src = child(cmd, 'SRC') || {};
  const cdr = child(cmd, 'CDR') || {};
  const tag = child(cmd, 'TAG');
  const channels = list(child(child(cmd, 'CHANNELS'), 'CHAN')).map((c) => ({
    id: textOf(child(c, 'CHANID')),
    devices: textOf(child(c, 'DEVICES')),
  }));
  return {
    id: String(attr(cmd, 'ID') || '').trim().toLowerCase(),
    transid: attr(cmd, 'TRANSID') == null ? '' : String(attr(cmd, 'TRANSID')).trim(),
    // absent means active; "passive" is the backup recorder, which is sent the commands but not the audio yet
    passive: String(attr(cmd, 'MODE') || '').toLowerCase() === 'passive',
    src: {
      stid: textOf(child(src, 'STID')),
      suid: textOf(child(src, 'SUID')),
      recid: textOf(child(src, 'RECID')),
      chanid: textOf(child(src, 'CHANID')),
    },
    mode: textOf(child(cmd, 'MODE')) || textOf(child(cdr, 'MODE')),
    clientType: textOf(child(cmd, 'CLIENTTYPE')) || textOf(child(cmd, 'CLIENTYPE')),
    channels,
    calls: list(child(cdr, 'CALL')).map(callOf),
    codec: textOf(child(cdr, 'CODEC')),
    timestamp: textOf(child(cdr, 'TIMESTAMP')),
    reason: list(child(cdr, 'CALL')).map((c) => textOf(child(c, 'REASON'))).find(Boolean) || null,
    tag: tag == null ? null : { name: attr(tag, 'NAME'), type: attr(tag, 'TYPE'), value: textOf(tag) },
    code: textOf(child(child(cmd, 'OUT'), 'CODE')),
  };
}

/** YYYYMMDDHHMMSSmmm, read as UTC. Null when it is not that shape. */
function parseTimestamp(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * @param {object} o
 * @param {string} o.id  reply command name
 * @param {string} o.transid
 * @param {{stid:string, suid:string}} [o.src]
 * @param {string} [o.recid]
 * @param {string} [o.code]  "0" or a VRC! code; omit for keep-alive
 * @param {string} [o.msg]
 * @param {{id:string, inIp:string, inPort:number, outIp:string, outPort:number}[]} [o.channels]
 * @param {{inIp:string, inPort:number, outIp:string, outPort:number}} [o.rtp]
 */
function build(o) {
  const parts = ['<?xml version="1.0" encoding="utf-8"?>', `<VRCOMMAND ID="${esc(o.id)}" TRANSID="${esc(o.transid)}">`];
  if (o.src) parts.push(`<SRC><STID>${esc(o.src.stid)}</STID><SUID>${esc(o.src.suid)}</SUID></SRC>`);
  if (o.recid != null) parts.push(`<CONTEXT><RECID>${esc(o.recid)}</RECID></CONTEXT>`);
  if (o.code != null) parts.push(`<OUT><CODE>${esc(o.code)}</CODE><MSG>${esc(o.msg || '')}</MSG></OUT>`);
  if (o.channels) {
    parts.push('<CHANNELS>');
    for (const c of o.channels) {
      parts.push(`<CHAN><CHANID>${esc(c.id)}</CHANID><CHANINIP>${esc(c.inIp)}</CHANINIP><CHANINPORT>${esc(c.inPort)}</CHANINPORT><CHANOUTIP>${esc(c.outIp)}</CHANOUTIP><CHANOUTPORT>${esc(c.outPort)}</CHANOUTPORT></CHAN>`);
    }
    parts.push('</CHANNELS>');
  }
  if (o.rtp) parts.push(`<RTP><INIP>${esc(o.rtp.inIp)}</INIP><INPORT>${esc(o.rtp.inPort)}</INPORT><OUTIP>${esc(o.rtp.outIp)}</OUTIP><OUTPORT>${esc(o.rtp.outPort)}</OUTPORT></RTP>`);
  parts.push('</VRCOMMAND>');
  return parts.join('');
}

/** One framed message. */
function frame(xml) {
  const body = Buffer.from(xml, 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/**
 * Pulls complete messages out of a TCP buffer.
 * @returns {{ messages: Buffer[], rest: Buffer, error: string|null }}
 */
function take(buffer) {
  const messages = [];
  let rest = buffer;
  while (rest.length >= 4) {
    const size = rest.readUInt32LE(0);
    if (size === 0 || size > MAX_BODY) return { messages, rest: Buffer.alloc(0), error: size === 0 ? 'empty' : 'too large' };
    if (rest.length < 4 + size) break;
    messages.push(rest.subarray(4, 4 + size));
    rest = rest.subarray(4 + size);
  }
  return { messages, rest, error: null };
}

module.exports = { parse, parseTimestamp, build, frame, take, MAX_BODY };
