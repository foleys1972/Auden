# Private Wire Line Direction Configuration

## Question
**For direction of SIP private wire line configuration, do we need both incoming and outgoing, or just one?**

## Answer
**Each private wire line is configured for ONE direction only** (Inbound OR Outbound), not both.

## Explanation

### Single Direction Per Line
- **One line = One direction**
- Each `PrivateWireLine` has a `Direction` property that can be either:
  - `CallDirection.Inbound` - Line receives incoming calls
  - `CallDirection.Outbound` - Line makes outgoing calls

### If You Need Both Directions
If you need to test both incoming and outgoing calls, configure **two separate lines**:
1. **Line A**: `Direction = Outbound`, `DestinationUri = "sip:far-end@example.com"`
2. **Line B**: `Direction = Inbound` (no DestinationUri needed)

## Configuration Details

### Outbound Line Configuration
```csharp
var outboundLine = new PrivateWireLine
{
    LineNumber = "Line 1",
    LineUri = "sip:app-end@example.com",  // Application End URI
    Direction = CallDirection.Outbound,
    DestinationUri = "sip:far-end@example.com"  // REQUIRED for outbound
};
```

**Behavior**:
- Line initiates calls TO `DestinationUri`
- From header: Application End URI
- To header: Far End URI (DestinationUri)

### Inbound Line Configuration
```csharp
var inboundLine = new PrivateWireLine
{
    LineNumber = "Line 2",
    LineUri = "sip:app-end@example.com",  // Application End URI
    Direction = CallDirection.Inbound
    // DestinationUri NOT needed - calls come TO this line
};
```

**Behavior**:
- Line waits for incoming calls
- Calls come FROM the far end TO the Application End URI
- From header: Far End URI (from incoming INVITE)
- To header: Application End URI

## RFC 3261 Compliance

This design is RFC 3261 compliant:
- **Outbound**: Application sends INVITE with:
  - From: Application End URI
  - To: Far End URI (DestinationUri)
  - Contact: Application End URI
  
- **Inbound**: Application receives INVITE with:
  - From: Far End URI (from incoming message)
  - To: Application End URI
  - Contact: Application End URI (in response)

## Why Not Both Directions on One Line?

1. **Clarity**: Clear separation of test scenarios
2. **Simplicity**: Each line has a single, well-defined behavior
3. **Testing**: Easier to test and debug specific call directions
4. **Configuration**: Simpler configuration model
5. **Statistics**: Better tracking of inbound vs outbound test results

## Example: Testing Both Directions

If you need to test both directions between two endpoints:

```csharp
// Outbound line: Makes calls from App to Far End
var outbound = new PrivateWireLine
{
    LineNumber = "Outbound Line",
    LineUri = "sip:app@example.com",
    Direction = CallDirection.Outbound,
    DestinationUri = "sip:far-end@example.com"
};

// Inbound line: Receives calls from Far End to App
var inbound = new PrivateWireLine
{
    LineNumber = "Inbound Line",
    LineUri = "sip:app@example.com",  // Same Application End URI
    Direction = CallDirection.Inbound
    // No DestinationUri - waits for calls
};
```

## Summary

- ✅ **One line = One direction** (Inbound OR Outbound)
- ✅ **Two lines = Both directions** (if needed)
- ✅ **Outbound requires DestinationUri**
- ✅ **Inbound does NOT require DestinationUri**
- ✅ **RFC 3261 compliant**

