// DSH Unity Bridge —— 内嵌会话窗口（P2）
//
// 谁在调：dsh-unity-pool host 的 POST /unity-pool/api/embed/open 经 umcp 的 execute_code 调
//         DshCapture.DshEmbed.Open(sessionId, url, windowId)（三个参数都由宿主算好）。
// 为什么：web 上点「桥接」的意图是"让 Unity 打开这个会话的窗口"，而不是把浏览器标签当投递目标。
//         url 带 ?dshEmbed=<windowId> ⇒ 窗口里的 dsh 前端自动 acquire 桥接（一窗一会话）。
//
// 两条 transport（同一契约，能力不同）：
//   embed      —— WebView2 子 HWND 覆盖层，窗口是 Unity 里可停靠的 EditorWindow（默认，需 WebView2 托管 DLL）
//   app-window —— 降级：Edge --app 独立窗口（无地址栏）。功能等价（一样带 dshEmbed 自动桥接），只是不在 Unity 里
//
// 为什么用反射而不是直接引用 WebView2：
//   工程里没放 Microsoft.Web.WebView2.*.dll 时也必须能编译通过 —— 否则整个包挂掉，
//   连「发到 DSH 输入框」一起没了。反射让 WebView2 成为**运行时可选项**。
//
// 编译门：WinForms（承载 WebView2 必须）只在 .NET Framework API 级别下可用；
//   Api Compatibility Level = .NET Standard 2.1 的工程自动降级为 app-window，不会编译报错。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;
using Debug = UnityEngine.Debug;

namespace DshCapture
{
    /// <summary>内嵌会话窗的统一入口（静态，供 umcp execute_code 调用）。</summary>
    [InitializeOnLoad]
    public static class DshEmbed
    {
        public const string EntryVersion = "0.4.0";

        /// <summary>WebView2 托管层的程序集名（NuGet: Microsoft.Web.WebView2）。</summary>
        const string WinFormsAsm = "Microsoft.Web.WebView2.WinForms";
        const string CoreAsm = "Microsoft.Web.WebView2.Core";

        /// <summary>windowId → 已打开的窗口（同一 windowId 复用，避免重复开窗）。</summary>
        static readonly Dictionary<string, DshEmbedWindow> Windows = new Dictionary<string, DshEmbedWindow>();

        static DshEmbed()
        {
            // 域重载后 EditorWindow 可能已销毁，只清空引用表；静态构造里不碰 UnityEngine 对象
            Windows.Clear();
            EditorApplication.quitting += ShutdownAll;
        }

        // ---- 契约：三个静态入口 ----

        /// <summary>
        /// 打开（或复用）某个会话的窗口。
        /// 返回 `dsh-embed:&lt;transport&gt;:&lt;windowId&gt;`，宿主靠这个前缀判定成功与能力。
        /// </summary>
        public static string Open(string sessionId, string url, string windowId)
        {
            try
            {
                if (string.IsNullOrEmpty(url)) return Fail("url 为空");
                if (string.IsNullOrEmpty(windowId)) return Fail("windowId 为空");

                bool canEmbed = WebView2Available();
                string transport = canEmbed ? "embed" : "app-window";

                if (!canEmbed)
                {
                    // 降级：Edge/Chrome --app。也和内嵌一样带 dshEmbed 参数 ⇒ 前端自动桥接。
                    if (!OpenAppWindow(sessionId, url, windowId))
                        return Fail("WebView2 与 Edge/Chrome 都不可用，无法打开会话窗口");
                    return "dsh-embed:" + transport + ":" + windowId;
                }

                var win = GetOrCreateWindow(windowId);
                if (win == null) return Fail("创建 EditorWindow 失败");
                win.SetTarget(sessionId, url, windowId, transport);
                win.Show();
                win.Focus();
                return "dsh-embed:" + transport + ":" + windowId;
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DshEmbed] Open 失败: " + err);
                return Fail(err.GetType().Name + ": " + err.Message);
            }
        }

        /// <summary>关闭指定窗口（宿主 /embed/close 或用户点 Unity 菜单）。</summary>
        public static string Close(string windowId)
        {
            try
            {
                var key = windowId ?? string.Empty;
                DshEmbedWindow win;
                bool closed = false;
                if (Windows.TryGetValue(key, out win) && win != null)
                {
                    win.Close();
                    closed = true;
                }
                Windows.Remove(key);
                var proc = FindAppWindow(key);
                if (proc != null)
                {
                    if (!proc.HasExited) proc.Kill();
                    AppWindows.Remove(key);
                    closed = true;
                }
                return "dsh-embed:closed:" + key + ":" + (closed ? "1" : "0");
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DshEmbed] Close 失败: " + err);
                return Fail(err.GetType().Name + ": " + err.Message);
            }
        }

        /// <summary>诊断：列出当前打开的窗口与能力。</summary>
        public static string List()
        {
            var sb = new System.Text.StringBuilder();
            sb.Append("webview2=").Append(WebView2Available() ? "yes" : "no");
            sb.Append(" embed-windows=").Append(Windows.Count);
            sb.Append(" app-windows=").Append(AppWindows.Count);
            foreach (var kv in Windows)
            {
                if (kv.Value == null) continue;
                sb.Append("\n  ").Append(kv.Key).Append(" → ").Append(kv.Value.TargetUrl);
            }
            return sb.ToString();
        }

        static string Fail(string message) => "dsh-embed:error:0:" + message;

        // ---- 窗口登记 ----

        static DshEmbedWindow GetOrCreateWindow(string windowId)
        {
            DshEmbedWindow win;
            if (Windows.TryGetValue(windowId, out win) && win != null) return win;

            win = EditorWindow.GetWindow<DshEmbedWindow>(false, "DSH 会话", true);
            win.minSize = new Vector2(360f, 420f);
            Windows[windowId] = win;
            return win;
        }

        internal static void Forget(string windowId)
        {
            if (!string.IsNullOrEmpty(windowId)) Windows.Remove(windowId);
        }

        // ---- app-window 降级 ----

        sealed class AppWindowHandle
        {
            public Process Process;
            public string SessionId;
            public string Url;
        }

        static readonly Dictionary<string, AppWindowHandle> AppWindows = new Dictionary<string, AppWindowHandle>();

        static AppWindowHandle FindAppWindow(string windowId)
        {
            AppWindowHandle h;
            if (AppWindows.TryGetValue(windowId, out h))
            {
                if (h.Process != null && !h.Process.HasExited) return h;
                AppWindows.Remove(windowId);
            }
            return null;
        }

        static bool OpenAppWindow(string sessionId, string url, string windowId)
        {
            var existing = FindAppWindow(windowId);
            if (existing != null) return true; // 已经在跑，复用（前端会自己续桥接心跳）

            string exe = FindChromiumBrowser();
            if (string.IsNullOrEmpty(exe)) return false;

            string profile = Path.Combine(Path.GetTempPath(), "dsh-embed-" + Sanitize(windowId));
            Directory.CreateDirectory(profile);
            string args = "--app=" + Quote(url)
                + " --window-size=480,900 --user-data-dir=" + Quote(profile)
                + " --no-first-run --no-default-browser-check";
            var proc = Process.Start(new ProcessStartInfo(exe, args) { UseShellExecute = false });
            if (proc == null) return false;
            AppWindows[windowId] = new AppWindowHandle { Process = proc, SessionId = sessionId, Url = url };
            return true;
        }

        static string FindChromiumBrowser()
        {
            var roots = new[]
            {
                Environment.GetEnvironmentVariable("ProgramFiles(x86)"),
                Environment.GetEnvironmentVariable("ProgramFiles"),
                Environment.GetEnvironmentVariable("LOCALAPPDATA"),
            };
            var rels = new[]
            {
                @"Microsoft\Edge\Application\msedge.exe",
                @"Google\Chrome\Application\chrome.exe",
            };
            foreach (var root in roots)
            {
                if (string.IsNullOrEmpty(root)) continue;
                foreach (var rel in rels)
                {
                    var p = Path.Combine(root, rel);
                    if (File.Exists(p)) return p;
                }
            }
            return null;
        }

        static string Quote(string s) => "\"" + (s ?? string.Empty) + "\"";

        static string Sanitize(string s)
        {
            var sb = new System.Text.StringBuilder();
            foreach (char c in s ?? string.Empty)
                sb.Append(char.IsLetterOrDigit(c) || c == '-' || c == '_' ? c : '-');
            return sb.ToString();
        }

        // ---- WebView2 探测 ----

        static bool WebView2Available()
        {
            try
            {
                return Type.GetType("Microsoft.Web.WebView2.WinForms.WebView2, " + WinFormsAsm) != null
                    && Type.GetType("Microsoft.Web.WebView2.Core.CoreWebView2Environment, " + CoreAsm) != null;
            }
            catch
            {
                return false;
            }
        }

        static void ShutdownAll()
        {
            foreach (var kv in new List<KeyValuePair<string, DshEmbedWindow>>(Windows))
            {
                try { if (kv.Value != null) kv.Value.Close(); } catch { /* 退出路径不报 */ }
            }
            Windows.Clear();
            foreach (var kv in new List<KeyValuePair<string, AppWindowHandle>>(AppWindows))
            {
                try { if (kv.Value.Process != null && !kv.Value.Process.HasExited) kv.Value.Process.Kill(); } catch { /* 同上 */ }
            }
            AppWindows.Clear();
        }

        /// <summary>WebView2 用户数据目录（每个 windowId 一份，避免多窗抢同一个 profile 锁）。</summary>
        internal static string UserDataDir(string windowId)
        {
            var dir = Path.Combine(Path.GetTempPath(), "dsh-webview2-" + Sanitize(windowId));
            Directory.CreateDirectory(dir);
            return dir;
        }
    }

    /// <summary>
    /// 承载内嵌会话的停靠窗口。WebView2 必须挂 Win32 HWND，而 EditorWindow 不是 HWND ⇒
    /// 用「无边框 Form + SetParent 到 Unity 主窗口 + 每帧 SetWindowPos 对齐 EditorWindow.position」。
    /// </summary>
    public class DshEmbedWindow : EditorWindow
    {
        string _sessionId;
        string _windowId;
        string _transport = "embed";
        string _url;

        // 反射持有的 WinForms 对象（不引用类型 ⇒ 工程没装 WebView2 也能编译）
        object _form;
        object _webView;
        IntPtr _formHandle = IntPtr.Zero;
        bool _visible;
        string _error;

        public string TargetUrl => _url;

        public void SetTarget(string sessionId, string url, string windowId, string transport)
        {
            bool urlChanged = !string.Equals(_url, url, StringComparison.Ordinal);
            _sessionId = sessionId;
            _windowId = windowId;
            _transport = transport ?? "embed";
            _url = url;
            if (urlChanged) _error = null;
            // 只在 URL 真变了才（重新）导航：复用窗口时重复 Navigate 会把会话页面刷掉
            if (_transport == "embed" && urlChanged) EditorApplication.delayCall += EnsureWebView;
            Repaint();
        }

        void OnEnable()
        {
            EditorApplication.update += OnUpdate;
        }

        void OnDisable()
        {
            EditorApplication.update -= OnUpdate;
            DestroyWebView();
            DshEmbed.Forget(_windowId);
        }

        void OnDestroy()
        {
            DestroyWebView();
            DshEmbed.Forget(_windowId);
        }

        void OnGUI()
        {
            if (_transport == "embed" && _webView != null)
            {
                // 覆盖层遮住了客户区；只在尚未就绪时画一点提示，避免"全黑像卡死"
                if (Event.current.type == EventType.Repaint && !_visible)
                    EditorGUI.HelpBox(new Rect(8, 8, position.width - 16, 40), "正在挂载 WebView2…", MessageType.Info);
                return;
            }

            GUILayout.Space(8);
            EditorGUILayout.LabelField("DSH 会话（降级为外置窗口）", EditorStyles.boldLabel);
            EditorGUILayout.LabelField(string.IsNullOrEmpty(_sessionId) ? "（未指定会话）" : _sessionId, EditorStyles.miniLabel);
            if (!string.IsNullOrEmpty(_error)) EditorGUILayout.HelpBox(_error, MessageType.Warning);
            EditorGUILayout.HelpBox(
                "工程未放 WebView2 托管 DLL（或 API 兼容级别为 .NET Standard 2.1），无法在编辑器内嵌。\n"
                + "已尝试用 Edge/Chrome 的 --app 独立窗口打开同一个会话；功能等价，只是不在 Unity 里。",
                MessageType.Info);
            if (GUILayout.Button("再次尝试打开")) DshEmbed.Open(_sessionId, _url, _windowId);
            if (GUILayout.Button("复制会话地址")) EditorGUIUtility.systemCopyBuffer = _url ?? string.Empty;
        }

        // ---- WebView2 挂载（全反射） ----

        void EnsureWebView()
        {
            if (_webView != null) { Navigate(_url); return; }
            if (string.IsNullOrEmpty(_url)) return;

#if UNITY_EDITOR_WIN && (NET_4_6 || NET_UNITY_4_8)
            // WinForms 只在 .NET Framework API 级别下可用；.NET Standard 2.1 工程编译不到这段
            // （也会因为 WebView2 DLL 不存在而在 DshEmbed.WebView2Available 处降级）。
            try
            {
                var tCtrl = Type.GetType("Microsoft.Web.WebView2.WinForms.WebView2, " + "Microsoft.Web.WebView2.WinForms");
                var tEnv = Type.GetType("Microsoft.Web.WebView2.Core.CoreWebView2Environment, " + "Microsoft.Web.WebView2.Core");
                if (tCtrl == null || tEnv == null) { _error = "WebView2 托管 DLL 未加载"; return; }

                var form = new System.Windows.Forms.Form
                {
                    FormBorderStyle = System.Windows.Forms.FormBorderStyle.None,
                    TopLevel = false,
                    ShowInTaskbar = false,
                    StartPosition = System.Windows.Forms.FormStartPosition.Manual,
                    BackColor = System.Drawing.Color.FromArgb(30, 30, 30),
                };
                var ctrl = (System.Windows.Forms.Control)Activator.CreateInstance(tCtrl);
                ctrl.Dock = System.Windows.Forms.DockStyle.Fill;
                form.Controls.Add(ctrl);
                form.Show(); // 必须 Show 才建 HWND

                IntPtr unity = UnityMainWindow();
                if (unity != IntPtr.Zero) NativeMethods.SetParent(form.Handle, unity);

                _form = form;
                _webView = ctrl;
                _formHandle = form.Handle;

                // CoreWebView2Environment.CreateAsync(browserExecutableFolder, userDataFolder, options)
                var create = FindMethod(tEnv, "CreateAsync", 3);
                if (create == null) { _error = "CreateAsync 签名不匹配（WebView2 SDK 版本过新/过旧）"; return; }
                var task = (Task)create.Invoke(null, new object[] { null, DshEmbed.UserDataDir(_windowId ?? "default"), null });
                task.ContinueWith(t =>
                {
                    try
                    {
                        var result = t.GetType().GetProperty("Result").GetValue(t);
                        var ensure = FindMethod(tCtrl, "EnsureCoreWebView2Async", 1);
                        var t2 = (Task)ensure.Invoke(ctrl, new[] { result });
                        t2.ContinueWith(_ =>
                        {
                            EditorApplication.delayCall += () =>
                            {
                                Navigate(_url);
                                SyncRect(true);
                                Repaint();
                            };
                        });
                    }
                    catch (Exception err)
                    {
                        var msg = (err.InnerException ?? err).Message;
                        EditorApplication.delayCall += () => { _error = "WebView2 初始化失败: " + msg; Repaint(); };
                    }
                });
            }
            catch (Exception err)
            {
                _error = "WebView2 挂载异常: " + (err.InnerException ?? err).Message;
                Debug.LogWarning("[DshEmbed] " + _error);
            }
#else
            _error = "非 Windows 平台，编辑器内嵌不可用";
#endif
        }

        static MethodInfo FindMethod(Type type, string name, int paramCount)
        {
            foreach (var m in type.GetMethods(BindingFlags.Public | BindingFlags.Static | BindingFlags.Instance))
            {
                if (m.Name == name && m.GetParameters().Length == paramCount) return m;
            }
            return null;
        }

        void Navigate(string url)
        {
            if (_webView == null || string.IsNullOrEmpty(url)) return;
            try
            {
                var prop = _webView.GetType().GetProperty("Source");
                if (prop != null) prop.SetValue(_webView, new Uri(url));
            }
            catch (Exception err)
            {
                _error = "导航失败: " + (err.InnerException ?? err).Message;
            }
        }

        void DestroyWebView()
        {
            try
            {
                var disp = _form as IDisposable;
                if (disp != null) disp.Dispose();
            }
            catch { /* 关闭路径不报 */ }
            _form = null;
            _webView = null;
            _formHandle = IntPtr.Zero;
            _visible = false;
        }

        // ---- 矩形 / 可见性同步 ----

        void OnUpdate()
        {
            if (_formHandle == IntPtr.Zero) return;
            SyncRect(false);
        }

        /// <summary>
        /// 把覆盖层钉到 EditorWindow 的客户区。Unity 的 position 是 GUI 坐标（左上原点、单位点），
        /// Win32 是屏幕像素 ⇒ 需要主窗口客户区原点 + pixelsPerPoint 换算。
        /// 注意：子 HWND 永远浮在 Unity 绘制之上，所以窗口不可见/被关时必须 Hide。
        /// </summary>
        void SyncRect(bool force)
        {
            if (_formHandle == IntPtr.Zero) return;
            bool shouldShow = _webView != null && !float.IsNaN(position.width) && position.width > 4f && position.height > 4f;
            if (!shouldShow)
            {
                if (_visible || force) { NativeMethods.ShowWindow(_formHandle, NativeMethods.SW_HIDE); _visible = false; }
                return;
            }

            IntPtr unity = UnityMainWindow();
            if (unity == IntPtr.Zero) return;

            float scale = EditorGUIUtility.pixelsPerPoint <= 0f ? 1f : EditorGUIUtility.pixelsPerPoint;
            var origin = new NativeMethods.POINT { X = 0, Y = 0 };
            NativeMethods.ClientToScreen(unity, ref origin);

            var r = position;
            int x = origin.X + Mathf.RoundToInt(r.x * scale);
            int y = origin.Y + Mathf.RoundToInt(r.y * scale);
            int w = Mathf.Max(1, Mathf.RoundToInt(r.width * scale));
            int h = Mathf.Max(1, Mathf.RoundToInt(r.height * scale));

            NativeMethods.SetWindowPos(_formHandle, NativeMethods.HWND_TOP, x, y, w, h,
                NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW);
            _visible = true;
        }

        static IntPtr UnityMainWindow()
        {
            try
            {
                var proc = Process.GetCurrentProcess();
                if (proc.MainWindowHandle != IntPtr.Zero) return proc.MainWindowHandle;
            }
            catch { /* fallthrough */ }
            return NativeMethods.GetForegroundWindow();
        }
    }

    static class NativeMethods
    {
        public const int SW_HIDE = 0;
        public static readonly IntPtr HWND_TOP = IntPtr.Zero;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }

        [DllImport("user32.dll")]
        public static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();
    }
}
