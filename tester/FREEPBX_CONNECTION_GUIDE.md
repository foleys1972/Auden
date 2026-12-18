# FreePBX Connection Troubleshooting Guide

## Overview

This guide helps you troubleshoot connection issues when connecting SIPUrge to FreePBX. FreePBX has specific requirements for SIP trunk connections that must be properly configured.

## Step-by-Step Troubleshooting

### 1. Network Connectivity Check

**First, verify basic network connectivity:**

```powershell
# Test if FreePBX is reachable
ping [FreePBX-IP-Address]

# Test if SIP port is open (if telnet is available)
telnet [FreePBX-IP-Address] 5060
```

**What to check:**
- ✅ FreePBX server is powered on and running
- ✅ Network connectivity (ping succeeds)
- ✅ SIP port (5060) is accessible
- ✅ No firewall blocking UDP/TCP port 5060
- ✅ Your computer and FreePBX are on the same network (or routing is configured)

**Common issues:**
- ❌ Firewall blocking port 5060
- ❌ FreePBX not running
- ❌ Wrong IP address
- ❌ Network routing issues

---

### 2. FreePBX SIP Settings

**Check FreePBX SIP Settings:**

1. **Log into FreePBX Web Interface**
   - Usually: `http://[FreePBX-IP]/admin`
   - Default credentials: `admin` / `admin` (change on first login)

2. **Navigate to:** `Settings` → `Asterisk SIP Settings`

3. **Verify SIP Settings:**
   - **Bind Port:** Should be `5060` (or your configured port)
   - **Bind Address:** Should be `0.0.0.0` (all interfaces) or your specific IP
   - **SIP Settings:**
     - ✅ **Allow Anonymous Inbound SIP Calls:** Check if needed
     - ✅ **Allow Guest Calls:** Check if needed
     - ✅ **SIP Can Reinvite:** Usually set to `no`
     - ✅ **RTP Port Range:** Ensure ports are open (typically 10000-20000)

4. **Check SIP Settings → Advanced:**
   - **nat:** Set to `force_rport,comedia` if behind NAT
   - **qualify:** Set to `yes` for connection monitoring
   - **disallow:** Should include codecs you want to use
   - **allow:** Should include codecs (e.g., `ulaw`, `alaw`, `gsm`)

---

### 3. FreePBX Trunk Configuration

**Create/Configure SIP Trunk in FreePBX:**

1. **Navigate to:** `Connectivity` → `Trunks` → `Add Trunk`

2. **Trunk Settings:**
   - **Trunk Name:** e.g., `SIPUrge-Trunk`
   - **Trunk Type:** Select `SIP`
   - **Outbound CallerID:** Set if required

3. **SIP Settings Tab:**
   - **Trunk Name:** Same as above
   - **PEER Details:**
     ```
     type=peer
     host=dynamic
     secret=[Your-Password]
     username=[Your-Username]
     fromuser=[Your-Username]
     fromdomain=[FreePBX-IP-or-Domain]
     canreinvite=no
     context=from-trunk
     dtmfmode=rfc2833
     disallow=all
     allow=ulaw
     allow=alaw
     allow=gsm
     nat=force_rport,comedia
     qualify=yes
     ```

4. **USER Details (for registration):**
     ```
     type=user
     secret=[Your-Password]
     username=[Your-Username]
     host=dynamic
     context=from-trunk
     canreinvite=no
     dtmfmode=rfc2833
     disallow=all
     allow=ulaw
     allow=alaw
     ```

5. **Important Settings:**
   - **Registration String:** 
     ```
     [Your-Username]:[Your-Password]@[FreePBX-IP]:5060/[Your-Username]
     ```
   - **Match:** Leave empty or set pattern
   - **CallerID:** Set if required

6. **Click "Submit" then "Apply Config"**

---

### 4. SIPUrge Configuration

**Configure SIPUrge to match FreePBX:**

1. **Trunk Name:** 
   - Use a descriptive name (e.g., `FreePBX-Production`)

2. **Trunk Host:**
   - Enter FreePBX IP address (e.g., `192.168.1.30`)

3. **Port:**
   - Usually `5060` (UDP/TCP) or `5061` (TLS)

4. **Transport:**
   - **UDP** - Most common, fastest
   - **TCP** - More reliable, use if UDP has issues
   - **TLS** - Encrypted, requires port 5061 and certificates

5. **Username:**
   - Must match the username configured in FreePBX trunk
   - Example: `SIPUrge` or `trunk1`

6. **Password:**
   - Must match the secret/password in FreePBX trunk
   - This is critical - must be exact match

7. **Realm:**
   - Usually leave empty (uses Trunk Host)
   - Or set to FreePBX domain if required
   - Some setups require: `[FreePBX-IP]` or domain name

8. **Use SRTP:**
   - Check only if FreePBX trunk is configured for SRTP/TLS
   - Most basic setups: **Unchecked**

9. **Register Trunk:**
   - **Check this** if FreePBX trunk requires registration
   - FreePBX typically requires registration for inbound calls

---

### 5. FreePBX Security Settings

**Check Firewall and Security:**

1. **Navigate to:** `Admin` → `Firewall` (if installed)

2. **Verify SIP Port is Open:**
   - Port `5060` (UDP/TCP) should be open
   - Port `5061` (TLS) if using encrypted trunk

3. **Check IP Restrictions:**
   - Some FreePBX setups restrict SIP to specific IPs
   - Ensure your SIPUrge machine IP is allowed

4. **Navigate to:** `Settings` → `Asterisk SIP Settings` → `Security`

5. **Verify:**
   - **Allow SIP Guests:** May need to be enabled
   - **SIP Always Auth:** Usually `yes` for security
   - **SIP Auth Failure Blacklist:** Check if your IP got blacklisted

---

### 6. Common Configuration Issues

#### Issue: "Connection Failed" or "Cannot connect"

**Check:**
- ✅ FreePBX is running: `systemctl status asterisk` (on FreePBX server)
- ✅ SIP port is listening: `netstat -tuln | grep 5060` (on FreePBX server)
- ✅ Firewall allows port 5060
- ✅ IP address is correct
- ✅ Network routing is correct

**Solution:**
```bash
# On FreePBX server, check if Asterisk is listening
sudo asterisk -rvvv
# Then type: sip show peers
# Look for your trunk name and status
```

#### Issue: "401 Unauthorized" or "403 Forbidden"

**Check:**
- ✅ Username matches exactly (case-sensitive)
- ✅ Password matches exactly (no extra spaces)
- ✅ Realm is correct (try leaving empty first)
- ✅ Trunk is configured correctly in FreePBX

**Solution:**
- Double-check username/password in FreePBX trunk settings
- Verify in FreePBX: `Connectivity` → `Trunks` → Your Trunk → `SIP Settings`
- Check Asterisk logs: `tail -f /var/log/asterisk/full`

#### Issue: "Registration Failed"

**Check:**
- ✅ "Register Trunk" is checked in SIPUrge
- ✅ Registration string format in FreePBX is correct
- ✅ Trunk type is set to allow registration
- ✅ Context is set correctly (`from-trunk`)

**Solution:**
- In FreePBX trunk, ensure USER details are configured
- Check registration status: `sip show registry` (in Asterisk CLI)

#### Issue: "Test Connection succeeds but Connect fails"

**Check:**
- ✅ Registration is required but not configured
- ✅ Trunk authentication settings
- ✅ FreePBX trunk is enabled and active

**Solution:**
- Enable "Register Trunk" in SIPUrge
- Verify trunk is enabled in FreePBX: `Connectivity` → `Trunks` → Check status

---

### 7. FreePBX Asterisk CLI Debugging

**Access Asterisk CLI for debugging:**

1. **SSH into FreePBX server:**
   ```bash
   ssh root@[FreePBX-IP]
   ```

2. **Access Asterisk CLI:**
   ```bash
   asterisk -rvvv
   ```

3. **Useful Commands:**
   ```bash
   # Show SIP peers (trunks)
   sip show peers
   
   # Show SIP registry (registrations)
   sip show registry
   
   # Show SIP settings
   sip show settings
   
   # Enable SIP debugging
   sip set debug on
   
   # Watch SIP messages in real-time
   core set verbose 5
   core set debug 5
   
   # Check if trunk is registered
   sip show peer [Trunk-Name]
   ```

4. **Check Logs:**
   ```bash
   # View recent SIP messages
   tail -f /var/log/asterisk/full | grep SIP
   
   # View all Asterisk logs
   tail -f /var/log/asterisk/full
   ```

---

### 8. SIPUrge Test Connection Results

**Understanding Test Connection Results:**

#### ✅ Success (200 OK)
- Network connectivity is working
- SIP port is accessible
- Can proceed to connect trunk

#### ❌ Connection Failed
- **Cannot connect to host:port**
  - Check: IP address, port, firewall, FreePBX running
- **401 Unauthorized**
  - Check: Username/password, authentication settings
- **403 Forbidden**
  - Check: IP whitelist, security settings, trunk permissions
- **404 Not Found**
  - Check: Trunk name, registration, trunk configuration
- **Timeout**
  - Check: Firewall, network, FreePBX responsiveness

---

### 9. Typical FreePBX Trunk Configuration Example

**FreePBX Trunk Settings (PEER):**
```
[Trunk-Name]
type=peer
host=dynamic
secret=MySecurePassword123
username=SIPUrge
fromuser=SIPUrge
fromdomain=192.168.1.30
canreinvite=no
context=from-trunk
dtmfmode=rfc2833
disallow=all
allow=ulaw
allow=alaw
nat=force_rport,comedia
qualify=yes
```

**FreePBX Trunk Settings (USER):**
```
[Trunk-Name]
type=user
secret=MySecurePassword123
username=SIPUrge
host=dynamic
context=from-trunk
canreinvite=no
dtmfmode=rfc2833
disallow=all
allow=ulaw
allow=alaw
```

**SIPUrge Configuration:**
- Trunk Name: `FreePBX-Trunk`
- Trunk Host: `192.168.1.30`
- Port: `5060`
- Transport: `UDP`
- Username: `SIPUrge`
- Password: `MySecurePassword123`
- Realm: (empty)
- Use SRTP: (unchecked)
- Register Trunk: (checked)

---

### 10. Verification Checklist

**Before testing, verify:**

- [ ] FreePBX is running and accessible
- [ ] Can ping FreePBX IP address
- [ ] Port 5060 is open (test with telnet or Test Connection)
- [ ] Trunk is created in FreePBX
- [ ] Trunk is enabled in FreePBX
- [ ] Username matches exactly (case-sensitive)
- [ ] Password matches exactly
- [ ] Transport protocol matches (UDP/TCP/TLS)
- [ ] Port number matches (5060 or 5061)
- [ ] "Register Trunk" is checked if registration required
- [ ] Firewall allows SIP traffic
- [ ] No IP restrictions blocking your machine

---

### 11. Advanced Troubleshooting

**If still not working:**

1. **Check FreePBX Logs:**
   ```bash
   tail -f /var/log/asterisk/full | grep -i "sipurge\|trunk\|register"
   ```

2. **Check Network Traffic:**
   - Use Wireshark to capture SIP packets
   - Filter: `sip` or `udp.port == 5060`
   - Look for REGISTER, OPTIONS, or INVITE messages

3. **Test with SIP Client:**
   - Use a known working SIP client (like X-Lite, Zoiper)
   - If SIP client works but SIPUrge doesn't, compare configurations

4. **FreePBX Module Issues:**
   - Ensure SIP trunking module is installed
   - Check: `Admin` → `Module Admin` → Search "SIP"
   - Ensure "SIP Trunking" module is installed and enabled

5. **Asterisk Version Compatibility:**
   - FreePBX typically uses Asterisk 13, 16, or 18
   - Check version: `asterisk -V` (in Asterisk CLI)
   - Some older versions may have different requirements

---

### 12. Quick Test Procedure

**Step-by-step test:**

1. **Test Network:**
   ```
   ping [FreePBX-IP]
   ```

2. **Test Port:**
   - Use SIPUrge "Test Connection" button
   - Should get connectivity confirmation

3. **Test Registration:**
   - Click "Connect Trunk" in SIPUrge
   - Check FreePBX: `sip show registry` (should show registered)
   - Check Dashboard: Trunk should show "Connected"

4. **Verify in FreePBX:**
   - Asterisk CLI: `sip show peers` (should show OK/UNKNOWN)
   - Asterisk CLI: `sip show registry` (should show registered)

---

## Common Error Messages and Solutions

| Error Message | Likely Cause | Solution |
|--------------|--------------|----------|
| "Cannot connect to host:port" | Network/firewall issue | Check IP, port, firewall |
| "401 Unauthorized" | Wrong username/password | Verify credentials match exactly |
| "403 Forbidden" | IP not allowed or security | Check IP whitelist, security settings |
| "404 Not Found" | Trunk not configured | Create/configure trunk in FreePBX |
| "Registration timeout" | Registration not working | Check registration string, USER settings |
| "Connection refused" | Port closed or service down | Check FreePBX running, port open |

---

## Still Having Issues?

If you've checked everything above and still can't connect:

1. **Enable verbose logging in SIPUrge** (if available)
2. **Check FreePBX Asterisk logs** for specific error messages
3. **Compare with a working SIP client** configuration
4. **Verify FreePBX version** and compatibility
5. **Check for FreePBX-specific modules** that might affect SIP

**Useful FreePBX Resources:**
- FreePBX Documentation: https://wiki.freepbx.org/
- Asterisk SIP Configuration: https://wiki.asterisk.org/wiki/display/AST/Configuring+SIP+Peers

---

**Note:** FreePBX configurations can vary significantly. The above guide covers the most common scenarios. For specific FreePBX versions or custom configurations, refer to your FreePBX documentation or administrator.
