using System;
using System.IO;
using System.Runtime.InteropServices;

namespace EnterpriseUC.LoadTest.SIP.PJSIP;

/// <summary>
/// P/Invoke bindings for PJSIP 2.14 native library
/// </summary>
public static class PJSIPNative
{
    private const string PJSIP_LIB = "pjsua2";
    
    static PJSIPNative()
    {
        // Initialize native library loading
        // On Windows: pjsua2.dll
        // On Linux: libpjsua2.so
        // On macOS: libpjsua2.dylib
    }

    public static bool TryLoadNativeLibrary(out string? error)
    {
        error = null;

        try
        {
            if (NativeLibrary.TryLoad(PJSIP_LIB, out var handle))
            {
                NativeLibrary.Free(handle);
                return true;
            }

            var baseDir = AppContext.BaseDirectory;
            string[] candidatePaths;

            if (OperatingSystem.IsWindows())
            {
                candidatePaths = new[]
                {
                    Path.Combine(baseDir, "pjsua2.dll"),
                    Path.Combine(baseDir, "pjsua2", "pjsua2.dll"),
                };
            }
            else if (OperatingSystem.IsLinux())
            {
                candidatePaths = new[]
                {
                    Path.Combine(baseDir, "libpjsua2.so"),
                    Path.Combine(baseDir, "pjsua2", "libpjsua2.so"),
                };
            }
            else if (OperatingSystem.IsMacOS())
            {
                candidatePaths = new[]
                {
                    Path.Combine(baseDir, "libpjsua2.dylib"),
                    Path.Combine(baseDir, "pjsua2", "libpjsua2.dylib"),
                };
            }
            else
            {
                candidatePaths = Array.Empty<string>();
            }

            foreach (var candidate in candidatePaths)
            {
                if (!File.Exists(candidate))
                {
                    continue;
                }

                if (NativeLibrary.TryLoad(candidate, out handle))
                {
                    NativeLibrary.Free(handle);
                    return true;
                }
            }

            error = $"Native PJSIP library '{PJSIP_LIB}' could not be loaded. " +
                    $"Expected the library to be available on the process search path or copied to the output folder. " +
                    $"On Windows, place 'pjsua2.dll' under 'libs\\pjsip\\' so it is copied to the build output. " +
                    $"App base directory: {baseDir}";
            return false;
        }
        catch (Exception ex)
        {
            error = $"Error while loading native PJSIP library '{PJSIP_LIB}': {ex.Message}";
            return false;
        }
    }
    
    // PJSIP Account configuration
    [StructLayout(LayoutKind.Sequential)]
    public struct AccountConfig
    {
        public IntPtr idUri;
        public IntPtr registrarUri;
        public int publishEnabled;
        public int unregWaitMsec;
    }
    
    // PJSIP Call Info
    [StructLayout(LayoutKind.Sequential)]
    public struct CallInfo
    {
        public int id;
        public IntPtr localUri;
        public IntPtr remoteUri;
        public IntPtr callIdString;
        public int state;
        public int lastStatusCode;
        public IntPtr lastReason;
    }
    
    // PJSIP Media Info
    [StructLayout(LayoutKind.Sequential)]
    public struct MediaInfo
    {
        public int type;
        public IntPtr dir;
        public IntPtr status;
    }
    
    // Account operations
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_acc_add(IntPtr accConfig, out int accId);
    
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_acc_del(int accId);
    
    // Call operations
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_call_make_call(
        int accId,
        [MarshalAs(UnmanagedType.LPStr)] string destUri,
        IntPtr callSetting,
        IntPtr userData,
        out int callId);
    
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_call_answer(int callId, int code, IntPtr reason, IntPtr msgData);
    
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_call_hangup(int callId, int code, IntPtr reason, IntPtr msgData);
    
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_call_get_info(int callId, out CallInfo callInfo);
    
    // Media operations
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_call_get_media_info(int callId, int mediaIdx, out MediaInfo mediaInfo);
    
    // Library initialization
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_init(IntPtr uaConfig, IntPtr logConfig, IntPtr mediaConfig);
    
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_start();
    
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_destroy();
    
    // Transport
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern int pjsua_transport_create(
        int type,
        IntPtr cfg,
        out int transportId);
    
    // Error handling
    [DllImport(PJSIP_LIB, CallingConvention = CallingConvention.Cdecl)]
    public static extern IntPtr pj_strerror(int status);
    
    // Note: This is a simplified P/Invoke layer. 
    // Full implementation would require comprehensive bindings for all PJSIP functions.
    // Consider using pjsua2 C++ wrapper classes via C++/CLI or generating bindings.
}

