# SIP Trunk to SBC - Complete Walkthrough

## Overview
This document walks through the complete process of configuring, testing, and analyzing results for SIP Trunk load testing through a Session Border Controller (SBC).

---

## 1. CONFIGURATION

### Step 1: Select Test Type
1. Open the **Configuration** tab
2. In the **Test Type** dropdown, select **"SIP PSTN Trunk to SBC"**
3. This enables the **"SIP Trunking Configuration"** section

### Step 2: Configure Basic Test Settings
In the **"Test Configuration"** section:
- **Test Name**: Enter a descriptive name (e.g., "SBC Load Test - 1000 calls")
- **Description**: Optional description of the test
- **Target Platform**: Select your platform (Cisco CUCM, BT IPC, etc.)

### Step 3: Configure SIP Trunk Settings
Expand the **"SIP Trunking Configuration"** section:

#### Enable Trunking
- ✅ Check **"Enable SIP Trunking"** checkbox

#### Trunk Connection Details
- **Trunk Name**: Identifier for the trunk (e.g., "Trunk-01", "SBC-Trunk-Primary")
- **Trunk Host**: IP address or hostname of the SBC (e.g., "sbc.example.com" or "192.168.1.100")
- **Port**: SIP port on the SBC (typically 5060 for UDP/TCP, 5061 for TLS)
- **Transport**: Select protocol
  - **UDP**: Fastest, no connection overhead (default for most SBCs)
  - **TCP**: Reliable, connection-oriented
  - **TLS**: Encrypted, secure (recommended for production)

#### Authentication (if required by SBC)
- **Username**: SIP trunk authentication username
- **Password**: SIP trunk authentication password
- **Realm**: Authentication realm (optional, typically same as host)

### Step 4: Configure Load Parameters
In the **"Load Parameters"** section:
- **Concurrent Calls**: Maximum simultaneous calls (e.g., 100, 500, 1000)
- **Calls Per Second**: Call rate (e.g., 10, 50, 100 CPS)
- **Test Duration**: How long to run the test (e.g., 5 minutes, 30 minutes)
- **Call Duration**: How long each call should last (e.g., 2 minutes)

### Step 5: Configure Call Pattern
In the **"Call Pattern"** section:
- **From Numbers**: List of caller IDs to use (e.g., "+441234567890", "sip:user1@domain.com")
- **To Numbers**: List of destination numbers (e.g., "+449876543210", "sip:user2@domain.com")
- **Direction**: Usually **Outbound** for trunk testing

### Step 6: Configure SIP Proxy (if needed)
In the **"SIP Configuration"** section:
- **SIP Proxy Host**: Usually the same as Trunk Host (the SBC)
- **SIP Proxy Port**: Usually the same as Trunk Port
- **Transport**: Match the Trunk Transport setting
- **Use SRTP**: Enable if SBC requires secure RTP

### Step 7: Configure Extensions (if using extension pool)
1. Go to the **Extensions** tab
2. Create or select an extension pool
3. Configure extensions with:
   - Base extension number
   - Domain
   - SIP credentials (username/password)
   - Count of extensions

### Step 8: Configure Audio (Optional)
In the **"Audio Playback & Recording"** section:
- **Enable Audio Playback**: Check if you want to play audio during calls
- **Audio File**: Select a WAV file to play
- **Playback Loops**: Number of times to play the file

---

## 2. TESTING PROCESS

### Step 1: Start the Test
1. Review all configuration settings
2. Click **"Start Test"** button in the Configuration tab
3. Monitor the **Test Status** field for progress updates

### Step 2: What Happens During the Test

#### Initialization Phase
1. **Platform Adapter Initialization**
   - Creates platform-specific adapter (Cisco CUCM, BT IPC, etc.)
   - Initializes PJSIP library with SIP Proxy settings

2. **SIP Trunk Registration** (if configured)
   - App sends SIP REGISTER to SBC using trunk credentials
   - SBC authenticates and accepts registration
   - Registration is refreshed periodically (default: every 3600 seconds)

3. **Extension Registration** (if using extension pool)
   - Each extension sends SIP REGISTER to SBC
   - SBC validates credentials and registers extensions
   - Status: "Registering extensions..." shown in UI

#### Call Generation Phase
For each call:

1. **Call Agent Creation**
   - Creates a SIP call agent for the "from" number
   - Agent is assigned a unique ID (e.g., "agent_1", "agent_2")

2. **SIP INVITE to SBC**
   - App sends SIP INVITE message to SBC (Trunk Host:Port)
   - INVITE includes:
     - From: Caller ID (from configured From Numbers)
     - To: Destination number (from configured To Numbers)
     - Contact: Agent's contact URI
     - Via: App's IP address
     - Route: SBC address (if configured)
     - Custom headers: Any trunk-specific headers

3. **SBC Processing**
   - SBC receives INVITE
   - Validates trunk authentication (if required)
   - Applies trunk policies (call routing, number translation, etc.)
   - Forwards INVITE to destination (PSTN, another SIP endpoint, etc.)

4. **Call Establishment**
   - SBC responds with **100 Trying** (provisional response)
   - Destination responds with **180 Ringing** (if applicable)
   - Destination responds with **200 OK** (call answered)
   - App sends **ACK** to confirm

5. **Media Setup**
   - RTP/SRTP negotiation via SDP (Session Description Protocol)
   - Audio streams established:
     - App → SBC → Destination (send audio)
     - Destination → SBC → App (receive audio)
   - If audio playback enabled, app streams WAV file

6. **Call Active**
   - Call remains active for configured **Call Duration**
   - Audio streams continue
   - Statistics collected (duration, packet loss, jitter, etc.)

7. **Call Termination**
   - After **Call Duration** expires, app sends **BYE**
   - SBC forwards BYE to destination
   - Destination responds with **200 OK**
   - Call ends, resources released

#### Concurrent Call Management
- App maintains up to **Concurrent Calls** simultaneously
- New calls generated at **Calls Per Second** rate
- Semaphore controls concurrency to prevent exceeding limit
- Completed calls are removed from active pool

#### Test Monitoring
- **Status Updates**: Real-time status shown in UI
  - "Starting test..."
  - "Registering extensions..."
  - "Generating calls..."
  - "X calls active, Y calls completed"
- **Event Tracking**:
  - `CallStarted` event fired for each new call
  - `CallCompleted` event fired when call ends
  - `StatusChanged` event for status updates

---

## 3. OUTCOME & RESULTS

### Real-Time Monitoring
During the test, monitor:

1. **Test Status** (in Configuration tab)
   - Current phase (initialization, running, stopping)
   - Number of active calls
   - Number of completed calls
   - Any error messages

2. **Extensions Tab** (if using extension pool)
   - Registration status of extensions
   - Active call count per extension

### Test Completion
When test completes (reaches duration or stopped manually):

1. **Final Statistics Calculated**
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

#### Error Analysis
- **Failed Calls Breakdown**:
  - Timeout errors (no response from SBC)
  - Authentication failures (401/407)
  - Rejected calls (403, 404, 486, etc.)
  - Network errors (connection refused, unreachable)
  - Other errors

#### Call Quality Metrics (if audio enabled)
- **Packet Loss**: Percentage of RTP packets lost
- **Jitter**: Variation in packet arrival times
- **MOS Score**: Mean Opinion Score (if calculated)

### Exporting Results
1. Click **"Generate Report"** button in Reporting tab
2. Report includes:
   - All statistics above
   - Call-by-call details (optional)
   - Error logs
   - Configuration used
3. Report saved as CSV or JSON (format depends on implementation)

---

## 4. TYPICAL TEST SCENARIOS

### Scenario 1: Basic SBC Capacity Test
**Goal**: Determine maximum concurrent calls SBC can handle

**Configuration**:
- Concurrent Calls: Start with 100, increase incrementally
- Calls Per Second: 10
- Test Duration: 10 minutes
- Call Duration: 2 minutes
- Transport: UDP

**Expected Outcome**:
- Identify point where SBC starts rejecting calls
- Measure response time degradation under load
- Find maximum sustainable call rate

### Scenario 2: SBC Authentication Test
**Goal**: Verify trunk authentication works correctly

**Configuration**:
- Enable trunk authentication
- Use correct username/password
- Test with incorrect credentials (should fail)
- Transport: TLS (for security)

**Expected Outcome**:
- Successful calls with correct credentials
- 401/407 authentication failures with wrong credentials
- Verify SBC enforces authentication

### Scenario 3: SBC Call Routing Test
**Goal**: Verify SBC routes calls correctly

**Configuration**:
- Configure multiple destination numbers
- Use different From numbers
- Enable call routing policies on SBC

**Expected Outcome**:
- Calls routed to correct destinations
- Number translation working (if configured)
- Routing policies applied correctly

### Scenario 4: SBC Stress Test
**Goal**: Push SBC to its limits

**Configuration**:
- Concurrent Calls: 1000+
- Calls Per Second: 100+
- Test Duration: 30+ minutes
- Call Duration: 5 minutes
- Enable audio playback

**Expected Outcome**:
- Identify SBC failure points
- Measure performance degradation
- Find maximum sustainable load
- Identify memory/CPU bottlenecks

---

## 5. TROUBLESHOOTING

### Common Issues

#### Issue: "No calls connecting"
**Possible Causes**:
- SBC not reachable (check Trunk Host/Port)
- Firewall blocking SIP traffic
- Wrong transport protocol (UDP vs TCP vs TLS)
- Authentication failure

**Solutions**:
- Ping SBC to verify connectivity
- Check firewall rules (allow SIP ports)
- Verify transport matches SBC configuration
- Check trunk credentials

#### Issue: "Authentication failures"
**Possible Causes**:
- Incorrect username/password
- Wrong realm
- SBC requires different authentication method

**Solutions**:
- Verify credentials with SBC administrator
- Check realm matches SBC configuration
- Try different authentication methods

#### Issue: "Calls timing out"
**Possible Causes**:
- SBC overloaded
- Network latency
- SBC not responding

**Solutions**:
- Reduce concurrent calls
- Check network latency to SBC
- Verify SBC is operational
- Check SBC logs

#### Issue: "High packet loss"
**Possible Causes**:
- Network congestion
- SBC overloaded
- Firewall/NAT issues

**Solutions**:
- Check network bandwidth
- Reduce concurrent calls
- Verify NAT traversal (if applicable)
- Check SBC RTP handling

---

## 6. BEST PRACTICES

1. **Start Small**: Begin with low concurrent calls and gradually increase
2. **Monitor SBC**: Watch SBC CPU, memory, and call statistics during test
3. **Use Realistic Patterns**: Configure call patterns that match production
4. **Test Different Scenarios**: Test various call durations, rates, and patterns
5. **Document Results**: Save test configurations and results for comparison
6. **Test During Off-Hours**: Avoid impacting production traffic
7. **Verify SBC Logs**: Check SBC logs for errors or warnings
8. **Use TLS in Production**: Always use encrypted transport for production tests

---

## 7. CONFIGURATION CHECKLIST

Before starting a test, verify:

- [ ] Test Type set to "SIP PSTN Trunk to SBC"
- [ ] Enable SIP Trunking checkbox checked
- [ ] Trunk Host and Port configured correctly
- [ ] Transport protocol matches SBC (UDP/TCP/TLS)
- [ ] Authentication credentials correct (if required)
- [ ] Load parameters set appropriately
- [ ] From/To numbers configured
- [ ] SIP Proxy settings match Trunk settings
- [ ] Extensions configured (if using extension pool)
- [ ] Audio file selected (if using audio playback)
- [ ] Test duration and call duration set
- [ ] Network connectivity to SBC verified

---

## Summary

The SIP Trunk to SBC test process involves:
1. **Configuration**: Setting up trunk connection, load parameters, and call patterns
2. **Testing**: App generates calls through SBC, monitors progress, collects statistics
3. **Outcome**: Results show call success rates, performance metrics, and error analysis

This allows you to:
- Test SBC capacity and performance
- Verify trunk configuration and authentication
- Identify bottlenecks and failure points
- Validate call routing and policies
- Measure call quality under load

