# Trunk Call Audio Injection - Alternative Approaches

## Current Implementation
**Approach**: Direct RTP Streaming
- After call is answered (200 OK), we send ACK
- Create RTPMediaHandler and stream WAV file/tone directly via RTP packets
- Pros: Simple, direct, works well
- Cons: Requires manual RTP packet generation, codec encoding, timing management

## Alternative Approaches

### 1. **Virtual Audio Device / Virtual Microphone** ⭐ RECOMMENDED
**Concept**: Create a virtual audio device that appears as a microphone to the system. The SIP stack captures from this virtual mic, and we "play" audio into it.

**Implementation**:
- Use Windows Virtual Audio Cable (VB-Audio Cable) or create custom virtual driver
- Use NAudio's `WasapiOut` to play audio to the virtual device
- Configure SIP stack to use virtual device as input source
- Audio flows: WAV File → Virtual Device → SIP Stack Capture → RTP Stream

**Pros**:
- Most "natural" approach - SIP stack thinks it's capturing from a real mic
- Works with any SIP stack that supports audio device selection
- Can use existing audio processing pipelines
- Supports real-time audio manipulation

**Cons**:
- Requires virtual audio driver installation (may need admin rights)
- Additional latency from device routing
- More complex setup

**Code Example**:
```csharp
// Play audio to virtual device
var virtualDevice = GetVirtualAudioDevice(); // e.g., "VB-Audio Virtual Cable"
var audioFile = new AudioFileReader("audio.wav");
var output = new WasapiOut(virtualDevice, AudioClientShareMode.Shared, true, 200);
output.Init(audioFile);
output.Play();

// SIP stack captures from virtual device automatically
```

---

### 2. **Pseudo SIP Client / Dual-Endpoint Approach** ⭐ PRACTICAL
**Concept**: Create a separate SIP client that acts as the "caller" and plays audio, while the trunk test makes the call from the "callee" side.

**Implementation**:
- Trunk test makes call (as callee/extension)
- Separate pseudo client registers as caller
- When call is answered, pseudo client plays audio
- Both endpoints are controlled by our application

**Pros**:
- Clean separation of concerns
- Can test both directions of audio
- More realistic call flow
- Easier to debug

**Cons**:
- Requires managing two SIP endpoints per call
- More complex call orchestration
- Higher resource usage

**Architecture**:
```
[Trunk Test] --INVITE--> [FreePBX] <--INVITE-- [Pseudo Client]
     |                         |                      |
     |<--200 OK---------------|                      |
     |--ACK------------------>|                      |
     |                         |                      |
     |                    [Call Established]          |
     |                         |                      |
     |<--RTP Audio-------------|--RTP Audio--------->|
     |                         |                      |
```

---

### 3. **RTP Stream Interception / Proxy** 
**Concept**: Intercept RTP packets, inject audio packets, and forward modified stream.

**Implementation**:
- Create RTP proxy that sits between trunk and destination
- Intercept RTP packets from trunk
- Inject audio packets into the stream
- Forward combined stream to destination

**Pros**:
- Transparent to SIP stack
- Can modify existing streams
- Supports recording both directions

**Cons**:
- Complex packet manipulation
- Timing synchronization critical
- May require SRTP decryption/re-encryption

---

### 4. **Media Server Bridge Approach**
**Concept**: Use a media server (Asterisk, FreeSWITCH) to bridge the call and inject audio.

**Implementation**:
- Trunk test makes call to media server
- Media server bridges to destination
- Media server plays audio file into the bridge
- Both parties hear the audio

**Pros**:
- Uses proven media server technology
- Supports advanced features (conferencing, mixing)
- Can handle multiple codecs automatically

**Cons**:
- Requires separate media server infrastructure
- Additional network hop
- More complex deployment

---

### 5. **Enhanced RTP Streaming with Continuous Playback** ⭐ QUICK WIN
**Concept**: Improve current approach by ensuring continuous RTP flow and better timing.

**Implementation**:
- After initial audio file plays, continue sending silence packets
- Implement proper RTP timing (20ms packets, correct timestamps)
- Add background task to keep RTP alive
- Support looping audio files

**Pros**:
- Builds on existing code
- Minimal changes required
- No external dependencies

**Cons**:
- Still requires manual RTP packet generation
- Codec encoding complexity

---

## Recommended Implementation Plan

### Phase 1: Quick Fix (Current Issue)
1. ✅ Fix closure bug (already done)
2. ✅ Keep RTP flowing continuously after audio starts
3. ✅ Fix BYE timing to wait for call duration

### Phase 2: Enhanced RTP Streaming
1. Implement continuous silence packet streaming
2. Add audio file looping support
3. Improve RTP timing and synchronization
4. Add better error handling

### Phase 3: Virtual Audio Device (If Needed)
1. Integrate VB-Audio Virtual Cable or similar
2. Add audio device selection in UI
3. Implement audio playback to virtual device
4. Configure SIP stack to use virtual device

### Phase 4: Pseudo Client Approach (Advanced)
1. Create separate SIP client for audio playback
2. Implement call orchestration between trunk and pseudo client
3. Add UI controls for pseudo client configuration

---

## Comparison Matrix

| Approach | Complexity | Latency | Realism | Resource Usage | Setup Difficulty |
|----------|-----------|---------|---------|----------------|------------------|
| Current (RTP Direct) | Medium | Low | Medium | Low | Easy |
| Virtual Audio Device | High | Medium | High | Medium | Medium |
| Pseudo Client | High | Low | High | High | Medium |
| RTP Proxy | Very High | Low | Medium | Medium | Hard |
| Media Server | Medium | Medium | High | High | Hard |
| Enhanced RTP | Low | Low | Medium | Low | Easy |

---

## Recommendation

**For immediate fix**: Enhance current RTP streaming approach (Phase 2)
- Fixes current issues
- Minimal code changes
- Maintains simplicity

**For long-term**: Consider Virtual Audio Device approach
- Most natural integration
- Better compatibility with SIP stacks
- Supports advanced audio features

**For advanced scenarios**: Pseudo Client approach
- Best for testing complex call flows
- Supports bidirectional audio testing
- Most realistic simulation
