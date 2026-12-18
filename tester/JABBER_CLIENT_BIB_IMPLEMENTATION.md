# Jabber Client with Built-in Bridge (BiB) - Implementation Plan

## Important: Jabber Client BiB Architecture

**Key Understanding:**
- **Jabber CLIENT bridges to recording server** (not CUCM)
- Jabber client makes call to destination
- Jabber client ALSO sends audio stream to recording server
- Client handles dual audio streams (call + recording)
- Recording endpoint provided by RIS server via JTAPI

## Current State

**Extension Load Test:**
- Extensions are basic SIP clients
- No Jabber-specific headers
- No BiB recording support
- Regular SIP calls only (single audio stream)

**Voice Recording Test:**
- Has BiB support via JTAPI
- Simulates CUCM cluster
- Uses Direct Recording Mode (bypasses SIP calls)

## What's Needed for Jabber Client Behavior

### 1. Jabber-Specific SIP Headers

Cisco Jabber clients send specific headers that identify them:

**User-Agent Header:**
```
User-Agent: Cisco-CUCM-Jabber/12.9.0
```

**Contact Header:**
```
Contact: <sip:1000@192.168.1.100:5060;transport=udp>;+sip.instance="<urn:uuid:...>";+u2m-on;+g.3gpp.icsi-ref="urn%3Aurn-7%3A3gpp-service.ims.icsi.mmtel"
```

**Additional Headers:**
- `X-Cisco-DeviceType: Jabber`
- `X-Cisco-ClientType: Jabber`
- `Allow-Events: presence, kpml, dialog`
- `Supported: replaces, timer, path`

### 2. Jabber Client BiB Recording Flow

**Correct Flow:**
1. Jabber client (extension) makes call to destination via CUCM
2. Call is established (normal SIP call)
3. **Jabber client gets recording endpoint from RIS via JTAPI** (or configured)
4. **Jabber client bridges audio**:
   - Stream 1: To call destination (via CUCM)
   - Stream 2: To recording server (direct from client)
5. Client sends same audio to both destinations simultaneously
6. Recording server receives audio stream from Jabber client

**Key Difference:**
- **CUCM does NOT bridge** - it just routes the call
- **Jabber client does the bridging** - sends audio to both destinations
- This is client-side bridging, not server-side

### 3. Implementation Approach

**Option A: Add Jabber Mode to Extension Load Test**
- Add checkbox: "Enable Jabber Client Mode"
- When enabled:
  - Add Jabber-specific SIP headers
  - Enable BiB recording (client-side bridging)
  - Extensions behave like Jabber clients
  - Client bridges audio to recording server

**Option B: Separate Jabber Load Test Type**
- New test type: "Jabber Client Load Test"
- Automatically includes Jabber headers and BiB support
- Dedicated configuration section

## Recommended Implementation

I recommend **Option A** - adding Jabber mode as an option to Extension Load Test:

1. **UI Changes:**
   - Add "Enable Jabber Client Mode" checkbox in Extension Load Test configuration
   - Add "Enable BiB Recording" checkbox (client-side bridging)
   - Add JTAPI configuration section (to get recording endpoint from RIS)
   - Add Recording Server configuration (if endpoint not from RIS)

2. **Code Changes:**
   - Modify `SIPCallAgent` to add Jabber headers when Jabber mode enabled
   - Create `JabberCallAgent` that handles dual audio streams:
     - Primary stream: To call destination (via SIP call)
     - Secondary stream: To recording server (direct TCP/RTP)
   - Add JTAPI integration to get recording endpoint from RIS
   - Implement client-side audio bridging (send same audio to both)

3. **BiB Flow (Corrected):**
   - Extension (Jabber client) makes call to destination (via CUCM)
   - Call established normally
   - **JTAPI/RIS provides recording endpoint** (IP:port from pool)
   - **Jabber client opens second connection** to recording server
   - **Client streams audio to both**:
     - Call destination (via RTP through CUCM)
     - Recording server (via direct RTP/TCP)
   - Both streams receive same audio simultaneously

4. **Audio Bridging Implementation:**
   - Read audio file once
   - Send to call destination (via existing SIP call RTP)
   - Send to recording server (via new direct connection)
   - Both streams run concurrently
   - Client manages both connections

## Technical Details

### Recording Endpoint Source
- **Option 1**: Get from RIS server via JTAPI (dynamic, from pool)
- **Option 2**: Pre-configured recording server endpoint
- **Option 3**: Both (try JTAPI first, fallback to configured)

### Audio Streaming
- Primary stream: Via SIP call (RTP through CUCM)
- Secondary stream: Direct to recording server (RTP/TCP)
- Same audio source (WAV file) sent to both
- Client handles timing/synchronization

### Connection Management
- SIP call connection (to destination)
- Recording server connection (direct)
- Both must be maintained during call
- Cleanup both on call termination

## Benefits

- Test Jabber client behavior under load
- Test client-side BiB recording
- More realistic load testing (Jabber is common in enterprise)
- Test recording server capacity (receiving from multiple clients)
- Test dual-stream handling in Jabber clients

## Questions

1. Do you want Jabber mode as an option in Extension Load Test, or a separate test type?
2. Should recording endpoint come from RIS/JTAPI (dynamic) or be pre-configured?
3. Do you need XMPP/presence support, or just voice calls with BiB?
4. Should audio bridging be automatic when Jabber mode + BiB enabled, or optional?

