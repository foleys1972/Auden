'use strict';
/** Source-address checks shared by loggers and routers (no media code). */
const net = require('net');

function addressValid(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  return parts.length <= 2 && net.isIP(parts[0]) === 4 &&
    (parts.length === 1 || (/^\d{1,2}$/.test(parts[1]) && Number(parts[1]) <= 32));
}

/**
 * IPv4 address in an allow-list of addresses / CIDR ranges. An empty list refuses everything,
 * unless allowAny is true (the node's local config opted in with "allowAnySource": lab only).
 */
function allowed(ip, list, allowAny = false) {
  if (!list || !list.length) return allowAny === true;
  const toInt = (a) => a.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
  const addr = toInt(ip.replace(/^::ffff:/, ''));
  return list.some((entry) => {
    const [base, bits] = entry.split('/');
    const mask = bits === undefined ? 0xffffffff : (bits === '0' ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0);
    return (addr & mask) === (toInt(base) & mask);
  });
}

function covers(list, target, allowAny = false) {
  if (!addressValid(target)) return false;
  if (!Array.isArray(list) || !list.every(addressValid)) return false;
  if (!list.length) return allowAny === true;
  const [base, bits] = target.split('/');
  const prefix = bits === undefined ? 32 : Number(bits);
  return list.some((entry) => {
    const n = entry.split('/')[1];
    return (n === undefined ? 32 : Number(n)) <= prefix && allowed(base, [entry]);
  });
}

module.exports = { allowed, addressValid, covers };
