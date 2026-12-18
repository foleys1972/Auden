# Why Tests Ask for SIP Proxy When Trunk is Already Connected

## The Question

You have a trunk connected in the **Connections** tab, so why does the test configuration still ask for **SIP Proxy** settings?

## Understanding the Difference

### Trunk vs SIP Proxy - They Serve Different Purposes

**SIP Trunk (Connections Tab):**
- **Purpose:** Connects SIPUrge to your SBC/external gateway
- **Used for:** Routing calls to/from external networks (PSTN, other carriers)
- **Example:** Connecting through an SBC to make outbound calls
- **Type:** Outbound/inbound call routing path

**SIP Proxy (Test Configuration):**
- **Purpose:** Where extensions register and send SIP messages
- **Used for:** Extension registration (REGISTER) and call setup (INVITE)
- **Example:** Your PBX (CUCM, FreePBX, etc.) where extensions need to register
- **Type:** Registration and call control endpoint

## Why They're Separate

### Different Use Cases

**Scenario 1: Extension Load Test**
- Extensions need to **register** to the PBX (SIP Proxy)
- Extensions make calls **through** the PBX
- Trunk might not be needed for this test type

**Scenario 2: Trunk Load Test**
- Calls go **through** the trunk to SBC
- Trunk handles authentication and routing
- Extensions might not be involved

**Scenario 3: Combined Test**
- Extensions register to PBX (SIP Proxy)
- PBX routes calls through trunk to SBC
- Both settings needed

### They Can Be the Same Device (But Different Roles)

**Example:**
- **PBX IP:** 192.168.1.100
- **Trunk Host:** 192.168.1.100 (same PBX, but configured as trunk)
- **SIP Proxy:** 192.168.1.100 (same PBX, but where extensions register)

Even if it's the same device, they serve different functions:
- Trunk = call routing path
- SIP Proxy = registration/call control endpoint

## Current Behavior

### What Happens Now

**For Extension Load Tests:**
1. Test asks for **SIP Proxy** settings
2. Extensions register to SIP Proxy (PBX)
3. Calls are made through SIP Proxy (PBX)
4. Trunk connection (if connected) may not be used

**For Trunk Tests:**
1. Test uses trunk configuration
2. Trunk handles call routing
3. SIP Proxy might be separate (or same as trunk host)

## The UX Issue

### Why This is Confusing

**User Expectation:**
- "I already connected a trunk to my PBX"
- "Why do I need to enter the same information again?"
- "Shouldn't the test use the connected trunk?"

**Current Reality:**
- Trunk and SIP Proxy are separate concepts
- Tests need SIP Proxy for extension registration
- Even if they point to the same device, both are needed

## Potential Solutions

### Option 1: Auto-Populate from Connected Trunk

**Improvement:**
- If trunk is connected, auto-fill SIP Proxy fields from trunk settings
- User can still override if needed
- Reduces redundant data entry

**Implementation:**
- When test type is selected, check for connected trunks
- Pre-fill SIP Proxy Host/Port/Transport from trunk
- Show message: "Pre-filled from connected trunk 'X'. Override if different."

### Option 2: Use Trunk as Default SIP Proxy

**Improvement:**
- If trunk is connected, use it as SIP Proxy by default
- Allow selection: "Use connected trunk as SIP Proxy" checkbox
- Only show SIP Proxy fields if not using trunk

**Implementation:**
- Add checkbox: "Use connected trunk as SIP Proxy"
- If checked, hide SIP Proxy fields
- Use trunk configuration for SIP Proxy

### Option 3: Clarify the Difference

**Improvement:**
- Add tooltips explaining difference
- Show examples when to use each
- Provide guidance based on test type

**Implementation:**
- Tooltip: "SIP Proxy is where extensions register. For Extension Load Tests, this is usually your PBX. Trunk is for external routing."
- Examples in UI
- Context-sensitive help

## Current Workaround

### For Extension Load Tests

**If trunk and SIP Proxy are the same device:**

1. **Note your trunk settings:**
   - Trunk Host: (e.g., 192.168.1.100)
   - Port: (e.g., 5060)
   - Transport: (e.g., UDP)

2. **Use same values for SIP Proxy:**
   - SIP Proxy Host: (same as trunk host)
   - Port: (same as trunk port)
   - Transport: (same as trunk transport)

3. **They can be identical - that's fine!**

### Quick Reference

| Setting | Trunk (Connections) | SIP Proxy (Test Config) |
|---------|-------------------|------------------------|
| **Purpose** | External call routing | Extension registration |
| **Example** | SBC gateway | PBX/CUCM |
| **Used for** | Outbound/inbound routing | REGISTER/INVITE messages |
| **Can be same?** | Yes, if same device | Yes, if same device |

## Recommendations

### Short Term (Now)

**Use this approach:**
1. If trunk and PBX are same device:
   - Copy trunk settings to SIP Proxy fields
   - Use identical values
   - This works fine!

2. If trunk and PBX are different:
   - Use PBX address for SIP Proxy
   - Use SBC address for trunk
   - They serve different purposes

### Long Term (Future Enhancement)

**UX Improvements:**
1. Auto-populate SIP Proxy from trunk
2. Add "Use trunk as SIP Proxy" option
3. Better tooltips and guidance
4. Context-aware defaults

## Common Scenarios

### Scenario A: Extension Load Test to PBX

**Setup:**
- Trunk: Connected to PBX (192.168.1.100)
- SIP Proxy: Same PBX (192.168.1.100)

**Action:**
- Use same values for both
- They point to same device but serve different roles

### Scenario B: Extension Load Test with External SBC

**Setup:**
- Trunk: Connected to SBC (10.0.0.100)
- SIP Proxy: PBX where extensions register (192.168.1.100)

**Action:**
- Use different values
- Extensions register to PBX
- Calls may route through SBC

### Scenario C: Trunk Load Test Only

**Setup:**
- Trunk: Connected to SBC (10.0.0.100)
- SIP Proxy: Not needed (no extensions)

**Action:**
- Trunk test may not need SIP Proxy
- Or SIP Proxy same as trunk host

## Technical Details

### Why Both Are Needed

**SIP Trunk:**
- Configured in Connections tab
- Persistent connection
- Handles trunk-level authentication
- Used for external routing

**SIP Proxy (in test):**
- Configured per test
- Used for extension-level operations
- Handles REGISTER/INVITE messages
- Used for call control

**Different PJSIP Accounts:**
- Trunk = trunk account
- Extensions = extension accounts
- Both need to know where to send messages

## Summary

**The Answer:**
- Trunk and SIP Proxy serve different purposes
- Trunk = external routing path
- SIP Proxy = registration/call control endpoint
- Even if same device, both configurations are needed

**The Workaround:**
- Copy trunk settings to SIP Proxy (if same device)
- Use identical values - this works fine
- They can point to the same device

**Future Improvement:**
- Auto-populate SIP Proxy from trunk
- Add option to use trunk as SIP Proxy
- Better UX to reduce confusion

---

**Key Takeaway:** Trunk connects you to external networks. SIP Proxy is where extensions register. For Extension Load Tests, you need SIP Proxy (where extensions register). If your trunk and PBX are the same device, use the same values - that's perfectly fine!

---

**Document Version:** 1.0  
**Last Updated:** January 2025

