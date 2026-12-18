'use strict';
/**
 * Microsoft Teams chat through Microsoft Graph (application permissions, client credentials).
 *
 *  - 1:1, group and meeting chats of each monitored user: GET /users/{id}/chats/getAllMessages
 *    filtered on lastModifiedDateTime, so edits and deletions arrive as new versions and are all kept.
 *  - Channel messages of configured teams: GET /teams/{id}/channels/getAllMessages.
 * Each conversation is stored per UTC day. Members come from GET /chats/{id}?$expand=members.
 *
 * getAllMessages are protected, metered export APIs: Microsoft must approve the app first.
 * File attachments in Teams are SharePoint/OneDrive links: their names and links are archived, not the files.
 */
const { Connector, dayOf, DAY } = require('./base');
const { request, TokenCache } = require('../lib/http');

class TeamsConnector extends Connector {
  constructor(job, ctx) {
    super(job, ctx);
    this.api = (this.cfg.apiBase || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
    this.login = (this.cfg.loginBase || 'https://login.microsoftonline.com').replace(/\/+$/, '');
    this.tokens = new TokenCache(async () => (await request(`${this.login}/${encodeURIComponent(this.cfg.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      form: { client_id: this.cfg.clientId, client_secret: this.sec.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' },
    })).data);
    this.chatCache = new Map();
    this.channelCache = new Map();
  }

  streams() { return ['chat']; }

  async get(urlOrPath) {
    const url = urlOrPath.startsWith('http') ? urlOrPath : `${this.api}${urlOrPath}`;
    const go = async () => (await request(url, { headers: { Authorization: `Bearer ${await this.tokens.get()}` } })).data;
    try { return await go(); } catch (err) {
      if (err.status === 401) { this.tokens.reset(); return go(); }
      throw err;
    }
  }

  async *pages(p) {
    let next = p;
    while (next && !this.stopping()) {
      const page = await this.get(next);
      yield (page && page.value) || [];
      next = page && page['@odata.nextLink'];
    }
  }

  /** Monitored users: the configured UPNs, else everyone mapped to a person on this integration. */
  async users() {
    let ids = (this.cfg.monitoredUsers || []).map(String);
    if (!ids.length) ids = (this.job.mappedIdentities || []).filter((x) => x.kind === 'upn' || x.kind === 'objectId').map((x) => x.value);
    const out = [];
    for (const id of [...new Set(ids)]) {
      try {
        out.push(await this.get(`/users/${encodeURIComponent(id)}?$select=id,userPrincipalName,displayName,mail`));
      } catch (err) {
        this.stat('chat').errors++;
        this.stat('chat').lastError = `user ${id}: ${err.message}`;
      }
    }
    return out;
  }

  async chatInfo(chatId) {
    if (this.chatCache.has(chatId)) return this.chatCache.get(chatId);
    let info = null;
    try { info = await this.get(`/chats/${encodeURIComponent(chatId)}?$expand=members`); } catch (err) { this.log.debug({ chatId, err: err.message }, 'chat details unavailable'); }
    this.chatCache.set(chatId, info);
    return info;
  }

  async channelInfo(teamId, channelId) {
    const k = `${teamId}/${channelId}`;
    if (this.channelCache.has(k)) return this.channelCache.get(k);
    let info = null;
    try { info = await this.get(`/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}`); } catch { /* name only */ }
    this.channelCache.set(k, info);
    return info;
  }

  static toMessage(m) {
    const created = m.createdDateTime;
    const modified = m.lastModifiedDateTime || created;
    const edited = m.lastEditedDateTime || (modified && created && new Date(modified) - new Date(created) > 1000 ? modified : null);
    const user = (m.from && m.from.user) || null;
    const app = (m.from && m.from.application) || null;
    return {
      id: m.id, revision: modified || '', sentAt: created,
      senderKind: user ? 'objectId' : null, senderValue: user ? user.id : (app && app.id) || null,
      senderName: user ? user.displayName : app ? `${app.displayName} (app)` : null,
      body: (m.body && m.body.content) || '', bodyFormat: m.body && m.body.contentType === 'html' ? 'html' : 'text',
      event: m.deletedDateTime ? 'deleted' : m.messageType && m.messageType !== 'message' ? 'system' : edited ? 'edited' : 'message',
      attachments: (m.attachments || []).map((a) => ({ name: a.name || a.contentType || 'attachment', url: a.contentUrl || null })),
      replyTo: m.replyToId || null,
    };
  }

  async runStream() {
    const st = this.stat('chat');
    const to = new Date(Date.now() - 60000);
    const since = this.since('chat', DAY);
    const from = new Date(since.getTime() - 10 * 60000);
    const filter = encodeURIComponent(`lastModifiedDateTime gt ${from.toISOString()} and lastModifiedDateTime lt ${to.toISOString()}`);
    const groups = new Map(); // conversation:day -> { messages, kind, ids }
    const add = (key, msg, meta) => {
      if (!groups.has(key)) groups.set(key, { ...meta, messages: new Map() });
      groups.get(key).messages.set(`${msg.id}@${msg.revision}`, msg);
    };
    let failed = false;
    for (const u of await this.users()) {
      try {
        for await (const page of this.pages(`/users/${encodeURIComponent(u.id)}/chats/getAllMessages?$top=50&$filter=${filter}`)) {
          for (const m of page) {
            if (!m.chatId || !m.createdDateTime) continue;
            add(`chat:${m.chatId}:${dayOf(m.createdDateTime)}`, TeamsConnector.toMessage(m), { kind: 'chat', chatId: m.chatId, day: dayOf(m.createdDateTime), user: u });
          }
        }
      } catch (err) {
        failed = true; st.errors++; st.lastError = `${u.userPrincipalName}: ${err.message}`;
        this.log.warn({ user: u.userPrincipalName, err: err.message }, 'chat export failed — retried next pass');
      }
    }
    for (const teamId of this.cfg.channelTeams || []) {
      try {
        for await (const page of this.pages(`/teams/${encodeURIComponent(teamId)}/channels/getAllMessages?$top=50&$filter=${filter}`)) {
          for (const m of page) {
            const ch = (m.channelIdentity && m.channelIdentity.channelId) || 'unknown';
            add(`channel:${ch}:${dayOf(m.createdDateTime)}`, TeamsConnector.toMessage(m), { kind: 'channel', teamId, channelId: ch, day: dayOf(m.createdDateTime) });
          }
        }
      } catch (err) {
        failed = true; st.errors++; st.lastError = `team ${teamId}: ${err.message}`;
      }
    }
    for (const [ref, g] of groups) {
      if (this.stopping()) return;
      const people = new Map();
      let subject;
      let conversation;
      if (g.kind === 'chat') {
        const info = await this.chatInfo(g.chatId);
        for (const mem of (info && info.members) || []) {
          if (mem.userId) people.set(mem.userId, { kind: 'objectId', value: mem.userId, name: mem.displayName || null, internal: !mem.tenantId || mem.tenantId === this.cfg.tenantId });
          if (mem.email) people.set(mem.email.toLowerCase(), { kind: 'upn', value: mem.email, name: mem.displayName || null, internal: !mem.tenantId || mem.tenantId === this.cfg.tenantId });
        }
        subject = (info && info.topic) || ((info && info.members) ? `Chat: ${info.members.map((x) => x.displayName).filter(Boolean).join(', ')}` : 'Teams chat');
        conversation = { chatId: g.chatId, chatType: info && info.chatType, topic: info && info.topic, day: g.day };
      } else {
        const info = await this.channelInfo(g.teamId, g.channelId);
        subject = `Channel: ${(info && info.displayName) || g.channelId}`;
        conversation = { teamId: g.teamId, channelId: g.channelId, channel: info && info.displayName, day: g.day };
      }
      const messages = [...g.messages.values()];
      for (const m of messages) {
        if (m.senderKind === 'objectId' && m.senderValue && !people.has(m.senderValue)) people.set(m.senderValue, { kind: 'objectId', value: m.senderValue, name: m.senderName, internal: undefined });
      }
      // the monitored user first: they own the record when mapped
      if (g.user) {
        people.delete(g.user.id);
        people.delete(String(g.user.userPrincipalName).toLowerCase());
        people.set('_me1', { kind: 'upn', value: g.user.userPrincipalName, name: g.user.displayName, internal: true });
        people.set('_me2', { kind: 'objectId', value: g.user.id, name: g.user.displayName, internal: true });
      }
      const parts = [...people.entries()].sort(([a], [b]) => (a.startsWith('_me') ? -1 : b.startsWith('_me') ? 1 : 0)).map(([, p]) => p);
      try {
        await this.emitChat({ sourceRef: ref, channel: 'teams_chat', subject, participants: parts, messages, conversation,
          localParty: g.user ? g.user.userPrincipalName : null, remoteParty: subject });
        st.imported += messages.length;
      } catch (err) {
        failed = true; st.errors++; st.lastError = `${ref}: ${err.message}`;
      }
    }
    if (!failed) await this.saveCursor('chat', { since: to.toISOString() });
  }
}

module.exports = { TeamsConnector };
