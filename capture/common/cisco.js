'use strict';
/** Cisco CUCM Built-in-Bridge leg parsing, shared by loggers (pairing legs) and routers (leg affinity). */

/**
 * Cisco CUCM Built-in-Bridge recording leg? CUCM sends one SIP call per direction (near end = the
 * recorded phone, far end = the other party) with the call details as From-URI parameters, e.g.
 *   From: <sip:1000@cucm;x-nearend;x-refci=25010293;x-nearendclusterid=CL1;x-nearenddevice=SEP00112233;
 *          x-nearendaddr=1000;x-farendrefci=25010294;x-farendclusterid=CL1;x-farenddevice=SEP...;x-farendaddr=2000>;tag=..
 * @returns {null|{leg:'near'|'far', refci:string, farRefci:string|null, cluster:string, nearDevice:string|null,
 *   nearAddr:string|null, farDevice:string|null, farAddr:string|null}}
 */
function parseCiscoLeg(from) {
  const uri = (/<([^>]+)>/.exec(from || '') || [])[1] || from || '';
  const params = {};
  for (const p of uri.split(';').slice(1)) {
    const [k, ...v] = p.split('=');
    params[k.trim().toLowerCase()] = v.length ? decodeURIComponent(v.join('=')) : true;
  }
  if (!params['x-refci'] || !(params['x-nearend'] || params['x-farend'])) return null;
  return {
    leg: params['x-nearend'] ? 'near' : 'far',
    refci: String(params['x-refci']),
    farRefci: params['x-farendrefci'] ? String(params['x-farendrefci']) : null,
    cluster: String(params['x-nearendclusterid'] || params['x-farendclusterid'] || ''),
    nearDevice: params['x-nearenddevice'] ? String(params['x-nearenddevice']) : null,
    nearAddr: params['x-nearendaddr'] ? String(params['x-nearendaddr']) : null,
    farDevice: params['x-farenddevice'] ? String(params['x-farenddevice']) : null,
    farAddr: params['x-farendaddr'] ? String(params['x-farendaddr']) : null,
  };
}

/** Person-matching identities for a Cisco recording: the recorded (near-end) phone's extension and device. */
function ciscoIdentities(c) {
  const out = [];
  if (c.nearAddr) out.push({ kind: 'extension', value: c.nearAddr });
  if (c.nearDevice) out.push({ kind: 'device', value: c.nearDevice });
  return out;
}

/**
 * The key both recording legs of one recorded call share, however CUCM numbers them:
 *   - both legs carry the recorded phone's x-refci (and the same x-farendrefci), or
 *   - each leg carries its own x-refci, with the other leg's in x-farendrefci.
 * The two references are sorted so either form gives the same key. The recorded phone (near-end device) is part
 * of it, so an internal call recorded at both phones stays two recordings.
 */
function pairKey(c) {
  const refs = [...new Set([c.refci, c.farRefci].filter(Boolean))].sort();
  return `${c.cluster}:${refs.join('-')}:${c.nearDevice || c.nearAddr || ''}`;
}

module.exports = { parseCiscoLeg, ciscoIdentities, pairKey };
