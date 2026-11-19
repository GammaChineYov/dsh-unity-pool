using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using UnityEditor;
using UnityEngine;

/// <summary>
/// GUI 编辑器自动自测。两种模式（改 ProbeOnly 切换）：
///   1) ProbeOnly=true  —— 只跑 RawCcwProbe（手搓 vtable 调 Loader），不碰托管封装；
///   2) ProbeOnly=false —— 完整走 DshEmbed.Open，验证真窗口。
/// 结果写 <see cref="ReportPath"/>，截图落 <see cref="ShotPath"/>。
/// </summary>
[InitializeOnLoad]
public static class DshEmbedGuiTest
{
    public const bool ProbeOnly = false;

    public const string ReportPath = @"C:\Users\PC\dsh-embed-report.json";
    public const string ShotPath = @"C:\Users\PC\dsh-embed-shot.png";

    static double _startAt;
    static double _nextProbe;
    static int _phase;
    static readonly StringBuilder Trace = new StringBuilder();

    static DshEmbedGuiTest()
    {
        if (Application.isBatchMode) return;
        _startAt = EditorApplication.timeSinceStartup + 4.0;
        _nextProbe = _startAt + 1.0;
        EditorApplication.update += Tick;
    }

    static void Tick()
    {
        if (_phase == 2) return;
        double now = EditorApplication.timeSinceStartup;

        if (_phase == 0)
        {
            if (now < _startAt) return;
            _phase = 1;
            string cw;
            Line("coreAvail=" + DshCapture.DshEmbed.CoreAvailable(out cw) + " why=" + (cw ?? "-"));
            Line("loaderOnly=" + TryLoaderExport());
            if (ProbeOnly)
            {
                RawCcwProbe.Start();
                Line("rawprobe-started");
            }
            else
            {
                Line("open=" + DshCapture.DshEmbed.Open("selftest", "http://127.0.0.1:3080/", "embed-selftest"));
            }
            return;
        }

        if (now < _nextProbe) return;
        _nextProbe = now + 1.0;

        if (ProbeOnly)
        {
            Line("rawprobe " + RawCcwProbe.Report());
            if (!RawCcwProbe.Done && now - _startAt < 30.0) return;
            Finish("\"mode\":\"rawprobe\",\"raw\":" + Quote(RawCcwProbe.Report()));
            return;
        }

        string probe = DshCapture.DshEmbed.Probe();
        Line("probe " + probe);
        bool ready = probe.Contains("\"ready\":true");
        bool errored = probe.Contains("\"error\":\"");
        if (!ready && !errored && now - _startAt < 25.0) return;
        Finish("\"mode\":\"embed\",\"ready\":" + (ready ? "true" : "false") + ",\"probe\":" + probe);
    }

    static void Finish(string payload)
    {
        _phase = 2;
        EditorApplication.update -= Tick;

        string shot = TryCapture();
        var sb = new StringBuilder();
        sb.Append("{\n  ").Append(payload).Append(",\n");
        sb.Append("  \"screenshot\": ").Append(Quote(shot)).Append(",\n");
        sb.Append("  \"trace\": [\n");
        var lines = Trace.ToString().Split('\n');
        for (int i = 0; i < lines.Length; i++)
        {
            if (lines[i].Length == 0) continue;
            sb.Append("    ").Append(Quote(lines[i]));
            sb.Append(i == lines.Length - 1 ? "\n" : ",\n");
        }
        sb.Append("  ]\n}\n");

        try { File.WriteAllText(ReportPath, sb.ToString(), new UTF8Encoding(false)); }
        catch (Exception e) { Debug.LogError("[GUI-TEST] 写报告失败: " + e.Message); }

        Debug.Log("[GUI-TEST] done shot=" + shot);
        EditorApplication.Exit(0);
    }

    static string Quote(string s)
    {
        var x = (s ?? string.Empty).Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ");
        return "\"" + x + "\"";
    }

    static void Line(string s)
    {
        Trace.Append(s.Replace("\r", " ").Replace("\n", " ")).Append('\n');
        Debug.Log("[GUI-TEST] " + s);
    }

    /// <summary>只调 Loader 的纯原生导出（无 COM、无托管回调），用于区分「Loader 坏」和「CCW 坏」。</summary>
    static string TryLoaderExport()
    {
        try
        {
            var t = Type.GetType("Microsoft.Web.WebView2.Core.CoreWebView2Environment, Microsoft.Web.WebView2.Core");
            if (t == null) return "type-missing";
            MethodInfo m = null;
            foreach (var cand in t.GetMethods(BindingFlags.Public | BindingFlags.Static))
            {
                if (cand.Name != "GetAvailableBrowserVersionString") continue;
                m = cand; break;
            }
            if (m == null) return "method-missing";
            var args = new object[m.GetParameters().Length];
            if (args.Length > 0) args[0] = null;
            return "ok:" + (string)m.Invoke(null, args);
        }
        catch (Exception e)
        {
            return "throw:" + (e.InnerException ?? e).GetType().Name + ":" + (e.InnerException ?? e).Message;
        }
    }

    // ---- 截图：Unity 主窗口矩形 → PNG ----

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT r);

    static string TryCapture()
    {
        try
        {
            IntPtr hwnd = System.Diagnostics.Process.GetCurrentProcess().MainWindowHandle;
            if (hwnd == IntPtr.Zero) return "no-hwnd";
            RECT r;
            if (!GetWindowRect(hwnd, out r)) return "no-rect";
            int w = r.Right - r.Left, h = r.Bottom - r.Top;
            if (w <= 0 || h <= 0) return "bad-rect";

            using (var bmp = new System.Drawing.Bitmap(w, h))
            {
                using (var g = System.Drawing.Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen(r.Left, r.Top, 0, 0, new System.Drawing.Size(w, h));
                }
                bmp.Save(ShotPath, System.Drawing.Imaging.ImageFormat.Png);
            }
            Line("shot=" + ShotPath + " rect=" + r.Left + "," + r.Top + "," + w + "x" + h);
            return ShotPath;
        }
        catch (Exception e)
        {
            Line("shot-failed " + e.GetType().Name + ": " + e.Message);
            return "error:" + e.Message;
        }
    }
}
