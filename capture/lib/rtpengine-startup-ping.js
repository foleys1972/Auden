'use strict';

/**
 * Fire-and-forget UDP ng ping to rtpengine (ephemeral local port — does not use rtpengine.localPort).
 * Logs a clear message so operators know before the first SIPREC call if control plane is dead.
 */
const config = require('config');
const Client = require('rtpengine-client').Client;

module.exports = function rtpengineStartupPing(logger) {
  const rtp = config.get('rtpengine');
  const remotes = Array.isArray(rtp) ? rtp : [rtp];
  for (const entry of remotes) {
    const remote = entry.remote;
    if (!remote || typeof remote.port !== 'number' || !remote.host) {
      logger.warn({ remote }, 'rtpengine.remote missing host/port; skipping ping');
      continue;
    }
    const timeout = typeof entry.timeout === 'number' && entry.timeout > 0 ? Math.min(entry.timeout, 5000) : 5000;
    const rtpe = new Client({ port: 0, timeout });
    rtpe.once('error', (err) => {
      logger.error({ err, remote }, 'rtpengine ping: UDP bind/socket error');
    });

    rtpe.once('listening', () => {
      rtpe
        .ping(remote, {})
        .then((res) => {
          logger.info(
            { remote, result: res && res.result },
            'rtpengine ng control OK (ping) — recording can use this control endpoint'
          );
        })
        .catch((err) => {
          logger.error(
            {
              remote,
              err: err && err.message ? err.message : String(err),
            },
            'rtpengine ng control FAILED (ping). SIPREC will timeout until rtpengine listens on UDP remote.port. ' +
              'Start rtpengine, map Docker -p remote.port:remote.port/udp, allow Windows Firewall for UDP, ' +
              'and set config rtpengine.remote to the host that reaches the daemon.'
          );
        })
        .finally(() => {
          try {
            rtpe.close();
          } catch (_) {}
        });
    });
  }
};
