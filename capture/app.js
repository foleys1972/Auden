const assert = require('assert');
const config = require('config');
if (config.has('rtpengine')) {
  require('./lib/rtpengine-patch');
}
const pino = require('pino');
const Srf = require('drachtio-srf');
const { setDrachtioAppState } = require('./lib/drachtio-connection-state');
const srf = new Srf() ;
const logLevel = String(process.env.LOG_LEVEL || process.env.SIPREC_LOG_LEVEL || 'info').toLowerCase();
const logger = (srf.locals.logger = pino({ level: logLevel }));
let callHandler;
let lastDrachtioErrLog = 0;
const DRACHTIO_ERR_LOG_MS = Number(process.env.SIPREC_DRACHTIO_ERR_LOG_MS || 12000);

if (config.has('drachtio.host')) {
  setDrachtioAppState({ status: 'degraded', detail: 'connecting to drachtio control port…' });
  logger.info(config.get('drachtio'), 'attempting inbound connection');
  srf.connect(config.get('drachtio'));
  srf
    .on('connect', (err, hp) => {
      if (err) {
        logger.error(
          err,
          'drachtio: authentication failed — drachtio.secret must match the server (default cymru; Docker: DRACHTIO_SECRET / --secret)'
        );
        setDrachtioAppState({ status: 'down', detail: String(err.message || err) });
        return;
      }
      logger.info(`drachtio: app authenticated, server ${hp}`);
      setDrachtioAppState({ status: 'up', detail: `authenticated — ${hp}` });
    })
    .on('error', (err) => {
      setDrachtioAppState({ status: 'down', detail: String(err.message || err) });
      const now = Date.now();
      if (now - lastDrachtioErrLog >= DRACHTIO_ERR_LOG_MS) {
        lastDrachtioErrLog = now;
        logger.error(
          err,
          'drachtio connection error (further errors throttled; ensure Docker drachtio is up: docker compose up -d postgres drachtio rtpengine)'
        );
      } else {
        logger.debug({ err: String(err && err.message ? err.message : err) }, 'drachtio reconnect');
      }
    })
    .on('reconnecting', (o) => {
      setDrachtioAppState({
        status: 'degraded',
        detail: `reconnecting to drachtio (attempt ${o.attempt}, delay ${o.delay} ms)`
      });
    });
}
else {
  setDrachtioAppState({ status: 'degraded', detail: 'listen mode — drachtio must connect outbound to this app' });
  logger.info(config.get('drachtio'), 'listening for outbound connections');
  srf.listen(config.get('drachtio'));
  srf.on('listening', () => {
    setDrachtioAppState({ status: 'up', detail: 'listen mode — control listener open' });
  });
}

if (config.has('rtpengine')) {
  logger.info(config.get('rtpengine'), 'using rtpengine as the recorder');
  callHandler = require('./lib/rtpengine-call-handler');
  // start DTMF listener
  require('./lib/dtmf-event-handler')(logger);
  setImmediate(() => require('./lib/rtpengine-startup-ping')(logger));

  // we only want to deal with siprec invites (having multipart content) in this application
  srf.use('invite', (req, res, next) => {
    const ctype = req.get('Content-Type') || '';
    if (!ctype.includes('multipart/mixed')) {
      logger.info(`rejecting non-SIPREC INVITE with call-id ${req.get('Call-ID')}`);
      return res.send(488);
    }
    next();
  });

}
else if (config.has('freeswitch')) {
  logger.info(config.get('freeswitch'), 'using freeswitch as the recorder');
  callHandler = require('./lib/freeswitch-call-handler')(logger);
}
else {
  assert('recorder type not specified in configuration: must be either rtpengine or freeswitch');
}

srf.invite(callHandler);

// Health probes and some SBCs send OPTIONS; respond 200 so connectivity checks pass once the app is registered.
srf.options((req, res) => {
  res.send(200);
});

(async function bootstrap() {
  try {
    await require('./lib/db').open(logger);
    require('./lib/pcap-folder-watcher').startPcapFolderWatcher(logger);
  } catch (e) {
    logger.error(e, 'PostgreSQL open or PCAP folder watcher failed (recordings will not persist until DB is up)');
  }
  try {
    await require('./lib/admin-server')(logger);
  } catch (err) {
    logger.error(err, 'admin-server failed to start');
    process.exit(1);
  }
})();

module.exports = srf;
