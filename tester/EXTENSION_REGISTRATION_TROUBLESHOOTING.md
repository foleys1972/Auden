# Extension Registration Troubleshooting Guide

## Problem: Cannot Register Extensions (Trunk is Connected)

This guide helps troubleshoot extension registration failures when your trunk connection is successful but extension registration is failing.

---

## Understanding the Difference

### Trunk vs Extension Registration

**Trunk Registration:**
- Connects SIPUrge to the PBX/SBC
- Uses trunk credentials (username, password)
- Establishes connection for routing calls
- Shows as "Connected" in Dashboard

**Extension Registration:**
- Registers individual extensions to the PBX
- Each extension needs its own credentials
- Extensions must exist on the PBX first
- Required before extensions can make/receive calls

**Key Point:** A connected trunk does NOT automatically register extensions. These are separate processes.

---

## Common Causes & Solutions

### 1. Extension Credentials Not Configured

**Symptom:** Extensions fail to register with authentication errors (401/407)

**Check:**
- ✅ Extension pool has Username configured
- ✅ Extension pool has Password configured
- ✅ Credentials match PBX extension configuration

**Solution:**
1. Go to **Extensions** tab (or **Connections** tab → Extensions section)
2. Select your extension pool
3. Verify:
   - **Username**: Must match extension username in PBX
   - **Password**: Must match extension password/secret in PBX
   - **Domain**: Must match PBX domain

**Example Configuration:**
```
Pool Name: Test-Pool-01
Base Extension: 1000
Extension Count: 50
Domain: pbx.example.com (or PBX IP like 192.168.1.100)
Username: 1000 (usually same as extension number)
Password: extension-secret-password
```

**FreePBX/Cisco CUCM:** Extension username is often the extension number itself (e.g., "1000")

---

### 2. Domain Mismatch

**Symptom:** Extensions fail to register, domain-related errors

**Check:**
- ✅ Domain matches PBX configuration
- ✅ Domain format is correct (IP address or FQDN)
- ✅ No typo in domain name

**Common Domain Formats:**
- IP Address: `192.168.1.100`
- FQDN: `cucm.example.com`
- Local domain: `pbx.local`

**Solution:**
1. Verify PBX domain in PBX configuration
2. Use exact same domain in extension pool configuration
3. If using IP address, ensure it matches PBX IP

**Test:** Try using IP address instead of domain name (or vice versa)

---

### 3. Extensions Not Created on PBX

**Symptom:** Registration fails with 404 Not Found or similar errors

**Check:**
- ✅ Extensions exist on the PBX
- ✅ Extension numbers match (Base Extension and count)
- ✅ Extensions are enabled on PBX

**Solution:**

**For FreePBX:**
1. Go to **Applications** → **Extensions**
2. Verify extensions exist (e.g., 1000, 1001, 1002...)
3. Check extension is enabled
4. Verify extension username and secret

**For Cisco CUCM:**
1. Go to **Device** → **Phone**
2. Verify extensions exist
3. Check extension status
4. Verify SIP credentials

**For Generic SIP Server:**
- Extensions must be pre-configured on the server
- Each extension needs:
  - Extension number
  - Username (often same as extension)
  - Password/secret
  - Domain

---

### 4. PBX Not Accepting Extension Registrations

**Symptom:** Trunk works but extensions can't register

**Possible Causes:**
- PBX only allows trunk registrations, not extension registrations
- Extension registration disabled on PBX
- IP restrictions blocking extension registrations
- Different authentication mechanism for extensions

**Solution:**

**Check PBX Settings:**
1. Verify extension registration is enabled
2. Check IP allowlist/whitelist includes your machine
3. Verify authentication method matches (Digest)
4. Check if extensions require different registration port

**FreePBX:**
- Go to **Settings** → **Asterisk SIP Settings**
- Check "Allow SIP Guest Calls" if needed
- Verify extension context allows registration

**Cisco CUCM:**
- Check SIP Trunk Security Profile
- Verify extension phone configuration allows registration
- Check Device Security Profile

---

### 5. SIP Proxy Settings Mismatch

**Symptom:** Extensions try to register but fail

**Check:**
- ✅ SIP Proxy Host matches trunk host (usually same)
- ✅ SIP Proxy Port matches trunk port (usually same)
- ✅ Transport protocol matches (UDP/TCP/TLS)

**Important:** Extensions register to the same SIP Proxy as the trunk, but use extension credentials.

**Solution:**
1. Extension registration uses the SIP Proxy configured in test configuration
2. Verify SIP Proxy Host/Port matches trunk settings
3. Use same transport protocol

---

### 6. Authentication Method Mismatch

**Symptom:** 401 Unauthorized errors during registration

**Check:**
- ✅ Username format matches PBX expectations
- ✅ Password matches exactly (no spaces, case-sensitive)
- ✅ Realm is correct (if required)

**Common Authentication Formats:**

**Format 1: Extension Number as Username**
```
Extension: 1000
Username: 1000
Password: extension-password
```

**Format 2: Full URI as Username**
```
Extension: 1000
Username: 1000@domain.com (or sip:1000@domain.com)
Password: extension-password
```

**Format 3: Separate Username**
```
Extension: 1000
Username: user1000 (different from extension)
Password: extension-password
```

**Solution:**
1. Check PBX extension configuration for exact username format
2. Copy exact username format to SIPUrge
3. Verify password matches exactly (check for hidden characters)

---

### 7. PJSIP Not Initialized

**Symptom:** Registration fails before even attempting

**Check:**
- ✅ Trunk connection succeeded (PJSIP initialized)
- ✅ PJSIP still initialized when registering extensions
- ✅ No errors in logs about PJSIP initialization

**Solution:**
1. Ensure trunk connection succeeded first
2. Extensions use same PJSIP instance
3. Check logs for PJSIP initialization errors

---

### 8. Registration Rate Limiting

**Symptom:** Some extensions register, others fail, or timeout errors

**Possible Causes:**
- Too many simultaneous registration attempts
- PBX rate limiting
- Network congestion

**Solution:**
- Extensions register in batches (default: 10 at a time)
- Reduce batch size if needed (code modification)
- Increase delay between batches
- Register fewer extensions at once

**Workaround:**
- Start with small extension count (10-20)
- Gradually increase once registration works
- Verify PBX can handle registration load

---

### 9. Extension Pool Configuration Issues

**Symptom:** Extensions not appearing or wrong extensions

**Check:**
- ✅ Base Extension is correct (e.g., "1000")
- ✅ Extension Count is correct
- ✅ Domain is correct

**Example:**
```
Base Extension: 1000
Extension Count: 50
Domain: pbx.example.com
```

This creates extensions:
- 1000@pbx.example.com
- 1001@pbx.example.com
- ...
- 1049@pbx.example.com

**Solution:**
1. Verify Base Extension matches PBX extension range
2. Ensure Extension Count doesn't exceed available extensions
3. Check domain matches PBX domain

---

## Step-by-Step Troubleshooting Process

### Step 1: Verify Trunk Connection

✅ **Trunk is connected** (you mentioned this is working)

### Step 2: Check Extension Pool Configuration

1. Go to **Extensions** tab (or **Connections** tab → Extensions section)
2. Select your extension pool
3. Verify all fields:
   - **Pool Name**: Any name
   - **Base Extension**: Starting extension number (e.g., "1000")
   - **Extension Count**: Number of extensions
   - **Domain**: PBX domain or IP
   - **Username**: Extension username
   - **Password**: Extension password
   - **Auto Register**: Checked (if you want automatic registration)

### Step 3: Verify Extension Credentials on PBX

**For FreePBX:**
1. Log into FreePBX web interface
2. Go to **Applications** → **Extensions**
3. Find extension 1000 (or your base extension)
4. Click on the extension
5. Note:
   - **User Extension**: Should match your Base Extension
   - **Secret/Password**: Should match your Password
   - **Extension Status**: Should be enabled

**For Cisco CUCM:**
1. Log into CUCM admin
2. Go to **Device** → **Phone**
3. Find extension/phone
4. Check:
   - Extension number
   - SIP credentials
   - Registration status

### Step 4: Test Single Extension Registration

**Before testing all extensions:**
1. Create a test pool with just 1 extension
2. Configure:
   - Base Extension: 1000 (or known working extension)
   - Extension Count: 1
   - Domain: pbx.example.com
   - Username: 1000
   - Password: [extension password]
3. Try to register this single extension
4. If this works, the configuration is correct
5. If this fails, check credentials and PBX configuration

### Step 5: Check Registration Logs

**In SIPUrge:**
1. Check **Logs** tab or console output
2. Look for registration error messages:
   - `401 Unauthorized` → Authentication issue
   - `403 Forbidden` → Permission/security issue
   - `404 Not Found` → Extension doesn't exist
   - `408 Timeout` → Network/connectivity issue
   - `500 Server Error` → PBX error

**On PBX (FreePBX):**
```bash
# SSH into FreePBX
ssh root@[PBX-IP]

# View SIP registration logs
tail -f /var/log/asterisk/full | grep -i register

# Or in Asterisk CLI
asterisk -rvvv
sip set debug on
```

**On PBX (Cisco CUCM):**
- Check RTMT (Real-Time Monitoring Tool)
- View SIP logs for registration attempts
- Check device registration status

### Step 6: Verify Network Connectivity

1. **Ping PBX:**
   ```powershell
   ping [PBX-IP]
   ```

2. **Test SIP Port:**
   - Use SIPUrge "Test Connection" button
   - Or use telnet: `telnet [PBX-IP] 5060`

3. **Check Firewall:**
   - Ensure SIP port (5060) is open
   - Allow UDP/TCP traffic on port 5060

### Step 7: Compare Working Configuration

**If you have a working SIP client (like X-Lite, Zoiper):**
1. Note the exact configuration:
   - Username format
   - Domain format
   - Authentication method
2. Replicate exact same values in SIPUrge
3. This helps identify configuration differences

---

## Configuration Checklist

Before registering extensions, verify:

- [ ] Trunk is connected successfully
- [ ] Extension pool is created in SIPUrge
- [ ] Base Extension matches PBX extension range
- [ ] Extension Count doesn't exceed available extensions
- [ ] Domain matches PBX domain (or IP)
- [ ] Username format matches PBX (usually extension number)
- [ ] Password matches PBX extension secret exactly
- [ ] Extensions exist on PBX and are enabled
- [ ] SIP Proxy Host/Port matches trunk settings
- [ ] Transport protocol matches (UDP/TCP/TLS)
- [ ] "Auto Register" is checked (if desired)
- [ ] Network connectivity to PBX verified
- [ ] Firewall allows SIP traffic

---

## Common Error Messages

### "401 Unauthorized"
**Cause:** Authentication failed
**Solution:**
- Check username matches exactly (case-sensitive)
- Check password matches exactly (no extra spaces)
- Verify extension credentials on PBX
- Try IP address instead of domain (or vice versa)

### "403 Forbidden"
**Cause:** Permission denied or security restriction
**Solution:**
- Check IP allowlist/whitelist on PBX
- Verify extension has registration permission
- Check PBX security settings
- Verify extension is enabled on PBX

### "404 Not Found"
**Cause:** Extension doesn't exist
**Solution:**
- Verify extension exists on PBX
- Check extension number matches
- Verify domain is correct
- Ensure extension is enabled

### "408 Timeout"
**Cause:** No response from PBX
**Solution:**
- Check network connectivity
- Verify PBX is running
- Check firewall settings
- Verify SIP port is accessible

### "500 Server Error"
**Cause:** PBX internal error
**Solution:**
- Check PBX logs for detailed error
- Verify PBX configuration
- Check PBX system resources
- Restart PBX services if needed

---

## Detailed Configuration Examples

### Example 1: FreePBX Extension Registration

**FreePBX Configuration:**
- Extension: 1000
- Password/Secret: `MyExtensionPass123`
- Domain: `192.168.1.100` (PBX IP)

**SIPUrge Extension Pool Configuration:**
```
Pool Name: FreePBX-Pool-01
Base Extension: 1000
Extension Count: 50
Domain: 192.168.1.100
Username: 1000
Password: MyExtensionPass123
Auto Register: ✓ (checked)
```

**Important:** Username is usually the extension number itself (1000)

---

### Example 2: Cisco CUCM Extension Registration

**Cisco CUCM Configuration:**
- Extension: 1000
- SIP Username: `1000`
- SIP Password: `CiscoPass123`
- Domain: `cucm.example.com`

**SIPUrge Extension Pool Configuration:**
```
Pool Name: CUCM-Pool-01
Base Extension: 1000
Extension Count: 100
Domain: cucm.example.com
Username: 1000
Password: CiscoPass123
Auto Register: ✓ (checked)
```

**Note:** CUCM may require specific SIP security profile settings

---

### Example 3: Generic SIP Server

**Generic SIP Server Configuration:**
- Extension: 1000
- Username: `user1000`
- Password: `GenericPass123`
- Domain: `sip.example.com`

**SIPUrge Extension Pool Configuration:**
```
Pool Name: Generic-Pool-01
Base Extension: 1000
Extension Count: 25
Domain: sip.example.com
Username: user1000
Password: GenericPass123
Auto Register: ✓ (checked)
```

**Note:** Username may differ from extension number

---

## Testing Procedure

### Test 1: Single Extension Registration

1. **Create minimal pool:**
   - Base Extension: [known working extension]
   - Extension Count: 1
   - Configure credentials

2. **Register:**
   - Go to Extensions tab
   - Select pool
   - Click "Register" or enable "Auto Register"
   - Check registration status

3. **Verify:**
   - Extension shows as "Registered" in Extensions tab
   - Check PBX shows registration (e.g., `sip show registry` in Asterisk)

### Test 2: Small Batch Registration

1. **Create small pool:**
   - Base Extension: 1000
   - Extension Count: 10
   - Configure credentials

2. **Register and monitor:**
   - Watch registration progress
   - Check how many succeed/fail
   - Review error messages

3. **If successful:**
   - Gradually increase count
   - Test with 50, then 100, etc.

### Test 3: Full Pool Registration

1. **Create full pool:**
   - Base Extension: 1000
   - Extension Count: 300 (or desired count)
   - Configure credentials

2. **Register:**
   - Enable Auto Register
   - Start test or register manually
   - Monitor registration progress

3. **Monitor:**
   - Check Extensions tab for status
   - Review logs for errors
   - Verify on PBX side

---

## PBX-Specific Notes

### FreePBX/Asterisk

**Important Settings:**
- Extensions must be created in FreePBX first
- Extension secret/password must match
- Domain can be IP address or hostname
- Username is usually the extension number
- Check "Allow SIP Guest Calls" if needed

**Verify Registration:**
```bash
# In Asterisk CLI
sip show registry
sip show peers
```

### Cisco CUCM

**Important Settings:**
- Phone devices must be created in CUCM
- SIP credentials must match
- Check Device Security Profile
- Verify SIP Trunk Security Profile
- Domain must match CUCM domain

**Verify Registration:**
- RTMT → Device → Device Registration
- Or CUCM Admin → Device → Phone → Registration Status

### Generic SIP Server

**Important Settings:**
- Extensions must be pre-configured
- Credentials must match server configuration
- Domain format depends on server
- May require specific username format

---

## Advanced Troubleshooting

### Enable Detailed Logging

1. **In SIPUrge:**
   - Check Logs tab
   - Look for detailed SIP message logs
   - Review error messages

2. **On PBX:**
   - Enable SIP debugging
   - Monitor registration attempts
   - Review server logs

### Network Packet Capture

**Use Wireshark to capture SIP traffic:**
1. Start packet capture
2. Filter: `sip` or `udp.port == 5060`
3. Attempt extension registration
4. Analyze REGISTER messages:
   - Check From/To headers
   - Check Authorization headers
   - Check Contact headers
   - Review error responses

**What to look for:**
- REGISTER request format
- Authentication challenge (401)
- Error response codes
- Missing or incorrect headers

### Compare with Working SIP Client

**If you have a working softphone:**
1. Configure softphone with same extension
2. Note exact configuration values
3. Compare with SIPUrge configuration:
   - Username format
   - Domain format
   - Authentication settings
4. Replicate exact same values in SIPUrge

---

## Quick Diagnosis Flowchart

```
Trunk Connected? → YES
     ↓
Extension Pool Created? → YES
     ↓
Extension Credentials Set? → YES
     ↓
Extensions Exist on PBX? → YES
     ↓
Try Single Extension Registration
     ↓
Works? → YES → Scale up gradually
     ↓ NO
Check Error Code:
     ↓
401 → Authentication issue (check username/password)
403 → Permission issue (check PBX security)
404 → Extension doesn't exist (create on PBX)
408 → Timeout (check network/connectivity)
500 → PBX error (check PBX logs)
```

---

## Still Not Working?

If you've checked everything above and extensions still won't register:

1. **Collect Information:**
   - Extension pool configuration (screenshot or export)
   - Error messages from SIPUrge logs
   - PBX logs showing registration attempts
   - Network packet capture (Wireshark)

2. **Check PBX Documentation:**
   - Extension registration requirements
   - Authentication methods supported
   - Special configuration needed

3. **Test with Minimal Configuration:**
   - Single extension
   - Simple credentials
   - Basic domain (IP address)
   - Verify this works first

4. **Compare with Working Setup:**
   - If you have another working system
   - Compare configurations side-by-side
   - Identify differences

---

## Common Mistakes to Avoid

❌ **Using trunk credentials for extensions**
   - Trunk and extension credentials are different
   - Extensions need their own username/password

❌ **Wrong domain format**
   - Use exact same format as PBX expects
   - IP address vs FQDN matters

❌ **Extension numbers don't match**
   - Base Extension must match PBX extension range
   - Extension Count shouldn't exceed available extensions

❌ **Credentials don't match exactly**
   - Username and password are case-sensitive
   - No extra spaces allowed
   - Must match PBX configuration exactly

❌ **Trying to register before extensions exist**
   - Extensions must be created on PBX first
   - Can't register non-existent extensions

---

## Success Indicators

When extension registration is working correctly:

✅ **In SIPUrge:**
- Extensions show as "Registered" in Extensions tab
- Registration count matches expected
- No error messages in logs
- Dashboard shows registered extensions

✅ **On PBX:**
- Extensions appear in registered devices list
- Registration status shows as active
- No authentication failures in logs
- Registration refresh working (if configured)

---

## Next Steps After Successful Registration

Once extensions are registered:

1. **Verify Registration Status:**
   - Check all extensions show as registered
   - Monitor registration refresh (if enabled)

2. **Test Call Functionality:**
   - Make test calls between extensions
   - Verify calls route correctly
   - Check call quality

3. **Proceed with Load Testing:**
   - Start extension load tests
   - Monitor performance
   - Collect statistics

---

## Summary

**Key Points:**
- Trunk connection ≠ Extension registration (separate processes)
- Extensions need their own credentials (different from trunk)
- Extensions must exist on PBX first
- Domain, username, password must match exactly
- Start with single extension to test configuration
- Gradually scale up once registration works

**Most Common Issue:** Credentials mismatch - double-check username and password match PBX exactly.

---

**Document Version:** 1.0  
**Last Updated:** January 2025

