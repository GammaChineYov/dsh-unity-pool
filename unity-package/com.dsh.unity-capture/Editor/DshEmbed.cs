// DSH Unity Bridge —— 内嵌会话窗口（P2）
//
// 谁在调：dsh-unity-pool host 的 POST /unity-pool/api/embed/open 经 umcp execute_code 调
//         DshCapture.DshEmbed.Open(sessionId, url, windowId)（三个参数都由宿主算好）。
// 为什么：web 上点「桥接」的意图是"让 Unity 打开这个会话的窗口"，而不是把浏览器标签当投递目标。
//         url 带 ?dshEmbed=<windowId> ⇒ 窗口里的 dsh 前端自动 acquire 桥接（一窗一会话）。
//
// 承载方式（2026-11-19 第二轮，弃用 WinForms 与 Edge 外挂）：
//   WebView2 **Core 层**直接挂到可停靠 EditorWindow 上：
//     CoreWebView2Environment.CreateAsync(null, userData, null)
//       → env.CreateCoreWebView2ControllerAsync(Unity 主窗口 HWND)
//         → controller.Bounds = EditorWindow 矩形（物理像素）
//         → controller.CoreWebView2.Navigate(url)
//   不建 Form、不 SetParent、不起独立窗口 —— 就是编辑器里的一块视图，点它不切应用。
//
// 为什么能这么做（本文件最重要的两条约束，别改回去）：
//   1. 工程 API 兼容级别是 **.NET Standard 2.1**（P4/P2 实测），编译期引用集只有 netstandard.dll，
//      **没有 System.Windows.Forms** ⇒ 任何 WinForms 方案都编译不过。而 Core.dll 的引用表只有
//      mscorlib / System / System.Core / System.Drawing（全部有 compat shim）⇒ Core 层可用。
//   2. 全反射：不 using WebView2 任何类型。这样 DLL 缺失时是"运行时报一条可读错误"，
//      而不是让整个包编译失败、连「发到 DSH 输入框」一起废掉。
//
// 依赖（随包分发，别删）：
//   Editor/Plugins/Microsoft.Web.WebView2.Core.dll   （NuGet net45 版，引用表已核实）
//   Editor/Plugins/x86_64/WebView2Loader.dll         （NuGet build/native/x64）
//   运行时本体（Evergreen Runtime）本机已装 157.0.4341.60。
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
        public const string EntryVersion = "0.5.0";

        const string CoreAsm = "Microsoft.Web.WebView2.Core";
        const string EnvTypeName = "Microsoft.Web.WebView2.Core.CoreWebView2Environment, " + CoreAsm;

        static readonly Dictionary<string, DshEmbedWindow> Windows = new Dictionary<string, DshEmbedWindow>();

        static DshEmbed()
        {
            Windows.Clear();
            EditorApplication.quitting += ShutdownAll;
        }

        // ---- 契约：三个静态入口 ----

        /// <summary>
        /// 打开（或复用）某个会话的窗口，返回 `dsh-embed:embed:&lt;windowId&gt;`。
        /// 失败返回 `dsh-embed:error:0:&lt;原因&gt;`（宿主靠前缀判定，不会把失败当成功）。
        /// </summary>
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

        /// <summary>关闭指定窗口。</summary>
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
                return "dsh-embed:closed:" + key + ":" + (closed ? "1" : "0");
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DshEmbed] Close 失败: " + err);
                return Fail(err.GetType().Name + ": " + err.Message);
            }
        }

        /// <summary>诊断：能力 + 依赖位置 + 已开窗口。</summary>
        public static string List()
        {
            var sb = new System.Text.StringBuilder();
            string why;
            sb.Append("core=").Append(CoreAvailable(out why) ? "yes" : "no(" + why + ")");
            sb.Append(" loader=").Append(FindLoaderPath() ?? "missing");
            sb.Append(" coreDll=").Append(FindAssetByFileName("Microsoft.Web.WebView2.Core.dll") ?? "missing");
            sb.Append(" windows=").Append(Windows.Count);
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

        static void ShutdownAll()
        {
            foreach (var kv in new List<KeyValuePair<string, DshEmbedWindow>>(Windows))
            {
                try { if (kv.Value != null) kv.Value.Close(); } catch { /* 退出路径不报 */ }
            }
            Windows.Clear();
        }

        // ---- 依赖探测 ----

        /// <summary>Core 托管层是否可加载（只解析类型，不实例化）。</summary>
        public static bool CoreAvailable(out string why)
        {
            why = null;
            if (Type.GetType(EnvTypeName) != null) return true;

            // 类型解析失败时再显式从磁盘加载一次（Unity 理应已自动引用 Plugins 下的托管 DLL）
            var path = FindAssetByFileName("Microsoft.Web.WebView2.Core.dll");
            if (!string.IsNullOrEmpty(path))
            {
                try
                {
                    Assembly.LoadFrom(ToAbsolute(path));
                    if (Type.GetType(EnvTypeName) != null) return true;
                }
                catch (Exception err)
                {
                    why = "加载 Core.dll 失败: " + err.Message;
                    return false;
                }
            }
            why = "未找到 " + CoreAsm + ".dll（应在 Editor/Plugins 下）；内嵌窗口需要它";
            return false;
        }

        /// <summary>
        /// 预加载 WebView2Loader.dll：Core.dll 内部用 DllImport("WebView2Loader.dll") 找它，
        /// 只靠 Unity 的插件搜索路径不可靠；这里按绝对路径 Load 一次（同名模块已加载时
        /// Windows 的 LoadLibrary 会直接复用）。
        /// </summary>
        internal static bool PreloadLoader()
        {
            var rel = FindLoaderPath();
            if (string.IsNullOrEmpty(rel)) return false;
            try
            {
                var abs = ToAbsolute(rel);
                if (!File.Exists(abs)) return false;
                // netstandard2.1 的引用集里没有 System.Runtime.InteropServices.NativeLibrary，
                // 直接用 Win32 LoadLibraryW（同名模块已加载时系统会复用句柄）。
                var h = NativeMethods.LoadLibraryW(abs);
                return h != IntPtr.Zero;
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DshEmbed] WebView2Loader 预加载失败: " + err.Message);
                return false;
            }
        }

        static string FindLoaderPath() => FindAssetByFileName("WebView2Loader.dll");

        /// <summary>按文件名在工程里定位随包分发的 DLL（AssetDatabase 给的是工程相对路径）。</summary>
        internal static string FindAssetByFileName(string fileName)
        {
            try
            {
                foreach (var guid in AssetDatabase.FindAssets(Path.GetFileNameWithoutExtension(fileName)))
                {
                    var p = AssetDatabase.GUIDToAssetPath(guid);
                    if (!string.IsNullOrEmpty(p) && p.EndsWith("/" + fileName, StringComparison.OrdinalIgnoreCase)) return p;
                }
            }
            catch { /* AssetDatabase 在 batchmode/退出路径可能不可用 */ }
            return null;
        }

        internal static string ToAbsolute(string projectRelative)
        {
            if (string.IsNullOrEmpty(projectRelative)) return projectRelative;
            if (Path.IsPathRooted(projectRelative)) return projectRelative;
            return Path.GetFullPath(Path.Combine(Application.dataPath, "..", projectRelative));
        }

        /// <summary>WebView2 用户数据目录（每个 windowId 一份，多窗不抢同一个 profile 锁）。</summary>
        internal static string UserDataDir(string windowId)
        {
            var dir = Path.Combine(Path.GetTempPath(), "dsh-webview2-" + Sanitize(windowId));
            Directory.CreateDirectory(dir);
            return dir;
        }

        static string Sanitize(string s)
        {
            var sb = new System.Text.StringBuilder();
            foreach (char c in s ?? string.Empty)
                sb.Append(char.IsLetterOrDigit(c) || c == '-' || c == '_' ? c : '-');
            return sb.ToString();
        }
    }

    /// <summary>
    /// 承载内嵌会话的停靠窗口。WebView2 Core controller 直接以 Unity 主窗口为父窗口，
    /// 每帧把 controller.Bounds 对齐到本窗口矩形 —— 不建 Form、不起独立进程。
    /// </summary>
    public class DshEmbedWindow : EditorWindow
    {
        string _sessionId;
        string _windowId;
        string _url;

        object _controller;   // CoreWebView2Controller（反射持有）
        object _core;         // controller.CoreWebView2
        bool _ready;
        bool _visible = true;
        string _error;
        Rect _lastRect;

        public string TargetUrl => _url;

        public void SetTarget(string sessionId, string url, string windowId)
        {
            bool urlChanged = !string.Equals(_url, url, StringComparison.Ordinal);
            _sessionId = sessionId;
            _windowId = windowId;
            _url = url;
            if (urlChanged) _error = null;
            if (urlChanged) EditorApplication.delayCall += EnsureWebView2;
            Repaint();
        }

        void OnEnable() { EditorApplication.update += OnUpdate; }

        void OnDisable()
        {
            EditorApplication.update -= OnUpdate;
            DestroyController();
            DshEmbed.Forget(_windowId);
        }

        void OnDestroy()
        {
            DestroyController();
            DshEmbed.Forget(_windowId);
        }

        void OnGUI()
        {
            // controller 有自己的子窗口，盖住客户区；未就绪/失败时才画 UI
            if (_ready) return;

            GUILayout.Space(8);
            if (!string.IsNullOrEmpty(_error))
            {
                EditorGUILayout.HelpBox(_error, MessageType.Error);
                if (GUILayout.Button("重试挂载")) EnsureWebView2();
            }
            else
            {
                EditorGUILayout.HelpBox("正在挂载 WebView2…", MessageType.Info);
            }
            EditorGUILayout.LabelField(string.IsNullOrEmpty(_sessionId) ? "（未指定会话）" : _sessionId, EditorStyles.miniLabel);
        }

        // ---- 挂载（全反射，编译期零依赖） ----

        void EnsureWebView2()
        {
            if (_controller != null) { Navigate(_url); return; }
            if (string.IsNullOrEmpty(_url)) return;

            string why;
            if (!DshEmbed.CoreAvailable(out why)) { _error = why; Repaint(); return; }
            if (!DshEmbed.PreloadLoader()) Debug.LogWarning("[DshEmbed] 未预加载到 WebView2Loader.dll，交给 DllImport 搜索路径");

            IntPtr parent = UnityMainWindow();
            if (parent == IntPtr.Zero) { _error = "取不到 Unity 主窗口句柄"; Repaint(); return; }

            try
            {
                var tEnv = Type.GetType("Microsoft.Web.WebView2.Core.CoreWebView2Environment, Microsoft.Web.WebView2.Core");
                var create = FindMethod(tEnv, "CreateAsync", 3);
                if (create == null) { _error = "CoreWebView2Environment.CreateAsync 签名不匹配"; Repaint(); return; }

                var envTask = (Task)create.Invoke(null, new object[] { null, DshEmbed.UserDataDir(_windowId ?? "default"), null });
                envTask.ContinueWith(t => OnEnvReady(t, parent));
            }
            catch (Exception err)
            {
                _error = "挂载异常: " + (err.InnerException ?? err).Message;
                Debug.LogWarning("[DshEmbed] " + _error + "\n" + err);
                Repaint();
            }
        }

        void OnEnvReady(Task task, IntPtr parent)
        {
            string fail = null;
            try
            {
                if (task.IsFaulted) throw (task.Exception ?? new Exception("CreateAsync 失败")).GetBaseException();
                var env = task.GetType().GetProperty("Result").GetValue(task);
                var createCtrl = FindMethod(env.GetType(), "CreateCoreWebView2ControllerAsync", 1);
                if (createCtrl == null)
                {
                    fail = "CreateCoreWebView2ControllerAsync 签名不匹配";
                }
                else
                {
                    // controller 必须在有消息循环的线程创建：回主线程发起
                    EditorApplication.delayCall += () =>
                    {
                        try
                        {
                            var t = (Task)createCtrl.Invoke(env, new object[] { parent });
                            t.ContinueWith(x => OnControllerReady(x, parent));
                        }
                        catch (Exception err)
                        {
                            _error = "创建 controller 失败: " + (err.InnerException ?? err).Message;
                            Repaint();
                        }
                    };
                }
            }
            catch (Exception err)
            {
                fail = (err.InnerException ?? err).Message;
            }
            if (fail != null)
            {
                EditorApplication.delayCall += () => { _error = "WebView2 初始化失败: " + fail; Repaint(); };
            }
        }

        void OnControllerReady(Task task, IntPtr parent)
        {
            string fail = null;
            try
            {
                if (task.IsFaulted) throw (task.Exception ?? new Exception("controller 创建失败")).GetBaseException();
                var controller = task.GetType().GetProperty("Result").GetValue(task);
                EditorApplication.delayCall += () =>
                {
                    try
                    {
                        _controller = controller;
                        _core = controller.GetType().GetProperty("CoreWebView2").GetValue(controller);
                        SetProp(controller, "IsVisible", true);
                        ApplyBounds(controller, true);
                        Navigate(_url);
                        _ready = true;
                        _error = null;
                        Repaint();
                    }
                    catch (Exception err)
                    {
                        _error = "初始化视图失败: " + (err.InnerException ?? err).Message;
                        Repaint();
                    }
                };
            }
            catch (Exception err)
            {
                fail = (err.InnerException ?? err).Message;
            }
            if (fail != null)
            {
                EditorApplication.delayCall += () => { _error = "WebView2 初始化失败: " + fail; Repaint(); };
            }
        }

        static MethodInfo FindMethod(Type type, string name, int paramCount)
        {
            if (type == null) return null;
            foreach (var m in type.GetMethods(BindingFlags.Public | BindingFlags.Static | BindingFlags.Instance))
            {
                if (m.Name == name && m.GetParameters().Length == paramCount) return m;
            }
            return null;
        }

        static void SetProp(object o, string name, object value)
        {
            var p = o.GetType().GetProperty(name);
            if (p != null && p.CanWrite) p.SetValue(o, value);
        }

        void Navigate(string url)
        {
            if (_core == null || string.IsNullOrEmpty(url)) return;
            try
            {
                var m = _core.GetType().GetMethod("Navigate", new[] { typeof(string) });
                if (m != null) m.Invoke(_core, new object[] { url });
            }
            catch (Exception err)
            {
                _error = "导航失败: " + (err.InnerException ?? err).Message;
            }
        }

        void DestroyController()
        {
            try
            {
                if (_controller != null)
                {
                    var close = _controller.GetType().GetMethod("Close", Type.EmptyTypes);
                    if (close != null) close.Invoke(_controller, null);
                }
            }
            catch { /* 关闭路径不报 */ }
            _controller = null;
            _core = null;
            _ready = false;
        }

        // ---- 矩形同步 ----

        void OnUpdate()
        {
            if (_controller == null) return;
            ApplyBounds(_controller, false);
        }

        /// <summary>
        /// controller.Bounds 是相对父窗口客户区的**物理像素**；EditorWindow.position 是 GUI 点坐标。
        /// 只在矩形/可见性变化时写，避免每帧跨 COM 调用。
        /// </summary>
        void ApplyBounds(object controller, bool force)
        {
            var r = position;
            bool usable = !float.IsNaN(r.width) && r.width > 4f && r.height > 4f;
            if (usable != _visible)
            {
                try { SetProp(controller, "IsVisible", usable); } catch { /* 窗口正在销毁 */ }
                _visible = usable;
            }
            if (!usable) return;
            if (!force && r == _lastRect) return;
            _lastRect = r;

            float scale = EditorGUIUtility.pixelsPerPoint <= 0f ? 1f : EditorGUIUtility.pixelsPerPoint;
            int x = Mathf.RoundToInt(r.x * scale);
            int y = Mathf.RoundToInt(r.y * scale);
            int w = Mathf.Max(1, Mathf.RoundToInt(r.width * scale));
            int h = Mathf.Max(1, Mathf.RoundToInt(r.height * scale));

            var rect = MakeRect(x, y, w, h);
            if (rect == null) { _error = "取不到 System.Drawing.Rectangle，无法设置视图矩形"; return; }
            try { SetProp(controller, "Bounds", rect); }
            catch (Exception err) { _error = "设置矩形失败: " + (err.InnerException ?? err).Message; }
        }

        /// <summary>反射构造 System.Drawing.Rectangle（编译期引用集里没有 System.Drawing）。</summary>
        static object MakeRect(int x, int y, int w, int h)
        {
            var t = Type.GetType("System.Drawing.Rectangle, System.Drawing")
                 ?? Type.GetType("System.Drawing.Rectangle");
            if (t == null) return null;
            try { return Activator.CreateInstance(t, x, y, w, h); }
            catch { return null; }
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
        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }

        [DllImport("user32.dll")]
        public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr LoadLibraryW(string lpFileName);
    }
}
