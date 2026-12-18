'use strict';

const { addressValid, covers } = require('../../common/addresses');

function acknowledgement(value) {
  if (!value || value.protocol !== 1 || typeof value.allowAny !== 'boolean' ||
      !Array.isArray(value.addresses) || value.addresses.length > 10000 ||
      !value.addresses.every(addressValid) || (value.allowAny && value.addresses.length)) return undefined;
  return { protocol: 1, allowAny: value.allowAny, addresses: [...new Set(value.addresses)] };
}

function blockers(match, loggers, routers, isOnline) {
  const out = [];
  if (!loggers.length) out.push('no eligible SIP logger');
  if (!routers.length) out.push('no enabled router');
  for (const r of routers) {
    if (!isOnline(r) || (r.status || {}).sourceAdmissionProtocol !== 1) out.push(`router ${r.name} is offline or needs the updated software`);
  }
  for (const l of loggers) {
    const a = acknowledgement((l.status || {}).sourceAdmission);
    if (!isOnline(l) || !a || !covers(a.addresses, match, a.allowAny)) out.push(`logger ${l.name} has not acknowledged this address`);
  }
  return out;
}

const ready = (match, loggers, routers, isOnline) => blockers(match, loggers, routers, isOnline).length === 0;

module.exports = { acknowledgement, blockers, ready };
