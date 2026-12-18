# Extension Load Test to PBX - Complete Walkthrough

## Overview
This document walks through the complete process of configuring, testing, and analyzing results for Extension Load Testing to a PBX (like Cisco CUCM). This test type uses a pool of SIP extensions that register to the PBX and make calls to test the system's capacity and performance.

---

## 1. CONFIGURATION

### Step 1: Select Test Type
1. Open the **Configuration** tab
2. In the **Test Type** dropdown (left sidebar), select **"📱 Extension Load Test to PBX"**
3. This enables the relevant configuration sections

### Step 2: Configure Basic Test Settings
In the **"Basic Information"** section:
- **Test Name**: Enter a descriptive name (e.g., "CUCM Extension Load Test - 300 extensions")
- **Description**: Optional description of the test

### Step 3: Configure Extension Pool
**Go to the Extensions tab** (separate tab in the main window):

1. **Create or Select Extension Pool**:
   - Click **"➕ New Pool"** to create a new pool, or
   - Select an existing pool from the dropdown

2. **Configure Pool Settings**:
   - **Pool Name**: Identifier (e.g., "CUCM-Pool-01")
   - **Base Extension**: Starting extension number (e.g., "1000")
   - **Extension Count**: Number of extensions in pool (e.g., 300)
   - **Domain**: SIP domain (e.g., "cucm.example.com")
   - **Username**: SIP authentication username (if required)
   - **Password**: SIP authentication password (if required)

3. **Extension Generation**:
   - Extensions are automatically generated from Base Extension
   - Example: Base "1000" with Count "300" creates extensions 1000-1299
   - Each extension URI: `sip:1000@cucm.example.com`, `sip:1001@cucm.example.com`, etc.

4. **Save Pool**: Click **"💾 Save Pool"** to save the configuration

### Step 4: Configure SIP Proxy (PBX Connection)
In the **"SIP Configuration"** section:
- **SIP Proxy Host**: IP address or hostname of the PBX (e.g., "cucm.example.com" or "192.168.1.10")
- **Port**: SIP port on PBX (typically 5060 for UDP/TCP, 5061 for TLS)
- **Transport**: Select protocol
  - **UDP**: Fastest, no connection overhead (default for most PBXs)
  - **TCP**: Reliable, connection-oriented
  - **TLS**: Encrypted, secure (recommended for production)
- **Use SRTP**: Enable if PBX requires secure RTP for media

### Step 5: Configure Platform
In the **"Platform"** section:
- **Target Platform**: Select your PBX platform
  - **Cisco CUCM**: For Cisco Unified Communications Manager
  - **BT IPC**: For BT IP Connect platform

### Step 6: Configure Load Parameters
In the **"Load Parameters"** section:
- **Concurrent Calls**: Maximum simultaneous calls (e.g., 100, 500, 1000)
  - This is the maximum number of calls active at any time
  - Should not exceed the number of extensions in your pool
- **Calls Per Second**: Call rate (e.g., 10, 50, 100 CPS)
  - How many new calls to initiate per second
  - Higher rates create more load on the PBX
- **Test Duration**: How long to run the test (e.g., "00:05:00" for 5 minutes, "01:00:00" for 1 hour)
- **Call Duration**: How long each call should last (e.g., "00:02:00" for 2 minutes)
  - Calls will automatically hang up after this duration

### Step 7: Configure Call Pattern
In the **"Call Pattern"** section:

#### Option A: Use Extension Pool (Automatic)
- If you've configured an extension pool, the app will automatically:
  - Use extensions from the pool as **From Numbers** (callers)
  - Use extensions from the pool as **To Numbers** (destinations)
  - Randomly select pairs for each call

#### Option B: Manual Configuration
- **From Numbers (Caller IDs)**: Enter one phone number or SIP URI per line
  - Example:
    ```
    +441234567890
    +441234567891
    sip:user1@domain.com
    ```
- **To Numbers (Destinations)**: Enter one phone number or SIP URI per line
  - Example:
    ```
    +449876543210
    +449876543211
    sip:user2@domain.com
    ```
- **Call Direction**: Select **Outbound** (extensions make calls) or **Inbound** (extensions receive calls)

### Step 8: Configure Audio (Optional)
In the **"Audio Playback & Recording"** section:

1. **Enable Audio Playback**: Check to play audio during calls

2. **Audio File**:
   - Click **"📁 Browse"** to select a WAV file
   - File will be played during calls
   - Supports standard WAV format

3. **Playback Settings**:
   - **Playback Loops**: Number of times to play the file (e.g., 1, 5, 10)
   - **Loop Until Disconnect**: Play continuously until call ends

4. **Or Generate Tone**:
   - Check **"Generate Tone"** to generate a sine wave instead
   - **Tone Frequency**: Frequency in Hz (e.g., 1000 Hz)

### Step 9: Configure Signalling Tests (Optional)
In the **"Signalling Tests"** section:
- **Enable Signalling Tests**: Check to test SIP message handling
- **Test INVITE**: Test INVITE message handling
- **Test BYE**: Test call termination (BYE message)
- **Test CANCEL**: Test call cancellation
- **Test ACK**: Test acknowledgment messages
- **Test REGISTER**: Test registration messages
- **Capture All Messages**: Capture all SIP messages for analysis
- **Capture Headers**: Include SIP headers in capture
- **Capture Body**: Include SIP message body in capture
- **Test Duration**: How long to run signalling tests
- **Messages Per Second**: Rate of signalling messages

---

## 2. TESTING PROCESS

### Step 1: Start the Test
1. Review all configuration settings
2. Ensure extension pool is configured and selected
3. Click **"▶ Start Test"** button in the Configuration tab
4. Monitor the **Test Status** field for progress updates

### Step 2: What Happens During the Test

#### Phase 1: Initialization
1. **Platform Adapter Initialization**
   - Creates platform-specific adapter (Cisco CUCM, BT IPC, etc.)
   - Initializes PJSIP library with SIP Proxy settings
   - Configures transport protocol (UDP/TCP/TLS)

2. **Extension Pool Loading**
   - Loads the selected extension pool from Extensions tab
   - Generates extension URIs (sip:1000@domain, sip:1001@domain, etc.)
   - Prepares extension list for registration

#### Phase 2: Extension Registration
1. **Batch Registration Process**
   - Extensions are registered in batches (default: 10 at a time)
   - Prevents overwhelming the PBX with simultaneous registrations
   - Small delay (100ms) between batches

2. **Registration Flow for Each Extension**:
   - Creates SIP account via PJSIP
   - Sends SIP REGISTER message to PBX (SIP Proxy Host:Port)
   - REGISTER includes:
     - From: `sip:extension@domain`
     - To: `sip:extension@domain`
     - Contact: Extension's contact URI
     - Authorization: Username/password (if configured)
   - PBX validates credentials and responds with **200 OK**
   - Extension is marked as registered

3. **Registration Progress**:
   - Status: "Registering extensions..." shown in UI
   - Progress tracked: "X of Y extensions registered"
   - Each successful registration fires `ExtensionRegistered` event
   - Failed registrations are logged but don't stop the test

4. **Registration Completion**:
   - All extensions registered (or as many as possible)
   - Status: "X extensions registered, starting call generation..."

#### Phase 3: Call Generation
For each call:

1. **Extension Selection**:
   - Randomly selects a registered extension as the caller (From)
   - Randomly selects a destination (To) from:
     - Extension pool (if using pool mode), or
     - Configured To Numbers list (if manually configured)

2. **Call Agent Creation**:
   - Creates a SIP call agent for the selected extension
   - Agent is assigned a unique ID (e.g., "ext_0", "ext_1")
   - Agent uses the extension's registered account

3. **SIP INVITE to PBX**:
   - App sends SIP INVITE message to PBX (SIP Proxy Host:Port)
   - INVITE includes:
     - From: Caller extension URI (e.g., `sip:1000@cucm.example.com`)
     - To: Destination URI (e.g., `sip:1001@cucm.example.com` or external number)
     - Contact: Extension's contact URI
     - Via: App's IP address
     - Route: PBX address (if configured)
     - SDP: Session Description Protocol for media negotiation

4. **PBX Processing**:
   - PBX receives INVITE
   - Validates extension is registered
   - Applies call routing rules
   - Forwards INVITE to destination:
     - If destination is another extension: Routes internally
     - If destination is external: Routes through trunk/SBC
     - If destination is PSTN: Routes through gateway

5. **Call Establishment**:
   - PBX responds with **100 Trying** (provisional response)
   - Destination responds with **180 Ringing** (if applicable)
   - Destination responds with **200 OK** (call answered)
   - App sends **ACK** to confirm
   - Call is now established

6. **Media Setup**:
   - RTP/SRTP negotiation via SDP
   - Audio streams established:
     - Extension → PBX → Destination (send audio)
     - Destination → PBX → Extension (receive audio)
   - If audio playback enabled:
     - App streams WAV file or generates tone
     - Audio sent to destination via RTP

7. **Call Active**:
   - Call remains active for configured **Call Duration**
   - Audio streams continue
   - Statistics collected:
     - Call duration
     - Packet loss
     - Jitter
     - Round-trip time
     - Call quality metrics

8. **Call Termination**:
   - After **Call Duration** expires, app sends **BYE**
   - PBX forwards BYE to destination
   - Destination responds with **200 OK**
   - Call ends, resources released
   - Extension is available for next call

#### Phase 4: Concurrent Call Management
- App maintains up to **Concurrent Calls** simultaneously
- New calls generated at **Calls Per Second** rate
- Semaphore controls concurrency to prevent exceeding limit
- When a call completes, a new call can start (if under limit)
- Completed calls are removed from active pool
- Extensions can make multiple calls sequentially (not simultaneously)

#### Phase 5: Test Monitoring
- **Status Updates**: Real-time status shown in UI
  - "Initializing platform adapter..."
  - "Registering extensions... (X of Y)"
  - "X extensions registered, starting call generation..."
  - "Generating calls... (X active, Y completed)"
  - "Test running... (X calls active, Y calls completed)"
- **Event Tracking**:
  - `ExtensionRegistered` event fired for each successful registration
  - `CallStarted` event fired for each new call
  - `CallCompleted` event fired when call ends
  - `StatusChanged` event for status updates
- **Extensions Tab** (during test):
  - Shows registration status of extensions
  - Shows active call count per extension
  - Updates in real-time

#### Phase 6: Test Completion
Test completes when:
- **Test Duration** expires, or
- User clicks **"Stop Test"** button

On completion:
1. **Active Calls**: All active calls are terminated (BYE sent)
2. **Extension Cleanup**: All extensions are unregistered
3. **Resource Cleanup**: All call agents and resources released
4. **Final Statistics**: Calculated and stored

---

## 3. OUTCOME & RESULTS

### Real-Time Monitoring
During the test, monitor:

1. **Test Status** (in Configuration tab)
   - Current phase (initialization, registration, running, stopping)
   - Number of extensions registered
   - Number of active calls
   - Number of completed calls
   - Any error messages

2. **Extensions Tab**
   - Registration status of each extension
   - Active call count per extension
   - Extension URI and status
   - Real-time updates

### Test Completion
When test completes (reaches duration or stopped manually):

1. **Final Statistics Calculated**:
   - Total extensions in pool
   - Total extensions registered
   - Total extensions failed to register
   - Registration success rate
   - Total calls attempted
   - Total calls connected
   - Total calls failed
   - Average call duration
   - Call success rate
   - Average response time

2. **Results Displayed in Reporting Tab**

### Reporting Tab Results

#### Summary Statistics
- **Test Name**: Name you configured
- **Test Duration**: Actual test runtime
- **Start Time**: When test started
- **End Time**: When test completed

#### Extension Statistics
- **Total Extensions**: Number of extensions in pool
- **Registered Extensions**: Successfully registered extensions
- **Failed Registrations**: Extensions that failed to register
- **Registration Success Rate**: (Registered / Total) × 100%

#### Call Statistics
- **Total Calls Attempted**: All calls initiated
- **Total Calls Connected**: Successfully established calls
- **Total Calls Failed**: Failed calls (timeout, rejection, error)
- **Success Rate**: (Connected / Attempted) × 100%

#### Performance Metrics
- **Average Response Time**: Average time from INVITE to 200 OK
- **Average Call Duration**: Average length of connected calls
- **Calls Per Second**: Actual call rate achieved
- **Peak Concurrent Calls**: Maximum simultaneous calls
- **Average Registration Time**: Average time to register an extension

#### Error Analysis
- **Registration Failures Breakdown**:
  - Authentication failures (401/407)
  - Timeout errors (no response from PBX)
  - Network errors (connection refused, unreachable)
  - Other registration errors
- **Failed Calls Breakdown**:
  - Timeout errors (no response from PBX)
  - Authentication failures (401/407)
  - Rejected calls (403, 404, 486, etc.)
  - Network errors (connection refused, unreachable)
  - Other errors

#### Call Quality Metrics (if audio enabled)
- **Packet Loss**: Percentage of RTP packets lost
- **Jitter**: Variation in packet arrival times
- **MOS Score**: Mean Opinion Score (if calculated)
- **Round-Trip Time**: Average RTT for RTP packets

### Exporting Results
1. Click **"Generate Report"** button in Reporting tab
2. Report includes:
   - All statistics above
   - Extension-by-extension registration status (optional)
   - Call-by-call details (optional)
   - Error logs
   - Configuration used
3. Report saved as CSV or JSON (format depends on implementation)

---

## 4. TYPICAL TEST SCENARIOS

### Scenario 1: Basic PBX Capacity Test
**Goal**: Determine maximum concurrent calls PBX can handle

**Configuration**:
- Extension Pool: 500 extensions (1000-1499)
- Concurrent Calls: Start with 100, increase incrementally
- Calls Per Second: 10
- Test Duration: 10 minutes
- Call Duration: 2 minutes
- Transport: UDP

**Expected Outcome**:
- Identify point where PBX starts rejecting calls
- Measure response time degradation under load
- Find maximum sustainable call rate
- Test extension registration capacity

### Scenario 2: Extension Registration Stress Test
**Goal**: Test PBX's ability to handle large-scale extension registration

**Configuration**:
- Extension Pool: 1000+ extensions
- Concurrent Calls: 0 (registration only)
- Test Duration: 5 minutes (registration phase)
- Transport: UDP

**Expected Outcome**:
- Measure registration success rate
- Identify registration bottlenecks
- Test PBX's registration capacity
- Measure registration time per extension

### Scenario 3: Call Quality Test
**Goal**: Verify call quality under load

**Configuration**:
- Extension Pool: 300 extensions
- Concurrent Calls: 200
- Calls Per Second: 20
- Test Duration: 30 minutes
- Call Duration: 5 minutes
- Enable Audio Playback: Yes
- Audio File: High-quality WAV file

**Expected Outcome**:
- Measure packet loss under load
- Measure jitter and latency
- Identify call quality degradation points
- Test audio quality at various load levels

### Scenario 4: Mixed Call Pattern Test
**Goal**: Test PBX with realistic call patterns

**Configuration**:
- Extension Pool: 500 extensions
- Concurrent Calls: 300
- Calls Per Second: 15
- Test Duration: 1 hour
- Call Duration: Variable (1-5 minutes)
- Use Extension Pool for both From and To

**Expected Outcome**:
- Test internal extension-to-extension calls
- Measure PBX call routing performance
- Test call handling under sustained load
- Identify performance bottlenecks

### Scenario 5: Platform-Specific Test
**Goal**: Test platform-specific features (Cisco CUCM, BT IPC, etc.)

**Configuration**:
- Platform: Cisco CUCM (or BT IPC)
- Extension Pool: 300 extensions
- Concurrent Calls: 150
- Calls Per Second: 10
- Test Duration: 20 minutes
- Enable Signalling Tests: Yes

**Expected Outcome**:
- Test platform-specific SIP message handling
- Verify platform compatibility
- Test platform call routing
- Measure platform performance

---

## 5. TROUBLESHOOTING

### Common Issues

#### Issue: "Extensions not registering"
**Possible Causes**:
- PBX not reachable (check SIP Proxy Host/Port)
- Firewall blocking SIP traffic
- Wrong transport protocol (UDP vs TCP vs TLS)
- Authentication failure (wrong username/password)
- Domain mismatch

**Solutions**:
- Ping PBX to verify connectivity
- Check firewall rules (allow SIP ports)
- Verify transport matches PBX configuration
- Check extension credentials
- Verify domain matches PBX configuration
- Check PBX logs for registration attempts

#### Issue: "Low registration success rate"
**Possible Causes**:
- PBX overloaded with registrations
- Network latency
- PBX registration limits
- Authentication issues

**Solutions**:
- Reduce batch size for registration
- Increase delay between batches
- Check PBX registration limits
- Verify all credentials are correct
- Check network latency to PBX

#### Issue: "Calls not connecting"
**Possible Causes**:
- Extensions not registered
- PBX overloaded
- Wrong destination numbers
- Call routing issues

**Solutions**:
- Verify extensions are registered (check Extensions tab)
- Reduce concurrent calls
- Verify destination numbers are valid
- Check PBX call routing configuration
- Check PBX logs for call attempts

#### Issue: "High call failure rate"
**Possible Causes**:
- PBX overloaded
- Network issues
- Destination numbers invalid
- Call routing failures

**Solutions**:
- Reduce concurrent calls
- Check network connectivity
- Verify destination numbers
- Check PBX call routing logs
- Test with lower call rate first

#### Issue: "High packet loss"
**Possible Causes**:
- Network congestion
- PBX overloaded
- Firewall/NAT issues
- Insufficient bandwidth

**Solutions**:
- Check network bandwidth
- Reduce concurrent calls
- Verify NAT traversal (if applicable)
- Check PBX RTP handling
- Test with lower call rate

---

## 6. BEST PRACTICES

1. **Start Small**: Begin with small extension pools (50-100) and gradually increase
2. **Monitor PBX**: Watch PBX CPU, memory, and call statistics during test
3. **Use Realistic Patterns**: Configure call patterns that match production
4. **Test Different Scenarios**: Test various call durations, rates, and patterns
5. **Document Results**: Save test configurations and results for comparison
6. **Test During Off-Hours**: Avoid impacting production traffic
7. **Verify PBX Logs**: Check PBX logs for errors or warnings
8. **Use TLS in Production**: Always use encrypted transport for production tests
9. **Monitor Extension Registration**: Ensure high registration success rate before starting calls
10. **Gradual Load Increase**: Increase concurrent calls gradually to find breaking points

---

## 7. CONFIGURATION CHECKLIST

Before starting a test, verify:

- [ ] Test Type set to "Extension Load Test to PBX"
- [ ] Extension pool created and configured in Extensions tab
- [ ] Extension pool selected in Extensions tab
- [ ] SIP Proxy Host and Port configured correctly
- [ ] Transport protocol matches PBX (UDP/TCP/TLS)
- [ ] Platform selected (Cisco CUCM, BT IPC, etc.)
- [ ] Load parameters set appropriately
- [ ] Call Pattern configured (use pool or manual)
- [ ] Audio file selected (if using audio playback)
- [ ] Test duration and call duration set
- [ ] Network connectivity to PBX verified
- [ ] Extension credentials verified
- [ ] Domain matches PBX configuration

---

## Summary

The Extension Load Test to PBX process involves:
1. **Configuration**: Setting up extension pool, SIP proxy, load parameters, and call patterns
2. **Testing**: Extensions register to PBX, then make calls through PBX, monitoring progress and collecting statistics
3. **Outcome**: Results show registration success, call success rates, performance metrics, and error analysis

This allows you to:
- Test PBX capacity and performance
- Verify extension registration handling
- Test call routing and handling
- Identify bottlenecks and failure points
- Measure call quality under load
- Validate platform-specific features

