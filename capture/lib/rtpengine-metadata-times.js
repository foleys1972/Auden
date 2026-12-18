'use strict';

/**
 * rtpengine metadata txt (see RTPEngine daemon/recording.c rec_pcap_meta_finish_file).
 * `call start time` / `call end time` use strftime %FT%T on the rtpengine host (local wall clock).
 */
function parseRtpengineSidecarTimes(text) {
  if (!text || typeof text !== 'string') return null;
  const startM = text.match(/^call start time:\s*(.+)$/m);
  const endM = text.match(/^call end time:\s*(.+)$/m);
  const callStartLocal = startM ? startM[1].trim() : null;
  const callEndLocal = endM ? endM[1].trim() : null;
  if (!callStartLocal && !callEndLocal) return null;
  return { callStartLocal, callEndLocal };
}

/**
 * Parse YYYY-MM-DDThh:mm:ss (no timezone) as local calendar time in this Node process.
 * Matches typical rtpengine output; same host as rtpengine ⇒ same local zone.
 */
function localIsoLikeToDate(isoLike) {
  if (!isoLike) return null;
  const s = String(isoLike).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (!m) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
}

module.exports = { parseRtpengineSidecarTimes, localIsoLikeToDate };
