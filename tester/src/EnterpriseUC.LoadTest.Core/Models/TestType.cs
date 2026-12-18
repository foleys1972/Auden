namespace EnterpriseUC.LoadTest.Core.Models;

/// <summary>
/// Types of load tests that can be configured
/// </summary>
public enum TestType
{
    /// <summary>
    /// SIP PSTN Trunk test to an SBC (Session Border Controller)
    /// Tests trunk capacity and call handling through SBC
    /// </summary>
    SipPstnTrunkToSbc,
    
    /// <summary>
    /// Extension load test to a PBX like Cisco CUCM
    /// Tests extension registration and call handling
    /// </summary>
    ExtensionLoadTestToPbx,
    
    /// <summary>
    /// Private wire test (ARD/MRD/Hoot lines)
    /// Tests direct SIP private wires with audio playback and capture
    /// </summary>
    PrivateWireTest,
    
    /// <summary>
    /// Voice recording system test that mimics/emulates a CUCM cluster with JTAPI
    /// The application simulates CUCM call bridging and sends audio to real recording systems via BiB
    /// Tests recording system integration by mimicking CUCM cluster behavior
    /// </summary>
    VoiceRecordingSystemTest,
    
    /// <summary>
    /// Load extension tests to BT Trade SBC
    /// Tests BT trading turret extensions through Trade SBC
    /// </summary>
    BtTradeSbcExtensionTest,
    
    /// <summary>
    /// IPC Unigy Platform extension load test
    /// Tests extensions on IPC Unigy trading platform
    /// </summary>
    IpcUnigyPlatformTest,
    
    /// <summary>
    /// SIP Registration Stress Test
    /// Tests SIP registrar capacity with bulk registration/unregistration cycles
    /// </summary>
    SipRegistrationStressTest
}

