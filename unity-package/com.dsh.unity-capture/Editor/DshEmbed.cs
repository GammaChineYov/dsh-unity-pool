// DSH Unity Bridge —— 内嵌会话窗口（P2）
//
// 谁在调：dsh-unity-pool host 的 POST /unity-pool/api/embed/open 经 umcp execute_code 调
//         DshCapture.DshEmbed.Open(sessionId, navUrl, windowId)；窗口自己带 ?dshEmbed= 自动桥接。
//
// 实现路线（换过一版，别退回去）：
//   原方案用 Microsoft.Web.WebView2.Core.dll 的托管封装（CoreWebView2Environment.CreateAsync），
//   在 Unity 2022.3 + Mono 下必崩：0xc0000374 STATUS_HEAP_CORRUPTION（ntdll），SDK 1.0.2210.55
//   与 1.0.4314.35 都一样。同一进程里只调 Loader 的纯原生导出却正常（实测返回
//   157.0.4341.60）⇒ 坏的是 Mono「托管对象当 COM 回调」(CCW) 那条路。
//   现方案：全 P/Invoke + 手工 vtable（GetFunctionPointerForDelegate 反向 P/Invoke），
//   不引用任何托管 WebView2 DLL，也不再随包分发那 687 KB。

using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using UnityEditor;
using UnityEngine;
using Debug = UnityEngine.Debug;

namespace DshCapture
{
    /// <summary>WebView2 最小原生互操作层（vtable 序号取自 WebView2.h 1.0.4314.35）。</summary>
    internal static class Wv2
    {
        public const string Loader = "WebView2Loader.dll";

        [DllImport(Loader, CharSet = CharSet.Unicode, ExactSpelling = true)]
        public static extern int CreateCoreWebView2EnvironmentWithOptions(
            string browserExecutableFolder, string userDataFolder, IntPtr environmentOptions, IntPtr completedHandler);

        [DllImport(Loader, CharSet = CharSet.Unicode, ExactSpelling = true, EntryPoint = "GetAvailableCoreWebView2BrowserVersionString")]
        public static extern int GetAvailableBrowserVersionString(string browserExecutableFolder, out IntPtr versionInfo);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr LoadLibraryW(string path);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateWindowExW(int exStyle, string className, string windowName,
            int style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyWindow(IntPtr hwnd);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hwnd, int cmd);

        [DllImport("user32.dll")]
        public static extern bool ScreenToClient(IntPtr hwnd, ref POINT pt);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

        public const int WS_CHILD = 0x40000000;
        public const int WS_VISIBLE = 0x10000000;
        public const int WS_CLIPCHILDREN = 0x02000000;
        public const int WS_CLIPSIBLINGS = 0x04000000;
        public const int WS_POPUP = unchecked((int)0x80000000);
        public const int WS_EX_NOACTIVATE = 0x08000000;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int GWL_EXSTYLE = -20;

        [DllImport("user32.dll", SetLastError = true)]
        public static extern int GetWindowLongW(IntPtr hwnd, int index);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern int SetWindowLongW(IntPtr hwnd, int index, int value);
        public const uint SWP_NOZORDER = 0x0004;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const int SW_HIDE = 0;
        public const int SW_SHOWNA = 8;

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left, Top, Right, Bottom;
            public RECT(int l, int t, int w, int h) { Left = l; Top = t; Right = l + w; Bottom = t + h; }
            public int Width { get { return Right - Left; } }
            public int Height { get { return Bottom - Top; } }
        }

        // ---- 委托签名（StdCall = COM 的 __stdcall） ----

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int QueryInterfaceFn(IntPtr self, ref Guid riid, out IntPtr ppv);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int RefFn(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int EnvCompletedFn(IntPtr self, int errorCode, IntPtr environment);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int ControllerCompletedFn(IntPtr self, int errorCode, IntPtr controller);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int CreateControllerFn(IntPtr self, IntPtr parentWindow, IntPtr handler);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int PutBoundsFn(IntPtr self, RECT rect);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int PutBoolFn(IntPtr self, int value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int GetPtrFn(IntPtr self, out IntPtr value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int NavigateFn(IntPtr self, [MarshalAs(UnmanagedType.LPWStr)] string uri);

        // ---- vtable ----

        public static T Fn<T>(IntPtr obj, int index) where T : class
        {
            if (obj == IntPtr.Zero) throw new InvalidOperationException("Fn: 接口指针为空");
            IntPtr vtbl = Marshal.ReadIntPtr(obj);
            if (vtbl == IntPtr.Zero) throw new InvalidOperationException("Fn: vtable 为空");
            IntPtr fn = Marshal.ReadIntPtr(vtbl, index * IntPtr.Size);
            if (fn == IntPtr.Zero) throw new InvalidOperationException("Fn: index " + index + " 为空");
            var d = Marshal.GetDelegateForFunctionPointer(fn, typeof(T));
            if (d == null) throw new InvalidOperationException("Fn: " + typeof(T).Name + " 委托创建失败 index=" + index);
            return (T)(object)d;
        }

        /// <summary>回调线程里先加引用，避免指针在跨线程投递途中被释放。</summary>
        public static void AddRef(IntPtr obj)
        {
            if (obj == IntPtr.Zero) return;
            try { Fn<RefFn>(obj, 1)(obj); } catch { }
        }

        public static void Release(IntPtr obj)
        {
            if (obj == IntPtr.Zero) return;
            try { Fn<RefFn>(obj, 2)(obj); } catch { }
        }

        static readonly List<object> KeepAlive = new List<object>();

        /// <summary>造一个只实现 IUnknown + 单个 Invoke 的 COM 对象（对象体 → vtable → 4 个 thunk）。</summary>
        public static IntPtr CreateHandler(Delegate invoke)
        {
            var qi = new QueryInterfaceFn(delegate (IntPtr self, ref Guid iid, out IntPtr ppv) { ppv = self; return 0; });
            var addRef = new RefFn(delegate (IntPtr self) { return 1; });
            var release = new RefFn(delegate (IntPtr self) { return 0; });

            IntPtr vtbl = Marshal.AllocHGlobal(IntPtr.Size * 4);
            Marshal.WriteIntPtr(vtbl, 0 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(qi));
            Marshal.WriteIntPtr(vtbl, 1 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(addRef));
            Marshal.WriteIntPtr(vtbl, 2 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(release));
            Marshal.WriteIntPtr(vtbl, 3 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(invoke));

            IntPtr obj = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(obj, vtbl);

            lock (KeepAlive)
            {
                KeepAlive.Add(qi); KeepAlive.Add(addRef); KeepAlive.Add(release); KeepAlive.Add(invoke);
                KeepAlive.Add(vtbl); KeepAlive.Add(obj);
            }
            return obj;
        }
    }

    /// <summary>内嵌会话窗的统一入口（静态，供 host / umcp execute_code 调用）。</summary>
    [InitializeOnLoad]
    public static class DshEmbed
    {
        public const string EntryVersion = "0.6.0";

        static readonly Dictionary<string, DshEmbedWindow> Windows = new Dictionary<string, DshEmbedWindow>();

        static DshEmbed()
        {
            Windows.Clear();
            EditorApplication.quitting += ShutdownAll;
        }

        // ---- 契约：三个静态入口 ----

        /// <summary>打开（或复用）会话窗口，返回 `dsh-embed:embed:&lt;windowId&gt;`。</summary>
        public static string Open(string sessionId, string url, string windowId)
        {
            try
            {
                if (string.IsNullOrEmpty(url)) return Fail("url 为空");
                if (string.IsNullOrEmpty(windowId)) return Fail("windowId 为空");

                string why;
                if (!CoreAvailable(out why)) return Fail(why);

                var win = GetOrCreateWindow(windowId);
                if (win == null) return Fail("创建 EditorWindow 失败");
                win.SetTarget(sessionId, url, windowId);
                win.Show();
                win.Focus();
                win.Repaint();
                return "dsh-embed:embed:" + windowId;
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DshEmbed] Open 失败: " + err);
                return Fail(err.GetType().Name + ": " + err.Message);
            }
        }

        public static string Close(string windowId)
        {
            try
            {
                var key = windowId ?? string.Empty;
                DshEmbedWindow win;
                bool closed = false;
                if (Windows.TryGetValue(key, out win) && win != null) { win.Close(); closed = true; }
                Windows.Remove(key);
                return "dsh-embed:closed:" + key + ":" + (closed ? "1" : "0");
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DshEmbed] Close 失败: " + err);
                return Fail(err.GetType().Name + ": " + err.Message);
            }
        }

        /// <summary>人读诊断。</summary>
        public static string List()
        {
            var sb = new StringBuilder();
            string why;
            sb.Append("core=").Append(CoreAvailable(out why) ? "yes" : "no(" + why + ")");
            sb.Append(" loader=").Append(LoaderPath() ?? "missing");
            sb.Append(" windows=").Append(Windows.Count);
            foreach (var kv in Windows)
            {
                if (kv.Value == null) continue;
                sb.Append("\n  ").Append(kv.Key).Append(" → ").Append(kv.Value.TargetUrl);
            }
            return sb.ToString();
        }

        /// <summary>JSON 诊断：能力 + 每个窗口的挂载/矩形状态（host 与自测都用它判定成功与否）。</summary>
        public static string Probe()
        {
            var sb = new StringBuilder();
            string why;
            sb.Append("{\"core\":").Append(CoreAvailable(out why) ? "true" : "false");
            sb.Append(",\"coreWhy\":").Append(why == null ? "null" : "\"" + why.Replace("\"", "'") + "\"");
            sb.Append(",\"loader\":\"").Append((LoaderPath() ?? "missing").Replace("\\", "/")).Append('"');
            sb.Append(",\"hwnd\":").Append(UnityMainWindow().ToInt64());
            sb.Append(",\"browser\":\"").Append(BrowserVersion ?? "?").Append('"');
            sb.Append(",\"windows\":[");
            bool first = true;
            foreach (var kv in Windows)
            {
                if (kv.Value == null) continue;
                if (!first) sb.Append(',');
                first = false;
                sb.Append(kv.Value.Diag());
            }
            sb.Append("]}");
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

        static void ShutdownAll()
        {
            foreach (var kv in new List<KeyValuePair<string, DshEmbedWindow>>(Windows))
            {
                try { if (kv.Value != null) kv.Value.Close(); } catch { }
            }
            Windows.Clear();
        }

        // ---- 依赖探测 ----

        /// <summary>Loader 是否随包存在（托管层已彻底不需要）。</summary>
        public static bool CoreAvailable(out string why)
        {
            why = null;
            if (!string.IsNullOrEmpty(LoaderPath())) return true;
            why = "缺 WebView2Loader.dll（Editor/Plugins/x86_64/）；本机运行时=" + (BrowserVersion ?? "未安装");
            return false;
        }

        /// <summary>本机 WebView2 运行时版本（纯原生，不创建环境）。</summary>
        public static string BrowserVersion
        {
            get
            {
                try
                {
                    IntPtr p;
                    int hr = Wv2.GetAvailableBrowserVersionString(null, out p);
                    if (hr != 0 || p == IntPtr.Zero) return null;
                    try { return Marshal.PtrToStringUni(p); }
                    finally { Marshal.FreeCoTaskMem(p); }
                }
                catch { return null; }
            }
        }

        internal static string LoaderPath()
        {
            var assets = Application.dataPath;
            var root = Path.GetDirectoryName(assets) ?? assets;
            var pkg = Path.Combine(root, "Packages/com.dsh.unity-capture/Editor/Plugins/x86_64/WebView2Loader.dll");
            if (File.Exists(pkg)) return pkg;
            var inAssets = Path.Combine(assets, "com.dsh.unity-capture/Editor/Plugins/x86_64/WebView2Loader.dll");
            if (File.Exists(inAssets)) return inAssets;
            return null;
        }

        internal static string UserDataDir(string windowId)
        {
            var dir = Path.Combine(Path.GetTempPath(), "dsh-webview2-" + (string.IsNullOrEmpty(windowId) ? "default" : windowId));
            try { Directory.CreateDirectory(dir); } catch { }
            return dir;
        }

        internal static IntPtr UnityMainWindow()
        {
            try { return System.Diagnostics.Process.GetCurrentProcess().MainWindowHandle; }
            catch { return IntPtr.Zero; }
        }

        /// <summary>Loader 不在默认搜索路径时按绝对路径预加载。</summary>
        internal static bool PreloadLoader()
        {
            try
            {
                var path = LoaderPath();
                if (string.IsNullOrEmpty(path)) return false;
                Wv2.LoadLibraryW(path);
                return true;
            }
            catch { return false; }
        }
    }

    /// <summary>
    /// 承载内嵌会话的停靠窗口。
    /// 结构：EditorWindow（Unity 自绘标题/边框）+ 自建子 HWND（host 位）+ WebView2 controller 挂在该子窗口上。
    /// 每帧把子 HWND 对齐到本窗口客户区，再把 controller.Bounds 设成子窗口客户区（0,0,w,h）。
    /// </summary>
    public class DshEmbedWindow : EditorWindow
    {
        string _sessionId;
        string _windowId;
        string _url;

        IntPtr _host;           // 自建子窗口（WebView2 的父窗口）
        IntPtr _env;
        IntPtr _controller;
        IntPtr _core;

        bool _mounting;
        bool _ready;
        string _error;

        // 承载窗口模式：true = 属于 Unity 主窗口的顶层弹出窗（flip-model 交换链下子窗口会被盖住）
        const bool TopLevelHost = true;

        Vector2 _rectPxOrigin;  // 客户区坐标（子窗口用）
        Vector2 _rectPxScreen;  // 屏幕坐标（顶层弹出窗用）
        Vector2 _rectPxSize;
        bool _rectValid;

        public string TargetUrl { get { return _url; } }

        public void SetTarget(string sessionId, string url, string windowId)
        {
            bool urlChanged = !string.Equals(_url, url, StringComparison.Ordinal);
            _sessionId = sessionId;
            _windowId = windowId;
            _url = url;
            if (urlChanged) _error = null;
            if (urlChanged) EditorApplication.delayCall += Mount;
            Repaint();
        }

        void OnEnable() { EditorApplication.update += Tick; }

        void OnBecameVisible()
        {
            if (_host != IntPtr.Zero) Wv2.ShowWindow(_host, Wv2.SW_SHOWNA);
        }

        void OnBecameInvisible()
        {
            if (_host != IntPtr.Zero) Wv2.ShowWindow(_host, Wv2.SW_HIDE);
        }

        void OnDisable()
        {
            EditorApplication.update -= Tick;
            Teardown();
            DshEmbed.Forget(_windowId);
        }

        void OnDestroy()
        {
            Teardown();
            DshEmbed.Forget(_windowId);
        }

        // ---- 诊断 ----

        public string Diag()
        {
            var sb = new StringBuilder();
            sb.Append("{\"windowId\":\"").Append(Esc(_windowId)).Append('"');
            sb.Append(",\"sessionId\":\"").Append(Esc(_sessionId)).Append('"');
            sb.Append(",\"url\":\"").Append(Esc(_url)).Append('"');
            sb.Append(",\"host\":").Append(_host.ToInt64());
            sb.Append(",\"hasEnv\":").Append(_env != IntPtr.Zero ? "true" : "false");
            sb.Append(",\"hasController\":").Append(_controller != IntPtr.Zero ? "true" : "false");
            sb.Append(",\"ready\":").Append(_ready ? "true" : "false");
            sb.Append(",\"error\":").Append(_error == null ? "null" : "\"" + Esc(_error) + "\"");
            sb.Append(",\"position\":[").Append(position.x).Append(',').Append(position.y).Append(',')
              .Append(position.width).Append(',').Append(position.height).Append(']');
            sb.Append(",\"pixelsPerPoint\":").Append(EditorGUIUtility.pixelsPerPoint);
            sb.Append(",\"hostRect\":[").Append(_rectPxOrigin.x).Append(',').Append(_rectPxOrigin.y).Append(',')
              .Append(_rectPxSize.x).Append(',').Append(_rectPxSize.y).Append(']');
            sb.Append(",\"topLevel\":").Append(TopLevelHost ? "true" : "false");
            sb.Append(",\"screenRect\":[").Append(_rectPxScreen.x).Append(',').Append(_rectPxScreen.y).Append(']');
            sb.Append(",\"rectValid\":").Append(_rectValid ? "true" : "false");
            if (_host != IntPtr.Zero)
            {
                Wv2.RECT wr;
                bool ok = Wv2.GetWindowRect(_host, out wr);
                sb.Append(",\"hostVisible\":").Append(Wv2.IsWindowVisible(_host) ? "true" : "false");
                sb.Append(",\"hostWinRect\":").Append(ok ? ("[" + wr.Left + "," + wr.Top + "," + wr.Width + "," + wr.Height + "]") : "null");
            }
            sb.Append('}');
            return sb.ToString();
        }

        static string Esc(string s)
        {
            if (string.IsNullOrEmpty(s)) return string.Empty;
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", " ");
        }

        // ---- 挂载流程（每步失败都写可读原因，绝不静默） ----

        void Mount()
        {
            if (_mounting) return;
            if (string.IsNullOrEmpty(_url)) return;

            string why;
            if (!DshEmbed.CoreAvailable(out why)) { _error = why; Repaint(); return; }
            DshEmbed.PreloadLoader();

            if (_controller != IntPtr.Zero) { Navigate(); return; }
            if (_env != IntPtr.Zero) { CreateController(); return; }

            IntPtr parent = DshEmbed.UnityMainWindow();
            if (parent == IntPtr.Zero) { _error = "取不到 Unity 主窗口句柄"; Repaint(); return; }

            if (_host == IntPtr.Zero)
            {
                // 先不带 WS_VISIBLE 建窗，随后 SW_SHOWNA 显示：出现时不抢 Unity 的焦点；
                // 之后用户点进来可以正常激活并输入（不能设 WS_EX_NOACTIVATE，否则键盘收不到）。
                int ex = TopLevelHost ? Wv2.WS_EX_TOOLWINDOW : 0;
                int style = TopLevelHost
                    ? (Wv2.WS_POPUP | Wv2.WS_CLIPCHILDREN)
                    : (Wv2.WS_CHILD | Wv2.WS_CLIPCHILDREN | Wv2.WS_CLIPSIBLINGS);
                _host = Wv2.CreateWindowExW(ex, "STATIC", "", style,
                    0, 0, 8, 8, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                if (_host == IntPtr.Zero)
                {
                    _error = "创建承载窗口失败 (err=" + Marshal.GetLastWin32Error() + ")";
                    Repaint();
                    return;
                }
                Wv2.ShowWindow(_host, Wv2.SW_SHOWNA);
            }

            _mounting = true;
            try
            {
                Debug.Log("[DshEmbed] stage=create-env dataDir=" + DshEmbed.UserDataDir(_windowId));
                IntPtr handler = Wv2.CreateHandler(new Wv2.EnvCompletedFn(OnEnvReady));
                int hr = Wv2.CreateCoreWebView2EnvironmentWithOptions(null, DshEmbed.UserDataDir(_windowId), IntPtr.Zero, handler);
                Debug.Log("[DshEmbed] stage=create-env hr=0x" + hr.ToString("X8"));
                if (hr != 0)
                {
                    _mounting = false;
                    _error = "创建 WebView2 环境失败 hr=0x" + hr.ToString("X8");
                    Repaint();
                }
            }
            catch (Exception err)
            {
                _mounting = false;
                _error = "挂载异常: " + err.Message;
                Debug.LogWarning("[DshEmbed] " + _error + "\n" + err);
                Repaint();
            }
        }

        /// <summary>回调可能来自 WebView2 自己的线程 —— 只记录指针，回主线程再往下走。</summary>
        int OnEnvReady(IntPtr self, int errorCode, IntPtr environment)
        {
            Debug.Log("[DshEmbed] stage=env-callback hr=0x" + errorCode.ToString("X8")
                + " env=0x" + environment.ToInt64().ToString("X"));
            if (errorCode != 0)
            {
                Post(delegate { _mounting = false; _error = "环境回调失败 hr=0x" + errorCode.ToString("X8"); Repaint(); });
                return 0;
            }
            Wv2.AddRef(environment);
            Post(delegate
            {
                _env = environment;
                string vt = "?";
                try { vt = "0x" + Marshal.ReadIntPtr(_env).ToInt64().ToString("X"); } catch (Exception e) { vt = "read-fail:" + e.GetType().Name; }
                Debug.Log("[DshEmbed] stage=env-ready ptr=0x" + _env.ToInt64().ToString("X") + " vtbl=" + vt + " version=" + (DshEmbed.BrowserVersion ?? "?"));
                CreateController();
            });
            return 0;
        }

        void CreateController()
        {
            if (_env == IntPtr.Zero || _host == IntPtr.Zero) return;
            try
            {
                IntPtr handler = Wv2.CreateHandler(new Wv2.ControllerCompletedFn(OnControllerReady));
                Debug.Log("[DshEmbed] stage=create-controller host=" + _host.ToInt64());
                int hr = Wv2.Fn<Wv2.CreateControllerFn>(_env, 3)(_env, _host, handler);
                Debug.Log("[DshEmbed] stage=create-controller hr=0x" + hr.ToString("X8"));
                if (hr != 0)
                {
                    _mounting = false;
                    _error = "创建视图失败 hr=0x" + hr.ToString("X8");
                    Repaint();
                }
            }
            catch (Exception err)
            {
                _mounting = false;
                _error = "创建视图异常: " + err.Message;
                Debug.LogWarning("[DshEmbed] " + err);
                Repaint();
            }
        }

        int OnControllerReady(IntPtr self, int errorCode, IntPtr controller)
        {
            if (errorCode != 0)
            {
                Post(delegate { _mounting = false; _error = "视图回调失败 hr=0x" + errorCode.ToString("X8"); Repaint(); });
                return 0;
            }
            Wv2.AddRef(controller);
            Post(delegate
            {
                _controller = controller;
                try
                {
                    Wv2.Fn<Wv2.PutBoolFn>(_controller, 4)(_controller, 1); // put_IsVisible
                    ApplyBounds(true);
                    IntPtr core;
                    int hr = Wv2.Fn<Wv2.GetPtrFn>(_controller, 25)(_controller, out core); // get_CoreWebView2
                    if (hr != 0 || core == IntPtr.Zero)
                    {
                        _mounting = false;
                        _error = "取 CoreWebView2 失败 hr=0x" + hr.ToString("X8");
                        Repaint();
                        return;
                    }
                    _core = core;
                    Navigate();
                    _ready = true;
                    _mounting = false;
                    _error = null;
                    Debug.Log("[DshEmbed] stage=navigated url=" + _url);
                    Repaint();
                }
                catch (Exception err)
                {
                    _mounting = false;
                    _error = "初始化视图异常: " + err.Message;
                    Repaint();
                }
            });
            return 0;
        }

        void Navigate()
        {
            if (_core == IntPtr.Zero || string.IsNullOrEmpty(_url)) return;
            try { Wv2.Fn<Wv2.NavigateFn>(_core, 5)(_core, _url); }
            catch (Exception err) { _error = "导航异常: " + err.Message; Repaint(); }
        }

        void ApplyBounds(bool force)
        {
            if (_controller == IntPtr.Zero || !_rectValid) return;
            int w = Mathf.RoundToInt(_rectPxSize.x);
            int h = Mathf.RoundToInt(_rectPxSize.y);
            if (w <= 0 || h <= 0) return;
            try { Wv2.Fn<Wv2.PutBoundsFn>(_controller, 6)(_controller, new Wv2.RECT(0, 0, w, h)); }
            catch (Exception err) { if (force) { _error = "设置矩形异常: " + err.Message; Repaint(); } }
        }

        // ---- 每帧对齐 ----

        void OnGUI()
        {
            // 必须先算矩形：_ready 时也要继续跟随窗口移动/缩放
            ComputeRect();

            if (_ready) return;

            GUILayout.Space(8);
            if (!string.IsNullOrEmpty(_error))
            {
                EditorGUILayout.HelpBox(_error, MessageType.Error);
                if (GUILayout.Button("重试挂载")) Mount();
            }
            else
            {
                EditorGUILayout.HelpBox(_mounting ? "正在挂载 WebView2…" : "等待挂载…", MessageType.Info);
            }
            EditorGUILayout.LabelField(string.IsNullOrEmpty(_sessionId) ? "（未指定会话）" : _sessionId, EditorStyles.miniLabel);
        }

        void ComputeRect()
        {
            // GUI 空间原点 → 屏幕坐标；Unity 的高 DPI 下 GUI 单位是"点"，乘 pixelsPerPoint 得物理像素
            Vector2 screenPoint = GUIUtility.GUIToScreenPoint(Vector2.zero);
            float pp = EditorGUIUtility.pixelsPerPoint;
            int px = Mathf.RoundToInt(screenPoint.x * pp);
            int py = Mathf.RoundToInt(screenPoint.y * pp);
            int w = Mathf.RoundToInt(position.width * pp);
            int h = Mathf.RoundToInt(position.height * pp);

            _rectPxScreen = new Vector2(px, py);
            var pt = new Wv2.POINT { X = px, Y = py };
            IntPtr main = DshEmbed.UnityMainWindow();
            if (main != IntPtr.Zero) Wv2.ScreenToClient(main, ref pt);

            _rectPxOrigin = new Vector2(pt.X, pt.Y);
            _rectPxSize = new Vector2(w, h);
            _rectValid = w > 0 && h > 0;
        }

        void Tick()
        {
            // 挂载是幂等的：无 env 建 env、无 controller 建 controller，已成为每帧兜底
            if (!_ready && string.IsNullOrEmpty(_error) && !_mounting
                && !string.IsNullOrEmpty(_url) && _controller == IntPtr.Zero) Mount();

            if (_host == IntPtr.Zero) return;
            if (!Wv2.IsWindow(_host)) { _host = IntPtr.Zero; _mounting = false; _ready = false; return; }
            if (!_rectValid) return;

            var origin = TopLevelHost ? _rectPxScreen : _rectPxOrigin;
            int x = Mathf.RoundToInt(origin.x);
            int y = Mathf.RoundToInt(origin.y);
            int w = Mathf.RoundToInt(_rectPxSize.x);
            int h = Mathf.RoundToInt(_rectPxSize.y);
            Wv2.SetWindowPos(_host, IntPtr.Zero, x, y, w, h, Wv2.SWP_NOZORDER | Wv2.SWP_NOACTIVATE);

            if (_controller != IntPtr.Zero) ApplyBounds(false);
        }

        // ---- 主线程投递 ----

        static readonly Queue<Action> Pending = new Queue<Action>();
        static bool _pumpInstalled;

        static void Post(Action action)
        {
            lock (Pending) Pending.Enqueue(action);
            if (_pumpInstalled) return;
            _pumpInstalled = true;
            EditorApplication.update += Pump;
        }

        static void Pump()
        {
            while (true)
            {
                Action next = null;
                lock (Pending) { if (Pending.Count > 0) next = Pending.Dequeue(); }
                if (next == null) return;
                try { next(); } catch (Exception err) { Debug.LogWarning("[DshEmbed] 回调执行异常: " + err); }
            }
        }

        // ---- 拆除 ----

        void Teardown()
        {
            try
            {
                if (_controller != IntPtr.Zero)
                {
                    try { Wv2.Fn<Wv2.RefFn>(_controller, 24)(_controller); } catch { } // Close
                    Wv2.Release(_controller);
                }
                if (_core != IntPtr.Zero) Wv2.Release(_core);
                if (_env != IntPtr.Zero) Wv2.Release(_env);
                if (_host != IntPtr.Zero) { Wv2.DestroyWindow(_host); }
            }
            catch { }
            _controller = IntPtr.Zero; _core = IntPtr.Zero; _env = IntPtr.Zero; _host = IntPtr.Zero;
            _ready = false; _mounting = false;
        }    }
}
