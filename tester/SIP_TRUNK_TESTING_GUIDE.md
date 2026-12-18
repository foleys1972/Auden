# SIP Trunk Testing Guide

## Overview

This guide explains how to test SIP trunk connectivity before establishing a full connection. Testing validates that your SIP trunk configuration can communicate with the target PBX or Session Border Controller (SBC) without actually connecting the trunk.

## What is SIP OPTIONS Testing?

SIP OPTIONS is a standard SIP method used to:
- **Query server capabilities** - Check what SIP features the server supports
- **Validate connectivity** - Verify network connectivity and SIP port accessibility
- **Test authentication** - Confirm credentials are correct (if authentication is required)
- **Prove links are talking** - Ensure bidirectional SIP communication is working

Unlike a full trunk connection, OPTIONS testing:
- ✅ Does not register the trunk
- ✅ Does not consume trunk resources
- ✅ Does not affect active calls
- ✅ Provides immediate feedback on connectivity

## How to Test a SIP Trunk

### Step 1: Navigate to Connections Tab

1. Open SIPUrge application
2. Click on the **"Connections"** tab at the top
3. In the left panel, you'll see connection types listed
4. The right panel shows configuration options

### Step 2: Configure Trunk Settings

In the **"SIP Trunks"** section (expanded by default):

1. **Trunk Name** - Enter a descriptive name (e.g., "Production SBC", "Test Trunk")
2. **Trunk Host** - Enter the IP address or hostname of your SBC/PBX (e.g., `192.168.1.30`)
3. **Trunk Port** - Enter the SIP port (typically `5060` for UDP/TCP, `5061` for TLS)
4. **Transport** - Select the transport protocol:
   - **UDP** - Most common, fastest
   - **TCP** - More reliable, used when UDP is blocked
   - **TLS** - Encrypted, typically uses port 5061
5. **Trunk Username** - Enter username if authentication is required (leave empty for unauthenticated trunks)
6. **Trunk Password** - Enter password if authentication is required
7. **Trunk Realm** - Enter realm if different from Trunk Host (usually leave empty)
8. **Use SRTP** - Check if you need encrypted media (RTP)
9. **Register Trunk** - Leave unchecked for testing (only needed for actual connection)

### Step 3: Test the Connection

1. **Click the "Test Connection" button** (located below the trunk configuration fields)
2. A message will appear: "Testing Connection - Sending SIP OPTIONS to [host]:[port]..."
3. Wait for the test to complete (usually 2-5 seconds)

### Step 4: Interpret Results

#### ✅ Success (200 OK Response)

If you see:
```
Connection Test Successful
SIP OPTIONS received 200 OK from [host]:[port]

Response: 200 OK
[SIP response details]

SIP messaging is working correctly. You can proceed to connect the trunk.
```

**What this means:**
- ✅ Network connectivity is working
- ✅ SIP port is accessible
- ✅ PBX/SBC is responding to SIP requests
- ✅ You can proceed to connect the trunk

**Next Steps:**
- Click **"Connect Trunk"** to establish the full connection
- The trunk will appear in the Dashboard's Connection Status panel

#### ❌ Failure (Non-200 Response or Error)

If you see:
```
Connection Test Failed
SIP OPTIONS to [host]:[port] failed.

Status: [status code] [reason]
[Error details]

Please check:
- Network connectivity
- Firewall rules
- SIP port is open
- PBX/SBC is running
```

**Common Status Codes:**
- **401 Unauthorized** - Authentication required but credentials missing/incorrect
- **403 Forbidden** - Access denied (check IP whitelist/ACL)
- **404 Not Found** - SIP endpoint not found (check host/port)
- **408 Request Timeout** - No response (check firewall/network)
- **503 Service Unavailable** - PBX/SBC is down or overloaded

**Troubleshooting Steps:**

1. **Check Network Connectivity**
   ```powershell
   # Windows: Ping the host
   ping 192.168.1.30
   
   # Test port connectivity (if telnet available)
   telnet 192.168.1.30 5060
   ```

2. **Verify Firewall Rules**
   - Ensure SIP port (5060/5061) is open
   - Check both inbound and outbound rules
   - Verify Windows Firewall or corporate firewall allows SIP traffic

3. **Confirm PBX/SBC Status**
   - Verify the PBX/SBC is running
   - Check if it's listening on the specified port
   - Review PBX/SBC logs for incoming requests

4. **Validate Configuration**
   - Double-check host IP/hostname
   - Verify port number matches PBX/SBC configuration
   - Confirm transport protocol (UDP/TCP/TLS) matches

5. **Check Authentication**
   - If 401/403, ensure username/password are correct
   - Verify realm matches PBX/SBC configuration
   - Check if IP-based authentication is required instead

## Testing Extension Pools

You can also test extension pool connectivity:

1. Navigate to **Connections** tab
2. Scroll to **"Extensions"** section
3. Select an extension pool from the list
4. Click **"Test Connection"** button
5. This sends SIP OPTIONS to the extension pool's domain

**Note:** Extension pool testing validates connectivity to the SIP domain, not individual extensions.

## Understanding SIP OPTIONS Request

When you click "Test Connection", SIPUrge sends a SIP OPTIONS request like this:

```
OPTIONS sip:192.168.1.30:5060 SIP/2.0
Via: SIP/2.0/UDP [your-ip]:[port];branch=...
From: <sip:sipurge@192.168.1.30>;tag=...
To: <sip:192.168.1.30:5060>
Call-ID: ...
CSeq: 1 OPTIONS
Contact: <sip:sipurge@[your-ip]:[port]>
Content-Length: 0
```

The server should respond with:

```
SIP/2.0 200 OK
Via: SIP/2.0/UDP [your-ip]:[port];branch=...
From: <sip:sipurge@192.168.1.30>;tag=...
To: <sip:192.168.1.30:5060>;tag=...
Call-ID: ...
CSeq: 1 OPTIONS
Contact: <sip:192.168.1.30:5060>
Allow: INVITE, ACK, CANCEL, OPTIONS, BYE, UPDATE, PRACK, REFER, SUBSCRIBE, NOTIFY, INFO, PUBLISH
Content-Length: 0
```

## Best Practices

1. **Always test before connecting** - Validate connectivity before establishing full trunk connection
2. **Test after configuration changes** - Re-test if you modify trunk settings
3. **Test from different networks** - If testing fails, try from a different network to rule out firewall issues
4. **Check PBX/SBC logs** - Review server-side logs to see if requests are received
5. **Use appropriate transport** - Match the transport protocol your PBX/SBC expects

## Common Scenarios

### Scenario 1: Testing Asterisk/FreePBX Trunk

**Configuration:**
- Trunk Host: `192.168.1.30`
- Trunk Port: `5060`
- Transport: `UDP`
- Trunk Username: `Trunk` (if authentication enabled)
- Trunk Password: `[your-password]`

**Expected Result:** 200 OK (or 401 if authentication required)

### Scenario 2: Testing Cisco SBC

**Configuration:**
- Trunk Host: `sbc.example.com`
- Trunk Port: `5061`
- Transport: `TLS`
- Trunk Username: `[sbc-username]`
- Trunk Password: `[sbc-password]`
- Use SRTP: ✓ (checked)

**Expected Result:** 200 OK

### Scenario 3: Testing Unauthenticated Trunk

**Configuration:**
- Trunk Host: `192.168.1.100`
- Trunk Port: `5060`
- Transport: `UDP`
- Trunk Username: (empty)
- Trunk Password: (empty)

**Expected Result:** 200 OK (if IP-based authentication or no authentication)

## Troubleshooting Quick Reference

| Issue | Possible Cause | Solution |
|-------|---------------|----------|
| Timeout | Firewall blocking | Open SIP port in firewall |
| 401 Unauthorized | Missing/invalid credentials | Check username/password |
| 403 Forbidden | IP not whitelisted | Add your IP to PBX/SBC ACL |
| 404 Not Found | Wrong host/port | Verify host and port |
| Connection refused | PBX/SBC not running | Start PBX/SBC service |
| No response | Network issue | Check network connectivity |

## Next Steps After Successful Test

Once testing succeeds:

1. **Connect the Trunk**
   - Click **"Connect Trunk"** button
   - The trunk will be registered and appear in Dashboard

2. **Monitor in Dashboard**
   - Go to **Dashboard** tab
   - Check **Connection Status** panel (right side)
   - View trunk status and active call counts

3. **Run Load Tests**
   - Navigate to **Testing** tab
   - Configure and run load tests using the connected trunk

## Additional Resources

- **SIP RFC 3261** - Standard SIP protocol specification
- **PBX Documentation** - Consult your PBX/SBC vendor documentation for specific requirements
- **Network Tools** - Use Wireshark or SIPp for advanced SIP debugging

---

**Note:** SIP OPTIONS testing validates basic connectivity. Some PBX/SBC systems may require full registration to enable all features. If testing succeeds but connection fails, check PBX/SBC logs for registration-specific errors.

