using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using UnityEditor;
using UnityEngine;

/// <summary>
/// 探针：不经过 Microsoft.Web.WebView2 托管封装的 COM 互操作（那个路径在 Unity Mono 下实测
/// 堆损坏），改为手工构造 vtable + 反向 P/Invoke 委托去实现
/// ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler，直接调
/// WebView2Loader!CreateCoreWebView2EnvironmentWithOptions。
///
/// 成功即证明：Loader 与原生路径可用，坏的只是 Mono 的 CCW。
/// </summary>
public static class RawCcwProbe
{
    const string Loader = "WebView2Loader.dll";

    [DllImport(Loader, CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int CreateCoreWebView2EnvironmentWithOptions(
        string browserExecutableFolder, string userDataFolder, IntPtr environmentOptions, IntPtr completedHandler);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int InvokeFn(IntPtr self, int errorCode, IntPtr environment);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int AddRefReleaseFn(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int QueryInterfaceFn(IntPtr self, ref Guid riid, out IntPtr ppv);

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    // 委托必须一直被引用，否则 thunk 被 GC 回收
    static QueryInterfaceFn _qi;
    static AddRefReleaseFn _addRef;
    static AddRefReleaseFn _release;
    static InvokeFn _invoke;
    static IntPtr _vtable;
    static IntPtr _handler;

    public static volatile bool Done;
    public static volatile string Result = "(未开始)";
    public static IntPtr Environment;

    public static void Start()
    {
        try
        {
            _qi = delegate (IntPtr self, ref Guid iid, out IntPtr ppv) { ppv = self; return 0; }; // 任何 IID 都返回自己
            _addRef = delegate (IntPtr self) { return 1; };
            _release = delegate (IntPtr self) { return 1; };
            _invoke = delegate (IntPtr self, int errorCode, IntPtr environment)
            {
                try
                {
                    if (errorCode != 0) Result = "callback-hr=0x" + errorCode.ToString("X8");
                    else
                    {
                        Environment = environment;
                        Result = "env-ok ptr=0x" + environment.ToInt64().ToString("X")
                               + " version=" + SafeBrowserVersion(environment);
                    }
                }
                catch (Exception e) { Result = "callback-throw:" + e.GetType().Name + ":" + e.Message; }
                Done = true;
                return 0;
            };

            // vtable: [QI, AddRef, Release, Invoke]
            _vtable = Marshal.AllocHGlobal(IntPtr.Size * 4);
            Marshal.WriteIntPtr(_vtable, 0 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_qi));
            Marshal.WriteIntPtr(_vtable, 1 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_addRef));
            Marshal.WriteIntPtr(_vtable, 2 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_release));
            Marshal.WriteIntPtr(_vtable, 3 * IntPtr.Size, Marshal.GetFunctionPointerForDelegate(_invoke));

            // 对象本体：第一个字段是 vtable 指针
            _handler = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(_handler, _vtable);

            string dataDir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "dsh-wv2-raw");
            Debug.Log("[RAWPROBE] calling loader, dataDir=" + dataDir + " handler=0x" + _handler.ToInt64().ToString("X"));
            int hr = CreateCoreWebView2EnvironmentWithOptions(null, dataDir, IntPtr.Zero, _handler);
            Debug.Log("[RAWPROBE] returned hr=0x" + hr.ToString("X8") + " (0x8007xxxx 表示同步失败)");
            if (hr != 0) { Result = "create-hr=0x" + hr.ToString("X8"); Done = true; }
        }
        catch (Exception e)
        {
            Result = "start-throw:" + e.GetType().Name + ":" + e.Message;
            Done = true;
        }
    }

    // ICoreWebView2Environment vtable: 3 CreateCoreWebView2Controller,
    // 4 CreateWebResourceResponse, 5 get_BrowserVersionString
    public static string SafeBrowserVersion(IntPtr env)
    {
        try
        {
            if (env == IntPtr.Zero) return "null-env";
            IntPtr vt = Marshal.ReadIntPtr(env);
            IntPtr fn = Marshal.ReadIntPtr(vt, 5 * IntPtr.Size);
            var getter = Marshal.GetDelegateForFunctionPointer<GetStringFn>(fn);
            IntPtr p;
            int hr = getter(env, out p);
            if (hr != 0) return "hr=0x" + hr.ToString("X8");
            string s = Marshal.PtrToStringUni(p);
            Marshal.FreeCoTaskMem(p);
            return s;
        }
        catch (Exception e) { return "throw:" + e.Message; }
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int GetStringFn(IntPtr self, out IntPtr value);

    public static string Report()
    {
        return "done=" + Done + " result=" + Result;
    }
}
