'use strict';
/**
 * Genesys Cloud (OAuth client credentials).
 *
 * Finds conversations with the analytics details query (interval = the resume window), then for each ended
 * conversation fetches its recordings (GET /api/v2/conversations/{id}/recordings?formatId=WAV):
 *  - audio      → a voice recording. Genesys records two channels; each becomes its own stream.
 *  - chat / messaging / email → a chat record with every message, sender and timestamp.
 * Recordings still being prepared (HTTP 202) hold the resume point, so they are fetched on a later pass.
 *
 * Endpoint shapes follow the Genesys Cloud Platform API; verify against your org before go-live.
 */
const path = require('path');
const { Connector, extOf } = require('./base');
const { request, download, TokenCache, basic } = require('../lib/http');

const MIN = 60000;

class GenesysConnector extends Connector {
  constructor(job, ctx) {
    super(job, ctx);
    const region = this.cfg.region || 'mypurecloud.ie';
    this.api = (this.cfg.apiBase || `https://api.${region}`).replace(/\/+$/, '');
    this.login = (this.cfg.loginBase || `https://login.${region}`).replace(/\/+$/, '');
    this.tokens = new TokenCache(async () => (await request(`${this.login}/oauth/token`, {
      method: 'POST', form: { grant_type: 'client_credentials' }, headers: { Authorization: basic(this.cfg.clientId, this.sec.clientSecret) },
    })).data);
    this.userCache = new Map();
  }

  streams() { return ['conversations']; }

  async call(method, p, { json, accept } = {}) {
    const go = async () => request(`${this.api}${p}`, { method, json, accept, headers: { Authorization: `Bearer ${await this.tokens.get()}` } });
    try { return await go(); } catch (err) {
      if (err.status === 401) { this.tokens.reset(); return go(); }
      throw err;
    }
  }

  async user(id) {
    if (!id) return null;
    if (this.userCache.has(id)) return this.userCache.get(id);
    let u = null;
    try { u = (await this.call('GET', `/api/v2/users/${encodeURIComponent(id)}`)).data; } catch (err) { this.log.debug({ user: id, err: err.message }, 'user lookup failed'); }
    this.userCache.set(id, u);
    return u;
  }

  async runStream() {
    const st = this.stat('conversations');
    const now = new Date(Date.now() - 5 * MIN); // analytics lag
    const since = this.since('conversations', 24 * 60 * MIN);
    const from = new Date(since.getTime() - 60 * MIN); // overlap; archived items are skipped
    let holdAt = now.getTime(); // the resume point never passes a conversation that is not finished or not ready
    const filter = (this.cfg.queues || []).length
      ? [{ type: 'or', predicates: this.cfg.queues.map((q) => ({ dimension: 'queueId', value: q })) }] : undefined;
    for (let page = 1; ; page++) {
      if (this.stopping()) return;
      const { data } = await this.call('POST', '/api/v2/analytics/conversations/details/query', { json: {
        interval: `${from.toISOString()}/${now.toISOString()}`, order: 'asc', orderBy: 'conversationStart',
        paging: { pageSize: 100, pageNumber: page }, ...(filter ? { segmentFilters: filter } : {}),
      } });
      const convs = (data && data.conversations) || [];
      if (!convs.length) break;
      const refs = [];
      for (const c of convs) refs.push(`conv:${c.conversationId}:audio`, `conv:${c.conversationId}:digital`);
      const known = await this.known(refs);
      for (const c of convs) {
        if (this.stopping()) return;
        if (!c.conversationEnd) { holdAt = Math.min(holdAt, new Date(c.conversationStart).getTime()); continue; }
        try {
          const r = await this.importConversation(c, known);
          if (r === 'pending') holdAt = Math.min(holdAt, new Date(c.conversationStart).getTime());
          else if (r === 'skipped') st.skipped++;
          else st.imported += r;
        } catch (err) {
          st.errors++; st.lastError = `${c.conversationId}: ${err.message}`;
          holdAt = Math.min(holdAt, new Date(c.conversationStart).getTime());
          this.log.warn({ conversation: c.conversationId, err: err.message }, 'conversation import failed — retried next pass');
        }
      }
      if (convs.length < 100 || (data.totalHits && page * 100 >= data.totalHits)) break;
    }
    await this.saveCursor('conversations', { since: new Date(holdAt).toISOString() });
  }

  /** Who took part, from the analytics record. */
  async parties(c) {
    const out = [];
    let local = null;
    let remote = null;
    for (const p of c.participants || []) {
      const internal = p.purpose === 'agent' || p.purpose === 'user';
      if (p.userId) {
        const u = await this.user(p.userId);
        out.push({ kind: 'userId', value: p.userId, name: (u && u.name) || p.participantName || null, internal: true });
        if (u && u.email) out.push({ kind: 'email', value: u.email, name: u.name || null, internal: true });
        if (!local) local = (u && (u.name || u.email)) || p.participantName;
      } else if (['customer', 'external'].includes(p.purpose)) {
        const s = (p.sessions || [])[0] || {};
        const addr = s.mediaType === 'voice' ? (s.direction === 'inbound' ? s.ani : s.dnis) : (s.addressFrom || s.remoteNameDisplayable || s.ani);
        const num = addr ? String(addr).replace(/^tel:/, '') : null;
        if (num) out.push({ kind: /^\+?\d[\d\s-]{4,}$/.test(num) ? 'phone' : 'address', value: num, name: p.participantName || null, internal: false });
        if (!remote) remote = [p.participantName, num].filter(Boolean).join(' ') || p.purpose;
      } else if (internal) {
        if (!local) local = p.participantName;
      }
    }
    return { participants: out, local, remote };
  }

  async importConversation(c, known) {
    const id = c.conversationId;
    if (known.has(`conv:${id}:audio`) && known.has(`conv:${id}:digital`)) return 'skipped';
    const res = await this.call('GET', `/api/v2/conversations/${encodeURIComponent(id)}/recordings?maxWaitMs=5000&formatId=WAV`, { accept: [202] });
    if (res.status === 202) return 'pending';
    const recs = Array.isArray(res.data) ? res.data : [];
    if (!recs.length) return 'skipped';
    const { participants, local, remote } = await this.parties(c);
    const identities = participants.filter((p) => p.internal).map((p) => ({ kind: p.kind, value: p.value }));
    const direction = c.originatingDirection === 'inbound' ? 'inbound' : c.originatingDirection === 'outbound' ? 'outbound' : 'unknown';
    const queues = [...new Set((c.participants || []).flatMap((p) => (p.sessions || []).flatMap((s) => (s.segments || []).map((g) => g.queueId).filter(Boolean))))];
    const source = { conversation: { conversationId: id, conversationStart: c.conversationStart, conversationEnd: c.conversationEnd, originatingDirection: c.originatingDirection, divisionIds: c.divisionIds, queues } };
    let n = 0;

    const audio = recs.filter((r) => r.media === 'audio' && r.mediaUris && Object.keys(r.mediaUris).length);
    if (this.cfg.importVoice !== false && audio.length && !known.has(`conv:${id}:audio`)) {
      const work = this.workDir('gen-voice');
      // one archived file per recording segment; the first (usually the only one) also provides the streams
      const originals = [];
      for (const [i, r] of audio.entries()) {
        const uri = Object.values(r.mediaUris).map((x) => x && x.mediaUri).find(Boolean);
        if (!uri) continue;
        const file = `original-rec${i + 1}${extOf(uri.split('?')[0], '.wav')}`;
        await download(uri, path.join(work, file)); // pre-signed URL: no token
        originals.push({ label: `rec${i + 1}`, file, name: `genesys-${id}-${i + 1}${extOf(file)}`, contentType: 'audio/wav', rec: r });
      }
      if (!originals.length) return 'pending';
      const streams = await this.ctx.media.toStreams(path.join(work, originals[0].file), work, { sampleRate: 8000, split: true });
      await this.emitRecording(work, {
        sourceRef: `conv:${id}:audio`, startTime: originals[0].rec.startTime || c.conversationStart, endTime: originals[0].rec.endTime || c.conversationEnd,
        mediaType: 'voice', channel: 'genesys_voice', subject: queues.length ? `Queue ${queues.join(', ')}` : null,
        direction, localParty: local, remoteParty: remote, identities, participants, callRef: id,
        streams: streams.map((s) => ({ ...s, role: 'mixed', name: s.channel ? `channel ${s.channel}` : null })),
        originals: originals.map(({ rec, ...o }) => o),
        source: { ...source, recordings: audio.map(({ mediaUris, ...r }) => r) },
      });
      n++;
    }

    const digital = recs.filter((r) => ['chat', 'messaging', 'email'].includes(r.media));
    if (this.cfg.importDigital !== false && digital.length && !known.has(`conv:${id}:digital`)) {
      const messages = [];
      for (const r of digital) {
        for (const m of r.transcript || []) {
          messages.push({ id: m.id || `${r.id}:${m.timestamp}`, sentAt: m.timestamp, senderKind: m.from && m.from.id ? 'userId' : 'address',
            senderValue: (m.from && (m.from.id || m.from.name)) || m.sender || null, senderName: (m.from && m.from.name) || null, body: m.body || '', bodyFormat: 'text',
            event: m.bodyType === 'notice' || m.bodyType === 'member-join' ? 'system' : 'message' });
        }
        for (const m of r.messagingTranscript || []) {
          const user = m.fromUser || null;
          messages.push({ id: m.id || `${r.id}:${m.timestamp}`, sentAt: m.timestamp, senderKind: user ? 'userId' : 'address',
            senderValue: user ? user.id : (m.from || null), senderName: (user && user.name) || (m.fromExternalContact && m.fromExternalContact.name) || m.from || null,
            body: m.messageText || '', bodyFormat: 'text', event: 'message',
            attachments: (m.messageMedia || []).map((x) => ({ name: x.name || x.mediaType || 'media', size: x.contentLengthBytes || null })) });
        }
        for (const [i, e] of (r.emailTranscript || []).entries()) {
          messages.push({ id: `${r.id}:email:${i}`, sentAt: e.time || r.startTime, senderKind: 'email', senderValue: e.from && e.from.email, senderName: e.from && e.from.name,
            body: e.htmlBody || e.textBody || '', bodyFormat: e.htmlBody ? 'html' : 'text', event: 'message',
            attachments: (e.attachments || []).map((x) => ({ name: x.name, size: x.contentLength || null })) });
        }
      }
      const valid = messages.filter((m) => m.sentAt && !Number.isNaN(new Date(m.sentAt).getTime()));
      if (valid.length) {
        await this.emitChat({
          sourceRef: `conv:${id}:digital`, channel: 'genesys_chat', subject: digital.map((r) => r.media).filter((v, i, a) => a.indexOf(v) === i).join(', '),
          participants, messages: valid, localParty: local, remoteParty: remote,
          conversation: { ...source.conversation, recordings: digital.map((r) => ({ id: r.id, media: r.media, startTime: r.startTime, endTime: r.endTime })) },
        });
        n += valid.length;
      }
    }
    return n;
  }
}

module.exports = { GenesysConnector };
