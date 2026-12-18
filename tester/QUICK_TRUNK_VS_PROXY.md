# Quick Guide: Trunk vs SIP Proxy

## The Question
"Why does the test ask for SIP Proxy when I already have a trunk connected?"

## Quick Answer

**Trunk and SIP Proxy serve different purposes, even if they're the same device:**

- **Trunk** (Connections tab) = External call routing path
- **SIP Proxy** (Test config) = Where extensions register and send calls

## Simple Solution

**If your trunk and PBX are the same device:**

✅ **Just copy the same values!**
- SIP Proxy Host = Trunk Host
- SIP Proxy Port = Trunk Port  
- SIP Proxy Transport = Trunk Transport

This works perfectly fine - they can be identical!

## Why Both Are Needed

**Trunk:**
- Connects SIPUrge to SBC/external gateway
- Handles external routing
- Separate connection

**SIP Proxy:**
- Where extensions register (REGISTER messages)
- Where extensions send INVITE messages
- Needed for Extension Load Tests

## Example

**Your Setup:**
- Trunk Host: `192.168.1.100`
- Trunk Port: `5060`
- Trunk Transport: `UDP`

**For SIP Proxy (same values):**
- SIP Proxy Host: `192.168.1.100` ← Same!
- SIP Proxy Port: `5060` ← Same!
- SIP Proxy Transport: `UDP` ← Same!

**This is fine!** Even though they're the same device, they serve different roles in the system.

## Summary

- ✅ Trunk connected = Good for external routing
- ✅ SIP Proxy needed = For extension registration
- ✅ Can be same device = Use same values
- ✅ No problem = Just copy trunk settings to SIP Proxy fields

**TL;DR:** Copy your trunk settings to the SIP Proxy fields if they're the same device. Problem solved!

