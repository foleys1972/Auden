'use strict';
/**
 * Reports. Mounted at /api/reports.
 *   GET /last-recorded       each person's newest recording per interaction type (JSON for the page)
 *   GET /last-recorded.csv   the same as a spreadsheet; every download is audited
 */
const express = require('express');
const { need } = require('../auth');
const audit = require('../services/audit');
const csv = require('../services/csv');
const lastRecorded = require('../services/last-recorded');
const { wrap, actor } = require('../http');

const TYPE_LABEL = {
  siprec: 'SIPREC', cisco_bib: 'Cisco BiB', bt_vrcommand: 'IPTrade recorder API', zoom_meeting: 'Zoom meeting', zoom_phone: 'Zoom Phone',
  zoom_chat: 'Zoom chat', genesys_voice: 'Genesys voice', genesys_chat: 'Genesys digital', teams_chat: 'Teams chat',
  bloomberg_ib: 'Bloomberg IB', bloomberg_msg: 'Bloomberg MSG', voice: 'Call', video: 'Video meeting', chat: 'Chat',
};
const label = (k) => TYPE_LABEL[k] || k;
const STATUS = { ok: 'Recorded recently', stale: 'Not recorded recently', gap: 'Missing on a mapped channel', never: 'Never recorded' };
const FILTERS = ['orgUnitId', 'by', 'staleDays', 'includeLeavers', 'show', 'q'];
const pick = (q) => Object.fromEntries(FILTERS.filter((k) => q[k] !== undefined && q[k] !== '').map((k) => [k, String(q[k])]));

module.exports = function reportRoutes() {
  const r = express.Router();

  r.get('/last-recorded', need('recordings.search'), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await lastRecorded.report(req.access, pick(req.query)));
  }));

  r.get('/last-recorded.csv', need('recordings.search'), wrap(async (req, res) => {
    const f = pick(req.query);
    const rep = await lastRecorded.report(req.access, f);
    const cellText = (c) => (!c ? '' : c.state === 'never' ? 'Never' : c.at);
    const columns = [
      { label: 'Person', value: (x) => x.name },
      { label: 'Login', value: (x) => x.login },
      { label: 'Extension', value: (x) => x.extension },
      { label: 'Org unit', value: (x) => x.orgUnit },
      { label: 'Left the organisation', value: (x) => (x.left ? 'yes' : '') },
      { label: 'Status', value: (x) => `${STATUS[x.status]}${x.status === 'stale' ? ` (over ${rep.staleDays} days)` : ''}` },
      { label: 'Last recording (UTC)', value: (x) => (x.last ? x.last.at : '') },
      { label: 'Last recording type', value: (x) => (x.last ? label(x.last.type) : '') },
      { label: 'Last recording id', value: (x) => (x.last ? x.last.recordingId : '') },
      ...rep.columns.map((c) => ({ label: `${label(c.key)} - last (UTC)`, value: (x) => cellText(x.cells[c.key]) })),
    ];
    await audit.record({
      ...actor(req), action: 'report.last-recorded-exported', targetType: 'report', targetId: 'last-recorded',
      details: { filters: f, rows: rep.rows.length },
    });
    csv.start(res, `last-recorded-${csv.stamp()}.csv`, columns);
    if (await csv.rows(res, columns, rep.rows)) res.end();
  }));

  return r;
};
