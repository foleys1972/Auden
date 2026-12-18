'use strict';

/**
 * SIPBridge sends `<participant employee_id="..." conference_group_id="..." …/>` (non-RFC root).
 * Extract attributes for recording notes / ingest.
 * @param {string} xmlStr
 * @returns {object | null}
 */
function parseParticipantRootAttributes(xmlStr) {
  if (!xmlStr || typeof xmlStr !== 'string') return null;
  const open = xmlStr.match(/<participant\b([^>]*)\/?>/i);
  if (!open) return null;
  const attrStr = open[1];
  const get = (name) => {
    const re = new RegExp(`(?:^|\\s)${name}=["']([^"']*)["']`, 'i');
    const m = attrStr.match(re);
    return m ? m[1].trim() : '';
  };
  const o = {
    employeeId: get('employee_id'),
    displayName: get('display_name'),
    participantPin: get('participant_pin'),
    conferenceGroupId: get('conference_group_id'),
    conferenceName: get('conference_name'),
    bridgeId: get('bridge_id'),
    bridgeName: get('bridge_name'),
    lineLabel: get('line_label'),
    dialIn: get('dial_in'),
    deviceKind: get('device_kind'),
    deviceId: get('device_id'),
    deviceAddress: get('device_address')
  };
  const any = Object.values(o).some((v) => v && String(v).length > 0);
  return any ? o : null;
}

module.exports = { parseParticipantRootAttributes };
