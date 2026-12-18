#!/bin/sh
# Used by docker-compose for rtpengine: bind RTP on container eth0, advertise LAN_IP in SDP.
# Set LAN_IP in .env (e.g. LAN_IP=192.168.1.10) to match the host IP phones reach.
# rtpengine --interface name/local!advertised: first IP must exist in the container (bind);
# second is what appears in SDP. Wrong order → "Cannot assign requested address" on LAN_IP.
#
# Recording PCAPs:
#   --recording-format=eth  → libpcap DLT_EN10MB (fake Ethernet + IP + UDP + RTP). Easier for Wireshark
#                            than default "raw" (DLT_RAW / IPv4 only).
# Wireshark: Telephony → VoIP Calls lists SIP-based calls only. rtpengine PCAPs are media-only (no SIP),
# so use Telephony → RTP → RTP Streams (or Statistics → RTP) to see streams; VoIP Calls will stay empty.
LAN_IP="${LAN_IP:-192.168.1.10}"
BIND="$(ip -4 -o addr show eth0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 || true)"
if [ -z "$BIND" ]; then BIND="$(hostname -i | awk '{print $1}')"; fi
exec rtpengine --foreground --log-stderr -L 7 \
  --listen-ng=0.0.0.0:22222 \
  --port-min 40000 --port-max 40099 \
  --recording-dir=/recordings \
  --recording-method=pcap \
  --recording-format=eth \
  --interface="public/${BIND}!${LAN_IP}"
