#!/usr/bin/env node
'use strict';

const assert = require('assert');
const settings = require('../../server/services/settings');
const org = require('../../server/services/org');
const originalGet = settings.get;
const originalAncestors = org.ancestors;
const user = { id: 1, org_unit_id: 2 };
const access = { grants: [], held: () => [] };
settings.get = async (name) => (name === 'general' ? { siteName: 'Console', timezone: 'Europe/London' } : {});
const { sessionPayload } = require('../../server/routes/auth');

(async () => {
  org.ancestors = async () => [
    { type: 'desk', name: 'Desk' },
    { type: 'site', name: 'New York', time_zone: 'America/New_York' },
  ];
  let payload = await sessionPayload(user, 1, access);
  assert.deepStrictEqual(payload.viewerTimeZone, { zone: 'America/New_York', source: 'site', siteName: 'New York' });
  assert.deepStrictEqual(payload.site, { name: 'Console', timezone: 'Europe/London' });
  org.ancestors = async () => [{ type: 'site', name: 'Unconfigured', time_zone: null }];
  payload = await sessionPayload(user, 1, access);
  assert.deepStrictEqual(payload.viewerTimeZone, { zone: 'Europe/London', source: 'console-default', siteName: 'Unconfigured' });
  org.ancestors = async () => [{ type: 'firm', name: 'Firm' }];
  payload = await sessionPayload(user, 1, access);
  assert.deepStrictEqual(payload.viewerTimeZone, { zone: 'Europe/London', source: 'console-default', siteName: null });
  console.log('PASS viewer time uses the nearest site, or the labelled console default');
})().catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => { settings.get = originalGet; org.ancestors = originalAncestors; });
