#!/usr/bin/env node
'use strict';
/**
 * Lab simulator for the import server: fake Zoom, Genesys Cloud and Microsoft Graph APIs on one port,
 * plus a Bloomberg feed folder with sample IB / MSG files. Point the integrations' "API base URL" and
 * "Login base URL" settings at it.
 *
 *   node test/import-sim/sim.js [--port 8790] [--bloomberg-dir test/import-sim/bloomberg-feed]
 *
 *   Zoom     apiBase http://127.0.0.1:8790/zoom/v2       loginBase http://127.0.0.1:8790/zoom
 *   Genesys  apiBase http://127.0.0.1:8790/genesys/api   loginBase http://127.0.0.1:8790/genesys/login
 *   Graph    apiBase http://127.0.0.1:8790/graph/v1.0    loginBase http://127.0.0.1:8790/graph/login
 *
 *   POST /control/teams/new-message   adds a Teams message now (tests appending to an archived chat)
 *   GET  /control/calls               request counts per route
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { execFileSync } = require('child_process');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('port', 8790));
const ROOT = path.join(__dirname, '..', '..');
const MEDIA = path.join(__dirname, 'media');
const BBG = path.resolve(arg('bloomberg-dir', path.join(__dirname, 'bloomberg-feed')));
const ffmpeg = fs.existsSync(path.join(ROOT, 'ffmpeg.exe')) ? path.join(ROOT, 'ffmpeg.exe') : 'ffmpeg';

const now = Date.now();
const iso = (msAgo) => new Date(now - msAgo).toISOString();
const MIN = 60000;
const HOUR = 60 * MIN;

// ------------------------------------------------------------------ media files (generated once)
fs.mkdirSync(MEDIA, { recursive: true });
const gen = (name, args) => {
  const out = path.join(MEDIA, name);
  if (!fs.existsSync(out)) execFileSync(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', ...args, out]);
  return out;
};
gen('meeting.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-c:a', 'aac', '-b:a', '64k']);
gen('meeting.mp4', ['-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=6', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=6', '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac']);
gen('phone.mp3', ['-f', 'lavfi', '-i', 'sine=frequency=300:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=700:duration=6', '-filter_complex', '[0:a][1:a]amerge=inputs=2[a]', '-map', '[a]', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '64k']);
gen('genesys.wav', ['-f', 'lavfi', '-i', 'sine=frequency=350:duration=7', '-f', 'lavfi', '-i', 'sine=frequency=650:duration=7', '-filter_complex', '[0:a][1:a]amerge=inputs=2[a]', '-map', '[a]', '-ac', '2', '-ar', '8000', '-c:a', 'pcm_s16le']);
fs.writeFileSync(path.join(MEDIA, 'meeting.vtt'), 'WEBVTT\n\n1\n00:00:00.500 --> 00:00:03.000\nAlice Trader: Morning, can we confirm the five year swap at 3.25?\n\n2\n00:00:03.200 --> 00:00:06.000\nCarol Client: Yes, confirmed for 50 million.\n');
fs.writeFileSync(path.join(MEDIA, 'meeting-chat.txt'), '09:00:12\t From Carol Client to Everyone:\tterm sheet attached shortly\n');
fs.writeFileSync(path.join(MEDIA, 'termsheet.txt'), 'TERM SHEET\nNotional: 50,000,000\nTenor: 5Y\n');

// ------------------------------------------------------------------ data
const ZOOM_USERS = [
  { id: 'zu-alice', email: 'alice@lab.example', first_name: 'Alice', last_name: 'Trader', display_name: 'Alice Trader', status: 'active' },
  { id: 'zu-bob', email: 'bob@lab.example', first_name: 'Bob', last_name: 'Sales', display_name: 'Bob Sales', status: 'active' },
];
const dl = (f) => `http://127.0.0.1:${PORT}/zoom/dl/${f}`;
const MEETINGS = {
  'zu-alice': [
    { uuid: 'mtg/AbC==', id: 81234567890, topic: 'Swap confirmation with Carol', start_time: iso(3 * HOUR), duration: 8, host_id: 'zu-alice', host_email: 'alice@lab.example',
      recording_files: [
        { id: 'rf1', file_type: 'M4A', file_extension: 'M4A', recording_type: 'audio_only', status: 'completed', download_url: dl('meeting.m4a'), recording_start: iso(3 * HOUR), recording_end: iso(3 * HOUR - 8000) },
        { id: 'rf2', file_type: 'MP4', file_extension: 'MP4', recording_type: 'shared_screen_with_speaker_view', status: 'completed', download_url: dl('meeting.mp4'), recording_start: iso(3 * HOUR), recording_end: iso(3 * HOUR - 8000) },
        { id: 'rf3', file_type: 'TRANSCRIPT', file_extension: 'VTT', recording_type: 'audio_transcript', status: 'completed', download_url: dl('meeting.vtt') },
        { id: 'rf4', file_type: 'CHAT', file_extension: 'TXT', recording_type: 'chat_file', status: 'completed', download_url: dl('meeting-chat.txt') },
      ] },
    { uuid: 'still-processing', id: 81234567891, topic: 'Desk huddle', start_time: iso(1 * HOUR), duration: 3, host_id: 'zu-alice', host_email: 'alice@lab.example',
      recording_files: [{ id: 'rf9', file_type: 'MP4', recording_type: 'active_speaker', status: 'processing', download_url: dl('meeting.mp4') }] },
  ],
  'zu-bob': [
    { uuid: 'video-only==', id: 81234567892, topic: 'Video only meeting', start_time: iso(5 * HOUR), duration: 6, host_id: 'zu-bob', host_email: 'bob@lab.example',
      recording_files: [{ id: 'rf5', file_type: 'MP4', file_extension: 'MP4', recording_type: 'active_speaker', status: 'completed', download_url: dl('meeting.mp4'), recording_start: iso(5 * HOUR), recording_end: iso(5 * HOUR - 6000) }] },
  ],
};
const PHONE = [
  { id: 'zp-rec-1', call_id: 'zp-call-1', caller_number: '+442079460123', caller_name: 'Dave Broker', callee_number: '+442071230001', callee_name: 'Alice Trader',
    direction: 'inbound', duration: 6, date_time: iso(2 * HOUR), download_url: dl('phone.mp3'), file_extension: 'mp3',
    owner: { type: 'user', id: 'zu-alice', name: 'Alice Trader', extension_number: 1001 } },
];
const ZCHAT = {
  sessions: {
    'zu-alice': [
      { session_id: 'ch-fx', name: 'FX Desk', type: 'group', channel_id: 'ch-fx', last_message_sent_time: iso(30 * MIN) },
      { session_id: 'dm-ab', name: 'Bob Sales', type: '1:1', peer_contact_email: 'bob@lab.example', last_message_sent_time: iso(40 * MIN) },
    ],
    'zu-bob': [{ session_id: 'dm-ba', name: 'Alice Trader', type: '1:1', peer_contact_email: 'alice@lab.example', last_message_sent_time: iso(40 * MIN) }],
  },
  channel: [
    { id: 'zm-1', message: 'EURUSD 1.0842 bid', sender: 'alice@lab.example', sender_display_name: 'Alice Trader', date_time: iso(50 * MIN) },
    { id: 'zm-2', message: 'lifting 10', sender: 'bob@lab.example', sender_display_name: 'Bob Sales', date_time: iso(45 * MIN) },
    { id: 'zm-3', message: '', sender: 'alice@lab.example', sender_display_name: 'Alice Trader', date_time: iso(44 * MIN),
      files: [{ file_id: 'zf-1', file_name: 'termsheet.txt', file_size: 40, download_url: dl('termsheet.txt') }] },
  ],
  dm: [
    { id: 'zd-1', message: 'can you call Carol back?', sender: 'alice@lab.example', sender_display_name: 'Alice Trader', date_time: iso(42 * MIN) },
    { id: 'zd-2', message: 'on it', sender: 'bob@lab.example', sender_display_name: 'Bob Sales', date_time: iso(41 * MIN) },
  ],
};

const GEN_USERS = { 'g-agent-1': { id: 'g-agent-1', name: 'Agnes Agent', email: 'agnes@lab.example' } };
const GEN_CONVS = [
  { conversationId: 'gc-voice-1', conversationStart: iso(3 * HOUR), conversationEnd: iso(3 * HOUR - 7000), originatingDirection: 'inbound',
    participants: [
      { participantId: 'p1', purpose: 'customer', participantName: 'Erin Customer', sessions: [{ mediaType: 'voice', direction: 'inbound', ani: 'tel:+15551230000', dnis: 'tel:+18005550100' }] },
      { participantId: 'p2', purpose: 'acd', participantName: 'Sales Queue', sessions: [{ mediaType: 'voice', segments: [{ queueId: 'q-sales' }] }] },
      { participantId: 'p3', purpose: 'agent', userId: 'g-agent-1', participantName: 'Agnes Agent', sessions: [{ mediaType: 'voice' }] },
    ] },
  { conversationId: 'gc-chat-1', conversationStart: iso(2 * HOUR), conversationEnd: iso(2 * HOUR - 300000), originatingDirection: 'inbound',
    participants: [
      { participantId: 'p4', purpose: 'customer', participantName: 'Frank Web', sessions: [{ mediaType: 'chat', addressFrom: 'frank@web.example' }] },
      { participantId: 'p5', purpose: 'agent', userId: 'g-agent-1', participantName: 'Agnes Agent', sessions: [{ mediaType: 'chat' }] },
    ] },
  { conversationId: 'gc-voice-late', conversationStart: iso(90 * MIN), conversationEnd: iso(89 * MIN), originatingDirection: 'outbound',
    participants: [{ participantId: 'p6', purpose: 'agent', userId: 'g-agent-1', participantName: 'Agnes Agent', sessions: [{ mediaType: 'voice', direction: 'outbound', dnis: 'tel:+15559876543' }] },
      { participantId: 'p7', purpose: 'external', participantName: 'Gina Partner', sessions: [{ mediaType: 'voice', direction: 'outbound', dnis: 'tel:+15559876543' }] }] },
  { conversationId: 'gc-ongoing', conversationStart: iso(10 * MIN), originatingDirection: 'inbound', participants: [] },
];
let lateCalls = 0;

const GRAPH_USERS = { 'trader1@lab.example': { id: 'g-u1', userPrincipalName: 'trader1@lab.example', displayName: 'Tara Trader', mail: 'trader1@lab.example' } };
const TEAMS_MSGS = [
  { id: 't-1', chatId: 'c-1', createdDateTime: iso(70 * MIN), lastModifiedDateTime: iso(70 * MIN), messageType: 'message', from: { user: { id: 'g-u1', displayName: 'Tara Trader' } }, body: { contentType: 'html', content: '<p>Price on <b>Bund</b> futures?</p>' } },
  { id: 't-2', chatId: 'c-1', createdDateTime: iso(65 * MIN), lastModifiedDateTime: iso(60 * MIN), lastEditedDateTime: iso(60 * MIN), messageType: 'message', from: { user: { id: 'g-ext', displayName: 'Ivan External' } }, body: { contentType: 'text', content: '131.20 / 131.24 (edited from 131.10)' } },
  { id: 't-3', chatId: 'c-1', createdDateTime: iso(62 * MIN), lastModifiedDateTime: iso(61 * MIN), deletedDateTime: iso(61 * MIN), messageType: 'message', from: { user: { id: 'g-u1', displayName: 'Tara Trader' } }, body: { contentType: 'html', content: '' } },
  { id: 't-4', chatId: 'c-1', createdDateTime: iso(58 * MIN), lastModifiedDateTime: iso(58 * MIN), messageType: 'message', from: { user: { id: 'g-u1', displayName: 'Tara Trader' } }, body: { contentType: 'text', content: 'done, 20 lots' },
    attachments: [{ id: 'a1', contentType: 'reference', contentUrl: 'https://contoso.sharepoint.com/ticket.pdf', name: 'ticket.pdf' }] },
];
const CHANNEL_MSGS = [
  { id: 'cm-1', createdDateTime: iso(80 * MIN), lastModifiedDateTime: iso(80 * MIN), messageType: 'message', channelIdentity: { teamId: 'team-1', channelId: 'chan-rates' }, from: { user: { id: 'g-u1', displayName: 'Tara Trader' } }, body: { contentType: 'text', content: 'Rates desk: morning call in 5' } },
];

// ------------------------------------------------------------------ Bloomberg feed files
function writeBloomberg() {
  fs.mkdirSync(BBG, { recursive: true });
  const d = new Date(now - 2 * HOUR);
  const ymd = d.toISOString().slice(0, 10).replace(/-/g, '');
  const t = (msAgo) => Math.floor((now - msAgo) / 1000);
  const user = (login, first, last, firm, email, uuid) => `<User><LoginName>${login}</LoginName><FirstName>${first}</FirstName><LastName>${last}</LastName><UUID>${uuid}</UUID><FirmNumber>${firm}</FirmNumber><CompanyName>${firm === '12345' ? 'Lab Bank' : 'Other Bank'}</CompanyName><EmailAddress>${login}@bloomberg.net</EmailAddress><CorporateEmailAddress>${email}</CorporateEmailAddress></User>`;
  const me = user('HTRADER1', 'Hana', 'Trader', '12345', 'hana@lab.example', '9001');
  const them = user('JDEALER7', 'Jon', 'Dealer', '67890', 'jon@other.example', '9002');
  const ib = `<?xml version="1.0" encoding="UTF-8"?>
<FileDump><Version>1.0</Version>
<Conversation Perspective="HTRADER1">
  <RoomID>CHAT:0x1A2B3C</RoomID>
  <StartTime><DateTime>x</DateTime><DateTimeUTC>${t(2 * HOUR)}</DateTimeUTC></StartTime>
  <ParticipantEntered>${me}<DateTimeUTC>${t(2 * HOUR)}</DateTimeUTC></ParticipantEntered>
  <ParticipantEntered>${them}<DateTimeUTC>${t(2 * HOUR - 5000)}</DateTimeUTC></ParticipantEntered>
  <Message>${me}<DateTimeUTC>${t(2 * HOUR - 10000)}</DateTimeUTC><Content>Where are you on 10y gilts?</Content></Message>
  <Message>${them}<DateTimeUTC>${t(2 * HOUR - 20000)}</DateTimeUTC><Content>98.12 / 98.15</Content></Message>
  <Message>${them}<DateTimeUTC>${t(2 * HOUR - 20000)}</DateTimeUTC><Content>98.12 / 98.15</Content></Message>
  <Attachment>${them}<DateTimeUTC>${t(2 * HOUR - 30000)}</DateTimeUTC><FileName>axes.txt</FileName><FileID>ATT0001.txt</FileID><FileSize>24</FileSize></Attachment>
  <ParticipantLeft>${them}<DateTimeUTC>${t(2 * HOUR - 60000)}</DateTimeUTC></ParticipantLeft>
</Conversation>
</FileDump>`;
  const msg = `<?xml version="1.0" encoding="UTF-8"?>
<FileDump><Version>1.0</Version>
<Message><MsgID>MSG-777</MsgID><MsgTimeUTC>${t(100 * MIN)}</MsgTimeUTC><MsgLang>English</MsgLang>
  <Sender><UserInfo><FirstName>Jon</FirstName><LastName>Dealer</LastName><FirmNumber>67890</FirmNumber><AccountName>Other Bank</AccountName><BloombergUUID>9002</BloombergUUID><BloombergEmailAddress>JDEALER7@bloomberg.net</BloombergEmailAddress><CorporateEmailAddress>jon@other.example</CorporateEmailAddress></UserInfo></Sender>
  <Recipient DeliveryType="TO"><UserInfo><FirstName>Hana</FirstName><LastName>Trader</LastName><FirmNumber>12345</FirmNumber><BloombergUUID>9001</BloombergUUID><CorporateEmailAddress>hana@lab.example</CorporateEmailAddress></UserInfo></Recipient>
  <Subject>Axes for tomorrow</Subject><MsgBody>Please see our axes for the open.</MsgBody>
</Message>
</FileDump>`;
  fs.writeFileSync(path.join(BBG, `f12345.ib.${ymd}.xml`), ib);
  fs.writeFileSync(path.join(BBG, `f12345.msg.${ymd}.xml`), msg);
  const attSrc = path.join(MEDIA, 'bbg-att');
  fs.mkdirSync(attSrc, { recursive: true });
  fs.writeFileSync(path.join(attSrc, 'ATT0001.txt'), 'AXES: UKT 10y bid 98.10\n');
  execFileSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-czf', path.join(BBG, `f12345.att.${ymd}.tar.gz`), '-C', attSrc, 'ATT0001.txt']);
  return [`f12345.ib.${ymd}.xml`, `f12345.msg.${ymd}.xml`, `f12345.att.${ymd}.tar.gz`];
}

// ------------------------------------------------------------------ server
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
const calls = {};
app.use((req, res, next) => { const k = `${req.method} ${req.path.replace(/\/[^/]*-\d[^/]*/g, '/:id')}`; calls[k] = (calls[k] || 0) + 1; next(); });
const bearer = (req, res, next) => (/^Bearer sim-/.test(req.get('authorization') || '') ? next() : res.status(401).json({ message: 'invalid token' }));
const inRange = (t, from, to) => (!from || new Date(t) >= new Date(from)) && (!to || new Date(t) <= new Date(to));
const inDays = (t, from, to) => (!from || t.slice(0, 10) >= from) && (!to || t.slice(0, 10) <= to);
const token = () => ({ access_token: `sim-${crypto.randomBytes(8).toString('hex')}`, token_type: 'bearer', expires_in: 3600 });

// Zoom
app.post('/zoom/oauth/token', (req, res) => {
  if (req.query.grant_type !== 'account_credentials' || !/^Basic /.test(req.get('authorization') || '')) return res.status(400).json({ reason: 'bad request' });
  res.json(token());
});
app.get('/zoom/v2/users', bearer, (req, res) => res.json({ users: ZOOM_USERS, next_page_token: '' }));
app.get('/zoom/v2/users/:id/recordings', bearer, (req, res) => res.json({ meetings: (MEETINGS[req.params.id] || []).filter((m) => inDays(m.start_time, req.query.from, req.query.to)), next_page_token: '' }));
app.get('/zoom/v2/past_meetings/:uuid/participants', bearer, (req, res) => res.json({ participants: [{ name: 'Alice Trader', user_email: 'alice@lab.example' }, { name: 'Carol Client', user_email: 'carol@client.example' }] }));
app.get('/zoom/v2/phone/recordings', bearer, (req, res) => res.json({ recordings: PHONE.filter((r) => inDays(r.date_time, req.query.from, req.query.to)), next_page_token: '' }));
app.get('/zoom/v2/chat/users/:id/sessions', bearer, (req, res) => res.json({ sessions: ZCHAT.sessions[req.params.id] || [], next_page_token: '' }));
app.get('/zoom/v2/chat/users/:id/messages', bearer, (req, res) => {
  const list = req.query.to_channel ? ZCHAT.channel : ZCHAT.dm;
  res.json({ messages: list.filter((m) => inRange(m.date_time, req.query.from, req.query.to)), next_page_token: '' });
});
app.get('/zoom/dl/:file', bearer, (req, res) => res.sendFile(path.join(MEDIA, path.basename(req.params.file))));

// Genesys
app.post('/genesys/login/oauth/token', (req, res) => (req.body.grant_type === 'client_credentials' ? res.json(token()) : res.status(400).json({ error: 'unsupported_grant_type' })));
app.post('/genesys/api/api/v2/analytics/conversations/details/query', bearer, (req, res) => {
  const [from, to] = String(req.body.interval || '').split('/');
  const page = (req.body.paging && req.body.paging.pageNumber) || 1;
  const list = page === 1 ? GEN_CONVS.filter((c) => inRange(c.conversationStart, from, to)) : [];
  res.json({ conversations: list, totalHits: list.length });
});
app.get('/genesys/api/api/v2/conversations/:id/recordings', bearer, (req, res) => {
  const id = req.params.id;
  const media = `http://127.0.0.1:${PORT}/genesys/media/genesys.wav?X-Amz-Signature=abc123`;
  if (id === 'gc-voice-1') return res.json([{ id: 'r-1', conversationId: id, media: 'audio', startTime: iso(3 * HOUR), endTime: iso(3 * HOUR - 7000), mediaUris: { S: { mediaUri: media } } }]);
  if (id === 'gc-voice-late') {
    lateCalls++;
    if (lateCalls === 1) return res.status(202).json([]);
    return res.json([{ id: 'r-3', conversationId: id, media: 'audio', startTime: iso(90 * MIN), endTime: iso(89 * MIN), mediaUris: { S: { mediaUri: media } } }]);
  }
  if (id === 'gc-chat-1') {
    return res.json([{ id: 'r-2', conversationId: id, media: 'chat', startTime: iso(2 * HOUR), endTime: iso(2 * HOUR - 300000), transcript: [
      { id: 'gm-1', body: 'Hi, I need help with my order', from: { name: 'Frank Web' }, timestamp: iso(2 * HOUR - 10000) },
      { id: 'gm-2', body: 'Of course, what is the order number?', from: { id: 'g-agent-1', name: 'Agnes Agent' }, timestamp: iso(2 * HOUR - 20000) },
      { id: 'gm-3', body: 'A-1001', from: { name: 'Frank Web' }, timestamp: iso(2 * HOUR - 30000) },
    ] }]);
  }
  return res.json([]);
});
app.get('/genesys/api/api/v2/users/:id', bearer, (req, res) => (GEN_USERS[req.params.id] ? res.json(GEN_USERS[req.params.id]) : res.status(404).json({ message: 'not found' })));
app.get('/genesys/media/:file', (req, res) => (req.query['X-Amz-Signature'] ? res.sendFile(path.join(MEDIA, path.basename(req.params.file))) : res.status(403).end()));

// Microsoft Graph
app.post('/graph/login/:tenant/oauth2/v2.0/token', (req, res) => (req.body.grant_type === 'client_credentials' && req.body.client_secret ? res.json(token()) : res.status(400).json({ error: 'invalid_client' })));
app.get('/graph/v1.0/users/:upn', bearer, (req, res) => (GRAPH_USERS[req.params.upn.toLowerCase()] ? res.json(GRAPH_USERS[req.params.upn.toLowerCase()]) : res.status(404).json({ error: { message: 'user not found' } })));
const graphFilter = (list, f) => {
  const m = /lastModifiedDateTime gt (\S+) and lastModifiedDateTime lt (\S+)/.exec(String(f || ''));
  return m ? list.filter((x) => new Date(x.lastModifiedDateTime) > new Date(m[1]) && new Date(x.lastModifiedDateTime) < new Date(m[2])) : list;
};
app.get('/graph/v1.0/users/:id/chats/getAllMessages', bearer, (req, res) => {
  const all = graphFilter(TEAMS_MSGS, req.query.$filter);
  const skip = Number(req.query.$skiptoken || 0);
  const page = all.slice(skip, skip + 2); // two per page to exercise paging
  const next = skip + 2 < all.length ? `http://127.0.0.1:${PORT}/graph/v1.0/users/${req.params.id}/chats/getAllMessages?$filter=${encodeURIComponent(req.query.$filter || '')}&$skiptoken=${skip + 2}` : undefined;
  res.json({ value: page, ...(next ? { '@odata.nextLink': next } : {}) });
});
app.get('/graph/v1.0/chats/:id', bearer, (req, res) => res.json({ id: req.params.id, topic: 'Bund futures', chatType: 'group', members: [
  { displayName: 'Tara Trader', userId: 'g-u1', email: 'trader1@lab.example', tenantId: 'lab-tenant' },
  { displayName: 'Ivan External', userId: 'g-ext', email: 'ivan@broker.example', tenantId: 'other-tenant' },
] }));
app.get('/graph/v1.0/teams/:tid/channels/getAllMessages', bearer, (req, res) => res.json({ value: graphFilter(CHANNEL_MSGS, req.query.$filter) }));
app.get('/graph/v1.0/teams/:tid/channels/:cid', bearer, (req, res) => res.json({ id: req.params.cid, displayName: 'Rates' }));

// control
app.post('/control/teams/new-message', (req, res) => {
  const t = new Date().toISOString();
  const m = { id: `t-${TEAMS_MSGS.length + 1}`, chatId: 'c-1', createdDateTime: t, lastModifiedDateTime: t, messageType: 'message', from: { user: { id: 'g-ext', displayName: 'Ivan External' } }, body: { contentType: 'text', content: (req.body && req.body.text) || 'new message' } };
  TEAMS_MSGS.push(m);
  res.json(m);
});
app.get('/control/calls', (req, res) => res.json(calls));

const files = writeBloomberg();
app.listen(PORT, '127.0.0.1', () => console.log(JSON.stringify({ msg: `import simulator on http://127.0.0.1:${PORT}`, bloombergFeed: BBG, bloombergFiles: files })));
