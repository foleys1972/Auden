const dgram = require('dgram');
const config = require('config');
let socket;

module.exports = (logger) => {

  // Must NOT reuse rtpengine.localPort: that UDP port is for rtpengine ng (bencode) control
  // traffic from rtpengine-client. Sharing the port causes malformed packets and crashes.
  let dtmf_log_port = 22224;
  if (config.has('rtpengine.dtmfLogPort')) {
    dtmf_log_port = config.get('rtpengine.dtmfLogPort');
  } else if (config.has('rtpengine.localPort')) {
    dtmf_log_port = config.get('rtpengine.localPort') + 1;
  }

  if (!socket) {
    logger.info(`creating DTMF log socket on UDP ${dtmf_log_port} (rtpengine ng control uses rtpengine.localPort separately)`);
    socket = dgram.createSocket('udp4');
    socket
      .on('listening', () => {
        const address = socket.address();
        logger.info(`dtmf-event-handler listening on ${address.address}:${address.port} for DTMF`);
      })
      .on('error', (err) => {
        logger.info({err}, 'dtmf-event-handler error');
        socket.close();
      })
      .on('message', (msg, rinfo) => {
        try {
          const payload = JSON.parse(msg);
          logger.info({payload}, '_onDTMF');
        } catch (err) {
          logger.info({err}, 'dtmf-event-handler: error parsing DTMF event');
        }
      });
    socket.bind(dtmf_log_port);
  }
};
