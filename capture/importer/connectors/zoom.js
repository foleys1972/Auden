'use strict';
/**
 * Zoom (Server-to-Server OAuth app).
 *
 *  meetings  Cloud recordings per user (GET /users/{id}/recordings, ≤ 30-day windows). The audio-only M4A is
 *            preferred; otherwise the audio is taken from the MP4. The VTT transcript becomes the searchable
 *            transcript and the in-meeting chat is archived with the meeting. Meetings still processing are
 *            picked up on a later pass (the last `lookbackDays` are always re-listed; archived ones are skipped).
 *  phone     Zoom Phone call recordings (GET /phone/recordings): caller, callee, direction, owner extension.
 *  chat      Team Chat per monitored user: sessions (GET /chat/users/{id}/sessions) then messages per
 *            channel or contact (GET /chat/users/{id}/messages). Stored per conversation per UTC day.
 *
 * Endpoint shapes follow the Zoom API v2 reference; verify them against your account before go-live,
 * especially the Team Chat ones (scopes in the integration settings).
 */
const fs = require('fs');
const path = require('path');
const { Connector, windows, hash, dayOf, extOf, DAY } = require('./base');
const { request, download, TokenCache, basic } = require('../lib/http');
const { parseVtt } = require('../lib/media');

const ymd = (d) => new Date(d).toISOString().slice(0, 10);
// a meeting UUID that starts with "/" or contains "//" must be double-encoded in paths
const encUuid = (u) => (u.startsWith('/') || u.includes('//') ? encodeURIComponent(encodeURIComponent(u)) : encodeURIComponent(u));

class ZoomConnector extends Connector {
  constructor(job, ctx) {
    super(job, ctx);
    this.api = (this.cfg.apiBase || 'https://api.zoom.us/v2').replace(/\/+$/, '');
    this.login = (this.cfg.loginBase || 'https://zoom.us').replace(/\/+$/, '');
    this.tokens = new TokenCache(async () => (await request(
      `${this.login}/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(this.cfg.accountId)}`,
      { method: 'POST', headers: { Authorization: basic(this.cfg.clientId, this.sec.clientSecret) } },
    )).data);
    this.lookbackDays = 3;
  }

  streams() {
    return [this.cfg.importMeetings !== false && 'meetings', this.cfg.importPhone !== false && 'phone', this.cfg.importChat !== false && 'chat'].filter(Boolean);
  }

  async get(p, query = {}) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    const url = `${this.api}${p}${qs ? `?${qs}` : ''}`;
    try {
      return (await request(url, { headers: { Authorization: `Bearer ${await this.tokens.get()}` } })).data;
    } catch (err) {
      if (err.status === 401) { this.tokens.reset(); return (await request(url, { headers: { Authorization: `Bearer ${await this.tokens.get()}` } })).data; }
      throw err;
    }
  }

  /** Every page of a list endpoint (Zoom: next_page_token). */
  async all(p, query, key) {
    const out = [];
    let token = '';
    do {
      const page = await this.get(p, { ...query, page_size: query.page_size || 300, next_page_token: token || undefined });
      out.push(...((page && page[key]) || []));
      token = page && page.next_page_token;
    } while (token && !this.stopping());
    return out;
  }

  async users() {
    if (this.userCache && Date.now() - this.userCache.at < 15 * 60000) return this.userCache.list;
    let list = await this.all('/users', { status: 'active' }, 'users');
    const wanted = (this.cfg.users || []).map((x) => String(x).toLowerCase());
    if (wanted.length) list = list.filter((u) => wanted.includes(String(u.email || '').toLowerCase()));
    this.userCache = { at: Date.now(), list };
    return list;
  }

  async download(url, dest) {
    return download(url, dest, { headers: { Authorization: `Bearer ${await this.tokens.get()}` } });
  }

  async runStream(stream) {
    if (stream === 'meetings') return this.meetings();
    if (stream === 'phone') return this.phone();
    if (stream === 'chat') return this.chat();
    return undefined;
  }

  // ------------------------------------------------------------------ meetings
  async meetings() {
    const st = this.stat('meetings');
    const now = new Date();
    const cursor = this.since('meetings', 7 * DAY);
    const from = new Date(Math.min(cursor.getTime(), now.getTime() - this.lookbackDays * DAY));
    const users = await this.users();
    let holdAt = now.getTime() - this.lookbackDays * DAY; // never move past a meeting that failed: it is retried until it imports
    for (const [a, b] of windows(from, new Date(now.getTime() + DAY), 30 * DAY)) {
      for (const u of users) {
        if (this.stopping()) return;
        const meetings = await this.all(`/users/${encodeURIComponent(u.id)}/recordings`, { from: ymd(a), to: ymd(b) }, 'meetings');
        const done = meetings.filter((m) => (m.recording_files || []).length && m.recording_files.every((f) => !f.status || f.status === 'completed'));
        const known = await this.known(done.map((m) => `meeting:${m.uuid}`));
        for (const m of done) {
          if (this.stopping()) return;
          if (known.has(`meeting:${m.uuid}`)) { st.skipped++; continue; }
          try {
            await this.importMeeting(m, u);
            st.imported++;
          } catch (err) {
            st.errors++; st.lastError = `${m.topic || m.uuid}: ${err.message}`;
            holdAt = Math.min(holdAt, new Date(m.start_time).getTime() - DAY);
            this.log.warn({ meeting: m.uuid, err: err.message }, 'meeting import failed — retried next pass');
          }
        }
      }
    }
    // resume point: the look-back window is always re-listed, so meetings that finish processing late are not missed
    await this.saveCursor('meetings', { since: new Date(holdAt).toISOString() });
  }

  async importMeeting(m, host) {
    const files = m.recording_files || [];
    const audioOnly = files.find((f) => f.recording_type === 'audio_only' || /^m4a$/i.test(f.file_type));
    const video = files.find((f) => /^mp4$/i.test(f.file_type));
    const vtt = files.find((f) => /^transcript$/i.test(f.file_type) || f.recording_type === 'audio_transcript');
    const chatFile = files.find((f) => /^chat$/i.test(f.file_type) || f.recording_type === 'chat_file');
    const source = audioOnly || video;
    if (!source) throw new Error('no audio or video file in this recording');
    const work = this.workDir('meeting');
    const originals = [];
    const take = async (f, label, fallbackExt) => {
      const file = `original-${label}${extOf(`x.${f.file_extension || f.file_type}`, fallbackExt)}`;
      await this.download(f.download_url, path.join(work, file));
      originals.push({ label, file, name: `${(m.topic || 'meeting').replace(/[\\/:*?"<>|]/g, '_')}-${label}${extOf(file)}`, contentType: { MP4: 'video/mp4', M4A: 'audio/mp4', TRANSCRIPT: 'text/vtt', VTT: 'text/vtt' }[String(f.file_type).toUpperCase()] || 'text/plain' });
      return path.join(work, file);
    };
    const srcPath = await take(source, source === audioOnly ? 'audio' : 'video', source === audioOnly ? '.m4a' : '.mp4');
    if (source === audioOnly && video && this.cfg.keepVideo) await take(video, 'video', '.mp4');
    let transcript = [];
    if (vtt) {
      const p = await take(vtt, 'transcript', '.vtt');
      transcript = parseVtt(fs.readFileSync(p, 'utf8'));
    }
    if (chatFile) await take(chatFile, 'meeting-chat', '.txt');
    const streams = await this.ctx.media.toStreams(srcPath, work, { sampleRate: 16000, split: false });
    if (source === video && !this.cfg.keepVideo) {
      // video is kept only on request: archive the extracted audio, not the MP4
      fs.rmSync(srcPath, { force: true });
      originals.splice(originals.findIndex((o) => o.label === 'video'), 1);
    }

    const participants = [{ kind: 'email', value: host.email, name: host.display_name || [host.first_name, host.last_name].filter(Boolean).join(' '), internal: true },
      { kind: 'userId', value: host.id, name: host.display_name || null, internal: true }];
    try {
      const ps = await this.all(`/past_meetings/${encUuid(m.uuid)}/participants`, {}, 'participants');
      for (const p of ps) {
        if (p.user_email) participants.push({ kind: 'email', value: p.user_email, name: p.name, internal: undefined });
        else if (p.name) participants.push({ kind: 'name', value: p.name, name: p.name, internal: false });
      }
    } catch (err) {
      this.log.debug({ meeting: m.uuid, err: err.message }, 'participant list unavailable');
    }
    const starts = files.map((f) => f.recording_start).filter(Boolean).sort();
    const ends = files.map((f) => f.recording_end).filter(Boolean).sort();
    await this.emitRecording(work, {
      sourceRef: `meeting:${m.uuid}`, startTime: starts[0] || m.start_time, endTime: ends[ends.length - 1] || undefined,
      mediaType: originals.some((o) => o.label === 'video') ? 'video' : 'voice', channel: 'zoom_meeting', subject: m.topic,
      direction: 'internal', localParty: host.email, remoteParty: `${participants.length - 2 > 0 ? participants.length - 2 : 'no'} participants`,
      identities: [{ kind: 'email', value: host.email }, { kind: 'userId', value: host.id }],
      participants, streams: streams.map((s) => ({ ...s, role: 'mixed' })), originals, transcript,
      callRef: String(m.id || ''), source: { meeting: { uuid: m.uuid, id: m.id, topic: m.topic, start_time: m.start_time, duration: m.duration, host_id: m.host_id, host_email: m.host_email }, files: files.map(({ download_url, ...f }) => f) },
    });
  }

  // ------------------------------------------------------------------ phone
  async phone() {
    const st = this.stat('phone');
    const now = new Date();
    const cursor = this.since('phone', 7 * DAY);
    const from = new Date(Math.min(cursor.getTime(), now.getTime() - DAY)); // recordings can appear a little after the call
    let holdAt = now.getTime() - DAY;
    for (const [a, b] of windows(from, new Date(now.getTime() + DAY), 30 * DAY)) {
      if (this.stopping()) return;
      const recs = await this.all('/phone/recordings', { from: ymd(a), to: ymd(b) }, 'recordings');
      const known = await this.known(recs.map((r) => `phone:${r.id}`));
      for (const r of recs) {
        if (this.stopping()) return;
        if (known.has(`phone:${r.id}`)) { st.skipped++; continue; }
        if (!r.download_url) { st.skipped++; continue; }
        try {
          await this.importPhone(r);
          st.imported++;
        } catch (err) {
          st.errors++; st.lastError = `${r.id}: ${err.message}`;
          holdAt = Math.min(holdAt, new Date(r.date_time).getTime() - DAY);
          this.log.warn({ recording: r.id, err: err.message }, 'phone recording import failed — retried next pass');
        }
      }
    }
    await this.saveCursor('phone', { since: new Date(holdAt).toISOString() });
  }

  async importPhone(r) {
    const work = this.workDir('phone');
    const file = `original-call${extOf(r.file_extension ? `x.${r.file_extension}` : r.download_url.split('?')[0], '.mp3')}`;
    await this.download(r.download_url, path.join(work, file));
    const streams = await this.ctx.media.toStreams(path.join(work, file), work, { sampleRate: 8000, split: true });
    const owner = r.owner || {};
    const outbound = r.direction === 'outbound';
    const local = outbound ? { number: r.caller_number, name: r.caller_name } : { number: r.callee_number, name: r.callee_name };
    const remote = outbound ? { number: r.callee_number, name: r.callee_name } : { number: r.caller_number, name: r.caller_name };
    const identities = [];
    if (owner.extension_number) identities.push({ kind: 'extension', value: String(owner.extension_number) });
    if (owner.id) identities.push({ kind: 'userId', value: owner.id });
    if (local.number) identities.push({ kind: 'phone', value: String(local.number) });
    const start = new Date(r.date_time);
    await this.emitRecording(work, {
      sourceRef: `phone:${r.id}`, startTime: start, endTime: r.duration ? new Date(start.getTime() + Number(r.duration) * 1000) : undefined,
      mediaType: 'voice', channel: 'zoom_phone', subject: null,
      direction: ['inbound', 'outbound'].includes(r.direction) ? r.direction : 'unknown',
      localParty: [local.name, local.number].filter(Boolean).join(' ') || owner.name, remoteParty: [remote.name, remote.number].filter(Boolean).join(' '),
      identities, callRef: r.call_id || null,
      participants: [
        { kind: owner.id ? 'userId' : 'phone', value: owner.id || local.number, name: owner.name || local.name, internal: true },
        remote.number ? { kind: 'phone', value: String(remote.number), name: remote.name, internal: false } : null,
      ].filter((p) => p && p.value),
      streams: streams.map((s) => ({ ...s, role: s.channel === 1 ? 'local' : s.channel === 2 ? 'remote' : 'mixed' })),
      originals: [{ label: 'call', file, name: `zoom-phone-${r.id}${extOf(file)}`, contentType: 'audio/mpeg' }],
      source: { recording: { ...r, download_url: undefined, file_url: undefined } },
    });
  }

  // ------------------------------------------------------------------ team chat
  async chat() {
    const st = this.stat('chat');
    const now = new Date(Date.now() - 60000);
    const since = this.since('chat', DAY);
    const from = new Date(since.getTime() - 10 * 60000); // overlap: the console drops messages it already holds
    let failed = false;
    for (const u of await this.users()) {
      if (this.stopping()) return;
      let sessions;
      try {
        sessions = await this.all(`/chat/users/${encodeURIComponent(u.id)}/sessions`, { from: from.toISOString(), to: now.toISOString(), page_size: 50 }, 'sessions');
      } catch (err) {
        st.errors++; st.lastError = `${u.email}: ${err.message}`; failed = true;
        continue;
      }
      for (const s of sessions) {
        if (this.stopping()) return;
        try {
          st.imported += await this.importChatSession(u, s, from, now);
        } catch (err) {
          st.errors++; st.lastError = `${s.name || s.session_id}: ${err.message}`;
          this.log.warn({ session: s.session_id, err: err.message }, 'chat import failed — retried next pass');
          failed = true; // the resume point stays put, so this window is fetched again (the console skips what it has)
        }
      }
    }
    if (!failed) await this.saveCursor('chat', { since: now.toISOString() });
  }

  async importChatSession(u, s, from, to) {
    const isChannel = !!s.channel_id || s.type === 'group';
    const q = isChannel ? { to_channel: s.channel_id || s.session_id } : { to_contact: s.peer_contact_email || s.peer_contact_id };
    const msgs = await this.all(`/chat/users/${encodeURIComponent(u.id)}/messages`, { ...q, from: from.toISOString(), to: to.toISOString(), page_size: 50 }, 'messages');
    if (!msgs.length) return 0;
    const convId = isChannel ? `channel:${s.channel_id || s.session_id}` : `dm:${[String(u.email).toLowerCase(), String(s.peer_contact_email || s.peer_contact_id).toLowerCase()].sort().join('|')}`;
    const byDay = new Map();
    for (const m of msgs) {
      const at = m.date_time || (m.timestamp ? new Date(Number(m.timestamp)).toISOString() : null);
      if (!at) continue;
      const day = dayOf(at);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push({ ...m, at });
    }
    let n = 0;
    for (const [day, list] of byDay) {
      const work = this.workDir('chat-att');
      const attachments = [];
      const people = new Map();
      people.set(String(u.email).toLowerCase(), { kind: 'email', value: u.email, name: u.display_name || null, internal: true });
      if (!isChannel && s.peer_contact_email) people.set(String(s.peer_contact_email).toLowerCase(), { kind: 'email', value: s.peer_contact_email, name: s.name || null, internal: undefined });
      const messages = [];
      for (const m of list) {
        const atts = [];
        for (const f of (m.files || (m.file_id ? [{ file_id: m.file_id, file_name: m.file_name, file_size: m.file_size, download_url: m.download_url }] : []))) {
          const label = `zf-${hash(f.file_id || f.file_name, 12)}`;
          atts.push({ name: f.file_name, size: f.file_size, label });
          if (f.download_url && (!f.file_size || f.file_size < 100 * 1024 * 1024)) {
            const p = path.join(work, `${label}${extOf(f.file_name)}`);
            try { await this.download(f.download_url, p); attachments.push({ label, path: p, name: f.file_name }); } catch (err) { this.log.warn({ file: f.file_name, err: err.message }, 'attachment download failed — name kept'); }
          }
        }
        if (m.sender) people.set(String(m.sender).toLowerCase(), { kind: 'email', value: m.sender, name: m.sender_display_name || null, internal: undefined });
        messages.push({
          id: m.id, revision: m.date_time_updated || '', sentAt: m.at, senderKind: 'email', senderValue: m.sender || null, senderName: m.sender_display_name || null,
          body: m.message || '', bodyFormat: 'text', event: atts.length && !m.message ? 'attachment' : 'message', attachments: atts, replyTo: m.reply_main_message_id || null,
        });
      }
      await this.emitChat({
        sourceRef: `chat:${convId}:${day}`, channel: 'zoom_chat', subject: s.name || (isChannel ? 'Zoom channel' : `Chat with ${s.peer_contact_email || 'contact'}`),
        participants: [...people.values()], messages, attachments, conversation: { session: s, day },
        localParty: u.email, remoteParty: isChannel ? s.name : s.peer_contact_email,
      });
      fs.rmSync(work, { recursive: true, force: true });
      n += messages.length;
    }
    return n;
  }
}

module.exports = { ZoomConnector };
