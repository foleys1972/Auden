const parseSiprecPayload = require('./payload-parser');
const constructSiprecPayload = require('./payload-combiner');
const rewriteSdpIPv4Addresses = constructSiprecPayload.rewriteSdpIPv4Addresses;
const {getAvailableRtpengine} = require('./utils');
const { ingestRtpengineRecording } = require('./recording-ingest');
const { extractPcapPathsFromResponse } = require('./rtpengine-response-paths');
const { v4 } = require('uuid');
const debug = require('debug')('drachtio:siprec-recording-server');

function sdpMediaSummary(sdp) {
  if (!sdp || typeof sdp !== 'string') return { sdpLen: 0, mAudioLines: 0 };
  const m = sdp.match(/^m=audio /gm);
  return { sdpLen: sdp.length, mAudioLines: m ? m.length : 0 };
}

module.exports = (req, res) => {
  const callid = req.get('Call-ID');
  const from = req.getParsedHeader('From');
  const totag = v4();
  const logger = req.srf.locals.logger.child({callid});
  const opts = {
    req,
    res,
    logger,
    callStartedAt: Date.now(),
    /** Paths from rtpengine offer/answer `recordings` list — delete does not include them (rtpengine quirk). */
    rtpengineRecordingPaths: [],
    callDetails: {
      'call-id': callid,
      'from-tag': from.params.tag
    }
  };

  logger.info(`received SIPREC invite: ${req.uri}`);
  const rtpEngine = getAvailableRtpengine();

  parseSiprecPayload(opts)
    .then(allocateEndpoint.bind(null, 'caller', rtpEngine, totag))
    .then(allocateEndpoint.bind(null, 'callee', rtpEngine, totag))
    .then(respondToInvite)
    .then((dlg) => {
      logger.info(`call connected successfully, using rtpengine at ${JSON.stringify(rtpEngine.remote)}`);
      dlg.on('modify', _onReinvite.bind(null, rtpEngine, logger, totag, opts));
      return dlg.on('destroy', onCallEnd.bind(null, rtpEngine, opts));
    })
    .catch((err) => {
      const msg = err && err.message ? err.message : String(err);
      logger.error(
        `Error connecting call: ${msg}` +
          (msg.includes('rtpengine timeout')
            ? ' — ensure rtpengine is running and UDP to remote.host:remote.port (e.g. 127.0.0.1:22222) is allowed; Docker must publish that UDP port.'
            : '')
      );
    });
};

function _onReinvite(rtpEngine, logger, totag, inviteOpts, req, res) {
  const callid = req.get('Call-ID');
  const from = req.getParsedHeader('From');
  const opts = {
    req,
    res,
    logger,
    rtpengineRecordingPaths: inviteOpts.rtpengineRecordingPaths,
    callDetails: {
      'call-id': callid,
      'from-tag': from.params.tag,
    }
  };

  parseSiprecPayload(opts)
    .then(allocateEndpoint.bind(null, 'caller', rtpEngine, totag))
    .then(allocateEndpoint.bind(null, 'callee', rtpEngine, totag))
    .then((opts) => {
      const body = constructSiprecPayload(opts.rtpengineCallerSdp, opts.rtpengineCalleeSdp, opts.sdp1, opts.sdp2);
      return opts.res.send(200, {body});
    })
    .catch((err) => {
      const msg = err && err.message ? err.message : String(err);
      logger.error(
        `Error connecting call: ${msg}` +
          (msg.includes('rtpengine timeout')
            ? ' — ensure rtpengine is running and UDP to remote.host:remote.port (e.g. 127.0.0.1:22222) is allowed; Docker must publish that UDP port.'
            : '')
      );
    });

  logger.info(`received SIPREC Re-invite: ${req.uri}`);
}

function allocateEndpoint(which, rtpEngine, totag, opts) {
  // If audio is inactive, rtpengine will stop recording and there is no blank audio in record file.
  const sdp = (which === 'caller' ? opts.sdp1 : opts.sdp2).replace(/a=inactive\r\n/g, 'a=sendonly\r\n');
  const args = Object.assign({}, opts.callDetails, {
    sdp,
    'replace': ['origin', 'session-connection'],
    'transport protocol': 'RTP/AVP',
    'record call': 'yes',
    'DTLS': 'off',
    'ICE': 'remove',
    'SDES': 'off',
    // trust address: learn RTP from actual source (helps NAT / asymmetric paths; same-host Docker hairpin).
    'flags': ['media handover', 'port latching', 'trust address'],
    'rtcp-mux': ['accept']
  });
  // Omit `direction: ['public','public']` — Docker rtpengine has no logical interface named "public"
  // (logs: Interface 'public' not found, using default) which breaks RTP/recording. Let rtpengine choose.
  if (which === 'callee') Object.assign(args, {'to-tag': totag});

  debug(`callDetails: ${JSON.stringify(opts.callDetails)}`);
  debug(`rtpengine args for ${which}: ${JSON.stringify(args)}, sending to ${JSON.stringify(rtpEngine.remote)}`);
  return rtpEngine[which === 'caller' ? 'offer' : 'answer'](rtpEngine.remote, args)
    .then((response) => {
      if (!response || response.result !== 'ok') {
        const reason =
          response && (response['error-reason'] || response.error_reason)
            ? response['error-reason'] || response.error_reason
            : response
              ? JSON.stringify(response)
              : 'empty response';
        opts.logger.error({ which, response }, 'rtpengine offer/answer returned non-ok');
        throw new Error(`rtpengine ${which} failed: ${reason}`);
      }
      let sdp = response.sdp || '';
      const advertise = String(process.env.SIPREC_SDP_ADVERTISE_IP || '').trim();
      if (advertise) {
        sdp = rewriteSdpIPv4Addresses(sdp, advertise);
      }
      const sum = sdpMediaSummary(sdp);
      opts.logger.info(
        {
          which,
          ...sum,
          note: 'RTP media flows through rtpengine (not Node). Use LOG_LEVEL=debug + docker rtpengine --log-level 7 for packet-level traces.'
        },
        'rtpengine offer/answer ok'
      );
      const mediaLog =
        process.env.SIPREC_LOG_MEDIA === '1' ||
        String(process.env.SIPREC_LOG_MEDIA || '').toLowerCase() === 'true';
      if (mediaLog) {
        const preview = sdp.length > 8000 ? sdp.slice(0, 8000) + '\n…(truncated)' : sdp;
        opts.logger.info({ which }, `rtpengine SDP (${which}):\n${preview}`);
      }
      opts[which === 'caller' ? 'rtpengineCallerSdp' : 'rtpengineCalleeSdp'] = sdp;
      const recPaths = extractPcapPathsFromResponse(response);
      for (const p of recPaths) {
        if (!opts.rtpengineRecordingPaths.includes(p)) opts.rtpengineRecordingPaths.push(p);
      }
      if (recPaths.length) {
        opts.logger.info({ which, paths: recPaths }, 'rtpengine returned recording path(s) in offer/answer');
      } else {
        const keys = response && typeof response === 'object' ? Object.keys(response) : [];
        opts.logger.warn(
          { which, responseKeys: keys },
          'rtpengine offer/answer ok but no recordings[] paths in NG response — ingest will rely on delete + dir scan; if RTP reached rtpengine, check bencode/recordings keys'
        );
      }
      return opts;
    });
}

function respondToInvite(opts) {
  const srf = opts.req.srf;
  const payload = constructSiprecPayload(opts.rtpengineCallerSdp, opts.rtpengineCalleeSdp, opts.sdp1, opts.sdp2);
  return srf.createUAS(opts.req, opts.res, {localSdp: payload});
}

function onCallEnd(rtpEngine, opts) {
  opts.logger.info('call ended');
  return rtpEngine
    .delete(rtpEngine.remote, opts.callDetails)
    .then((response) => {
      debug(`response to rtpengine delete: ${JSON.stringify(response)}`);
      return ingestRtpengineRecording({
        opts,
        rtpengineDeleteResponse: response,
        logger: opts.logger
      });
    })
    .catch((err) => {
      opts.logger.error(err, 'rtpengine delete or recording ingest failed');
    });
}
