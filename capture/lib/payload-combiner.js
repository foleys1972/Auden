const transform = require('sdp-transform');
const debug = require('debug')('drachtio:siprec-recording-server');

/**
 * When rtpengine/Docker puts 172.16–31.x in o=/c=, peers cannot route RTP there.
 * Optional override via SIPREC_SDP_ADVERTISE_IP (e.g. 127.0.0.1 same-host, or your LAN IP).
 * Only rewrites parsed session origin + connection IPs (sdp-transform), not raw substrings in a=* lines —
 * a global regex on "IN IP4" can break a=rtcp / ICE / other attributes and stop new calls from completing.
 */
function rewriteSdpIPv4Addresses(sdp, ip) {
  const v = String(ip || '').trim();
  if (!v || !/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return sdp;
  let parsed;
  try {
    parsed = transform.parse(sdp);
  } catch {
    return sdp;
  }
  if (parsed.origin && typeof parsed.origin.address === 'string') {
    parsed.origin.address = v;
  }
  if (parsed.connection && typeof parsed.connection.ip === 'string') {
    parsed.connection.ip = v;
  }
  if (Array.isArray(parsed.media)) {
    for (const m of parsed.media) {
      if (m.connection && typeof m.connection.ip === 'string') {
        m.connection.ip = v;
      }
    }
  }
  try {
    return transform.write(parsed);
  } catch {
    return sdp;
  }
}

module.exports = function(sdp1, sdp2, originalSdp1, originalSdp2) {
  const sdpObj = [];
  sdpObj.push(transform.parse(sdp1));
  sdpObj.push(transform.parse(sdp2));
  const originalParsedSdp1 = transform.parse(originalSdp1);
  const originalParsedSdp2 = transform.parse(originalSdp2);

  //const arr1 = /^([^]+)(c=[^]+)t=[^]+(m=[^]+?)(a=[^]+)$/.exec(sdp1) ;
  //const arr2 = /^([^]+)(c=[^]+)t=[^]+(m=[^]+?)(a=[^]+)$/.exec(sdp2) ;

  debug(`sdp1:      ${sdp1}`);
  debug(`objSdp[0]: ${JSON.stringify(sdpObj[0])}`);
  debug(`sdp2:      ${sdp2}`);
  debug(`objSdp[1]: ${JSON.stringify(sdpObj[1])}`);

  if (!sdpObj[0] || !sdpObj[0].media.length) {
    throw new Error(`Error parsing sdp1 into component parts: ${sdp1}`);
  }
  else if (!sdpObj[1] || !sdpObj[1].media.length)  {
    throw new Error(`Error parsing sdp2 into component parts: ${sdp2}`);
  }

  if (!sdpObj[0].media[0].label) sdpObj[0].media[0].label = 1;
  if (!sdpObj[1].media[0].label) sdpObj[1].media[0].label = 2;
  // Update SDP Direction
  if (originalParsedSdp1.media[0].direction === 'inactive') {
    sdpObj[0].media[0].direction = 'inactive';
  } else {
    sdpObj[0].media[0].direction = 'recvonly';
  }
  if (originalParsedSdp2.media[0].direction === 'inactive') {
    sdpObj[1].media[0].direction = 'inactive';
  } else {
    sdpObj[1].media[0].direction = 'recvonly';
  }

  //const aLabel = sdp1.includes('a=label:') ? '' : 'a=label:1\r\n';
  //const bLabel = sdp2.includes('a=label:') ? '' : 'a=label:2\r\n';

  sdpObj[0].media = sdpObj[0].media.concat(sdpObj[1].media);
  let combinedSdp = transform.write(sdpObj[0])
    .replace(/a=direction:both\r\n/g, '');

  const advertise = process.env.SIPREC_SDP_ADVERTISE_IP || '';
  if (advertise) {
    combinedSdp = rewriteSdpIPv4Addresses(combinedSdp, advertise);
  }

  debug(`combined ${combinedSdp}`);
  /*
  const combinedSdp = `${arr1[1]}t=0 0\r\n${arr1[2]}${arr1[3]}${arr1[4]}${aLabel}${arr2[3]}${arr2[4]}${bLabel}`
    .replace(/a=sendonly\r\n/g, '')
    .replace(/a=direction:both\r\n/g, '');
  */
  return combinedSdp;
};

/** Exposed for rtpengine-call-handler: rewrite each leg’s SDP so peers never see Docker 172.x in o=/c=. */
module.exports.rewriteSdpIPv4Addresses = rewriteSdpIPv4Addresses;

