'use strict';
/**
 * Custom fields: per integration, extra values taken from that integration's call data and added to its
 * recordings (recordings.custom_fields, shown on the recording's Details tab and searchable).
 *
 * A definition names a source and a field in it:
 *   cdr          a CUCM CDR column (case-insensitive), filled when the CDR is matched (services/cdr.js)
 *   sip_header   a header of the recording INVITE (first value; Cisco: the near-end leg, then the far-end leg)
 *   cisco_param  a Built-in-Bridge From-URI parameter, e.g. x-nearenddevice (near-end leg, then far-end leg)
 *   siprec       a field of the SIPREC metadata, dotted path, e.g. caller.name
 *   wba          a field of the turret call record, e.g. turret, login, call_ref (filled when WBA matches)
 *   import       a field of the imported platform record, dotted path, e.g. participants.0.email
 * An optional regular expression extracts part of the value: the first capture group, or the whole match.
 */
const { db } = require('../db');

const SOURCES = ['cdr', 'sip_header', 'cisco_param', 'siprec', 'wba', 'import'];

async function definitions(integrationId, c = db()) {
  if (!integrationId) return [];
  const { rows } = await c.query('SELECT * FROM integration_fields WHERE integration_id = $1 ORDER BY position, id', [integrationId]);
  return rows;
}

const ci = (obj, key) => {
  if (!obj || typeof obj !== 'object') return undefined;
  if (key in obj) return obj[key];
  const k = Object.keys(obj).find((x) => x.toLowerCase() === String(key).toLowerCase());
  return k === undefined ? undefined : obj[k];
};
const dotted = (obj, p) => String(p).split('.').reduce((o, k) => (o == null ? undefined : (Array.isArray(o) && /^\d+$/.test(k) ? o[Number(k)] : ci(o, k))), obj);

/** The raw value of one definition from a context { cdr, sipHeaders: [obj…], ciscoParams: [obj…], siprec, wba, import }. */
function raw(def, ctx) {
  switch (def.source) {
    case 'cdr': return ci(ctx.cdr, def.path);
    case 'sip_header': for (const h of ctx.sipHeaders || []) { const v = ci(h, def.path); if (v != null) return Array.isArray(v) ? v[0] : v; } return undefined;
    case 'cisco_param': for (const p of ctx.ciscoParams || []) { const v = ci(p, def.path); if (v != null) return v; } return undefined;
    case 'siprec': return dotted(ctx.siprec, def.path);
    case 'wba': return ci(ctx.wba, def.path);
    case 'import': return dotted(ctx.import, def.path);
    default: return undefined;
  }
}

function extract(def, value) {
  if (value == null || value === '' || value === true) return value === true ? 'true' : null;
  let v = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (def.extract) {
    try {
      const m = new RegExp(def.extract).exec(v);
      if (!m) return null;
      v = m[1] !== undefined ? m[1] : m[0];
    } catch { return null; }
  }
  v = v.trim();
  return v ? v.slice(0, 500) : null;
}

/**
 * Values for the definitions of the given sources.
 * @returns {{values:Object<string,string>, sources:Object<string,string>}}
 */
function evaluate(defs, sources, ctx) {
  const values = {};
  const from = {};
  for (const d of defs) {
    if (!sources.includes(d.source)) continue;
    const v = extract(d, raw(d, ctx));
    if (v != null) { values[d.key] = v; from[d.key] = `${d.source}: ${d.path}`; }
  }
  return { values, sources: from };
}

/** Context at archive time, from what ingest() received (logger calls and imports). */
function archiveContext(r) {
  const legs = (r.cisco && r.cisco.legs) || {};
  return {
    sipHeaders: [legs.near && legs.near.headers, legs.far && legs.far.headers, r.signalling && r.signalling.headers].filter(Boolean),
    ciscoParams: [legs.near && legs.near.fromParams, legs.far && legs.far.fromParams].filter(Boolean),
    siprec: r.siprec || null,
    import: r.source || null,
  };
}

/** Validates a definition from the API. */
/** Which sources an integration type's calls have. */
const SOURCES_BY_TYPE = (type) => ({
  cisco_cucm: ['cdr', 'sip_header', 'cisco_param'], bt_wba: ['wba'],
  sip: ['sip_header', 'siprec'], bt_siprec: ['sip_header', 'siprec'], bt_vrcommand: ['siprec'], ipc_unigy: ['sip_header', 'siprec'], speakerbus: ['sip_header', 'siprec'], mobile: ['sip_header', 'siprec'],
}[type] || ['import']);

function validate(b, integrationType) {
  const errors = [];
  const key = String(b.key || '').trim();
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) errors.push('key must start with a letter: lower-case letters, digits and _ (up to 40)');
  if (!String(b.label || '').trim() || String(b.label).length > 100) errors.push('label is required (up to 100 characters)');
  if (!SOURCES.includes(b.source)) errors.push(`source must be one of ${SOURCES.join(', ')}`);
  const allowed = {
    cisco_cucm: ['cdr', 'sip_header', 'cisco_param'], bt_wba: ['wba'],
    sip: ['sip_header', 'siprec'], bt_siprec: ['sip_header', 'siprec'], bt_vrcommand: ['siprec'], ipc_unigy: ['sip_header', 'siprec'], speakerbus: ['sip_header', 'siprec'], mobile: ['sip_header', 'siprec'],
  }[integrationType] || ['import'];
  if (SOURCES.includes(b.source) && !allowed.includes(b.source)) errors.push(`${b.source} is not a source for this kind of integration (use ${allowed.join(', ')})`);
  if (!String(b.path || '').trim() || String(b.path).length > 200) errors.push('field is required (up to 200 characters)');
  if (b.extract) {
    if (String(b.extract).length > 200) errors.push('extract pattern is too long');
    else { try { new RegExp(b.extract); } catch (e) { errors.push(`extract pattern is not valid: ${e.message}`); } }
  }
  return errors;
}

module.exports = { SOURCES, SOURCES_BY_TYPE, definitions, evaluate, archiveContext, validate, raw, extract };
