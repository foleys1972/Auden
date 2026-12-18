const xmlParser = require('xml2js').parseString;
const { v4 } = require('uuid');
const parseUri = require('drachtio-srf').parseUri;
const debug = require('debug')('drachtio:siprec-recording-server');
const transform = require('sdp-transform');

/**
 * If SIPREC legs advertise m=audio on 5060–5065, RTP rarely reaches rtpengine → empty PCAPs.
 */
function diagnoseSiprecRtpPorts(logger, sdp1, sdp2) {
  if (!logger || !sdp1 || !sdp2) return;
  const check = (label, sdp) => {
    try {
      const p = transform.parse(sdp);
      const sessionIp = p.connection && p.connection.ip;
      for (const m of p.media || []) {
        if (m.type !== 'audio') continue;
        const port = Number(String(m.port).split(/\s+/)[0]);
        const ip = (m.connection && m.connection.ip) || sessionIp || '';
        if (Number.isFinite(port) && port >= 5060 && port <= 5065) {
          logger.warn(
            { leg: label, mAudioPort: port, connectionIp: ip },
            'SIPREC leg uses m=audio port 5060–5065 (SIP signaling range). Real RTP usually uses high ports; empty PCAPs mean no media reached rtpengine — fix SIPBridge SDP toward the recorder, SIPREC_SDP_ADVERTISE_IP, and Windows firewall UDP 40000–40099 to Docker.'
          );
        }
      }
    } catch {
      /* ignore */
    }
  };
  check('caller_leg', sdp1);
  check('callee_leg', sdp2);
}

/** drachtio sometimes leaves the closing boundary inside part content */
function stripTrailingMultipartBoundary(s) {
  if (typeof s !== 'string') return s;
  return s.replace(/\r?\n--[\w-]+--\s*$/m, '').trimEnd();
}

function normalizeMime(t) {
  return String(t || '').split(';')[0].trim().toLowerCase();
}

const parseCallData = (prefix, obj) => {
  const ret = {};
  const group = obj[`${prefix}group`];
  if (group) {
    const key = Object.keys(group[0]).find((k) => /:?callData$/.test(k));
    //const o = _.find(group[0], (value, key) => /:?callData$/.test(key));
    if (key) {
      // xml2js wraps every element in an array
      const callData = Array.isArray(group[0][key]) ? group[0][key][0] : group[0][key];
      for (const k of Object.keys(callData || {})) {
        const name = k.replace(/^.*:/, '');
        if (['fromhdr', 'tohdr', 'callid'].includes(name)) ret[name] = callData[k][0];
      }
    }
  }
  debug('parseCallData', prefix, obj, ret);
  return ret;
};

/**
 * parse a SIPREC multiparty body
 * @param  {object} opts - options
 * @return {Promise}
 */
module.exports = function parseSiprecPayload(opts) {
  const req = opts.req;
  const logger = opts.logger;
  return new Promise((resolve, reject) => {
    let sdp, meta ;
    for (let i = 0; i < req.payload.length; i++) {
      const typ = normalizeMime(req.payload[i].type);
      const raw = req.payload[i].content;
      const content = stripTrailingMultipartBoundary(raw);
      switch (typ) {
        case 'application/sdp':
          sdp = content;
          break;

        case 'application/rs-metadata+xml':
        case 'application/rs-metadata':
        case 'application/xml':
          meta = opts.xml = content;
          break;

        default:
          break;
      }
    }

    // SIP Bridge sends a minimal <participant> root; this parser expects <recording> (RFC-style).
    // Treat as SDP-only so we still run rtpengine (same as Cisco NBR path).
    let hadParticipantOnlyMeta = false;
    if (meta && sdp && !/<recording[\s>]/.test(meta) && /<participant[\s>]/.test(meta)) {
      logger.info(
        'SIPREC metadata is not RFC recording schema (<recording>); using SDP-only parse (SDP split still applies; participant attributes used for recording notes)'
      );
      hadParticipantOnlyMeta = true;
      const pm = parseParticipantRootAttributes(meta);
      if (pm) {
        opts.participantMeta = pm;
      }
      meta = undefined;
    }

    if (!meta && sdp) {
      sdp = String(sdp).replace(/\s+$/, '');
      // two m= sections are split into one SDP per leg (the old rtpengine path); one mixed stream (BT IPTrade mixed
      // mode) or more than two are fine for the native logger, which reads each media line itself
      const arr = /^([^]+?)(m=[^]+?)(m=[^]+?)$/.exec(sdp);
      if (arr && (sdp.match(/^m=/gm) || []).length === 2) {
        opts.sdp1 = `${arr[1]}${arr[2]}`;
        opts.sdp2 = `${arr[1]}${arr[3]}\r\n`;
      }
      opts.sessionId = v4();
      if (hadParticipantOnlyMeta) {
        logger.info('SIPREC SDP split OK (participant-only metadata path)');
      } else {
        logger.info({ payload: req.payload }, 'SIPREC payload with no metadata (e.g. Cisco NBR)');
      }
      diagnoseSiprecRtpPorts(logger, opts.sdp1, opts.sdp2);
      resolve(opts);
      return;
    } else if (!sdp || !meta) {
      logger.info({ payload: req.payload }, 'invalid SIPREC payload');
      return reject(new Error('expected multipart SIPREC body'));
    }

    xmlParser(meta, (err, result) => {
      if (err) { return reject(err); }

      opts.recordingData = result ;
      opts.sessionId = v4() ;

      sdp = String(sdp).replace(/\s+$/, '');
      // see above: only a two-stream SDP is split per leg; metadata is read whatever the number of streams
      const arr = /^([^]+?)(m=[^]+?)(m=[^]+?)$/.exec(sdp);
      if (arr && (sdp.match(/^m=/gm) || []).length === 2) {
        opts.sdp1 = `${arr[1]}${arr[2]}` ;
        opts.sdp2 = `${arr[1]}${arr[3]}\r\n` ;
      }

      try {
        if (typeof result === 'object' && Object.keys(result).length === 1) {
          const key = Object.keys(result)[0] ;
          const arr = /^(.*:)recording/.exec(key) ;
          const prefix = !arr ? '' : (arr[1]) ;
          const obj = opts.recordingData[`${prefix}recording`];

          // 1. collect participant data
          const participants = {} ;
          obj[`${prefix}participant`].forEach((p) => {
            const partDetails = {} ;
            participants[p.$.participant_id] = partDetails;
            if ((`${prefix}nameID` in p) && Array.isArray(p[`${prefix}nameID`])) {
              partDetails.aor = p[`${prefix}nameID`][0].$.aor;
              if ('name' in p[`${prefix}nameID`][0] && Array.isArray(p[`${prefix}nameID`][0].name)) {
                const name = p[`${prefix}nameID`][0].name[0];
                if (typeof name === 'string') partDetails.name = name ;
                else if (typeof name === 'object') partDetails.name = name._ ;
              }
            }
          });

          // 2. find the associated streams for each participant
          if (`${prefix}participantstreamassoc` in obj) {
            obj[`${prefix}participantstreamassoc`].forEach((ps) => {
              const part = participants[ps.$.participant_id];
              if (part) {
                if (ps.hasOwnProperty(`${prefix}send`)) {
                  part.send = ps[`${prefix}send`][0];
                }
                if (ps.hasOwnProperty(`${prefix}recv`)) {
                  part.recv = ps[`${prefix}recv`][0];
                }
              }
            });
          }

          // 3. Map each stream (by its SDP a=label) to the participant who sends it.
          // This is the reliable part of RFC 7865 metadata and drives per-stream speaker attribution.
          // Labels say nothing about call direction (vendors number them differently: 1/2, 10/20, and
          // Sonus sends label 1 from the called party), so they are NOT used to pick caller/callee.
          opts.streams = [];
          (obj[`${prefix}stream`] || []).forEach((s) => {
            const streamId = s.$ && s.$.stream_id;
            const label = Array.isArray(s[`${prefix}label`]) ? String(s[`${prefix}label`][0]).trim() : undefined;
            const senderId = Object.keys(participants).find((k) => participants[k].send === streamId);
            const sender = senderId ? participants[senderId] : {};
            opts.streams.push({ label, streamId, participantId: senderId, aor: sender.aor, name: sender.name });
          });

          // 4. Caller/callee: original From/To from <callData> when present (below), otherwise
          // metadata participant order (first = caller), which is what every captured vendor sample uses.
          opts.caller = {} ;
          opts.callee = {} ;
          const ordered = Object.values(participants).filter((p) => p.aor);
          if (ordered[0]) {
            opts.caller.aor = ordered[0].aor;
            if (ordered[0].name) opts.caller.name = ordered[0].name;
          }
          if (ordered[1]) {
            opts.callee.aor = ordered[1].aor;
            if (ordered[1].name) opts.callee.name = ordered[1].name;
          }

          // now for Sonus (at least) we get the original from, to and call-id headers in a <callData/> element
          // if so, this should take preference
          const callData = parseCallData(prefix, obj);
          if (callData) {
            debug(`callData: ${JSON.stringify(callData)}`);
            opts.originalCallId = callData.callid;

            // caller
            let r1 = /^(.*)(<sip.*)$/.exec(callData.fromhdr);
            if (r1) {
              const arr = /<(.*)>/.exec(r1[2]);
              if (arr) {
                const uri = parseUri(arr[1]);
                const user = uri.user || 'anonymous';
                opts.caller.aor = `sip:${user}@${uri.host}`;
              }
              const dname = r1[1].trim();
              const arr2 = /"(.*)"/.exec(dname);
              if (arr2) opts.caller.name = arr2[1];
              else if (dname) opts.caller.name = dname;
            }
            // callee
            r1 = /^(.*)(<sip.*)$/.exec(callData.tohdr);
            if (r1) {
              const arr = /<(.*)>/.exec(r1[2]);
              if (arr) {
                const uri = parseUri(arr[1]);
                opts.callee.aor = `sip:${uri.user}@${uri.host}`;
              }
              const dname = r1[1].trim();
              const arr2 = /"(.*)"/.exec(dname);
              if (arr2) opts.callee.name = arr2[1];
              else if (dname) opts.callee.name = dname;
            }
            debug(`opts.caller from callData: ${JSON.stringify(opts.caller)}`);
            debug(`opts.callee from callData: ${JSON.stringify(opts.callee)}`);
          }

          if (opts.caller.aor && 0 !== opts.caller.aor.indexOf('sip:')) {
            opts.caller.aor = 'sip:' + opts.caller.aor;
          }
          if (opts.callee.aor && 0 !== opts.callee.aor.indexOf('sip:')) {
            opts.callee.aor = 'sip:' + opts.callee.aor;
          }
          for (const s of opts.streams) {
            if (s.aor && 0 !== s.aor.indexOf('sip:')) s.aor = 'sip:' + s.aor;
          }

          if (opts.caller.aor) {
            const uri = parseUri(opts.caller.aor);
            if (uri) opts.caller.number = uri.user;
            else {
              const arr = /sip:(.*)@/.exec(opts.caller.aor);
              if (arr) opts.caller.number = arr[1];
            }
          }
          if (opts.callee.aor) {
            const uri = parseUri(opts.callee.aor);
            if (uri) opts.callee.number = uri.user;
            else {
              const arr = /sip:(.*)@/.exec(opts.callee.aor);
              if (arr) opts.callee.number = arr[1];
            }
          }
          opts.recordingSessionId = opts.recordingData[`${prefix}recording`][`${prefix}session`][0].$.session_id;
        }
      }
      catch (err) {
        reject(err);
      }
      debug(opts, 'payload parser results');
      diagnoseSiprecRtpPorts(logger, opts.sdp1, opts.sdp2);
      resolve(opts) ;
    }) ;
  }) ;
};
