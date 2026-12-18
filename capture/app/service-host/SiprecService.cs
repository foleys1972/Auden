// Windows service host for SIPRec nodes. Built with the .NET Framework compiler that ships with Windows:
//   csc /target:exe /out:siprec-service.exe /reference:System.ServiceProcess.dll SiprecService.cs
//
//   siprec-service.exe <instance> [dataDir]            run as the Windows service "SIPRec-<instance>" (sc.exe binPath)
//   siprec-service.exe <instance> [dataDir] --console  run in a console window (testing)
//
// Starts "siprec-node.exe run --instance <instance>" from the same folder, writes its output to
// <dataDir>\nodes\<instance>\logs\node.log (rotated at 20 MB, 5 kept), restarts it if it exits (5 s, growing to
// 60 s while it keeps failing), and on stop closes its stdin so it shuts down cleanly (calls closed and kept).
using System;
using System.Diagnostics;
using System.IO;
using System.ServiceProcess;
using System.Text;
using System.Threading;

public class SiprecService : ServiceBase
{
    readonly string instance, dataDir, exeDir, logDir, logFile;
    readonly object logLock = new object();
    volatile bool stopping;
    Process child;
    Thread watcher;
    const long MaxLog = 20L * 1024 * 1024;

    public SiprecService(string instance, string dataDir)
    {
        this.instance = instance;
        this.dataDir = dataDir ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "SIPRec");
        ServiceName = "SIPRec-" + instance;
        CanStop = true;
        CanShutdown = true;
        exeDir = Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location);
        logDir = Path.Combine(this.dataDir, "nodes", instance, "logs");
        logFile = Path.Combine(logDir, "node.log");
    }

    public static int Main(string[] args)
    {
        if (args.Length < 1) { Console.Error.WriteLine("usage: siprec-service <instance> [dataDir] [--console]"); return 2; }
        string data = args.Length > 1 && !args[1].StartsWith("--") ? args[1] : null;
        var svc = new SiprecService(args[0], data);
        if (Array.IndexOf(args, "--console") >= 0)
        {
            svc.Begin();
            Console.WriteLine("SIPRec node '" + args[0] + "' running (log: " + svc.logFile + "). Press Enter to stop.");
            Console.ReadLine();
            svc.End();
            return 0;
        }
        ServiceBase.Run(svc);
        return 0;
    }

    protected override void OnStart(string[] args) { Begin(); }
    protected override void OnStop() { RequestAdditionalTime(40000); End(); }
    protected override void OnShutdown() { End(); }

    void Begin()
    {
        Directory.CreateDirectory(logDir);
        Log("service starting");
        watcher = new Thread(Watch) { IsBackground = true, Name = "watcher" };
        watcher.Start();
    }

    void End()
    {
        stopping = true;
        Log("service stopping: asking the node to shut down cleanly");
        var c = child;
        if (c != null)
        {
            try { if (!c.HasExited) c.StandardInput.Close(); } catch { }
            try { if (!c.WaitForExit(30000)) { Log("node did not stop within 30 s: ending it"); c.Kill(); } } catch { }
        }
        Log("service stopped");
    }

    void Watch()
    {
        int delay = 5000;
        while (!stopping)
        {
            var started = DateTime.UtcNow;
            try
            {
                var psi = new ProcessStartInfo(Path.Combine(exeDir, "siprec-node.exe"),
                    "run --instance " + instance + " --data \"" + dataDir + "\"")
                {
                    UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = exeDir,
                    RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
                    StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
                };
                psi.EnvironmentVariables["SIPREC_SERVICE"] = "1";
                child = new Process { StartInfo = psi };
                child.OutputDataReceived += (s, e) => { if (e.Data != null) Write(e.Data); };
                child.ErrorDataReceived += (s, e) => { if (e.Data != null) Write(e.Data); };
                child.Start();
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                Log("node started (pid " + child.Id + ")");
                child.WaitForExit();
                if (stopping) break;
                Log("node exited with code " + child.ExitCode + "; restarting in " + (delay / 1000) + " s");
            }
            catch (Exception ex)
            {
                Log("could not start the node: " + ex.Message + "; retrying in " + (delay / 1000) + " s");
            }
            // ran a while: restart quickly; keeps failing: back off to a minute
            delay = (DateTime.UtcNow - started).TotalSeconds > 60 ? 5000 : Math.Min(delay * 2, 60000);
            for (int i = 0; i < delay / 250 && !stopping; i++) Thread.Sleep(250);
        }
    }

    void Log(string msg)
    {
        Write("{\"level\":30,\"time\":" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + ",\"msg\":\"[service] " + msg.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}");
    }

    void Write(string line)
    {
        lock (logLock)
        {
            try
            {
                var fi = new FileInfo(logFile);
                if (fi.Exists && fi.Length > MaxLog)
                {
                    for (int i = 4; i >= 1; i--)
                    {
                        string a = logFile + "." + i, b = logFile + "." + (i + 1);
                        if (File.Exists(b)) File.Delete(b);
                        if (File.Exists(a)) File.Move(a, b);
                    }
                    File.Move(logFile, logFile + ".1");
                }
                File.AppendAllText(logFile, line + Environment.NewLine, new UTF8Encoding(false));
            }
            catch { }
        }
    }
}
