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
//
// 窗口回收口径（血账换的，别改回去）：
//   ⛔ 不许对「还挂着 WebView2」的宿主窗调 DestroyWindow。残留在上面的浏览器窗口过程握着
//      已销毁 AppDomain 的托管回调，销毁时在 EmbeddedBrowserWebView 内部抛 0xc000041d，
//      整个编辑器当场崩（2026-11-20 11:17 实测，栈：DestroyOrphanHosts（今 RetireOrphanHosts）→ DestroyWindow）。
//   ⇒ 可销毁的前提只有一个：本来就没挂浏览器，或 ICoreWebView2Controller::Close 返回 S_OK
//      （它自己先拆掉子窗）。其余一律"退休"：SW_HIDE + EnableWindow(false) + WS_EX_TOOLWINDOW。
//
// 缩放口径（Ctrl+滚轮）：
//   · 缩放值必须由本窗持有，不能交给 Chromium 原生缩放：原生值只活在 controller 里，Unity 拿不到，重启即丢。
//     做法：页面侧拦截 Ctrl+滚轮只上报方向，缩放一律由 Controller.put_ZoomFactor 下发。
//   · 重页上滚轮消息会摊成 ~100ms 一条，按"收到就下发"=每格一次整页重排（实测 15 格 → 19 次、拖 3 秒）。
//     现口径：累计目标 + 手停 120ms 收敛一次；一直滚则每 450ms 强制落一次（实测 15 格 → 3~4 次、1 秒内）。
//   · 落盘两处都写，且各带 UTC ticks：布局（随保存布局/退出）+ EditorPrefs（改后 0.4s 去抖）。
//     恢复取时间戳更晚的那个 —— 只判"有没有值"会让崩溃后的旧布局盖掉实时值，用户就会说"缩放没被记住"。
//
// 拖拽提示口径（z 序切换）：
//   · 宿主窗是**顶层 POPUP 窗**（TopLevelHost），它盖住 EditorWindow 客户区 ⇒ 想在拖拽时画原生
//     提示层，只能 `SW_HIDE` 宿主窗，让 Unity 自己的 GUI 露出来。这是唯一可行的"切 z 序"手段：
//     宿主窗是 owner 的 owned window，系统强制它在 owner 之上，SetWindowPos 压不下去。
//   · 隐藏后 HitHost 的 `IsWindowVisible` 会变 false ⇒ 落点判定必须用「几何矩形」而不是"可见"，
//     否则第一帧就判成"拖出去了"，提示层刚亮就灭（打摆子）。
//   · 恢复显示不能只 ShowWindow：WebView2 的可见性独立于宿主窗，必须 put_IsVisible(true) +
//     NotifyParentWindowPositionChanged，并让 Tick 的 settle 再补一发，否则停在旧表面（整块空白）。
//
// 分栏口径：落点按内容区相对坐标分三块 —— 左半「基础」/ 右半「详细」/ 底部横条「视图」。
//   分栏只决定**插入什么内容**（令牌详略），不改变插入通道：都走 compose → 页面 insertText。
//   之所以不做成"拖拽期间让 WebView2 半透明"：分层合成在 DX11 flip-model 下不可控，实测会黑屏。
//
// 标题口径：窗口标题 = 状态前缀 + 当前会话名（0.9.1 起取代写死的「DSH 会话」，0.9.2 加三态）。
//   GET /unity-pool/api/session-state?ui=<windowId>&sessionId=<绑定值> → {sessionId,title,running,phase}
//   phase：none（无）/ running（◐ 执行中）/ unread（● 已完成未读）。
//   「用户在看哪个会话」由页面自己报（client.js 的胶囊挂在会话 header 槽，切会话必然重渲染 →
//   POST /unity-pool/api/ui-active）。Unity 不爬 DOM、不猜 URL。
//   **不要**改成读页面 document.title / 自造 COM 回调 —— 2026-11-20 14:21 实测把编辑器打成
//   0xc0000374 堆损坏（ntdll），与「托管 WebView2 必崩」同族。
//   域重载后 titleContent 不被序列化，靠 _persistTitle/_persistPhase 先顶住，再由下一轮轮询校正。

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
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
        public static extern bool EnableWindow(IntPtr hwnd, bool enable);

        [DllImport("user32.dll")]
        public static extern bool ScreenToClient(IntPtr hwnd, ref POINT pt);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);

        public const uint GW_HWNDPREV = 3;   // z 序中的上一个（更靠近前景）

        public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
        public static extern IntPtr GetWindowLongPtr(IntPtr hwnd, int index);

        [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
        public static extern IntPtr SetWindowLongPtr(IntPtr hwnd, int index, IntPtr value);

        public const int GWLP_HWNDPARENT = -8;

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
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOMOVE = 0x0002;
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
        public delegate int NotifyPosFn(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int GetPtrFn(IntPtr self, out IntPtr value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int NavigateFn(IntPtr self, [MarshalAs(UnmanagedType.LPWStr)] string uri);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int GetDoubleFn(IntPtr self, out double value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int PutDoubleFn(IntPtr self, double value);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int InjectScriptFn(IntPtr self, [MarshalAs(UnmanagedType.LPWStr)] string script, IntPtr handler);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int AddMessageHandlerFn(IntPtr self, IntPtr handler, out long token);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int WebMessageFn(IntPtr self, IntPtr sender, IntPtr args);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        public delegate int StringCompletedFn(IntPtr self, int errorCode, IntPtr text);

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
        /// <summary>本包版本（必须与 package.json 同步；dsh 侧据此判断 Unity 端代码新旧）。</summary>
        public const string EntryVersion = "0.9.8";

        /// <summary>建窗与拿不到会话名时的兜底标题（Add Tab 菜单里也显示这个）。</summary>
        internal const string DefaultTitle = "DSH 会话";

        /// <summary>宿主窗标题标记：域重载后用它认领「上一代残留的宿主窗」，不靠猜类名。</summary>
        internal const string HostWindowTitle = "dsh-embed-host";

        static readonly Dictionary<string, DshEmbedWindow> Windows = new Dictionary<string, DshEmbedWindow>();

        static DshEmbed()
        {
            Windows.Clear();
            InstallAddTabEntry();
            EditorApplication.quitting += ShutdownAll;
            // 域重载后：静态表被清空、但上次的宿主 HWND 还挂在屏幕上（内容冻结），
            // 必须先把活着的窗口重新登记、再把无人认领的宿主窗销毁 —— 否则内嵌窗变成"僵尸画"。
            EditorApplication.delayCall += RestoreAfterReload;
        }

        static void RestoreAfterReload()
        {
            try
            {
                // 顺序要紧：先杀残留（此刻所有活窗口的 _host 都还是 0），再恢复挂载。
                RetireOrphanHosts();
                var live = Resources.FindObjectsOfTypeAll<DshEmbedWindow>();
                for (int i = 0; i < live.Length; i++)
                {
                    var win = live[i];
                    if (win == null) continue;
                    win.Restore();
                }
                if (Windows.Count > 0)
                    Debug.Log("[DshEmbed] 域重载后恢复 " + Windows.Count + " 个内嵌窗");
                // 重载重建了菜单 registry（也清空了 DshEntryMenus 的静态态）：按恢复后的窗口态重放一遍。
                // 必须排在这里 —— 早于上面的 Restore 会读到"一扇窗都没有"，把入口全摘掉。
                DshEntryMenus.Refresh();
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DshEmbed] 重载恢复失败: " + err.Message);
            }
        }

        /// <summary>
        /// 销毁本进程里标题带标记、却没有任何**活窗口实例**认领的宿主窗（上一代域泄漏的）。
        /// 认领判据直接查实例的 _host，而不查 Windows 登记表：登记可能在挂载之前/之后发生，
        /// 用登记表判会把刚建好的新宿主窗当孤儿杀掉（踩过：窗口直接消失）。
        /// </summary>
        internal static void RetireOrphanHosts()
        {
            uint me = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
            var keep = new HashSet<IntPtr>();
            foreach (var w in Resources.FindObjectsOfTypeAll<DshEmbedWindow>())
            {
                if (w != null && w.HostHandle != IntPtr.Zero) keep.Add(w.HostHandle);
            }

            var orphans = new List<IntPtr>();
            Wv2.EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                uint pid;
                Wv2.GetWindowThreadProcessId(h, out pid);
                if (pid != me) return true;
                var title = new StringBuilder(64);
                Wv2.GetWindowText(h, title, 64);
                if (title.ToString() != HostWindowTitle) return true;
                if (keep.Contains(h)) return true;
                orphans.Add(h);
                return true;
            }, IntPtr.Zero);

            foreach (var h in orphans)
            {
                // ⛔ 不许 DestroyWindow：残留窗里还挂着上一代域的 WebView2，它的窗口过程握着
                //    已销毁 AppDomain 的托管回调，销毁会在 EmbeddedBrowserWebView 内部抛
                //    不可捕获异常（0xc000041d，实测崩掉整个编辑器）。
                // ⇒ 就地"退休"：藏起来 + 停用 + 移出任务栏，等进程退出时由系统整体回收。
                Wv2.ShowWindow(h, Wv2.SW_HIDE);
                Wv2.EnableWindow(h, false);
                int ex = Wv2.GetWindowLongW(h, Wv2.GWL_EXSTYLE);
                Wv2.SetWindowLongW(h, Wv2.GWL_EXSTYLE, ex | Wv2.WS_EX_TOOLWINDOW);
                Debug.Log("[DshEmbed] 残留宿主窗已退休（不销毁，避免 WebView2 回调崩溃） hwnd=" + h.ToInt64());
            }
        }

        internal static void Register(DshEmbedWindow win, string windowId)
        {
            if (win == null || string.IsNullOrEmpty(windowId)) return;
            Windows[windowId] = win;
        }

        /// <summary>
        /// 「用户此刻在看的会话」：有焦点的窗口优先，否则取任一有会话的窗。
        /// 拖拽注入（DshComposeSender）用它 —— 窗口内切换会话后，开窗时那个 sessionId 已经过时，
        /// 继续用会把引用投进没人拉取的队列（页面 pump 按当前会话拉，拉不到就永久积压）。
        /// </summary>
        public static string ActiveSessionId()
        {
            DshEmbedWindow fallback = null;
            foreach (var kv in Windows)
            {
                var w = kv.Value;
                if (w == null || string.IsNullOrEmpty(w.SessionId)) continue;
                if (w.hasFocus) return w.SessionId;
                if (fallback == null) fallback = w;
            }
            return fallback != null ? fallback.SessionId : string.Empty;
        }

        /// <summary>
        /// 「用户此刻在看的那扇内嵌窗」。只报 sessionId 不够：窗口里刚点「新会话」时，
        /// _sessionId 要等下一发标题轮询（2s）才跟上，这几秒里的拖拽会投进旧会话的队列。
        /// 带上窗口 id，host 就能按页面自报的当前会话定位（见 host 的 resolveComposeTarget）。
        /// </summary>
        public static string ActiveWindowId()
        {
            DshEmbedWindow fallback = null;
            foreach (var kv in Windows)
            {
                var w = kv.Value;
                if (w == null || string.IsNullOrEmpty(w.WindowId)) continue;
                if (w.hasFocus) return w.WindowId;
                if (fallback == null) fallback = w;
            }
            return fallback != null ? fallback.WindowId : string.Empty;
        }

        /// <summary>
        /// 此刻是否至少有一扇**活着的内嵌会话窗**（= 令牌有地方可投）。
        ///
        /// 「有没有开桥接的内嵌窗」的唯一判据：编辑器侧的入口显隐（DshEntryMenus、Inspector 按钮、
        /// 属性右键）都读这一个属性，别各写一套 —— 判据分叉就会出现"菜单在、窗口不在"。
        /// 顺带清掉已销毁（UnityEngine.Object 假 null）的登记，免得关窗后永远报"还有窗"。
        /// </summary>
        public static bool AnyOpen
        {
            get
            {
                List<string> dead = null;
                foreach (var kv in Windows)
                {
                    if (kv.Value != null) return true;
                    if (dead == null) dead = new List<string>();
                    dead.Add(kv.Key);
                }
                if (dead != null) for (int i = 0; i < dead.Count; i++) Windows.Remove(dead[i]);
                return false;
            }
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
                DshEntryMenus.Refresh();      // 窗开了：把「发送到 DSH 输入框」那几项挂回菜单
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
                RetireOrphanHosts();     // 关窗后立刻清残留：别把空白宿主框留在屏幕上
                DshEntryMenus.Refresh(); // 最后一扇窗关掉后，编辑器入口应当立刻消失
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

        /// <summary>
        /// 屏幕物理坐标是否落在某个内嵌会话窗的内容区里（拖拽落点判定用）。
        /// 取的是宿主窗**真实**矩形而不是期望矩形：拖拽时用户看的是屏幕上那块像素。
        /// </summary>
        public static bool HitAnyHost(int screenX, int screenY)
        {
            foreach (var kv in Windows)
            {
                var win = kv.Value;
                if (win != null && win.HitHost(screenX, screenY)) return true;
            }
            return false;
        }

        /// <summary>
        /// 屏幕物理坐标是否落在某个内嵌会话窗里，并给出**分栏**（0=基础 1=详细 2=视图）。
        /// 拖拽期间宿主窗会被藏起来（见文件头「拖拽提示口径」），所以这里按几何矩形判定，
        /// 不看 IsWindowVisible —— 否则提示层刚亮起来就被判成"已经拖走了"。
        /// </summary>
        public static bool HitHostZone(int screenX, int screenY, out string windowId, out int zone)
        {
            windowId = null;
            zone = -1;
            foreach (var kv in Windows)
            {
                var win = kv.Value;
                if (win == null) continue;
                float relX, relY;
                if (!win.HitRect(screenX, screenY, out relX, out relY)) continue;
                windowId = kv.Key;
                zone = win.DropZoneAt(relX, relY);
                return true;
            }
            return false;
        }

        /// <summary>
        /// 拖拽提示的唯一写入口：命中窗口置 zone，**其余窗口一律清空**（多开窗口时不能两个都亮）。
        /// 每帧都会被 DshDropCatcher 调用，所以这里必须幂等且便宜。
        /// </summary>
        public static void SetDropHint(string windowId, int zone, string summary)
        {
            foreach (var kv in Windows)
            {
                var win = kv.Value;
                if (win == null) continue;
                bool hit = !string.IsNullOrEmpty(windowId) && kv.Key == windowId;
                win.SetDropZone(hit ? zone : -1, hit ? summary : null);
            }
        }

        /// <summary>
        /// 把提示层推上屏。EditorWindow 没有同步重绘的公开 API（RepaintImmediately 是内部方法），
        /// 所以只能排 Repaint —— 拖拽期间 Unity 本来就在高频重绘，排一次就够；实测不刷再上 QueuePlayerLoopUpdate。
        /// </summary>
        public static void RepaintHosts()
        {
            foreach (var kv in Windows)
            {
                var win = kv.Value;
                if (win == null || win.DropZone < 0) continue;
                win.Repaint();
            }
        }

        /// <summary>落点回执：画在窗口底部的短条（成功绿/失败红），没有对应窗口就只写日志。</summary>
        public static void ToastHost(string windowId, string text, bool error)
        {
            DshEmbedWindow win;
            if (!string.IsNullOrEmpty(windowId) && Windows.TryGetValue(windowId, out win) && win != null)
                win.Toast(text, error);
            else
                Debug.LogWarning("[DshEmbed] 落点回执窗口已不在: " + text);
        }

        /// <summary>拖拽提示态诊断：哪个窗口、哪一栏、来源摘要。</summary>
        public static string DropState()
        {
            var sb = new StringBuilder();
            foreach (var kv in Windows)
            {
                var win = kv.Value;
                if (win == null || win.DropZone < 0) continue;
                if (sb.Length > 0) sb.Append(';');
                sb.Append(kv.Key).Append(':').Append(win.DropZone).Append(':').Append(win.DropSummary ?? "");
            }
            return sb.Length == 0 ? "(none)" : sb.ToString();
        }

        /// <summary>所有可见宿主窗矩形（诊断/兜底用，格式 "l,t,r,b;..."）。</summary>
        public static string HostRects()
        {
            var sb = new StringBuilder();
            foreach (var kv in Windows)
            {
                var win = kv.Value;
                if (win == null) continue;
                Wv2.RECT r;
                if (win.HostHandle == IntPtr.Zero || !Wv2.GetWindowRect(win.HostHandle, out r)) continue;
                if (sb.Length > 0) sb.Append(';');
                sb.Append(r.Left).Append(',').Append(r.Top).Append(',').Append(r.Right).Append(',').Append(r.Bottom);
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

        // ---- Add Tab 菜单注册 ----

        /// <summary>
        /// 把本窗口追加进 Unity 的「Add Tab」子菜单。
        /// 那个列表是 `HostView.k_PaneTypes`（`private static readonly Type[]`，写死的 7 项），
        /// Unity 没有公开扩展点 —— 但 `static readonly` 只挡编译期，反射换掉数组引用实测有效。
        /// 域重载后静态字段回到 7 项，所以每次 `[InitializeOnLoad]` 都要重装；本方法幂等。
        /// 失败一律降级：菜单少一项，不影响任何既有功能。
        /// </summary>
        static void InstallAddTabEntry()
        {
            try
            {
                var hostView = typeof(EditorWindow).Assembly.GetType("UnityEditor.HostView");
                if (hostView == null) { WarnAddTab("找不到 UnityEditor.HostView"); return; }
                var field = hostView.GetField("k_PaneTypes",
                    System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic);
                if (field == null) { WarnAddTab("找不到 HostView.k_PaneTypes"); return; }
                var list = field.GetValue(null) as Type[];
                if (list == null) { WarnAddTab("k_PaneTypes 不是 Type[]"); return; }
                for (int i = 0; i < list.Length; i++)
                    if (list[i] == typeof(DshEmbedWindow)) return;      // 已装过

                var next = new Type[list.Length + 1];
                Array.Copy(list, next, list.Length);
                next[list.Length] = typeof(DshEmbedWindow);
                field.SetValue(null, next);
                Debug.Log("[DshEmbed] 已加入 Add Tab 菜单（" + next.Length + " 项，末项「" + DefaultTitle + "」）");
            }
            catch (Exception err)
            {
                WarnAddTab("注册 Add Tab 失败: " + err.GetType().Name + ": " + err.Message);
            }
        }

        static bool _addTabWarned;
        static void WarnAddTab(string why)
        {
            if (_addTabWarned) return;       // 域重载后每条日志都刷一遍太吵，一轮只留一条
            _addTabWarned = true;
            Debug.LogWarning("[DshEmbed] " + why + "（Add Tab 菜单里不会有「" + DefaultTitle + "」，其余功能不受影响）");
        }

        // ---- 窗口登记 ----

        static DshEmbedWindow GetOrCreateWindow(string windowId)
        {
            DshEmbedWindow win;
            if (Windows.TryGetValue(windowId, out win) && win != null) return win;

            // 每个会话一个独立实例。GetWindow<T> 是按「类型 + 标题」复用的单例 ——
            // 多开时第二次调用拿到的是同一个实例，前一个 tab 还在、内容却换成了新会话。
            win = ScriptableObject.CreateInstance<DshEmbedWindow>();
            win.titleContent = new GUIContent(DefaultTitle);
            win.minSize = new Vector2(360f, 420f);
            Windows[windowId] = win;      // 先登记再 Show：Show 会立刻跑 OnEnable/Tick
            win.Show();
            return win;
        }

        internal static void Forget(string windowId)
        {
            if (!string.IsNullOrEmpty(windowId)) Windows.Remove(windowId);
            // 用户点 × 直接关窗走的是 OnDisable/OnDestroy → 这里；入口必须跟着消失。
            // 域重载时编辑器正忙（isCompiling/isUpdating），这时别碰菜单 API ——
            // 重载完 RestoreAfterReload 会按恢复后的窗口态再 Refresh 一次。
            if (!EditorApplication.isCompiling && !EditorApplication.isUpdating) DshEntryMenus.Refresh();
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
    ///
    /// 多开口径（0.9.3）：
    ///   · 每个 dsh 会话一个独立实例（`CreateInstance`，不再用 `GetWindow&lt;T&gt;` 的类型单例）。
    ///     `GetWindow` 按「类型 + 标题」复用，多开时全指向同一个实例 —— 第二个会话会把第一个顶掉。
    ///   · 从 Unity 的 **Add Tab** 菜单新建的窗没有目标会话：给它自造 windowId、开 dsh 首页，
    ///     用户在页面里点哪个会话就进哪个（页面自己上报当前会话，见 BootIfDetached）。
    ///   · Add Tab 的项来自 `HostView.k_PaneTypes`（native 侧写死的 7 个），Unity 没有公开扩展点，
    ///     由 `DshEmbed.InstallAddTabEntry()` 反射追加本类型；域重载后会重装（静态字段随之重置）。
    /// </summary>
    [EditorWindowTitle(title = "DSH 会话")]
    public class DshEmbedWindow : EditorWindow
    {
        string _sessionId;

        /// <summary>
        /// 本窗**此刻**在看的会话（可能已跟用户切换过，不等于开窗时绑定的那个）。
        /// 拖拽注入必须用这个：窗口切了会话还用旧 id，内容会投进没人拉的队列。
        /// </summary>
        internal string SessionId { get { return _sessionId; } }
        string _windowId;
        /// <summary>本窗在 host 侧的窗口 id（= 页面 URL 的 ?dshEmbed=）。投递时带给 host，
        /// 让 host 按「这扇窗页面自报的当前会话」定位，而不是信 2s 前的标题轮询结果。</summary>
        internal string WindowId { get { return _windowId; } }
        string _url;

        // 域重载会清掉所有非序列化字段：不把目标存下来，重编译后窗口就只剩一个空壳
        // （旧宿主 HWND 泄漏在屏幕上，看着是"画面还在"，其实早就不跟手了）。
        [SerializeField] string _persistSessionId;
        [SerializeField] string _persistWindowId;
        [SerializeField] string _persistUrl;

        // 缩放值由本窗持有，而不是交给 Chromium 的 Ctrl+滚轮原生缩放：
        //   · 原生缩放在一次滚轮里会按格连着重排，实测单格 100~300ms、连滚 15 格只落地 2 帧 ⇒ 观感"卡住"；
        //   · 原生缩放值只活在 controller 里，Unity 侧拿不到，重启即丢。
        // [SerializeField] 会随窗口一起写进 UserSettings/Layouts/*.dwlt；EditorPrefs 兜住"新窗口第一次打开"。
        // 两处都会写，但**写到的时刻不同**（布局只在保存布局/退出时落盘）。所以各带一个时间戳，
        // 恢复时取更晚的那个 —— 否则崩溃重启会拿"上次保存布局时的旧值"盖掉实时值（实测就是这样丢的）。
        [SerializeField] float _persistZoom;
        [SerializeField] long _persistZoomAt;   // UTC ticks；0 = 这份布局里还没有记录

        int _zoomLevel = -1;        // 当前已在页面上生效的档位（-1 = 尚未与 controller 同步）
        int _zoomTarget = -1;       // 目标档位（滚轮累计）
        double _zoomLastWheelAt;    // 最后一格滚轮的时刻（判"手停了没有"）
        double _zoomLastApplyAt;    // 最后一次下发缩放的时刻（最长等待的上限）
        int _zoomApplies;           // 累计下发次数（诊断：连滚 15 格应该 ≤4 次）
        double _zoomDirtyAt = -1;   // 最近一次改动时刻；落盘去抖用
        double _zoomPollAt;         // 下一次回读 ZoomFactor 的时刻
        int _hookTries;             // 拦截器主动补装的次数（文档创建钩子是异步的，首屏可能抢跑）
        double _hookAt;             // 下一次补装的时刻
        int _wheelCount;            // 累计收到的滚轮方向（诊断用，也用来给日志限流）
        const int HookTries = 3;    // 够覆盖"导航完成得比钩子注册还快"的首屏

        // ---- 窗口标题 = 当前会话名 + 运行状态 ----
        // 标题原来写死「DSH 会话」：多开两个窗就分不清谁是谁。
        // 名字的权威源是 dsh 的会话投影（session-title），不是页面 DOM —— 读 DOM 得往 WebView2 里塞
        // ExecuteScript 回调，实测 2026-11-20 14:21 直接把编辑器打成 0xc0000374 堆损坏（ntdll），
        // 和「托管 WebView2 必崩」是同一族坑。现在只走 host 的 loopback API（普通 HTTP，无 COM）：
        //   GET  <host>/unity-pool/api/session-state?ui=<windowId>&sessionId=<绑定值>
        //        → { sessionId, title, running, phase }；phase ∈ none/running/unread
        //   POST <host>/unity-pool/api/ui-seen  { sessionId } → 认读，清掉 unread
        // 「当前看的是哪个会话」由页面自己报（client.js 的胶囊挂在会话 header 槽上，切会话即重渲染），
        // Unity 不猜、不爬 DOM。拿不到就保持兜底标题。
        const string BaseTitle = DshEmbed.DefaultTitle;   // 兜底（与建窗标题、Add Tab 菜单项保持同一份）
        const double TitlePollSeconds = 2.0;         // 运行态要落到"已完成"，5s 太钝；回环请求几乎不花钱
        const string StatePath = "/unity-pool/api/session-state?ui=";
        const string SeenPath = "/unity-pool/api/ui-seen";

        // 状态前缀：tab 标题从**尾部**截断（窄窗只剩十来个字），所以状态只能放最前面。
        const string GlyphRunning = "◐ ";            // 执行中
        const string GlyphUnread = "● ";             // 已完成未读
        const double SeenDelaySeconds = 3.0;         // 前台盯满这么久才认读：让 ● 能被看见，又不赖着不走

        string _appliedTitle;           // 已写进 titleContent 的完整标题（相同就不再写，免得每轮都触发重绘）
        string _name;                   // 会话名原文（不含状态前缀）；"没拿到"用 null 区分，不用空串
        string _phase = "none";         // none / running / unread
        string _titleSrc = "none";      // 名字来源：host / persist / none（诊断用，验证"到底读到了没有"）
        [SerializeField] string _persistTitle;   // 域重载后先按上次的名字顶一下，别闪回「DSH 会话」
        [SerializeField] string _persistPhase;   // 同上：状态也顶一下，别在重载瞬间闪成"无"
        double _titlePollAt;            // 下一次拉状态的时刻
        bool _titleBusy;                // 有一发请求在飞（走线程池，不占主线程）
        double _unreadSince;            // 本轮 unread 首次被看到的时刻（0 = 还没看到）
        bool _seenBusy;                 // 有一发认读请求在飞

        /// <summary>缩放档位：与 Chromium 的 1.1 倍档位接近，但只保留有限档，避免连滚时堆重排。</summary>
        static readonly float[] ZoomLadder = { 0.5f, 0.67f, 0.8f, 0.9f, 1f, 1.1f, 1.25f, 1.5f, 1.75f, 2f, 2.5f, 3f };

        /// <summary>1.0 所在档位。</summary>
        const int ZoomLevel100 = 4;

        /// <summary>手停下多久才落定：滚轮消息在重页上会以 ~100ms 间隔排队到达，按到达次数下发=每格都重排。</summary>
        const double ZoomQuietSeconds = 0.12;

        /// <summary>一直滚也不许无限期不响应：超过这个时长强制落一次，给用户"在动"的反馈。</summary>
        const double ZoomMaxLagSeconds = 0.45;

        const string ZoomPrefKey = "DshCapture.EmbedZoom";
        const string ZoomAtKey = "DshCapture.EmbedZoomAt";   // EditorPrefs 里那份值写下的 UTC ticks（字符串，float 装不下 64 位）

        /// <summary>
        /// 注入到页面里的滚轮拦截器：Ctrl+滚轮只上报方向，缩放由 Unity 侧节流下发。
        /// 拦截失败（注入没生效）时原生缩放仍在，属可接受的降级。
        /// </summary>
        const string ZoomScript =
            "(function(){if(window.__dshZoomHook)return;window.__dshZoomHook=1;" +
            "function post(d){try{if(window.chrome&&chrome.webview)chrome.webview.postMessage(d);}catch(e){}}" +
            "window.addEventListener('wheel',function(e){if(!e.ctrlKey)return;" +
            "e.preventDefault();e.stopImmediatePropagation();post(e.deltaY>0?-1:1);},{capture:true,passive:false});" +
            "window.addEventListener('keydown',function(e){if(e.ctrlKey&&(e.key==='0'||e.keyCode===48)){" +
            "e.preventDefault();e.stopImmediatePropagation();post(0);}},true);})();";

        IntPtr _host;           // 自建子窗口（WebView2 的父窗口）
        IntPtr _env;
        IntPtr _controller;
        IntPtr _core;
        IntPtr _owner;         // 承载本 EditorWindow 的顶层容器窗（Unity 给浮动编辑器窗单独建的窗口），宿主窗的 owner

        bool _mounting;
        bool _ready;
        string _error;

        // 承载窗口模式：true = 属于 Unity 主窗口的顶层弹出窗（flip-model 交换链下子窗口会被盖住）
        const bool TopLevelHost = true;

        Vector2 _rectPxOrigin;  // 客户区坐标（子窗口用）
        Vector2 _rectPxScreen;  // 屏幕坐标（顶层弹出窗用）
        Vector2 _rectPxSize;
        bool _rectValid;

        // 位置跟踪：顶层宿主窗移动后必须通知 WebView2（见 Tick），否则合成与命中停在旧位置
        int _lastX = int.MinValue, _lastY = int.MinValue, _lastW, _lastH;
        int _driftFixes;       // 累计"期望矩形与实际不符"的纠正次数（诊断用）
        double _lastMoveAt;
        double _zCheckAt;      // 下一次 z 序巡检的时刻（逐帧巡检太贵）
        double _ownerCheckAt;  // 下一次"容器窗是否换人"复检的时刻（dock ⇄ 浮窗会换容器）
        bool _ownerChanged;    // 本轮换了 owner，需要把宿主窗重新插到新容器之上
        bool _settlePending;   // 位置已稳定但还没补最后一次性重绘
        bool _shown;           // 宿主窗 + 控制器当前是否处于显示态；初值 false ⇒ 首帧强制做一次显示与 z 序锚定

        // 拖拽提示态：-1 = 无；0/1/2 = 基础/详细/视图栏。
        // 非拖拽时恒为 -1，所以判断"要不要藏宿主窗"读它一个字段就够。
        int _dropZone = -1;
        string _dropSummary;   // 拖过来的东西的短摘要（提示层里显示，让用户确认没拖错）
        int _dropLastZone = -1; // 上一帧的栏位：变化时才 RepaintImmediately，避免每帧强制同步重绘
        double _dropToastUntil; // 投递回执（"已插入基础栏"）的显示截止时刻
        string _dropToast;
        bool _dropToastError;

        internal int DropZone { get { return _dropZone; } }
        internal string DropSummary { get { return _dropSummary; } }

        /// <summary>由 DshEmbed.SetDropHint 每帧调用；zone &lt; 0 = 清空。</summary>
        internal void SetDropZone(int zone, string summary)
        {
            if (_dropZone == zone && string.Equals(_dropSummary, summary, StringComparison.Ordinal)) return;
            _dropZone = zone;
            _dropSummary = summary;
        }

        /// <summary>
        /// 分栏判据：底部横条优先（它跨满宽），其余按左右半。
        /// 阈值必须与 DrawDropHint 的布局同源 —— 提示层画在哪块，落点就要判到哪块，
        /// 否则用户"看着框在这儿、东西却插进那一栏"。两个数都从这里派生：DrawDropHint 用 DropStripHeightPoints。
        /// </summary>
        internal int DropZoneAt(float relX, float relY)
        {
            if (relY >= 1f - DropStripRatio) return 2;
            return relX < 0.5f ? 0 : 1;
        }

        const float DropHintPad = 10f;

        internal float DropStripHeightPoints
        {
            get { return Mathf.Clamp(Mathf.Max(1f, position.height) * 0.12f, 56f, 96f); }
        }

        /// <summary>底部横条（含它下面那条 pad）占内容区高度的比例。</summary>
        internal float DropStripRatio
        {
            get
            {
                float h = Mathf.Max(1f, position.height);
                return Mathf.Clamp01((DropHintPad + DropStripHeightPoints) / h);
            }
        }

        /// <summary>落点回执：成功绿条、失败红条，1.6s 后自己消失。</summary>
        internal void Toast(string text, bool error)
        {
            _dropToast = text;
            _dropToastError = error;
            _dropToastUntil = EditorApplication.timeSinceStartup + (error ? 3.2 : 1.6);
            Repaint();
        }

        public string TargetUrl { get { return _url; } }

        internal IntPtr HostHandle { get { return _host; } }

        /// <summary>
        /// 屏幕物理坐标是否落在宿主窗**几何矩形**内（不看可见性 —— 拖拽提示期间宿主窗是藏起来的）。
        /// 输出相对坐标（0~1，左上为原点），分栏判据用它。
        /// </summary>
        internal bool HitRect(int screenX, int screenY, out float relX, out float relY)
        {
            relX = relY = 0f;
            if (_host == IntPtr.Zero || !Wv2.IsWindow(_host)) return false;
            Wv2.RECT r;
            if (!Wv2.GetWindowRect(_host, out r)) return false;
            if (r.Width <= 0 || r.Height <= 0) return false;
            if (screenX < r.Left || screenX >= r.Right || screenY < r.Top || screenY >= r.Bottom) return false;
            relX = (screenX - r.Left) / (float)r.Width;
            relY = (screenY - r.Top) / (float)r.Height;
            return true;
        }

        /// <summary>屏幕物理坐标是否在宿主窗**真实**矩形内（且宿主窗可见）。</summary>
        internal bool HitHost(int screenX, int screenY)
        {
            if (_host == IntPtr.Zero || !Wv2.IsWindow(_host)) return false;
            if (!Wv2.IsWindowVisible(_host)) return false;
            Wv2.RECT r;
            if (!Wv2.GetWindowRect(_host, out r)) return false;
            return screenX >= r.Left && screenX < r.Right && screenY >= r.Top && screenY < r.Bottom;
        }

        public void SetTarget(string sessionId, string url, string windowId)
        {
            bool urlChanged = !string.Equals(_url, url, StringComparison.Ordinal);
            _sessionId = sessionId;
            _windowId = windowId;
            _url = url;
            _persistSessionId = sessionId;
            _persistWindowId = windowId;
            _persistUrl = url;
            DshEmbed.Register(this, windowId);
            if (urlChanged) _error = null;
            if (urlChanged) EditorApplication.delayCall += Mount;
            Repaint();
        }

        /// <summary>域重载后把序列化下来的目标接回来，并重新登记（否则 DshEmbed.HitAnyHost 之类看不到它）。</summary>
        internal void Restore()
        {
            if (string.IsNullOrEmpty(_persistUrl) || string.IsNullOrEmpty(_persistWindowId)) return;
            if (_url == _persistUrl && _controller != IntPtr.Zero) return;
            _sessionId = _persistSessionId;
            _windowId = _persistWindowId;
            _url = _persistUrl;
            _error = null;
            // 先顶上次的名字与状态（下面一轮轮询会按会话投影校正）
            _name = string.IsNullOrEmpty(_persistTitle) ? null : _persistTitle;
            _phase = string.IsNullOrEmpty(_persistPhase) ? "none" : _persistPhase;
            _titleSrc = _name == null ? "none" : "persist";
            _appliedTitle = GlyphOf(_phase) + (string.IsNullOrEmpty(_name) ? BaseTitle : _name);
            titleContent = new GUIContent(_appliedTitle, "阶段：" + PhaseText(_phase) + "\n会话：" + (_name ?? BaseTitle));
            DshEmbed.Register(this, _windowId);
            Mount();
        }

        void OnEnable()
        {
            EditorApplication.update += Tick;
            // CreateInstance / AddTab 出来的实例不一定套用 [EditorWindowTitle]，先给个兜底名；
            // 只认「空」或「类名」两种未初始化状态，不覆盖 Restore/轮询已经设好的会话名。
            if (titleContent == null || string.IsNullOrEmpty(titleContent.text) || titleContent.text == GetType().Name)
                titleContent = new GUIContent(DshEmbed.DefaultTitle);
            // 从 Add Tab 菜单新建的窗没有目标（只有 dsh 那边调 Open 建的才带 url）：
            // 给个自造 windowId 去开 dsh 首页，否则多开出来的是个永远「等待挂载」的死窗。
            EditorApplication.delayCall += BootIfDetached;
        }

        /// <summary>
        /// 空窗自举：既没当前目标、也没序列化目标时才动手（域重载恢复的窗口不走这条）。
        /// 打开 dsh 首页并带上 ?dshEmbed=&lt;id&gt; —— 页面靠这个参数上报"当前在看哪个会话"，
        /// 标题与三态才有人喂数据。用户在页面里点哪个会话就进哪个，Unity 事先不需要知道会话 id。
        /// </summary>
        void BootIfDetached()
        {
            if (this == null) return;                       // delayCall 排队期间可能已被关掉
            if (!string.IsNullOrEmpty(_url) || !string.IsNullOrEmpty(_persistUrl)) return;
            if (!string.IsNullOrEmpty(_windowId)) return;   // 同一实例被重复 Enable 时不要再造一个身份
            string id = "tab-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            // ⚠ 必须走 /embed/auth，不能直接开 `/?dshEmbed=`：dsh 要一枚会话 cookie，
            //   那个路由负责签发并 302 到首页。直接开首页会得到 "dsh web authentication required"。
            //
            // project 是"我是哪台 Unity"的唯一自报凭据（v0.17.4）：空窗没有会话、没有绑定，
            // dsh 侧只认这个（= pool 里的 instance.name）。缺了它，桥接时只能退化成"随便挑个空闲实例"。
            string project = ProjectFolderName();
            string home = DshBridgeSettings.Endpoint + "/unity-pool/api/embed/auth?dshEmbed=" + Uri.EscapeDataString(id)
                + (string.IsNullOrEmpty(project) ? string.Empty : "&project=" + Uri.EscapeDataString(project));
            SetTarget(string.Empty, home, id);
            Debug.Log("[DshEmbed] 空窗自举: " + id + " → " + home);
        }

        /// <summary>
        /// 工程目录名（= dsh 池子里的 instance.name，如 `_P4_总装车间E线`）。
        /// `Application.dataPath` 是 `&lt;工程&gt;/Assets`，往上取一层再取文件名即可；取不到返回空串。
        /// </summary>
        static string ProjectFolderName()
        {
            try
            {
                string data = Application.dataPath;
                if (string.IsNullOrEmpty(data)) return string.Empty;
                string dir = System.IO.Path.GetDirectoryName(data);
                return string.IsNullOrEmpty(dir) ? string.Empty : (System.IO.Path.GetFileName(dir) ?? string.Empty);
            }
            catch { return string.Empty; }
        }

        /// <summary>
        /// 这对回调在拖窗、重排、失焦时会漏发或错发：漏发 visible ⇒ 内容永久空白；错发 invisible ⇒ 内容被永久隐藏。
        /// 所以 visible 只当"快一点恢复"的提示，invisible 一律不采信，显隐的最终裁决在 Tick。
        /// </summary>
        void OnBecameVisible() { SetHostShown(true); }

        void OnBecameInvisible() { /* 不据此隐藏；由 Tick 按主窗状态裁决 */ }

        // ---- tab 激活判定 ----

        static System.Reflection.FieldInfo _parentField;
        static bool _parentFieldTried;
        static readonly Dictionary<Type, System.Reflection.PropertyInfo> ActualViewProps =
            new Dictionary<Type, System.Reflection.PropertyInfo>();

        /// <summary>
        /// 本窗是不是所在 HostView 当前显示的那个 tab。
        /// `EditorWindow.m_Parent` 是 internal 的 `View`，`HostView.actualView` 指向正在显示的窗口。
        /// 中途任何一步拿不到都返回 true —— 宁可照常显示，也不要因为反射失效把内容永久藏掉。
        /// </summary>
        bool IsTabActive()
        {
            if (!_parentFieldTried)
            {
                _parentFieldTried = true;
                _parentField = typeof(EditorWindow).GetField("m_Parent",
                    System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
            }
            if (_parentField == null) return true;

            object parent;
            try { parent = _parentField.GetValue(this); }
            catch (Exception) { return true; }
            if (parent == null) return true;

            var type = parent.GetType();
            System.Reflection.PropertyInfo prop;
            if (!ActualViewProps.TryGetValue(type, out prop))
            {
                prop = type.GetProperty("actualView",
                    System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public |
                    System.Reflection.BindingFlags.NonPublic);
                ActualViewProps[type] = prop;
            }
            if (prop == null) return true;

            object actual;
            try { actual = prop.GetValue(parent); }
            catch (Exception) { return true; }
            // null = 该 HostView 还没选中任何窗（初始化中），按可见处理
            return actual == null || ReferenceEquals(actual, this);
        }

        void SetHostShown(bool show)
        {
            if (_shown == show) return;
            _shown = show;
            if (_host != IntPtr.Zero && Wv2.IsWindow(_host))
                Wv2.ShowWindow(_host, show ? Wv2.SW_SHOWNA : Wv2.SW_HIDE);
            SyncControllerVisible(show);
            // 拖拽提示期间藏过再亮：WebView2 的表面可能停在被藏住那一刻。让 Tick 走一次 settle，
            // 补发 Bounds + NotifyParentWindowPositionChanged —— 否则用户看到的是"窗回来了、内容空白"。
            if (show) { _settlePending = true; }
        }

        /// <summary>
        /// WebView2 的可见性独立于宿主窗口：只 ShowWindow 不动控制器 ⇒ 窗口回来了但内容仍是空白帧。
        /// 这里两态必须同步下发，并在重新可见时通知父窗口位置变化以触发重绘。
        /// </summary>
        void SyncControllerVisible(bool visible)
        {
            if (_controller == IntPtr.Zero) return;
            try
            {
                Wv2.Fn<Wv2.PutBoolFn>(_controller, 4)(_controller, visible ? 1 : 0); // put_IsVisible
                if (visible) Wv2.Fn<Wv2.NotifyPosFn>(_controller, 23)(_controller);   // NotifyParentWindowPositionChanged
            }
            catch (Exception) { }
        }

        void OnDisable()
        {
            FlushZoom();                    // 关窗/退出前把缩放落盘，别等 0.4s 去抖
            EditorApplication.update -= Tick;
            Teardown();
            DshEmbed.Forget(_windowId);
        }

        void OnDestroy()
        {
            FlushZoom();
            Teardown();
            DshEmbed.Forget(_windowId);
        }

        // ---- 诊断 ----

        public string Diag()
        {
            var sb = new StringBuilder();
            sb.Append("{\"windowId\":\"").Append(Esc(_windowId)).Append('"');
            sb.Append(",\"sessionId\":\"").Append(Esc(_sessionId)).Append('"');
            sb.Append(",\"title\":\"").Append(Esc(titleContent != null ? titleContent.text : "")).Append('"');
            sb.Append(",\"titleSrc\":\"").Append(Esc(_titleSrc)).Append('"');
            sb.Append(",\"name\":\"").Append(Esc(_name ?? "")).Append('"');
            sb.Append(",\"phase\":\"").Append(Esc(_phase)).Append('"');
            sb.Append(",\"foreground\":").Append(HostForeground() ? "true" : "false");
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
            sb.Append(",\"zoom\":").Append((_zoomLevel >= 0 ? ZoomLadder[_zoomLevel] : 1f).ToString("0.###"));
            sb.Append(",\"zoomLevel\":").Append(_zoomLevel);
            sb.Append(",\"zoomTarget\":").Append(_zoomTarget);
            sb.Append(",\"zoomPersisted\":").Append(_persistZoom.ToString("0.###"));
            sb.Append(",\"zoomPersistedAt\":").Append(_persistZoomAt);
            sb.Append(",\"zoomApplies\":").Append(_zoomApplies);
            sb.Append(",\"hookTries\":").Append(_hookTries);
            sb.Append(",\"wheelsSeen\":").Append(_wheelCount);
            sb.Append(",\"screenRect\":[").Append(_rectPxScreen.x).Append(',').Append(_rectPxScreen.y).Append(']');
            sb.Append(",\"rectValid\":").Append(_rectValid ? "true" : "false");
            sb.Append(",\"appliedRect\":[").Append(_lastX).Append(',').Append(_lastY).Append(',')
              .Append(_lastW).Append(',').Append(_lastH).Append(']');
            sb.Append(",\"owner\":").Append(_owner.ToInt64());
            sb.Append(",\"driftFixes\":").Append(_driftFixes);
            sb.Append(",\"settlePending\":").Append(_settlePending ? "true" : "false");
            sb.Append(",\"dropZone\":").Append(_dropZone);
            sb.Append(",\"dropSummary\":").Append(_dropSummary == null ? "null" : "\"" + Esc(_dropSummary) + "\"");
            sb.Append(",\"shown\":").Append(_shown ? "true" : "false");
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

            // owner 必须是承载本 EditorWindow 的容器窗，而不是 Unity 主窗：
            // 两者同为 UnityContainerWndClass 顶层窗，认错 owner 就会被容器窗永久压住。
            if (_owner == IntPtr.Zero && _rectValid) _owner = FindContainerWindow(_rectPxScreen);
            IntPtr parent = _owner != IntPtr.Zero ? _owner : DshEmbed.UnityMainWindow();
            if (parent == IntPtr.Zero) { _error = "取不到 Unity 主窗口句柄"; Repaint(); return; }

            if (_host == IntPtr.Zero)
            {
                // 建窗之前先扫一遍：域重载/异常关闭会留下没人认领的同名宿主窗（一块空白框浮在编辑器上）
                DshEmbed.RetireOrphanHosts();
                // 先不带 WS_VISIBLE 建窗，随后 SW_SHOWNA 显示：出现时不抢 Unity 的焦点；
                // 之后用户点进来可以正常激活并输入（不能设 WS_EX_NOACTIVATE，否则键盘收不到）。
                int ex = TopLevelHost ? Wv2.WS_EX_TOOLWINDOW : 0;
                int style = TopLevelHost
                    ? (Wv2.WS_POPUP | Wv2.WS_CLIPCHILDREN)
                    : (Wv2.WS_CHILD | Wv2.WS_CLIPCHILDREN | Wv2.WS_CLIPSIBLINGS);
                _host = Wv2.CreateWindowExW(ex, "STATIC", DshEmbed.HostWindowTitle, style,
                    _rectValid ? Mathf.RoundToInt(_rectPxScreen.x) : 0,
                    _rectValid ? Mathf.RoundToInt(_rectPxScreen.y) : 0,
                    _rectValid ? Mathf.RoundToInt(_rectPxSize.x) : 8,
                    _rectValid ? Mathf.RoundToInt(_rectPxSize.y) : 8,
                    parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                if (_host == IntPtr.Zero)
                {
                    _error = "创建承载窗口失败 (err=" + Marshal.GetLastWin32Error() + ")";
                    Debug.LogWarning("[DshEmbed] " + _error);
                    Repaint();
                    return;
                }
                Wv2.ShowWindow(_host, Wv2.SW_SHOWNA);
                Debug.Log("[DshEmbed] host created hwnd=" + _host.ToInt64()
                    + " rect=" + Mathf.RoundToInt(_rectPxScreen.x) + "," + Mathf.RoundToInt(_rectPxScreen.y)
                    + "," + Mathf.RoundToInt(_rectPxSize.x) + "," + Mathf.RoundToInt(_rectPxSize.y)
                    + " owner=" + parent.ToInt64() + " rectValid=" + _rectValid);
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
                    AttachZoom(core);
                    RestoreZoom();
                    _hookTries = 0; _hookAt = 0;   // 新文档：补装计时重新起算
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
            try
            {
                _hookTries = 0; _hookAt = 0;            // 每次导航都重新补装拦截器
                Wv2.Fn<Wv2.NavigateFn>(_core, 5)(_core, _url);
            }
            catch (Exception err) { _error = "导航异常: " + err.Message; Repaint(); }
        }

        // ---- 缩放 ----

        /// <summary>装滚轮拦截脚本与消息通道（脚本按"每次文档创建"注册，导航后依然生效，只需装一次）。</summary>
        void AttachZoom(IntPtr core)
        {
            try
            {
                IntPtr silent = Wv2.CreateHandler(new Wv2.StringCompletedFn(
                    delegate (IntPtr s, int hr, IntPtr text) { return 0; }));
                int hr1 = Wv2.Fn<Wv2.InjectScriptFn>(core, 27)(core, ZoomScript, silent); // AddScriptToExecuteOnDocumentCreated

                long token;
                IntPtr handler = Wv2.CreateHandler(new Wv2.WebMessageFn(OnZoomMessage));
                int hr2 = Wv2.Fn<Wv2.AddMessageHandlerFn>(core, 34)(core, handler, out token); // add_WebMessageReceived

                Debug.Log("[DshEmbed] stage=zoom-hook inject=0x" + hr1.ToString("X8") + " msg=0x" + hr2.ToString("X8"));
            }
            catch (Exception err)
            {
                // 注入失败不算挂载失败：Ctrl+滚轮会退回原生缩放（卡，但能用）
                Debug.LogWarning("[DshEmbed] 缩放钩子安装失败: " + err.Message);
            }
        }

        /// <summary>
        /// 补装滚轮拦截器。AddScriptToExecuteOnDocumentCreated 只对"之后创建的文档"生效、且注册是异步的，
        /// 首屏常常抢在注册完成前就导航完 ⇒ 那一屏没有拦截器，Ctrl+滚轮退回原生缩放（正是"卡"的观感）。
        /// 脚本自带 __dshZoomHook 幂等哨兵，重复执行无副作用。
        /// </summary>
        void EnsureZoomHook(double now)
        {
            if (_controller == IntPtr.Zero || _core == IntPtr.Zero || !_ready) return;
            if (_hookTries >= HookTries || now < _hookAt) return;
            _hookTries++;
            _hookAt = now + (_hookTries == 1 ? 1.2 : 2.5);
            try
            {
                int hr = Wv2.Fn<Wv2.InjectScriptFn>(_core, 29)(_core, ZoomScript, IntPtr.Zero); // ExecuteScript（当前文档）
                Debug.Log("[DshEmbed] zoom-hook 补装 #" + _hookTries + " hr=0x" + hr.ToString("X8"));
            }
            catch (Exception err) { Debug.LogWarning("[DshEmbed] zoom-hook 补装异常: " + err.Message); }
        }

        /// <summary>页面报上来的只有方向（-1/0/1），缩放值一律由本窗决定。</summary>
        int OnZoomMessage(IntPtr self, IntPtr sender, IntPtr args)
        {
            try
            {
                IntPtr json;
                if (Wv2.Fn<Wv2.GetPtrFn>(args, 4)(args, out json) == 0 && json != IntPtr.Zero) // get_WebMessageAsJson
                {
                    string text = Marshal.PtrToStringUni(json);
                    Marshal.FreeCoTaskMem(json);
                    int dir;
                    if (!string.IsNullOrEmpty(text) && int.TryParse(text, out dir))
                        Post(delegate { OnZoomWheel(dir); });
                }
            }
            catch (Exception err) { Debug.LogWarning("[DshEmbed] zoom-msg 异常: " + err.Message); }
            return 0;
        }

        void OnZoomWheel(int dir)
        {
            if (_zoomLevel < 0) _zoomLevel = NearestZoomLevel(_persistZoom > 0.01f ? _persistZoom : 1f);
            if (_zoomTarget < 0) _zoomTarget = _zoomLevel;

            int want = dir == 0 ? ZoomLevel100 : _zoomTarget + (dir > 0 ? 1 : -1);
            // 目标按"用户真正滚了多少格"累计，不跟当前档位绑定：
            //   绑定的写法会让目标跟着已生效档位一路往下滑（甩一把就滑到最低档，实测 15 格走完 4 档）。
            _zoomTarget = Mathf.Clamp(want, 0, ZoomLadder.Length - 1);
            _zoomLastWheelAt = EditorApplication.timeSinceStartup;
            // 滚一屏就刷十几条日志会让 Console 变噪音：前 3 条 + 之后每 25 条留一条
            if (_wheelCount < 3 || _wheelCount % 25 == 0)
                Debug.Log("[DshEmbed] zoom-wheel dir=" + dir + " level=" + _zoomLevel + " target=" + _zoomTarget + " n=" + _wheelCount);
            _wheelCount++;
        }

        /// <summary>
        /// 等手停下来再落：滚轮消息在重页上会以 ~100ms 间隔排队到达，按"每条消息下发一次"就是每格重排一次；
        /// 而一次跨几档和跨一档的重排成本几乎一样 ⇒ 合并成一次，直接跳到累计目标。
        /// 一直滚也有上限（ZoomMaxLagSeconds），保证画面不会长时间不动。
        /// </summary>
        void SettleZoom(double now)
        {
            if (_controller == IntPtr.Zero || _zoomLevel < 0 || _zoomTarget < 0) return;
            if (_zoomTarget == _zoomLevel) return;
            bool quiet = now - _zoomLastWheelAt >= ZoomQuietSeconds;
            bool overdue = now - _zoomLastApplyAt >= ZoomMaxLagSeconds;
            if (!quiet && !overdue) return;
            _zoomLastApplyAt = now;
            _zoomLevel = _zoomTarget;
            _zoomApplies++;
            ApplyZoomFactor(ZoomLadder[_zoomLevel]);
        }

        void ApplyZoomFactor(float z)
        {
            if (_controller == IntPtr.Zero) return;
            try { Wv2.Fn<Wv2.PutDoubleFn>(_controller, 8)(_controller, z); }   // put_ZoomFactor
            catch (Exception) { }
            _zoomDirtyAt = EditorApplication.timeSinceStartup;
        }

        /// <summary>
        /// 恢复上次的缩放：布局里的值和 EditorPrefs 里的值各带时间戳，取写得更晚的那个。
        /// 只看"有没有值"会让局部保存的旧值赢过实时值 —— 崩溃重启后缩放回退就是这么来的。
        /// </summary>
        void RestoreZoom()
        {
            float fromPrefs = EditorPrefs.GetFloat(ZoomPrefKey, -1f);
            long prefsAt;
            long.TryParse(EditorPrefs.GetString(ZoomAtKey, "0"), out prefsAt);

            float z = 1f;
            if (fromPrefs > 0.01f && prefsAt >= _persistZoomAt) z = fromPrefs;      // 实时值更新
            else if (_persistZoom > 0.01f) z = _persistZoom;                        // 布局里的更新（或只在布局里有）
            else if (fromPrefs > 0.01f) z = fromPrefs;

            _zoomLevel = NearestZoomLevel(z);
            _zoomTarget = _zoomLevel;
            ApplyZoomFactor(ZoomLadder[_zoomLevel]);
        }

        /// <summary>落盘：序列化字段进 .dwlt 布局，EditorPrefs 立刻写（崩溃也能救回来），两处都盖时间戳。</summary>
        void FlushZoom()
        {
            if (_zoomDirtyAt < 0 || _zoomLevel < 0) return;
            _zoomDirtyAt = -1;
            _persistZoom = ZoomLadder[Mathf.Clamp(_zoomLevel, 0, ZoomLadder.Length - 1)];
            _persistZoomAt = DateTime.UtcNow.Ticks;
            EditorPrefs.SetFloat(ZoomPrefKey, _persistZoom);
            EditorPrefs.SetString(ZoomAtKey, _persistZoomAt.ToString());
        }

        /// <summary>
        /// 回读 controller 的缩放：Ctrl+± / Ctrl+0 / profile 恢复绕过本窗改了它时，
        /// 把值收回来并落盘 —— 否则"我设的缩放没被记住"会再次发生。
        /// </summary>
        void PollZoom(double now)
        {
            if (_controller == IntPtr.Zero || _zoomLevel < 0 || now < _zoomPollAt) return;
            _zoomPollAt = now + 2.0;
            // 刚滚过就回读会把"用户累计到一半的目标"按当前值打平，等于吞掉后面的格子
            if (now - _zoomLastWheelAt < 1.0) return;
            double cur;
            try
            {
                if (Wv2.Fn<Wv2.GetDoubleFn>(_controller, 7)(_controller, out cur) != 0 || cur <= 0.01) return;
            }
            catch (Exception) { return; }
            int lv = NearestZoomLevel((float)cur);
            if (lv == _zoomLevel) return;
            _zoomLevel = lv;
            _zoomTarget = lv;
            _zoomDirtyAt = now;
            Debug.Log("[DshEmbed] 缩放被外部改动，接受为 " + ZoomLadder[lv].ToString("0.##"));
        }

        // ---- 标题跟随会话 + 运行状态 ----

        /// <summary>
        /// 拉一次「当前会话 + 标题 + 状态」。请求走线程池（HttpWebRequest 是阻塞的，别占编辑器主线程），
        /// 主线程只做 titleContent 赋值。发出去没回来就跳过这一轮 —— 不排队、不叠加。
        /// 没有 _sessionId 也照拉：页面切到某个会话后，host 会把 id 一并回给我们（窗口就是这样"跟上"切换的）。
        /// </summary>
        void PollSessionState(double now)
        {
            if (_titleBusy || now < _titlePollAt) return;
            _titlePollAt = now + TitlePollSeconds;
            string url = StateEndpoint();
            if (url == null) return;
            _titleBusy = true;
            System.Threading.ThreadPool.QueueUserWorkItem(delegate { FetchState(url); });
        }

        /// <summary>
        /// 从本窗自己的导航 URL 推 host 根：窗口显示的就是这台 dsh，scheme+authority 必然一致。
        /// 不另存一份 host 配置 —— 少一处会和实际页面打架的副本。
        /// </summary>
        string StateEndpoint()
        {
            if (string.IsNullOrEmpty(_url)) return null;
            try
            {
                var uri = new Uri(_url);
                return uri.Scheme + "://" + uri.Authority + StatePath
                    + Uri.EscapeDataString(_windowId ?? "")
                    + "&sessionId=" + Uri.EscapeDataString(_sessionId ?? "");
            }
            catch (Exception) { return null; }
        }

        string SeenEndpoint()
        {
            if (string.IsNullOrEmpty(_url)) return null;
            try
            {
                var uri = new Uri(_url);
                return uri.Scheme + "://" + uri.Authority + SeenPath;
            }
            catch (Exception) { return null; }
        }

        void FetchState(string url)
        {
            string text = null;
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.Proxy = null;          // 回环地址不过系统/企业代理（否则可能被劫到代理上去等超时）
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                req.KeepAlive = false;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    text = reader.ReadToEnd();
            }
            catch (Exception) { text = null; }     // 插件没起/没这个路由/超时：保持现状，不刷日志
            string title = text == null ? null : JsonStringField(text, "title");
            string phase = text == null ? null : JsonStringField(text, "phase");
            string sid = text == null ? null : JsonStringField(text, "sessionId");
            Post(delegate { _titleBusy = false; ApplySessionState(title, phase, sid); });
        }

        /// <summary>
        /// 三个入参各自的 null 语义要分清（合并起来会写出"没拿到就当空"的假状态）：
        ///   title   null = 这一发没拿到（保持现状）；"" = host 说这会话还没有名字（用兜底）
        ///   phase   null = 没拿到（保持现状）；否则 none/running/unread
        ///   sid     非空且与当前不同 = 页面切了会话，跟上（并写进 _persistSessionId，域重载后不丢）
        /// </summary>
        void ApplySessionState(string title, string phase, string sid)
        {
            if (!string.IsNullOrEmpty(sid) && !string.Equals(sid, _sessionId, StringComparison.Ordinal))
            {
                _sessionId = sid;
                _persistSessionId = sid;
            }
            if (!string.IsNullOrEmpty(phase)) _phase = phase;
            if (title != null)
            {
                _name = title.Trim();
                _titleSrc = "host";
            }

            string bare = string.IsNullOrEmpty(_name) ? BaseTitle : _name;
            string wanted = GlyphOf(_phase) + bare;
            _persistTitle = _name ?? string.Empty;
            _persistPhase = _phase;
            if (string.Equals(wanted, _appliedTitle, StringComparison.Ordinal)) return;
            _appliedTitle = wanted;
            titleContent = new GUIContent(wanted, "阶段：" + PhaseText(_phase) + "\n会话：" + bare);
            Debug.Log("[DshEmbed] 标题: " + wanted + "  phase=" + _phase + "  sid=" + (_sessionId ?? ""));
            Repaint();
        }

        /// <summary>状态前缀。tab 从尾部截断，所以只能放最前；未知状态不加符号（不骗人）。</summary>
        static string GlyphOf(string phase)
        {
            if (string.Equals(phase, "running", StringComparison.Ordinal)) return GlyphRunning;
            if (string.Equals(phase, "unread", StringComparison.Ordinal)) return GlyphUnread;
            return string.Empty;
        }

        static string PhaseText(string phase)
        {
            if (string.Equals(phase, "running", StringComparison.Ordinal)) return "执行中";
            if (string.Equals(phase, "unread", StringComparison.Ordinal)) return "已完成未读";
            return "无";
        }

        /// <summary>
        /// unread 的认读：本进程在前台、且 unread 连续被看到 SeenDelaySeconds，才发 ui-seen。
        /// 为什么不在"切回来"的瞬间就认读：那样「已完成未读」永远来不及显示，等于没这个状态。
        /// 人不在前台就不替你认读（_unreadSince 归零），回来重新计 3 秒。
        /// </summary>
        void TickUnread(double now)
        {
            if (!string.Equals(_phase, "unread", StringComparison.Ordinal) || _seenBusy)
            {
                _unreadSince = 0;
                return;
            }
            if (!HostForeground())
            {
                _unreadSince = 0;
                return;
            }
            if (_unreadSince <= 0) { _unreadSince = now; return; }
            if (now - _unreadSince < SeenDelaySeconds) return;
            string url = SeenEndpoint();
            if (url == null) { _unreadSince = 0; return; }
            _seenBusy = true;
            string sid = _sessionId;
            System.Threading.ThreadPool.QueueUserWorkItem(delegate { SendSeen(url, sid); });
        }

        void SendSeen(string url, string sessionId)
        {
            bool ok = false;
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "POST";
                req.Proxy = null;
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                req.KeepAlive = false;
                req.ContentType = "application/json";
                byte[] body = Encoding.UTF8.GetBytes("{\"sessionId\":\"" + Esc(sessionId ?? string.Empty) + "\"}");
                req.ContentLength = body.Length;
                using (var stream = req.GetRequestStream()) stream.Write(body, 0, body.Length);
                using (var resp = (HttpWebResponse)req.GetResponse()) { }
                ok = true;
            }
            catch (Exception) { ok = false; }
            // 成功才归零：失败下一轮会重试（host 没起的时候不该把"看过"记在本地，否则 ● 会莫名消失）
            Post(delegate { _seenBusy = false; if (ok) _unreadSince = 0; });
        }

        /// <summary>
        /// 本进程（Unity 编辑器）是不是前台。WebView 宿主是 owns 的 popup ——
        /// 焦点落在页面里时 GetForegroundWindow 仍返回它，按 pid 比就够，不用枚举窗口。
        /// </summary>
        static bool HostForeground()
        {
            IntPtr fg = Wv2.GetForegroundWindow();
            if (fg == IntPtr.Zero) return false;
            uint pid;
            Wv2.GetWindowThreadProcessId(fg, out pid);
            return pid == (uint)HostProcessId();
        }

        static int _hostPid;

        static int HostProcessId()
        {
            if (_hostPid == 0)
            {
                try { _hostPid = System.Diagnostics.Process.GetCurrentProcess().Id; }
                catch (Exception) { _hostPid = -1; }
            }
            return _hostPid;
        }

        /// <summary>
        /// 取 JSON 里的字符串字段；字段缺失 / 为 null / 不是字符串时返回 null（调用方据此判断"没拿到"）。
        /// 不用 JsonUtility：它要求先有强类型，且对 "title": null 会静默给空串，和"没有名字"分不开。
        /// </summary>
        static string JsonStringField(string json, string name)
        {
            if (string.IsNullOrEmpty(json)) return null;
            int at = json.IndexOf("\"" + name + "\"", StringComparison.Ordinal);
            if (at < 0) return null;
            int colon = json.IndexOf(':', at + name.Length + 2);
            if (colon < 0) return null;
            int i = colon + 1;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            if (i >= json.Length || json[i] != '"') return null;
            int start = i;
            for (i++; i < json.Length; i++)
            {
                if (json[i] == '\\') { i++; continue; }
                if (json[i] == '"') break;
            }
            if (i >= json.Length) return null;
            return JsonString(json.Substring(start, i - start + 1));
        }

        /// <summary>把 JSON 字符串字面量还原成原文（"a\"b" → a"b）。</summary>
        static string JsonString(string literal)
        {
            string s = (literal ?? string.Empty).Trim();
            if (s.Length < 2 || s[0] != '"' || s[s.Length - 1] != '"') return s;
            var sb = new StringBuilder(s.Length);
            for (int i = 1; i < s.Length - 1; i++)
            {
                char c = s[i];
                if (c != '\\' || i + 1 >= s.Length - 1) { sb.Append(c); continue; }
                char e = s[++i];
                switch (e)
                {
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'u':
                        if (i + 4 < s.Length)
                        {
                            int code;
                            if (int.TryParse(s.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                            {
                                sb.Append((char)code);
                                i += 4;
                                break;
                            }
                        }
                        sb.Append("\\u");
                        break;
                    default: sb.Append(e); break;   // \" \\ \/ 等
                }
            }
            return sb.ToString();
        }

        static int NearestZoomLevel(float z)
        {
            if (z <= 0.01f) return ZoomLevel100;
            int best = ZoomLevel100;
            float bestErr = float.MaxValue;
            for (int i = 0; i < ZoomLadder.Length; i++)
            {
                float err = Mathf.Abs(Mathf.Log(ZoomLadder[i] / z));
                if (err < bestErr) { bestErr = err; best = i; }
            }
            return best;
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

            if (_dropZone >= 0) { DrawDropHint(); return; }
            DrawToast();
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

        // ---- 拖拽提示层（Unity 原生绘制；此刻宿主窗已 SW_HIDE，这块画在 EditorWindow 客户区上） ----

        static readonly Color HintBg = new Color(0.078f, 0.086f, 0.102f, 1f);
        static readonly Color HintZoneIdle = new Color(1f, 1f, 1f, 0.035f);
        static readonly Color HintZoneHot = new Color(0.29f, 0.62f, 1f, 0.16f);
        static readonly Color HintBorderIdle = new Color(1f, 1f, 1f, 0.13f);
        static readonly Color HintBorderHot = new Color(0.45f, 0.72f, 1f, 0.95f);
        static readonly Color HintText = new Color(0.90f, 0.93f, 0.97f, 1f);
        static readonly Color HintDim = new Color(0.62f, 0.67f, 0.74f, 1f);
        static readonly Color HintAccent = new Color(0.45f, 0.72f, 1f, 1f);

        static GUIStyle _hintTitle, _hintBody, _hintBanner, _hintStrip, _toastStyle;

        static GUIStyle MakeStyle(int size, TextAnchor anchor, Color color, bool bold, bool wrap)
        {
            var s = new GUIStyle(bold ? EditorStyles.boldLabel : EditorStyles.label)
            {
                fontSize = size,
                alignment = anchor,
                wordWrap = wrap,
                richText = false,
                clipping = TextClipping.Clip,
            };
            s.normal.textColor = color;
            return s;
        }

        static GUIStyle HintTitle { get { return _hintTitle ?? (_hintTitle = MakeStyle(14, TextAnchor.UpperCenter, HintText, true, true)); } }
        static GUIStyle HintBody { get { return _hintBody ?? (_hintBody = MakeStyle(11, TextAnchor.UpperCenter, HintDim, false, true)); } }
        static GUIStyle HintBanner { get { return _hintBanner ?? (_hintBanner = MakeStyle(12, TextAnchor.MiddleCenter, HintAccent, true, false)); } }
        static GUIStyle HintStrip { get { return _hintStrip ?? (_hintStrip = MakeStyle(12, TextAnchor.MiddleCenter, HintText, true, false)); } }
        static GUIStyle ToastStyle { get { return _toastStyle ?? (_toastStyle = MakeStyle(11, TextAnchor.MiddleCenter, HintText, false, false)); } }

        static void Fill(Rect r, Color c)
        {
            if (Event.current == null || Event.current.type != EventType.Repaint) return;
            if (r.width <= 0f || r.height <= 0f) return;
            EditorGUI.DrawRect(r, c);
        }

        static void Frame(Rect r, Color c, float t)
        {
            Fill(new Rect(r.x, r.y, r.width, t), c);
            Fill(new Rect(r.x, r.yMax - t, r.width, t), c);
            Fill(new Rect(r.x, r.y + t, t, r.height - t * 2f), c);
            Fill(new Rect(r.xMax - t, r.y + t, t, r.height - t * 2f), c);
        }

        void DrawDropHint()
        {
            float w = position.width, h = position.height;
            if (w < 60f || h < 80f) return;

            // 底色整块铺满：宿主窗已藏，这块就是用户看到的全部画面，不能留透明（会露出编辑器底纹）
            Fill(new Rect(0f, 0f, w, h), HintBg);

            const float pad = DropHintPad;
            float bannerH = h >= 240f ? 34f : 0f;
            float stripH = DropStripHeightPoints;
            float gap = 8f;
            float top = bannerH + pad * 0.5f;
            // bodyH 由「剩余空间」倒算 ⇒ z2.y 恒等于 h - pad - stripH，与 bannerH 无关。
            // 这也是 DropStripRatio 只算 pad+stripH 而不用管横幅的原因：两边同一个落点。
            float bodyH = Mathf.Max(48f, h - top - pad - stripH - gap);
            float colW = Mathf.Max(40f, (w - pad * 2f - gap) * 0.5f);

            var z0 = new Rect(pad, top, colW, bodyH);
            var z1 = new Rect(pad + colW + gap, top, colW, bodyH);
            var z2 = new Rect(pad, top + bodyH + gap, w - pad * 2f, stripH);

            if (bannerH > 0f)
            {
                string banner = string.IsNullOrEmpty(_dropSummary)
                    ? "松开鼠标 → 插入到输入框光标处 · ESC 取消"
                    : "松开鼠标 → 插入到输入框光标处 · " + _dropSummary + " · ESC 取消";
                GUI.Label(new Rect(pad, 0f, w - pad * 2f, bannerH), banner, HintBanner);
            }

            DrawZone(z0, "① 基础栏", "引用令牌 + SceneSearch 查询串\n知道是什么、在哪、怎么一键查", 0);
            DrawZone(z1, "② 详细栏", "组件全字段 / UI 树 / 父链引用\n够直接改，不用再追问", 1);
            DrawZone(z2, "③ 视图栏 · 详细 + 当前 Scene 快照", "拖任何东西都行 —— 视图本身拖不动，这一栏替你把画面拍下来", 2, true);
        }

        void DrawZone(Rect r, string title, string body, int zone, bool singleLine = false)
        {
            bool hot = _dropZone == zone;
            Fill(r, hot ? HintZoneHot : HintZoneIdle);
            Frame(r, hot ? HintBorderHot : HintBorderIdle, hot ? 2f : 1f);

            // 横条够高时也画副标题：只放一行标题太浪费，用户看不出"视图栏"到底是干什么的。
            // 阈值按 GUI 点算：position.height 是点不是物理像素（本机 200% 时 1061px = 530.5pt），
            // 横条实际只有 ~64pt —— 按 72 判就永远进不来。
            if (singleLine && r.height < 58f)
            {
                GUI.Label(new Rect(r.x + 6f, r.y, r.width - 12f, r.height), title, HintStrip);
                return;
            }

            float titleH = singleLine ? 24f : Mathf.Min(26f, r.height * 0.3f);
            var titleRect = new Rect(r.x + 6f,
                r.y + (singleLine ? 6f : Mathf.Max(8f, r.height * 0.16f)),
                r.width - 12f, titleH);
            GUI.Label(titleRect, title, singleLine ? HintStrip : HintTitle);

            var bodyRect = new Rect(r.x + 8f, titleRect.yMax + 2f, r.width - 16f,
                Mathf.Max(0f, r.yMax - titleRect.yMax - 6f));
            if (bodyRect.height > 10f) GUI.Label(bodyRect, body, HintBody);
        }

        void DrawToast()
        {
            if (string.IsNullOrEmpty(_dropToast)) return;
            float w = position.width, h = position.height;
            if (w < 80f || h < 40f) return;
            var style = ToastStyle;
            var boxW = Mathf.Min(w - 24f, 460f);
            var boxH = 30f;
            var r = new Rect((w - boxW) * 0.5f, h - boxH - 18f, boxW, boxH);
            Fill(r, new Color(0.10f, 0.11f, 0.13f, 0.96f));
            Frame(r, _dropToastError ? new Color(1f, 0.42f, 0.42f, 0.9f) : new Color(0.36f, 0.78f, 0.48f, 0.9f), 1f);
            var prev = style.normal.textColor;
            style.normal.textColor = _dropToastError ? new Color(1f, 0.72f, 0.72f) : new Color(0.72f, 0.92f, 0.78f);
            GUI.Label(r, _dropToast, style);
            style.normal.textColor = prev;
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

            double nowTick = EditorApplication.timeSinceStartup;
            EnsureZoomHook(nowTick);
            SettleZoom(nowTick);
            if (_zoomDirtyAt > 0 && nowTick - _zoomDirtyAt > 0.4) FlushZoom();
            PollZoom(nowTick);
            PollSessionState(nowTick);
            TickUnread(nowTick);
            if (_dropToastUntil > 0 && nowTick > _dropToastUntil) { _dropToastUntil = 0; _dropToast = null; Repaint(); }

            // 显隐裁决：只有主窗真的不可用（已关/最小化）才隐藏，其余情况一律显示。
            // 拖动、失焦、换面板都不该让内容消失 —— 这条取代了 OnBecameInvisible 的"隐藏即永久"。
            // 认领本窗的容器窗作为 owner：owned 关系由系统保证 z 序，比手动抢层可靠。
            //
            // ⚠ 容器窗会**随 dock 形态换人**：dock 着时本窗就画在主窗里（容器 = 主窗）；
            //   一旦拖成浮动窗，Unity 给这个窗**新建**一个独立的 UnityContainerWndClass。
            //   原先只在 `_owner == 0 || !IsWindow(_owner)` 时重找 —— 而主窗永远活着，
            //   于是浮窗态下 owner 仍指着主窗，宿主窗与浮窗容器成了同 owner 的**兄弟**：
            //   后建的容器整块压在宿主窗上，用户看到的就是"浮窗一片空白"。
            //   实测证据（0.9.4，拖出前后）：host 276142 rect=(1101,335,313,557)，
            //   它的 GW_HWNDPREV[0] 正是浮窗容器 603754 UnityContainerWndClass rect=(1095,313,325,584)，
            //   内容区完全重合 ⇒ 位置跟对了、只有 z 序被盖。
            //   所以按 0.5s 复检（EnumWindows 一次，别逐帧），换人就重插。
            if (nowTick >= _ownerCheckAt)
            {
                _ownerCheckAt = nowTick + OwnerCheckSeconds;
                IntPtr found = FindContainerWindow(_rectPxScreen);
                // 只在"确实找到"时改：主窗最小化/浮窗拖到屏外时 found 可能为 0，
                // 那属于暂时性状态，保留旧 owner 让 usable 判据去决定显隐。
                if (found != IntPtr.Zero && found != _owner) { _owner = found; _ownerChanged = true; }
                else if (_owner == IntPtr.Zero || !Wv2.IsWindow(_owner)) _owner = found;
            }
            if (_owner != IntPtr.Zero && Wv2.IsWindow(_host)
                && Wv2.GetWindowLongPtr(_host, Wv2.GWLP_HWNDPARENT) != _owner)
            {
                Wv2.SetWindowLongPtr(_host, Wv2.GWLP_HWNDPARENT, _owner);
                _ownerChanged = true;
            }
            if (_ownerChanged)
            {
                // 换 owner 后系统会重排 z 序，但不保证立即生效；主动插一次，用户不用等下一轮重绘。
                _ownerChanged = false;
                AnchorAboveMain(_host, _owner);
                _settlePending = true;
            }

            IntPtr refWin = _owner != IntPtr.Zero ? _owner : DshEmbed.UnityMainWindow();
            bool usable = refWin != IntPtr.Zero && Wv2.IsWindowVisible(refWin) && !Wv2.IsIconic(refWin);

            // dock 成 tab 后，本窗区域可能正被同 dock 区的**别的** tab 占着：
            // 宿主窗是独立 HWND，Unity 切 tab 不会自动藏它 —— 不自己判的话，切走以后
            // 网页画面仍然浮在那儿，把新的 tab 整个盖住。浮动窗的 actualView 恒为自己，此判据对两种形态都成立。
            bool tabActive = IsTabActive();

            // 拖拽提示态：宿主窗必须让位 —— 它是 owner 的 owned POPUP，系统保证它压在 owner 之上，
            // SetWindowPos 压不下去，只有 SW_HIDE 能让 EditorWindow 的客户区露出来。
            bool dropHint = _dropZone >= 0;
            SetHostShown(usable && tabActive && !dropHint);
            if (!usable || !tabActive) return;
            if (dropHint)
            {
                // 每帧排一次重绘：提示层要跟着鼠标换栏高亮，拖拽期间本来就该刷新
                if (_dropLastZone != _dropZone) _dropLastZone = _dropZone;
                Repaint();
                return;                     // 提示期间不跟位置漂移：宿主窗藏着，纠了也看不见
            }
            if (_dropLastZone >= 0) { _dropLastZone = -1; Repaint(); }

            // owner 正常时系统保证在 owner 之上；这里只兜住被同 owner 的兄弟窗压住的情况。
            // IsAbove 要沿 GW_HWNDPREV 逐环走，逐帧跑等于每帧几百次系统调用，这里降到 0.5s 一次。
            if (nowTick >= _zCheckAt)
            {
                _zCheckAt = nowTick + 0.5;
                if (!IsAbove(_host, refWin)) AnchorAboveMain(_host, refWin);
            }

            var origin = TopLevelHost ? _rectPxScreen : _rectPxOrigin;
            int x = Mathf.RoundToInt(origin.x);
            int y = Mathf.RoundToInt(origin.y);
            int w = Mathf.RoundToInt(_rectPxSize.x);
            int h = Mathf.RoundToInt(_rectPxSize.y);

            bool resized = w != _lastW || h != _lastH;
            _lastX = x; _lastY = y; _lastW = w; _lastH = h;

            // 与真实窗口矩形逐帧比对，而不是「只在期望值变化时下发」：
            // 一次性下发若被系统/重排覆盖（实测会出现 8×8 的残留窗），之后就永远没有机会纠正。
            Wv2.RECT cur;
            bool known = Wv2.GetWindowRect(_host, out cur);
            bool drift = !known || cur.Left != x || cur.Top != y || cur.Width != w || cur.Height != h;

            if (drift)
            {
                _driftFixes++;
                Wv2.SetWindowPos(_host, IntPtr.Zero, x, y, w, h, Wv2.SWP_NOZORDER | Wv2.SWP_NOACTIVATE);
                _lastMoveAt = EditorApplication.timeSinceStartup;
                _settlePending = true;
                // 拖动/缩放过程中就得跟上，否则内容画在旧位置
                if (resized) ApplyBounds(true);
                NotifyParentMoved();
                return;
            }

            // 位置落定后的最后一发：拖动途中发出的通知会被合成器丢弃，
            // 不补这一发就会停在旧表面（用户看到的就是"窗口还在、内容整块空白"）。
            if (_settlePending && EditorApplication.timeSinceStartup - _lastMoveAt >= SettleSeconds)
            {
                _settlePending = false;
                ApplyBounds(true);
                NotifyParentMoved();
            }
        }

        const double SettleSeconds = 0.25;

        /// <summary>
        /// 容器窗复检间隔。dock 态容器 = Unity 主窗，浮动态容器 = Unity 为该窗新建的独立顶层窗；
        /// 拖进拖出会换人，必须定期复检。0.5s 跟手足够，又不必逐帧 EnumWindows。
        /// </summary>
        const double OwnerCheckSeconds = 0.5;

        /// <summary>
        /// 找承载本 EditorWindow 的顶层容器窗。Unity 给每个浮动编辑器窗单独建了一个
        /// UnityContainerWndClass 顶层窗（主窗本身也是这个类），宿主窗必须认它为 owner，
        /// 否则会被它盖住 —— 表现为"标题栏还在、内容整块空白"。
        /// 判据：同进程、同类名、矩形包含内容区左上角、面积最小者（主窗面积远大于容器窗）。
        /// </summary>
        static IntPtr FindContainerWindow(Vector2 contentOrigin)
        {
            uint me = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
            int px = Mathf.RoundToInt(contentOrigin.x), py = Mathf.RoundToInt(contentOrigin.y);
            IntPtr best = IntPtr.Zero;
            long bestArea = long.MaxValue;

            Wv2.EnumWindows(delegate (IntPtr h, IntPtr l)
            {
                uint pid;
                Wv2.GetWindowThreadProcessId(h, out pid);
                if (pid != me) return true;

                var cls = new StringBuilder(64);
                Wv2.GetClassName(h, cls, 64);
                if (cls.ToString() != "UnityContainerWndClass") return true;

                Wv2.RECT r;
                if (!Wv2.GetWindowRect(h, out r)) return true;
                if (px < r.Left || py < r.Top || px > r.Left + r.Right - r.Left || py > r.Top + r.Bottom - r.Top) return true;

                long area = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
                if (area < bestArea) { bestArea = area; best = h; }
                return true;
            }, IntPtr.Zero);

            return best;
        }

        /// <summary>target 是否位于 reference 之上（z 序更靠前）。</summary>
        static bool IsAbove(IntPtr target, IntPtr reference)
        {
            IntPtr h = Wv2.GetWindow(reference, Wv2.GW_HWNDPREV);
            for (int guard = 0; h != IntPtr.Zero && guard < 512; guard++)
            {
                if (h == target) return true;
                h = Wv2.GetWindow(h, Wv2.GW_HWNDPREV);
            }
            return false;
        }

        /// <summary>
        /// 宿主窗必须紧贴在 Unity 主窗之上：主窗重绘、激活、拖动后会重申 z 序，宿主窗掉到下面，
        /// 用户看到的就是"标题栏还在、内容整块空白"。
        /// SetWindowPos 只能"插到某窗口之下"，所以插到主窗的 z 序前驱之下 = 紧贴主窗之上。
        /// </summary>
        static void AnchorAboveMain(IntPtr host, IntPtr main)
        {
            IntPtr prev = Wv2.GetWindow(main, Wv2.GW_HWNDPREV);
            if (prev == host) return;   // 已经紧贴，SetWindowPos(host, host) 非法
            Wv2.SetWindowPos(host, prev, 0, 0, 0, 0,
                Wv2.SWP_NOMOVE | Wv2.SWP_NOSIZE | Wv2.SWP_NOACTIVATE);
        }

        /// <summary>
        /// 顶层宿主窗不是 WebView2 的子窗口：窗口移动后必须显式通知，
        /// 否则合成与输入命中都停在上一个位置。
        /// </summary>
        void NotifyParentMoved()
        {
            if (_controller == IntPtr.Zero) return;
            // 序号 23 = NotifyParentWindowPositionChanged（3 是 get_IsVisible，会往一个不存在的 out 指针里写 BOOL）
            try { Wv2.Fn<Wv2.NotifyPosFn>(_controller, 23)(_controller); }
            catch (Exception) { }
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
                FlushZoom();
                bool browserClosed = false;
                if (_controller != IntPtr.Zero)
                {
                    try { browserClosed = Wv2.Fn<Wv2.RefFn>(_controller, 24)(_controller) == 0; } catch { } // Close
                    Wv2.Release(_controller);
                }
                if (_core != IntPtr.Zero) Wv2.Release(_core);
                if (_env != IntPtr.Zero) Wv2.Release(_env);
                if (_host != IntPtr.Zero)
                {
                    // 先藏再毁：销毁偶尔会被系统拒绝（父窗已亡、消息循环被嵌套），
                    // 那样屏幕上就会留下一块空白框 —— 藏起来至少用户看不见。
                    Wv2.ShowWindow(_host, Wv2.SW_HIDE);
                    // 只有「本来就没挂浏览器」或「Close 明确成功（子窗已被它自己拆掉）」才敢销毁；
                    // 其余情况销毁会打进 WebView2 的窗口过程，抛不可捕获异常（0xc000041d，实测崩过编辑器）。
                    bool safeToDestroy = !_mounting && (_controller == IntPtr.Zero || browserClosed);
                    if (safeToDestroy)
                    {
                        Wv2.DestroyWindow(_host);
                        if (Wv2.IsWindow(_host))
                            Debug.LogWarning("[DshEmbed] 宿主窗销毁失败，留给下次重载退休 hwnd=" + _host.ToInt64());
                    }
                    else
                    {
                        Wv2.EnableWindow(_host, false);
                        int ex = Wv2.GetWindowLongW(_host, Wv2.GWL_EXSTYLE);
                        Wv2.SetWindowLongW(_host, Wv2.GWL_EXSTYLE, ex | Wv2.WS_EX_TOOLWINDOW);
                        Debug.LogWarning("[DshEmbed] WebView2 未确认关闭，宿主窗只退休不销毁 hwnd="
                            + _host.ToInt64() + " closed=" + browserClosed);
                    }
                }
            }
            catch { }
            _controller = IntPtr.Zero; _core = IntPtr.Zero; _env = IntPtr.Zero; _host = IntPtr.Zero;
            _owner = IntPtr.Zero; _shown = false;
            _ready = false; _mounting = false;
        }    }
}
