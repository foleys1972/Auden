'use strict';

/**
 * Must load before any rtpengine Client is constructed.
 * Patches ng UDP handler so stray datagrams (RTP/STUN/etc.) do not console.log + emit('error').
 */
const { Client } = require('rtpengine-client');
const BaseClient = require('rtpengine-client/lib/BaseClient');

function handleIncomingMessagesQuiet() {
  while (this.incomingMsgs.length) {
    const msg = this.incomingMsgs.shift();
    try {
      const obj = BaseClient.decodeMessage(msg);
      this._onParsedMessage(obj);
    } catch (err) {
      // not ng/bencode — ignore
    }
  }
}

BaseClient.prototype._handleIncomingMessages = handleIncomingMessagesQuiet;

const inherited = Object.getPrototypeOf(Client.prototype);
if (inherited && inherited._handleIncomingMessages !== handleIncomingMessagesQuiet) {
  inherited._handleIncomingMessages = handleIncomingMessagesQuiet;
}
