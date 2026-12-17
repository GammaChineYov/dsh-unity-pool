// dsh-unity-pool — browser half（v3：全行内样式，零全局副作用）。
//
// 注册到会话头部 utilities 槽（conversation.session.header.utilities）：
// 「Unity」状态胶囊，点击展开贴近按钮的浮窗（无遮罩、toggle 开关）。
// v0.4.0 UX：另注册输入框上方 dock 槽（conversation.input.dock）——
// 纯 Unity 服务池入口：绑定/扫描/启动/关闭/状态开关/安装-更新 C# 包。
// 所有样式使用 React 行内 style（不再注入 <style> 标签）——
// 此前全局 <style> 注入被实测会影响其它插件（折叠条样式失效），行内样式物理隔离。
window.__ModuleLoader__.load({
  id: 'dsh-unity-pool',
  factory: function (require) {
    var React = require('react')
    var useState = React.useState
    var useEffect = React.useEffect
    var useRef = React.useRef

    var installTick = null
    var useCallback = React.useCallback

    function h(type, props) {
      var children = Array.prototype.slice.call(arguments, 2)
      return React.createElement.apply(React, [type, props].concat(children))
    }

    // ---- 行内样式（与 --dsw-* 主题变量一致的 fallback 值） ----
    var S = {
      chip: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 8px', border: '1px solid var(--dsw-alias-border-l1,#88888866)', borderRadius: 999, background: 'transparent', color: 'var(--dsw-alias-label-secondary,#999)', cursor: 'pointer', font: 'inherit', fontSize: 12, lineHeight: 1.8, whiteSpace: 'nowrap', position: 'relative' },
      dot: { width: 8, height: 8, borderRadius: '50%', display: 'inline-block', flex: '0 0 auto' },
      panel: { position: 'fixed', zIndex: 2000, maxWidth: '92vw', maxHeight: '70vh', overflow: 'auto', background: 'var(--dsw-alias-bg-layer-1,#1f1f1f)', border: '1px solid var(--dsw-alias-border-l1,#88888866)', borderRadius: 12, boxShadow: '0 8px 28px rgba(0,0,0,.4)', padding: '10px 12px', font: 'inherit', fontSize: 12, color: 'var(--dsw-alias-label-primary,inherit)', textAlign: 'left' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8, paddingBottom: 8, borderBottom: '1px solid var(--dsw-alias-border-l1,#88888866)' },
      ttl: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary,inherit)' },
      close: { font: 'inherit', fontSize: 14, lineHeight: 1, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1,#88888866)', background: 'transparent', color: 'var(--dsw-alias-label-secondary,#bbb)', cursor: 'pointer' },
      svc: { marginTop: 6, padding: '4px 6px', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2,#ffffff0a)' },
      svcHead: { display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, color: 'var(--dsw-alias-label-secondary,#bbb)', padding: '2px 0' },
      svcName: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      svcUrl: { fontSize: 10, color: 'var(--dsw-alias-label-tertiary,#888)', flex: '0 0 auto' },
      row: { display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px', borderRadius: 6, margin: '1px 0' },
      nm: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary,inherit)' },
      sub: { fontSize: 10, color: 'var(--dsw-alias-label-tertiary,#888)', flex: '0 0 auto' },
      badge: { fontSize: 10, padding: '1px 5px', borderRadius: 999, flex: '0 0 auto' },
      btn: { flex: '0 0 auto', font: 'inherit', fontSize: 11, padding: '2px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1,#88888866)', background: 'transparent', color: 'var(--dsw-alias-label-secondary,#bbb)', cursor: 'pointer' },
      btnDisabled: { opacity: 0.4, cursor: 'default' },
      actions: { display: 'flex', gap: 6, alignItems: 'center', margin: '8px 0 2px' },
      hint: { marginTop: 8, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l1,#88888866)', color: 'var(--dsw-alias-label-tertiary,#888)', fontSize: 11, wordBreak: 'break-all' },
      empty: { color: 'var(--dsw-alias-label-tertiary,#888)', padding: '8px 4px', fontSize: 11 },
      sub1: { color: 'var(--dsw-alias-label-secondary,#999)', fontSize: 11, marginBottom: 4 },
      err: { color: '#e5484d', fontSize: 11, marginTop: 4 },
      caret: { fontSize: 9, opacity: 0.7 },
      activeBadge: { background: 'var(--dsw-alias-state-success-primary,#16a34a)', color: '#fff' },
      stateRow: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 6px', borderRadius: 6, margin: '1px 0' },
      stateRowDisabled: { opacity: 0.45 },
      stateHint: { marginTop: 4, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l1,#88888855)', color: 'var(--dsw-alias-label-tertiary,#888)', fontSize: 10, wordBreak: 'break-all' },
      toggleWrap: { position: 'relative', display: 'inline-block', width: 30, height: 16, flex: '0 0 auto', cursor: 'pointer' },
      toggleInput: { position: 'absolute', opacity: 0, width: '100%', height: '100%', margin: 0, cursor: 'pointer' },
      // 轨道关/开色为写死值（不用主题变量）：与 DSH 浅色(#ffffff)/深色(#232324)主题背景的 HSV 距离均 ≥30
      // （2026-08-20 用户要求；原 #ffffff1f 半透明白在深色下仅差 ~10，开关几乎不可见）
      toggleTrack: { position: 'absolute', inset: 0, borderRadius: 999, background: '#888888', transition: 'background .15s' },
      toggleTrackOn: { background: '#22c55e' },
      toggleKnob: { position: 'absolute', top: 2, left: 2, width: 12, height: 12, borderRadius: '50%', background: '#fff', transition: 'left .15s' },
      dockWrap: { position: 'relative', display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: 10, color: 'var(--dsw-alias-label-secondary,#999)', padding: '1px 0', boxSizing: 'border-box', width: 'calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset))', maxWidth: 'calc(var(--dsh-composer-card-max-width) - 4 * var(--dsh-composer-dock-inset))', margin: '0 auto' },
      dockChip: { flex: '0 1 auto', font: 'inherit', fontSize: 10, lineHeight: 1.7, padding: '0 6px', borderRadius: 999, border: '1px solid #888888', background: 'transparent', color: 'var(--dsw-alias-label-secondary,#bbb)', cursor: 'pointer', whiteSpace: 'nowrap', transition: 'background .15s, color .15s' },
      dockChipOn: { background: '#22c55e', borderColor: '#22c55e', color: '#fff' },
      // v0.5.3：dock 内的绑定入口（新会话没有会话头部槽 → 头部胶囊不渲染，绑定入口必须落在输入框上方）
      dockBindWrap: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 4, flex: '0 0 auto' },
      dockBindBtn: { display: 'inline-flex', alignItems: 'center', gap: 4, font: 'inherit', fontSize: 10, lineHeight: 1.7, padding: '0 6px', borderRadius: 999, border: '1px solid #888888', background: 'transparent', color: 'var(--dsw-alias-label-secondary,#bbb)', cursor: 'pointer', whiteSpace: 'nowrap' },
      dockBindBtnOn: { borderColor: '#22c55e', color: 'var(--dsw-alias-label-primary,inherit)' },
      // v0.17.3（用户 2026-11-20）：桥接态并进实例胶囊 —— 边框转天蓝 + 名后挂 ⇄ 标志，
      // 不再额外占一颗「Unity 已桥接」胶囊（两粒并排太吵，桥接本来就是实例的属性）。
      // 天蓝 #0ea5e9 与存活绿 #30a46c / 死亡红 #e5484d / 未绑定灰 #888 在深色(#232324)
      // 与浅色(#ffffff)底上的色相、明度都拉得开，一眼能分出「桥接」不是「健康」。
      dockBindBtnBridged: { borderColor: '#0ea5e9' },
      bridgeMark: { display: 'inline-flex', alignItems: 'center', gap: 0, flex: '0 0 auto', padding: '0 3px', borderRadius: 999, background: '#0ea5e922', color: '#0ea5e9', fontSize: 10, lineHeight: '14px', cursor: 'pointer' },
      dockPop: { position: 'absolute', bottom: '100%', left: 0, marginBottom: 6, zIndex: 2000, minWidth: 280, maxWidth: '92vw', maxHeight: '50vh', overflow: 'auto', background: 'var(--dsw-alias-bg-layer-1,#1f1f1f)', border: '1px solid var(--dsw-alias-border-l1,#88888866)', borderRadius: 10, boxShadow: '0 8px 28px rgba(0,0,0,.4)', padding: '0 10px', font: 'inherit', fontSize: 11, color: 'var(--dsw-alias-label-primary,inherit)', textAlign: 'left', cursor: 'default' },
      // v0.5.9：悬浮预览「下一条消息将注入的上下文」（= state.injectText 原文，所见即所注）
      // 包一层 position:relative 的 span：浮层是它的 DOM 子节点，鼠标移进浮层不会触发 mouseleave（可滚动长文本）。
      // v0.7.0：工具管理（「采集」旁的「工具」按钮 + 浮窗）。颜色按 DSH 工具结果裁剪规则区分 agent 是否看得到。
      // 勾选/可见行：仅用绿色描边区分（不改文字颜色，遵循「颜色只上边框」）
      // v0.7.1：每个工具「介绍长度」（description 字符数）——看清单为什么这么大、哪条描述最占地方
      // v0.8.0：可见性勾选 + 声明体积（描述/参数）+ 使用次数
      // v0.9.1 面板 v2：标签胶囊 / 分组行 / 编辑条 / 筛选栏
    }

    function apiUrl(path, sessionId) {
      return path + '?sessionId=' + encodeURIComponent(sessionId || '')
    }

    // ---- 内嵌窗「当前会话」上报（v0.17.2）----
    // 谁最清楚用户在哪个会话？就是这一屏自己。Unity 胶囊组件挂在会话 header 槽上，
    // props.sessionId 变一次 = 用户切了一次会话 —— 比读 DOM / 猜 URL 都准。
    // ui 标识取导航 URL 里的 dshEmbed（Unity 开窗时带进来的 windowId）；普通浏览器标签没有
    // 这个参数 ⇒ 不报（没有窗口在轮询，报了也没人看，反而可能串窗）。
    // 与 embedWindowId() 同一份判据：那边是「我是谁」，这边是「我在替谁说话」，别各解一遍 query。
    var lastActiveReport = { ui: '', sessionId: '', at: 0 }
    function reportActiveSession(sessionId) {
      var ui = embedWindowId()
      if (!ui) return
      var sid = sessionId || ''
      var now = Date.now()
      // 去抖：同一 (窗口, 会话) 4s 内只发一发 —— header 胶囊与 dock 会同时挂载、各调一次；
      // 失败则清掉时间戳，下一轮重报。心跳由调用方的 15s 定时器负责（host 重启后 uiActive 是空表，靠它自愈）。
      if (lastActiveReport.ui === ui && lastActiveReport.sessionId === sid && now - lastActiveReport.at < 4000) return
      lastActiveReport = { ui: ui, sessionId: sid, at: now }
      postJson('/unity-pool/api/ui-active', { ui: ui, sessionId: sid })
        .catch(function () { lastActiveReport.at = 0 /* host 没起/路由没热更：下轮再报，不打扰页面 */ })
    }

    function postJson(url, body, timeoutMs) {
      var payload
      try { payload = JSON.stringify(body || {}) } catch (err) { return Promise.reject(err) }
      var opts = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
      }
      var ms = timeoutMs || 25000
      if (typeof AbortController !== 'function') return fetch(url, opts).then(function (r) { return r.json() })
      var ac = new AbortController()
      var timer = setTimeout(function () { try { ac.abort() } catch (err) { /* ignore */ } }, ms)
      opts.signal = ac.signal
      return fetch(url, opts).then(function (r) {
        clearTimeout(timer)
        return r.json()
      }, function (err) {
        clearTimeout(timer)
        throw err
      })
    }

    // ---- 客户端共享状态源（v0.4.1）----
    // 背景：头部「Unity」面板与输入条 dock 两处开关曾各自 useState + 各自拉取/轮询
    // （面板不轮询、dock 5s 轮询），一边切换另一边最多延迟 5s，表现为「开关不同步」。
    // 现在：模块级轻量 pub-sub store（按 sessionId 分槽）——两处组件都从 store 读，
    // 任何一处切换成功后立即写 store 广播，两处即时同步；5s 轮询仅作兜底
    // （外部变化：其它标签页 / HTTP /api/state-switch 直改）。
    var stateStore = { data: {}, seq: 0, switchSeq: 0, listeners: [] }
    function storeGet(sessionId) {
      var v = stateStore.data[sessionId]
      return v ? { state: v.state, binding: v.binding, bound: !!v.binding } : null
    }
    /** 写入共享状态；state/binding 传 undefined 表示保留旧值（仅更新另一项时用），
     *  state 传 null 表示清空、binding 传 null 表示清除（解绑）。 */
    function storeSet(sessionId, state, binding) {
      var prev = stateStore.data[sessionId] || {}
      stateStore.data[sessionId] = {
        state: state === undefined ? prev.state : state,
        binding: binding === undefined ? prev.binding : binding,
      }
      stateStore.seq++
      var ls = stateStore.listeners.slice()
      for (var i = 0; i < ls.length; i++) { try { ls[i]() } catch (e) {} }
    }
    /** 从 view（/api/status 或 /api/state 的 view）提取精简绑定信息；未绑定返回 null。 */
    function extractBinding(view) {
      var b = view && view.binding
      if (!b || !b.instance) return null
      var svc = Array.isArray(view.services) ? view.services.find(function (s) { return s.id === b.serviceId }) : null
      return {
        serviceId: b.serviceId,
        instanceId: b.instanceId || (b.instance && b.instance.id),
        instanceName: b.instance.name || b.instance.id,
        serviceName: (svc && svc.name) || (b.service && b.service.name) || b.serviceId,
        alive: svc ? svc.alive !== false : true,
      }
    }
    function storeSubscribe(fn) {
      stateStore.listeners.push(fn)
      return function () {
        var i = stateStore.listeners.indexOf(fn)
        if (i >= 0) stateStore.listeners.splice(i, 1)
      }
    }
    /** 拉取 /api/state 写入 store。switchSeq 过期保护：仅用户切换（storeSwitch）会使在途旧快照失效，
     *  其它入口的刷新（refresh/storeLoad 的 storeSet）不互相干扰——否则两组件挂载/轮询竞争时
     *  dock 首次加载会因 seq 被刷新超越而永远不渲染（2026-08-20 实测「开关消失」根因）。
     *  注意：/api/state 响应 value = {sessionId, cache, view}，state 在 view.state（曾误读 v.state
     *  导致每次轮询把 store 写成 null、dock 开关"过一会自己灭"——2026-08-20 实测根因）。 */
    function storeLoad(sessionId) {
      var my = stateStore.switchSeq
      return fetch(apiUrl('/unity-pool/api/state', sessionId)).then(function (r) { return r.json() }).then(function (res) {
        if (!(res && res.ok === true && res.value)) return null
        var view = res.value.view || {}
        if (stateStore.switchSeq === my) {
          storeSet(sessionId, view.state || null, extractBinding(view))
          return res.value
        }
        // 切换后旧快照不覆盖：返回 store 当前值（stale 标记），组件照样完成首次加载
        return storeGet(sessionId) ? { ok: true, stale: true } : null
      }).catch(function () { return null })
    }
    /** 切换开关：state-switch 返回服务端确认后的最新状态，直接写入并广播（权威）；并递增 switchSeq 使在途旧快照失效。 */
    function storeSwitch(sessionId, key, checked) {
      return postJson('/unity-pool/api/state-switch', { sessionId: sessionId, key: key, value: checked }).then(function (res) {
        if (res && res.ok === true && res.value && res.value.state) {
          storeSet(sessionId, res.value.state)
          stateStore.switchSeq++
          return res.value.state
        }
        return null
      })
    }
    /** 组件订阅 store：变化时强制重渲染，读到的即最新共享状态（等效单向绑定）。 */
    function useStoreState(sessionId) {
      var t = useState(0)
      var force = t[1]
      useEffect(function () { return storeSubscribe(function () { force(function (n) { return n + 1 }) }) }, [sessionId])
      return storeGet(sessionId)
    }

    function UnityPoolUtility(props) {
      var sessionId = typeof props.sessionId === 'string' ? props.sessionId : null
      var wrapRef = useRef(null)
      var [state, setState] = useState({ phase: 'loading', data: null, open: false, error: null, pos: null })
      // 共享状态源订阅（v0.4.1）：输入条/面板任一处切换开关，本组件即时重渲染，两处始终同源
      var storeState = useStoreState(sessionId)
      // v0.5.8：启动/关闭 Unity（工程清单来自 cordis.patch.yml projects）；放在右上角胶囊弹窗里。
      // busyName/closeBusyName 按工程记录 —— 修复「点一个工程，所有工程都显示启动中」。
      var [launch, setLaunch] = useState({ busyName: null, closeBusyName: null, note: null })
      // v0.5.8：模态窗（Unity 原生 #32770）：检查 + 选项点击
      var [dialog, setDialog] = useState({ busy: false, list: null, note: null })

      // 切会话 ⇒ 立刻把「现在看的是谁」告诉 host（内嵌窗标题据此跟随，并读该会话的运行态）。
      // 主上报点在 UnityPoolStateDock（新会话没有本槽），这里只是多一条早报；去抖在 reportActiveSession 里。
      // 依赖只有 sessionId：轮询/开关变化不该重报，免得每 3s 打一发无意义请求。
      useEffect(function () { reportActiveSession(sessionId) }, [sessionId])

      // 加载 /api/status（seq 过期保护：绑定/解绑/新轮询后丢弃在途旧响应，避免回退旧锁定态）
      var reqSeq = useRef(0)
      var refresh = useCallback(function () {
        if (!sessionId) { setState({ phase: 'done', data: null, open: false, error: null }); return }
        var my = ++reqSeq.current
        var sw = stateStore.switchSeq // 发起时的切换序号：期间有用户切换则旧快照不覆盖 store 的 state
        fetch(apiUrl('/unity-pool/api/status', sessionId))
          .then(function (r) { return r.json() })
          .then(function (res) {
            if (my !== reqSeq.current) return
            if (res && res.ok === true) {
              if (stateStore.switchSeq === sw) {
                // 期间无用户切换：正常写入 state + binding
                storeSet(sessionId, res.value.state || null, extractBinding(res.value))
              } else {
                // 期间有用户切换（开关刚被改）：旧快照的 state 不覆盖（只更新 binding），
                // 否则轮询响应晚到会把用户刚开的开关“打回关”（2026-08-20 实测）
                storeSet(sessionId, undefined, extractBinding(res.value))
              }
              setState(function (s) { return { phase: 'done', data: res.value, error: null, open: s.open, pos: s.pos } })
            } else {
              setState(function (s) { return { phase: 'done', data: s.data, error: ((res && res.error && res.error.message) || 'status failed'), open: s.open, pos: s.pos } })
            }
          })
          .catch(function () {
            if (my !== reqSeq.current) return
            setState(function (s) { return { phase: 'done', data: null, error: 'host api unavailable', open: s.open, pos: s.pos } })
          })
      }, [sessionId])

      // 挂载拉一次 + 每 5s 轻轮询（v0.4.1：agent 工具/其它标签页/面板按钮的绑定、解绑变化自动反映到胶囊，无需手动刷新）
      useEffect(function () {
        if (!sessionId) return
        refresh()
        var timer = setInterval(refresh, 5000)
        return function () { clearInterval(timer) }
      }, [refresh])

      function toggle() {
        // 打开弹窗时强制重拉一次，保证与输入条开关实时同步（弹窗不轮询）
        if (!state.open) refresh()
        setState(function (s) { return { ...s, open: !s.open } })
      }

      // 打开时计算一次贴近按钮的位置
      useEffect(function () {
        if (!state.open) return
        function measurePos() {
          var chip = wrapRef.current
          if (!chip) return null
          var r = chip.getBoundingClientRect()
          var width = 440
          var left = r.right - width
          if (left < 8) left = 8
          return { top: r.bottom + 6, left: left, width: width }
        }
        setState(function (s) { return { ...s, pos: measurePos() } })
      }, [state.open])

      function post(path, body, then, onError) {
        if (!sessionId) return
        var my = ++reqSeq.current // 使在途轮询响应过期，避免旧快照回退本次绑定/解绑
        var sw = stateStore.switchSeq // 期间有用户切换则响应里的旧 state 不覆盖 store
        postJson(path, Object.assign({ sessionId: sessionId }, body || {})).then(function (res) {
          if (my !== reqSeq.current) return
          if (res && res.ok === true) {
            // view 里的状态与绑定信息同步进共享 store（v0.4.1）
            if (stateStore.switchSeq === sw) {
              storeSet(sessionId, (res.value.view && res.value.view.state) || null, extractBinding(res.value.view))
            } else {
              storeSet(sessionId, undefined, extractBinding(res.value.view))
            }
            setState(function (s) { return { ...s, data: res.value.view, error: null, open: true } })
            if (then) then(res.value)
          } else {
            var msg = ((res && res.error && res.error.message) || 'failed')
            setState(function (s) { return { ...s, error: msg } })
            if (onError) onError(msg)
          }
        })
      }
      function lock(instanceId) {
        // v0.5.3：并行开发同一实例是正常用法 → 直接按默认（force=true）绑定。
        // 旧实现先发 force=false 试探、再按错误文案 /已被会话/ 自动重试；v0.5.1 改了拒绝文案后
        // 这个匹配失效 → 用户点「锁定」只看到 enforceExclusive 报错、根本绑不上（本次修复的实锤 bug）。
        post('/unity-pool/api/bind', { instance: instanceId })
      }
      function unlock() { post('/unity-pool/api/unbind', {}) }
      function scan() { post('/unity-pool/api/scan', {}) }

      // v0.5.8：启动 Unity 编辑器（工程清单来自 cordis.patch.yml projects）。
      // 首次打开工程要导入，可能 1~3 分钟；这里不走 post() 的 seq 过期保护（5s 轮询会让长请求的
      // 响应被判旧而丢弃），直接 postJson，成功后再把 view 写回面板与共享 store。
      function launchProject(projectName) {
        if (!sessionId || launch.busyName || launch.closeBusyName) return
        setLaunch(function (l) { return { ...l, busyName: projectName, note: '启动中：首次打开工程可能 1~3 分钟…（就绪后自动绑定）' } })
        postJson('/unity-pool/api/launch', { sessionId: sessionId, project: projectName }).then(function (res) {
          if (res && res.ok === true) {
            var view = res.value.view || null
            if (view) {
              storeSet(sessionId, view.state || null, extractBinding(view))
              setState(function (s) { return { ...s, data: view, error: null } })
            }
            var note = res.value.ready === true
              ? ('已启动并绑定：' + (res.value.instance ? res.value.instance.name : '') + (res.value.binding && res.value.binding.toolsCount ? '（' + res.value.binding.toolsCount + ' 个工具）' : ''))
              : ('已启动（pid ' + res.value.pid + '），实例尚未出现；稍后点「刷新」再看。' + (res.value.hint ? ' ' + res.value.hint : ''))
            setLaunch({ busyName: null, closeBusyName: null, note: note })
            if (Array.isArray(res.value.dialogs) && res.value.dialogs.length > 0) {
              setDialog({ busy: false, list: res.value.dialogs, note: res.value.dialogBlocked ? '启动被模态窗阻塞，请选择选项' : null })
            }
          } else {
            setState(function (s) { return { ...s, error: (res && res.error && res.error.message) || '启动失败' } })
            setLaunch({ busyName: null, closeBusyName: null, note: null })
          }
        }).catch(function (err) {
          setState(function (s) { return { ...s, error: String((err && err.message) || err) } })
          setLaunch({ busyName: null, closeBusyName: null, note: null })
        })
      }

      // v0.5.8：检查/选择 Unity 模态窗（版本不匹配、保存场景、确认框）
      function checkDialogs() {
        if (!sessionId || dialog.busy) return
        setDialog(function (d) { return { ...d, busy: true, note: null } })
        fetch(apiUrl('/unity-pool/api/dialog', sessionId)).then(function (r) { return r.json() }).then(function (res) {
          if (res && res.ok === true) {
            var list = (res.value && Array.isArray(res.value.dialogs)) ? res.value.dialogs : []
            setDialog({ busy: false, list: list, note: list.length ? null : ((res.value && res.value.hint) || '没有模态窗') })
          } else {
            setDialog({ busy: false, list: [], note: (res && res.error && res.error.message) || '读取失败' })
          }
        }).catch(function (err) {
          setDialog({ busy: false, list: [], note: String((err && err.message) || err) })
        })
      }
      function closeDialog(hwnd) {
        if (!sessionId || dialog.busy) return
        setDialog(function (d) { return { ...d, busy: true, note: '关闭中…' } })
        postJson('/unity-pool/api/dialog', { sessionId: sessionId, action: 'close', hwnd: hwnd }).then(function (res) {
          if (res && res.ok === true) {
            var remaining = (res.value && Array.isArray(res.value.remaining)) ? res.value.remaining : []
            setDialog({ busy: false, list: remaining, note: res.value.closed ? '已关闭模态窗' : '关闭未生效' })
          } else {
            setDialog(function (d) { return { ...d, busy: false, note: (res && res.error && res.error.message) || '关闭失败' } })
          }
        }).catch(function (err) {
          setDialog(function (d) { return { ...d, busy: false, note: String((err && err.message) || err) } })
        })
      }
      function clickDialog(hwnd, optionIndex) {
        if (!sessionId || dialog.busy) return
        setDialog(function (d) { return { ...d, busy: true, note: '已选择，等待窗口关闭…' } })
        postJson('/unity-pool/api/dialog', { sessionId: sessionId, action: 'click', hwnd: hwnd, option: optionIndex }).then(function (res) {
          if (res && res.ok === true) {
            var remaining = (res.value && Array.isArray(res.value.remaining)) ? res.value.remaining : []
            var picked = res.value && res.value.option ? res.value.option.text : ''
            setDialog({ busy: false, list: remaining, note: '已选择：' + picked + (remaining.length ? '' : '（模态窗已关闭）') })
          } else {
            setDialog(function (d) { return { ...d, busy: false, note: (res && res.error && res.error.message) || '选择失败' } })
          }
        }).catch(function (err) {
          setDialog(function (d) { return { ...d, busy: false, note: String((err && err.message) || err) } })
        })
      }

      // v0.5.8：关闭 Unity（配套能力；默认优雅退出，host 侧超时会返回 stillRunning）
      function closeProject(projectName) {
        if (!sessionId || launch.busyName || launch.closeBusyName) return
        setLaunch(function (l) { return { ...l, closeBusyName: projectName, note: '关闭中：等待 Unity 退出…' } })
        postJson('/unity-pool/api/close', { sessionId: sessionId, project: projectName }).then(function (res) {
          if (res && res.ok === true) {
            var view = res.value.view || null
            if (view) {
              storeSet(sessionId, view.state || undefined, extractBinding(view))
              setState(function (s) { return { ...s, data: view, error: null } })
            }
            var stopped = Array.isArray(res.value.serverStopped) ? res.value.serverStopped.length : 0
            var note = res.value.closed === true
              ? ('已关闭：' + projectName + (res.value.forced ? '（强制）' : '') + (stopped > 0 ? '（MCP 服务已停）' : ''))
              : (res.value.hint || (res.value.alreadyClosed ? '工程未在运行' : '关闭未完成'))
            setLaunch({ busyName: null, closeBusyName: null, note: note })
            if (Array.isArray(res.value.dialogs) && res.value.dialogs.length > 0) {
              setDialog({ busy: false, list: res.value.dialogs, note: '关闭被模态窗阻塞，请选择选项（如 Don\'t Save）' })
            }
          } else {
            setState(function (s) { return { ...s, error: (res && res.error && res.error.message) || '关闭失败' } })
            setLaunch({ busyName: null, closeBusyName: null, note: null })
          }
        }).catch(function (err) {
          setState(function (s) { return { ...s, error: String((err && err.message) || err) } })
          setLaunch({ busyName: null, closeBusyName: null, note: null })
        })
      }
      // 状态携带开关（v0.4.0）：运行时切换，不重启；走共享 store（v0.4.1 两处即时同步）
      function toggleState(key, checked) {
        if (!sessionId) return
        storeSwitch(sessionId, key, checked).then(function (state) {
          if (state) {
            setState(function (s) { return { ...s, data: Object.assign({}, s.data, { state: state }), error: null } })
          } else {
            setState(function (s) { return { ...s, error: 'state switch failed' } })
          }
        })
      }

      if (!sessionId || state.phase === 'loading') return null
      var data = state.data
      // 开关状态优先取共享 store（与输入条同源），无 store 数据时回退 status 快照（v0.4.1）
      if (data && storeState && storeState.state) {
        data = Object.assign({}, data, { state: storeState.state })
      }
      var close = function () { setState(function (s) { return { ...s, open: false } }) }

      var dotColor = '#888'
      var chipLabel = 'Unity'
      // 绑定态优先取共享 store（agent 工具/其它入口的变化经轮询同步进来），无则回退本组件快照（v0.4.1）
      var chipBinding = (storeState && storeState.binding) || (data && data.binding) || null
      if (chipBinding) {
        if (storeState && storeState.binding) {
          chipLabel = storeState.binding.instanceName
          dotColor = storeState.binding.alive ? '#30a46c' : '#e5484d'
        } else if (data) {
          chipLabel = data.binding.instance.name
          var svc = data.services && data.services.find(function (s) { return s.id === data.binding.serviceId })
          dotColor = (svc && svc.alive === false) ? '#e5484d' : '#30a46c'
        }
      }

      return h('div', { ref: wrapRef, style: S.chip, onClick: toggle, title: 'Unity 服务池：点击展开/收起' },
        h('span', { style: Object.assign({ background: dotColor }, S.dot) }),
        h('span', null, chipLabel),
        state.open && state.pos && h('div', { style: Object.assign({ top: state.pos.top, left: state.pos.left, width: state.pos.width }, S.panel), onClick: function (e) { e.stopPropagation() } },
          h('div', { style: S.head },
            h('span', { style: S.ttl }, 'Unity 服务池（本会话）'),
            h('button', { style: S.close, onClick: close, title: '关闭' }, '✕')
          ),
          renderPanel(data, state.error, lock, unlock, scan, refresh, toggleState, launch, launchProject, closeProject, dialog, checkDialogs, clickDialog, closeDialog)
        )
      )
    }

    // 状态携带开关项定义（v0.4.0，key → 中文名）
    var STATE_SWITCHES = [
      { key: 'stateGameScreenshot', label: 'Game 截图' },
      { key: 'stateSceneScreenshot', label: 'Scene 截图' },
      { key: 'stateSelection', label: '当前选中项' },
      { key: 'stateUiSnapshot', label: 'ui-snapshot' },
      { key: 'stateSerialized', label: '序列化字段' },
      { key: 'stateConsoleAll', label: 'Console 全文' },
      { key: 'stateConsoleSelected', label: 'Console 选中' },
      { key: 'stateConsoleError', label: 'Console 错误' },
    ]

    function renderStateSection(data, toggleState) {
      var st = data && data.state
      if (!st) return null
      var enabled = st.enabled === true
      var cache = st.cache
      var entries = (cache && Array.isArray(cache.entries)) ? cache.entries : null
      var cacheLine = entries
        ? '上次采集 ' + new Date(cache.at).toLocaleTimeString('zh-CN', { hour12: false }) + '：' + entries.map(function (e) { return e.label + (e.ok ? '✓' : '✗') }).join(' ')
        : '未采集（点输入框上方「采集」抓一次；之后每条消息携带该快照）'
      var rows = [h('div', { key: 'master', style: S.stateRow },
        h('span', { style: S.nm }, '总开关（每次指令携带状态）'),
        h('label', { style: S.toggleWrap },
          h('input', { type: 'checkbox', checked: enabled, onChange: function (e) { toggleState('stateEnabled', e.target.checked) }, style: S.toggleInput }),
          h('span', { style: Object.assign({}, S.toggleTrack, enabled ? S.toggleTrackOn : null) }),
          h('span', { style: Object.assign({}, S.toggleKnob, enabled ? { left: 16 } : null) })
        )
      )]
      STATE_SWITCHES.forEach(function (sw) {
        var on = st.switches && st.switches[sw.key] === true
        rows.push(h('div', { key: sw.key, style: Object.assign({}, S.stateRow, !enabled ? S.stateRowDisabled : null) },
          h('span', { style: S.nm }, sw.label),
          h('label', { style: S.toggleWrap },
            h('input', { type: 'checkbox', checked: on, disabled: !enabled, onChange: function (e) { toggleState(sw.key, e.target.checked) }, style: S.toggleInput }),
            h('span', { style: Object.assign({}, S.toggleTrack, on ? S.toggleTrackOn : null) }),
            h('span', { style: Object.assign({}, S.toggleKnob, on ? { left: 16 } : null) })
          )
        ))
      })
      return h('div', { style: S.svc },
        h('div', { style: S.svcHead },
          h('span', null, '状态携带（默认关）'),
          h('span', { style: S.sub }, '每轮指令注入 Unity 状态')
        ),
        rows,
        h('div', { style: S.stateHint }, cacheLine)
      )
    }

    /**
     * v0.5.8：右上角胶囊弹窗里的「启动 Unity」区（用户要求从输入框 dock 移到这里）。
     * 工程清单来自 cordis.patch.yml projects；运行中/路径无效/无 MCP 包都在行内标注。
     */
    function renderLaunchSection(data, launch, launchProject, closeProject, dialog, checkDialogs, clickDialog, closeDialog) {
      var lv = data && data.launch
      if (!lv) return null
      if (lv.enabled === false) {
        return h('div', { style: S.svc },
          h('div', { style: S.svcHead },
            h('span', null, '启动 Unity'),
            h('span', { style: S.sub }, 'launchEnabled:false')
          ),
          h('div', { style: S.empty }, '启动 Unity 已禁用（launchEnabled:false）')
        )
      }
      var anyBusy = Boolean(launch.busyName || launch.closeBusyName)
      var rows = []
      if (Array.isArray(lv.projects) && lv.projects.length > 0) {
        lv.projects.forEach(function (p) {
          var running = p.running === true
          var launching = launch.busyName === p.name
          var closing = launch.closeBusyName === p.name
          var disabled = anyBusy || p.valid === false
          var mcpTag = p.mcpSource === 'assets' ? ' · MCP(Assets)' : (p.hasMcpPackage ? ' · MCP' : ' · 无 MCP 包')
          var detail = running
            ? '运行中'
            : ((p.version || '版本未知') + mcpTag + (p.valid === false ? ' · 路径无效' : ''))
          var btnStyle = disabled ? Object.assign({}, S.btn, S.btnDisabled) : S.btn
          var action = running
            ? h('button', { style: btnStyle, disabled: disabled, onClick: function () { closeProject(p.name) }, title: running ? '关闭该工程的 Unity 编辑器（默认优雅退出）' : '' }, closing ? '关闭中…' : '关闭')
            : h('button', { style: btnStyle, disabled: disabled, onClick: function () { launchProject(p.name) } }, launching ? '启动中…' : '启动')
          rows.push(h('div', { key: 'proj:' + p.name, style: S.row },
            h('span', { style: Object.assign({ background: running ? '#30a46c' : p.valid === false ? '#e5484d' : '#888' }, S.dot) }),
            h('span', { style: S.nm, title: p.path }, p.name),
            h('span', { style: S.sub }, detail),
            action
          ))
        })
      } else {
        rows.push(h('div', { key: 'proj:none', style: S.empty }, '未配置工程清单：在 cordis.patch.yml 的 unity-pool.projects 里加 {name,path}'))
      }
      // v0.5.8：模态窗（Unity 原生 #32770）——检查按钮 + 选项按钮
      var dlg = dialog || { busy: false, list: null, note: null }
      // 手动检查过就用手动结果；否则用后台扫描缓存（view.dialogs，每 10s 刷新）里自动带出的弹窗
      var autoList = (data && data.dialogs && Array.isArray(data.dialogs.dialogs)) ? data.dialogs.dialogs : null
      var list = Array.isArray(dlg.list) ? dlg.list : (autoList || [])
      var dlgRows = []
      if (Array.isArray(list) && list.length > 0) {
        list.forEach(function (d) {
          var first = String(d.message || '').split('\n')[0].slice(0, 60)
          dlgRows.push(h('div', { key: 'dlg:' + d.hwnd, style: S.stateRow },
            h('span', { style: S.nm, title: (d.title || '') + (d.message ? '\n' + d.message : '') }, (d.title || '(无标题)') + (first ? '：' + first : '')),
            (d.options || []).map(function (o) {
              return h('button', {
                key: 'opt:' + d.hwnd + ':' + o.index,
                style: Object.assign({}, S.btn, dlg.busy ? S.btnDisabled : null),
                disabled: dlg.busy === true,
                title: '选择：' + o.text,
                onClick: function () { clickDialog(d.hwnd, o.index) },
              }, o.text)
            }),
            h('button', {
              key: 'close:' + d.hwnd,
              style: Object.assign({}, S.btn, dlg.busy ? S.btnDisabled : null),
              disabled: dlg.busy === true,
              title: '关闭模态窗（WM_CLOSE，等价取消）',
              onClick: function () { closeDialog(d.hwnd) },
            }, '关闭窗口')
          ))
        })
      }
      var dialogBlock = h('div', { style: S.svc },
        h('div', { style: S.svcHead },
          h('span', null, '模态窗'),
          h('button', {
            style: Object.assign({}, S.btn, dlg.busy ? S.btnDisabled : null),
            disabled: dlg.busy === true,
            onClick: checkDialogs,
            title: '检查 Unity 原生模态窗（版本不匹配/保存场景/确认框）',
          }, dlg.busy ? '检查中…' : '检查')
        ),
        dlgRows,
        dlg.note && h('div', { style: S.stateHint }, dlg.note)
      )

      return h('div', { style: S.svc },
        h('div', { style: S.svcHead },
          h('span', null, '启动 Unity'),
          h('span', { style: S.sub }, '工程清单来自 projects')
        ),
        rows,
        launch.note && h('div', { style: S.stateHint }, launch.note),
        dialogBlock
      )
    }

    // 输入框上方 Dock 条（v0.4.0 UX）：状态携带快速开关，贴近输入框、按需开/关。
    // 挂 conversation.input.dock（list，session 作用域），props.sessionId 由标准 props 提供。
    // 紧凑短标签（按 key 映射，避免把整条撑出会话内容区；完整名称在悬浮提示/头部面板）。
    var DOCK_SWITCH_LABELS = {
      stateGameScreenshot: 'Game',
      stateSceneScreenshot: 'Scene',
      stateSelection: '选中',
      stateUiSnapshot: '快照',
      stateSerialized: '序列化',
      stateConsoleAll: 'Console全',
      stateConsoleSelected: 'Console选',
      stateConsoleError: 'Console错',
    }
    function UnityPoolStateDock(props) {
      var sessionId = typeof props.sessionId === 'string' ? props.sessionId : null
      var [st, setSt] = useState({ loaded: false })
      // 共享状态源（v0.4.1）：开关值与绑定态都从 store 读，任一处切换即时同步
      var storeState = useStoreState(sessionId)
      var stVal = storeState || { state: null, bound: false }
      // v0.17.3：桥接态由实例胶囊承载，故 dock 直接订阅桥接 store（与 ComposeBridgePump /
      // BridgeChip 同源）。hook 必须在下面的 early return 之前调 —— 否则加载完成后 hook 数变化会炸。
      var bridgeState = useBridgeState(sessionId)

      // 「这一屏看的是哪个会话」必须从**新会话也能挂载的槽**上报。头部槽
      // （conversation.session.header.utilities）在空白新会话（hero 页）根本不渲染，
      // 只靠它上报过：新会话里 host 仍以为窗口停在旧会话 —— 标题不更新，
      // Unity 拖拽也投进旧会话队列（人切回去才看到引用）。dock 槽在新会话就在（见下面 v0.5.3 注）。
      // 切会话立即报 + 15s 心跳（host 重启后内存表清空，靠心跳补上）。
      useEffect(function () {
        if (!sessionId) return undefined
        reportActiveSession(sessionId)
        var timer = setInterval(function () { reportActiveSession(sessionId) }, 15000)
        return function () { clearInterval(timer) }
      }, [sessionId])

      // 挂载拉一次 + 每 5s 轻量轮询兜底（外部变化：其它标签页/HTTP 直改）；
      // 切换本身走 storeSwitch 即时广播，不依赖轮询。storeLoad 内部有 seq 过期保护，
      // 切换前发出的在途旧快照不会覆盖新状态（不再需要组件级 reqSeq）。
      useEffect(function () {
        if (!sessionId) { setSt({ loaded: true }); return }
        var stopped = false
        function load() {
          storeLoad(sessionId).then(function (v) {
            if (stopped || !v) return
            setSt(function (s) { return s.loaded ? s : { loaded: true } })
          })
        }
        load()
        var timer = setInterval(load, 5000)
        return function () { stopped = true; clearInterval(timer) }
      }, [sessionId])

      // v0.5.3 绑定入口下沉到 dock：新会话（首条消息之前）没有会话头部槽 → 头部「Unity」胶囊
      // 根本不渲染，导致「无法提前绑定实例」；dock 槽在新会话就有，故把服务池/实例列表与
      // 锁定/解绑/扫描搬到这里（头部胶囊保持不变，两处经共享 store 同步）。
      var [pool, setPool] = useState({ open: false, view: null, error: null, busy: false, note: null })
      var loadPool = useCallback(function () {
        if (!sessionId) return Promise.resolve(null)
        return fetch(apiUrl('/unity-pool/api/status', sessionId))
          .then(function (r) { return r.json() })
          .then(function (res) {
            if (!res || res.ok !== true) return null
            setPool(function (p) { return { ...p, view: res.value } })
            storeSet(sessionId, undefined, extractBinding(res.value))
            return res.value
          })
          .catch(function () { return null })
      }, [sessionId])
      useEffect(function () { if (pool.open) loadPool() }, [pool.open, loadPool])
      // 点浮窗外收起（浮窗与按钮内部都 stopPropagation，不会自关）
      useEffect(function () {
        if (!pool.open || typeof document === 'undefined') return
        function onDoc() { setPool(function (p) { return { ...p, open: false } }) }
        document.addEventListener('click', onDoc)
        return function () { document.removeEventListener('click', onDoc) }
      }, [pool.open])
      function poolPost(path, body) {
        if (!sessionId) return
        setPool(function (p) { return { ...p, busy: true, error: null } })
        postJson(path, Object.assign({ sessionId: sessionId }, body || {})).then(function (res) {
          if (res && res.ok === true) {
            var view = res.value.view || res.value
            storeSet(sessionId, (view && view.state) || undefined, extractBinding(view))
            setPool(function (p) { return { ...p, busy: false, view: view, error: null } })
          } else {
            setPool(function (p) { return { ...p, busy: false, error: (res && res.error && res.error.message) || '操作失败' } })
          }
        }).catch(function (err) {
          setPool(function (p) { return { ...p, busy: false, error: String((err && err.message) || err) } })
        })
      }
      // 并行开发同一实例是正常用法 → 直接默认绑定（force 由服务端默认 true，不再先试探后重试）
      function dockBind(instanceId) { poolPost('/unity-pool/api/bind', { instance: instanceId }) }
      function dockUnbind() { poolPost('/unity-pool/api/unbind', {}) }
      function dockScan() { poolPost('/unity-pool/api/scan', {}) }
      // v0.17.3：桥接撤下来只能靠实例胶囊上的 ⇄ 标志（已桥接时不再有独立胶囊），
      // 点标志 = release（窗口不关，只断投递）。立刻翻本地 store 让标志跟手消失，
      // release 会唤醒挂起的取件，下一次返回就是权威状态。
      function dockReleaseBridge() {
        if (!sessionId) return
        postJson('/unity-pool/api/bridge', { action: 'release', sessionId: sessionId }).then(function (res) {
          if (!res || res.ok !== true) return
          bridgeSet(sessionId, { phase: 'idle', windows: [], note: null, windowKind: null })
        }).catch(function () { /* 轮询会自愈 */ })
      }
      // v0.12.9：把 Unity 采集包装进当前绑定工程的 Packages/（工程路径自动从 Unity 进程推断，失败则让用户填）
      function dockInstallCapture(projectPath) {
        if (typeof projectPath !== 'string') projectPath = ''
        setPool(function (p) { return { ...p, busy: true, error: null, note: '安装中… 0s（host 未重启会超时）' } })
        if (installTick) { clearInterval(installTick); installTick = null }
        var secs = 0
        installTick = setInterval(function () {
          secs += 1
          setPool(function (p0) {
            if (!p0.busy || !p0.note || String(p0.note).indexOf('安装中') !== 0) return p0
            return { ...p0, note: '安装中… ' + secs + 's（host 未重启会超时）' }
          })
        }, 1000)
        setTimeout(function () {
          setPool(function (p0) {
            if (!p0.busy || !p0.note || String(p0.note).indexOf('安装中') !== 0) return p0
            if (installTick) { clearInterval(installTick); installTick = null }
            return { ...p0, busy: false, note: null, error: '安装超时（22 秒）：host 未重启或接口不可用' }
          })
        }, 22000)
        postJson('/unity-pool/api/install-capture', { sessionId: sessionId, projectPath: projectPath || '' }, 20000).then(function (res) {
          if (res && res.ok === true) {
            if (installTick) { clearInterval(installTick); installTick = null }
            setPool(function (p) { return { ...p, busy: false, note: '已安装/更新：' + ((res.value && res.value.dst) || '') } })
            return
          }
          var code = res && res.error && res.error.code
          if (code === 'need-project-path' && !projectPath) {
            var input = null
            try { input = typeof window !== 'undefined' && window.prompt ? window.prompt('无法自动推断 Unity 工程路径，请输入工程根目录（含 Assets/Packages）') : null } catch (err) { input = null }
            if (input) { dockInstallCapture(input); return }
            setPool(function (p) { return { ...p, busy: false, error: '需要工程路径（可手动传入 projectPath）' } })
            return
          }
          if (installTick) { clearInterval(installTick); installTick = null }
          setPool(function (p) { return { ...p, busy: false, error: (res && res.error && res.error.message) || '安装失败' } })
        }).catch(function (err) {
          var msg = String((err && err.message) || err)
          if (installTick) { clearInterval(installTick); installTick = null }
          if (/abort/i.test(msg)) msg = '安装超时：host 可能未重启（缺 /unity-pool/api/install-capture 路由）'
          setPool(function (p) { return { ...p, busy: false, error: msg, note: null } })
        })
      }

      if (!st.loaded || !sessionId) return null

      var bound = stVal.bound === true

      var bindName = (stVal.binding && stVal.binding.instanceName) || null
      var bindAlive = stVal.binding ? stVal.binding.alive !== false : false
      // v0.17.3（用户 2026-11-20）：桥接状态收进实例胶囊 —— 桥接时边框转天蓝、名后出现 ⇄ 标志；
      // 未桥接不显示任何桥接痕迹（原来的「桥接」按钮保留，那是发起桥接的入口）。
      var bridged = bridgeState.phase === 'bridged'
      var bindTitle = bound
        ? '已锁定：' + bindName + '（点击切换实例/解绑）'
        : '未锁定 Unity 实例：点击选择实例（新会话也可提前绑定）'
      if (bridged) {
        bindTitle += bridgeState.windowKind === 'embed'
          ? '｜已桥接：Unity 里右键对象/组件/属性会直接进内嵌窗口的输入框（点 ⇄ 断开）'
          : '｜已桥接：Unity 内容会进本标签的输入框（点 ⇄ 断开）'
      }
      var bindEl = h('span', { style: S.dockBindWrap },
        h('button', {
          type: 'button',
          style: Object.assign({}, S.dockBindBtn, bound ? S.dockBindBtnOn : null, bridged ? S.dockBindBtnBridged : null),
          title: bindTitle,
          onClick: function (e) { e.stopPropagation(); setPool(function (p) { return { ...p, open: !p.open } }) },
        },
          h('span', { style: Object.assign({ background: bound ? (bindAlive ? '#30a46c' : '#e5484d') : '#888' }, S.dot) }),
          h('span', null, bound ? bindName : '绑定 Unity'),
          bridged && h('span', {
            key: 'bridgeMark',
            style: S.bridgeMark,
            title: '已桥接（Unity → 本会话输入框）；点一下断开桥接，窗口不关',
            onClick: function (e) { e.stopPropagation(); dockReleaseBridge() },
          }, '⇄'),
          h('span', { style: S.caret }, '▾')
        ),
        pool.open && h('div', { style: S.dockPop, onClick: function (e) { e.stopPropagation() } },
          renderDockPool(pool, bound, dockBind, dockUnbind, dockScan, function () { setPool(function (p) { return { ...p, open: false } }) }, dockInstallCapture)
        )
      )

      return h('div', { style: S.dockWrap, title: 'Unity 服务池：绑定 / 扫描 / 启动 / 关闭 / 状态开关' },
        bindEl,
        // 未绑定的会话没有投递目标，桥接按钮无意义（用户 2026-11-20：没有绑定就不该有桥接）；
        // 已桥接的仍要显示，否则用户没法在这里断开。
        // v0.17.3：已桥接改成实例胶囊上的 ⇄ 标志 → 独立胶囊只在「未桥接 / 开窗中」出现。
        !bridged && h(BridgeChip, { key: 'bridge', sessionId: props.sessionId, bound: bound })
      )
    }

    /** v0.5.3：dock 绑定浮窗内容（服务/实例列表 + 锁定/解绑/扫描）。 */
    function renderDockPool(pool, bound, onBind, onUnbind, onScan, onClose, onInstall) {
      var view = pool.view
      var rows = []
      if (view && Array.isArray(view.services)) {
        view.services.forEach(function (s) {
          rows.push(h('div', { key: 'svc:' + s.id, style: S.svcHead },
            h('span', { style: Object.assign({ background: s.alive === false ? '#e5484d' : '#30a46c' }, S.dot) }),
            h('span', { style: S.svcName }, s.name),
            h('span', { style: S.svcUrl }, String(s.url || '').replace(/^https?:\/\//, ''))
          ))
          var insts = Array.isArray(s.instances) ? s.instances : []
          if (!insts.length) {
            rows.push(h('div', { key: 'svc:' + s.id + ':none', style: S.empty }, s.alive === false ? '服务离线' : '暂无实例（点「扫描」发现）'))
            return
          }
          insts.forEach(function (inst) {
            var active = inst.active === true
            rows.push(h('div', { key: s.id + ':' + inst.id, style: S.row },
              h('span', { style: Object.assign({ background: active ? '#30a46c' : s.alive === false ? '#e5484d' : '#888' }, S.dot) }),
              h('span', { style: S.nm, title: inst.id }, inst.name),
              h('span', { style: S.sub }, inst.hash),
              active && h('span', { style: Object.assign({}, S.badge, S.activeBadge) }, '本会话'),
              h('button', {
                style: active || pool.busy ? Object.assign({}, S.btn, S.btnDisabled) : S.btn,
                disabled: active || pool.busy,
                onClick: function () { onBind(inst.id) },
              }, active ? '已锁定' : '锁定')
            ))
          })
        })
      }
      if (!rows.length) rows.push(h('div', { key: 'loading', style: S.empty }, pool.busy ? '处理中…' : '读取服务池…'))
      return h('div', null,
        h('div', { style: S.head },
          h('span', { style: S.ttl }, 'Unity 服务池（本会话）'),
          h('button', { style: S.close, onClick: onClose, title: '关闭' }, '✕')
        ),
        h('div', { style: S.sub1 }, bound ? '并行开发同一实例属正常用法，直接锁定即可' : '未锁定实例（新会话也可提前绑定；或用 unity_pool_bind 工具）'),
        rows,
        pool.error && h('div', { style: S.err }, pool.error),
        pool.note && h('div', { style: S.hint, title: pool.note }, pool.note),
        h('div', { style: S.actions },
          bound && h('button', { style: pool.busy ? Object.assign({}, S.btn, S.btnDisabled) : S.btn, disabled: pool.busy, onClick: onUnbind }, '解绑'),
          bound && h('button', { style: pool.busy ? Object.assign({}, S.btn, S.btnDisabled) : S.btn, disabled: pool.busy, title: '把 Unity 采集包装进当前绑定工程的 Packages/com.dsh.unity-capture（安装/更新）', onClick: function () { onInstall() } }, '安装/更新'),
          h('button', { style: pool.busy ? Object.assign({}, S.btn, S.btnDisabled) : S.btn, disabled: pool.busy, onClick: onScan }, '扫描')
        )
      )
    }

    function renderPanel(data, error, lock, unlock, scan, refresh, toggleState, launch, launchProject, closeProject, dialog, checkDialogs, clickDialog, closeDialog) {
      var binding = data && data.binding
      var current = binding && binding.instance ? binding.instance : null
      var curSvc = binding && binding.service ? binding.service : null

      var svcBlocks = []
      if (data && Array.isArray(data.services)) {
        data.services.forEach(function (s) {
          var rows = []
          if (Array.isArray(s.instances)) {
            s.instances.forEach(function (inst) {
              var active = inst.active === true
              rows.push(
                h('div', { key: s.id + ':' + inst.id, style: S.row },
                  h('span', { style: Object.assign({ background: active ? '#30a46c' : s.alive === false ? '#e5484d' : '#888' }, S.dot) }),
                  h('span', { style: S.nm, title: inst.id + ' (' + inst.hash + ')' }, inst.name),
                  h('span', { style: S.sub }, inst.hash),
                  active && h('span', { style: Object.assign({}, S.badge, S.activeBadge) }, '本会话'),
                  h('button', {
                    style: active ? Object.assign({}, S.btn, S.btnDisabled) : S.btn,
                    disabled: active,
                    onClick: function () { lock(inst.id) },
                  }, active ? '已锁定' : '锁定')
                )
              )
            })
          }
          if (!rows.length && s.alive === false) {
            rows.push(h('div', { key: s.id + ':off', style: S.empty }, '服务离线'))
          } else if (!rows.length) {
            rows.push(h('div', { key: s.id + ':none', style: S.empty }, '暂无实例（点「扫描」发现）'))
          }
          svcBlocks.push(
            h('div', { key: s.id, style: S.svc },
              h('div', { style: S.svcHead },
                h('span', { style: Object.assign({ background: s.alive === false ? '#e5484d' : '#30a46c' }, S.dot) }),
                h('span', { style: S.svcName }, s.name),
                h('span', { style: S.svcUrl }, String(s.url || '').replace(/^https?:\/\//, ''))
              ),
              rows
            )
          )
        })
      }

      return h('div', null,
        h('div', { style: S.sub1 },
          current
            ? '已锁定：' + current.name + ' @ ' + (curSvc ? curSvc.name : binding.serviceId)
            : '未锁定实例（unity_pool_bind 或点下方「锁定」）'
        ),
        renderLaunchSection(data, launch, launchProject, closeProject, dialog, checkDialogs, clickDialog, closeDialog),
        svcBlocks,
        renderStateSection(data, toggleState),
        error && h('div', { style: S.err }, error),
        h('div', { style: S.actions },
          current && h('button', { style: S.btn, onClick: unlock }, '解绑'),
          h('button', { style: S.btn, onClick: scan }, '扫描'),
          h('button', { style: S.btn, onClick: refresh }, '刷新')
        ),
        data && data.connectHint ? h('div', { style: S.hint, title: data.connectHint }, '提示：' + data.connectHint) : null
      )
    }
    // ---- 桥接 + 注入（v0.15）：Unity 侧令牌 → 本会话输入框 ----
    //
    // 关键：**不爬 DOM、不改 dsh 源码**。dsh 的 session 级插槽组件本来就收到
    // `props.inputActions`（源码 apply.ts: `uiSession.provide({ props: ['inputActions'] })`
    // → `shell.actions`），而 InputActions 提供 insertQuote / setDraft / insertText
    // 三个公开动作。用它们写输入框 = 走契约。DOM 注入那套（改 value + 派发 input）
    // 已删除：它会被前端样式改版打断，且 React 受控组件下有丢失输入的风险。
    var bridgeStore = { data: {}, listeners: [] }

    function bridgeGet(sessionId) {
      return bridgeStore.data[sessionId] || { phase: 'idle', windows: [], note: null }
    }

    function bridgeSet(sessionId, next) {
      var prev = bridgeStore.data[sessionId]
      bridgeStore.data[sessionId] = next
      // v0.17.3：泵每次取件返回都重报一次状态（有事件即回，最长 25s 一次），phase 多数时候不变 —— 值没变就不广播。
      // 原来无脑广播会让每个订阅者（现在还包括实例胶囊所在的 dock）白重渲染一次。
      // windows 只是诊断快照，没人靠它触发渲染，故不参与比较。
      if (prev && prev.phase === next.phase
        && (prev.windowKind || '') === (next.windowKind || '')
        && (prev.note || '') === (next.note || '')) return
      var ls = bridgeStore.listeners.slice()
      for (var i = 0; i < ls.length; i++) {
        try { ls[i](sessionId) } catch (err) { /* 单个订阅者出错不影响其它 */ }
      }
    }

    function useBridgeState(sessionId) {
      var t = useState(0)
      var force = t[1]
      useEffect(function () {
        function onChange() { force(function (n) { return n + 1 }) }
        bridgeStore.listeners.push(onChange)
        return function () {
          var idx = bridgeStore.listeners.indexOf(onChange)
          if (idx >= 0) bridgeStore.listeners.splice(idx, 1)
        }
      }, [])
      return bridgeGet(sessionId || '')
    }

    /** WebView2 内嵌窗口导航时会带上 ?dshEmbed=<窗口id>；普通浏览器标签没有。
     *  dsh 切「新会话」是站内导航，query 未必还在 —— 首次拿到的身份存进 sessionStorage，
     *  后面 query 丢了也认得出「我是哪扇窗」，否则新会话里既不自动桥接、也不上报当前会话。 */
    function embedWindowId() {
      try {
        var q = typeof window !== 'undefined' && window.location ? window.location.search : ''
        var m = /[?&]dshEmbed=([^&]+)/.exec(q || '')
        if (m) {
          var id = decodeURIComponent(m[1])
          try { window.sessionStorage.setItem('dshEmbedId', id) } catch (e) { /* 隐私模式/被禁 */ }
          return id
        }
        try { return window.sessionStorage.getItem('dshEmbedId') || '' } catch (e) { return '' }
      } catch (err) { return '' }
    }

    /** 本窗所属 Unity 的工程目录名（`?project=`，由 `/embed/auth` 302 带进来）。
     *  作用：dsh 重启后 host 的窗口→实例归属表是空的，桥接时靠它把"我是哪台 Unity"再报一次，
     *  否则「桥接即绑定」在重启后第一次桥接会退化成"找不到归属、不绑"。同样落一份到 sessionStorage。 */
    function embedProject() {
      try {
        var q = typeof window !== 'undefined' && window.location ? window.location.search : ''
        var m = /[?&]project=([^&]+)/.exec(q || '')
        if (m) {
          var p = decodeURIComponent(m[1])
          try { window.sessionStorage.setItem('dshEmbedProject', p) } catch (e) { /* 同上 */ }
          return p
        }
        try { return window.sessionStorage.getItem('dshEmbedProject') || '' } catch (e) { return '' }
      } catch (err) { return '' }
    }

    // ---- 光标记忆（sessionId → {start,end}，detectText 坐标）------------------------
    // 为什么必须自己记：dsh 的落点是 `projection.selection?.end`，而这个 selection 只在**输入框
    // 处于焦点**时可靠。拖拽期间宿主窗被 SW_HIDE（要露出 Unity 的提示层）⇒ 页面失焦 ⇒ 插入完
    // insertQuote 内部再 focus() 时，浏览器把 DOM 光标放到 contenteditable 开头，Lexical 跟着
    // 变成 0。于是**第二次拖拽的引用块跑到文档最上面**（实测：两个引用块并排出现在首行）。
    // 光标坐标里引用节点只算 1 个 U+FFFC（projection.ts: quotes 也按 chip 处理），插入后
    // 落点只前进 2（引用 1 + 尾随空格 1），不是 body.length。
    var caretMemo = {}
    var caretProbe = {}   // sessionId → 最近一次写入现场（随 ack 回传，用于诊断光标落点）

    /** 记住"用户最后一次真正放下的光标"。
     *
     *  只认**用户操作**（点击 / 按键 / 输入）引发的光标变化，不监听 selectionchange：
     *  insertQuote 内部会 `focus()` 编辑器，浏览器把 DOM 光标放到 contenteditable 开头，
     *  selectionchange 随即报 0 —— 监听它等于让程序自己把记忆值写成 0（实测就是这条，
     *  第二次拖拽的引用块会跑到文档最上面）。用户操作事件不会被程序化 focus 触发。
     *
     *  监听器只装一次、动作对象**每次渲染更新**：挂载那一刻 props.inputActions 可能还没到，
     *  闭包里抓死一个空对象就永远记不到（实测 memo 一直是 null）。 */
    var caretTrack = { installed: false, actions: null, sessionId: null }

    function installCaretTracking() {
      if (caretTrack.installed || typeof document === 'undefined') return
      caretTrack.installed = true
      function remember() {
        var a = caretTrack.actions
        var sid = caretTrack.sessionId
        if (!a || !sid || typeof a.captureInsertion !== 'function') return
        try {
          var s = a.captureInsertion()
          if (s && typeof s.start === 'number' && typeof s.end === 'number') {
            caretMemo[sid] = { start: s.start, end: s.end }
          }
        } catch (err) { /* 编辑器还没挂载 */ }
      }
      var events = ['pointerup', 'mouseup', 'keyup', 'input', 'compositionend']
      for (var i = 0; i < events.length; i++) document.addEventListener(events[i], remember, true)
    }

    /** 失焦时把 dsh 的光标挪回记忆位置（insertText 只校验 draftRev，start/end 由调用方给）。
     *  有焦点就说明用户此刻就在输入框里，以 dsh 自己的 selection 为准，不做纠正。 */
    function seekCaret(actions, sessionId) {
      var span = typeof actions.captureInsertion === 'function' ? actions.captureInsertion() : null
      var memo = caretMemo[sessionId]
      var focused = typeof document !== 'undefined' && document.hasFocus()
      var probe = { hasFocus: focused, memo: memo || null, before: span ? { start: span.start, end: span.end } : null }
      caretProbe[sessionId] = probe
      if (!span || !memo || focused) return span
      if (span.start === memo.start && span.end === memo.end) return span
      if (typeof actions.insertText !== 'function') return span
      // 空串插入 = 纯移动光标。失败就用原 span（此时落点会退化成 end，但不会丢内容）
      probe.seekOk = actions.insertText('', { start: memo.start, end: memo.end, draftRev: span.draftRev }) === true
      var after = probe.seekOk ? actions.captureInsertion() : null
      if (after) probe.after = { start: after.start, end: after.end }
      return after || span
    }

    /**
     * 写进 composer。三种模式各有契约来源：
     *   replace → setDraft（整块替换）
     *   caret   → 引用节点，插在**输入框上次光标处**
     *   append  → 引用节点，插在光标处（从未聚焦过就是文档末尾，语义等同追加）
     * 两种都走 insertQuote：契约落点是 `projection.selection?.end ?? detectText.length`
     * （ui-conversation/input/editor/runtime.ts:insertQuote），本来就是引用块。
     * 曾经为了"精确插光标"改用 insertText(captureInsertion()) —— 结果纯文本、引用样式全丢
     * （用户："怎么不成引用了，变纯文本了都"）。真正的光标丢失是失焦引起的，用 seekCaret 修。
     * 只有 insertQuote 被拒（提交中 phase !== 'plain' / 引用禁用）才退回 insertText 保底。
     * 返回值 = 是否写入成功，决定要不要 ack —— 不成功就不 ack，下轮重试。
     */
    function writeToComposer(actions, sessionId, text, mode) {
      if (!actions) return false
      var body = String(text || '')
      try {
        if (mode === 'replace') {
          if (typeof actions.setDraft !== 'function') return false
          actions.setDraft(body)
          delete caretMemo[sessionId]
          return true
        }
        var span = seekCaret(actions, sessionId)
        var memoBefore = caretMemo[sessionId]
        if (typeof actions.insertQuote === 'function' && actions.insertQuote(body) === true) {
          if (span && typeof span.start === 'number') {
            // 只有落点可信时才推进记忆：复位失败（span 仍是别处的 0）就保留用户原位置，
            // 否则下一次拖拽会以错误位置为基准，越插越偏。
            if (!memoBefore || span.start === memoBefore.start) {
              var at = span.start + 2        // 引用节点（1 个 U+FFFC）+ insertQuote 的尾随空格
              caretMemo[sessionId] = { start: at, end: at }
            }
          }
          return true
        }
        // 保底：提交中 / 引用被禁用时，至少要落字，别把这次拖拽吞掉
        if (mode === 'caret' && span && typeof actions.insertText === 'function') {
          if (actions.insertText(body, span)) return true
          if (actions.insertText(body, actions.captureInsertion())) return true
        }
        if (typeof actions.setDraft === 'function') { actions.setDraft(body); return true }
      } catch (err) { /* 契约调用失败按未写入处理 */ }
      return false
    }

    /**
     * 无渲染的桥接泵：挂载即申请桥接（内嵌窗口自动，普通标签手点），随后挂起等事件取件，
     * 写入后 ack；卸载时释放桥接（切会话 = 旧会话自动解桥）。
     * 取件同时是桥接心跳（超时 25s 也会刷新一次）—— host 靠它在多个桥接窗口里挑"最近活跃"。
     */
    function ComposeBridgePump(props) {
      var sessionId = typeof props.sessionId === 'string' ? props.sessionId : null
      var actions = props.inputActions
      // 渲染期刷新（不是 effect 里）：inputActions 往往晚于首次挂载才到，抓死在挂载那一刻就等于永远空
      caretTrack.actions = actions
      caretTrack.sessionId = sessionId
      installCaretTracking()
      // 本页面身份：内嵌窗口 = ?dshEmbed=xxx；普通标签 = 'tab'。
      // 同一会话可能在多个窗口打开，只有桥接记录里那个 windowId 有权消费队列（见 compose.mjs drain）。
      var myWindowId = embedWindowId() || 'tab'
      var autoBridge = myWindowId !== 'tab'

      useEffect(function () {
        if (!sessionId || typeof window === 'undefined') return undefined
        var stopped = false
        var lastAcquireAt = 0   // 自愈补 acquire 的节流：同一窗口 5s 内只补一发

        function setBridge(next) {
          bridgeSet(sessionId, Object.assign({
            phase: 'idle', windows: [], note: null,
            windowKind: myWindowId === 'tab' ? 'tab' : 'embed',
          }, next))
        }

        function post(url, body) {
          return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
            .then(function (r) { return r.json() })
        }

        function acquire() {
          lastAcquireAt = Date.now()
          setBridge({ phase: 'connecting' })
          return post('/unity-pool/api/bridge', { action: 'acquire', sessionId: sessionId, windowId: myWindowId, project: embedProject() || undefined })
            .then(function (res) {
              if (res && res.ok) setBridge({ phase: 'bridged', note: null })
              else setBridge({ phase: 'idle', note: (res && res.error && res.error.message) || '桥接失败' })
              // v0.17.5：acquire 的响应里已经带着「桥接即绑定」的结果（可能刚把本会话绑到这台 Unity）。
              // 以前这里只等 5s 一次的状态轮询 ⇒ 用户先看到「已桥接 + 绑定 Unity」好几秒，
              // 以为必须点一下才会变。这里立刻拉一次权威状态，让实例胶囊与 ⇄ 同时出现。
              if (res && res.ok) storeLoad(sessionId)
              return Boolean(res && res.ok)
            })
            .catch(function (err) { setBridge({ phase: 'idle', note: String((err && err.message) || err) }) })
        }

        function release() {
          return post('/unity-pool/api/bridge', { action: 'release', sessionId: sessionId }).catch(function () { /* 卸载路径不重试 */ })
        }

        /** 处理一次取件结果：更新桥接态、写输入框、ack。两种取件方式共用。 */
        function applyDrain(res) {
          var v = (res && res.ok && res.value) || {}
          if (!v.bridged) {
            setBridge({ phase: 'idle', note: null })
            // v0.17.5：dsh 重启后宿主的桥接表清空，而页面不会重新挂载 —— 只有本窗重挂载才会再 acquire，
            // 于是内嵌窗会一直显示"未桥接"，用户以为得点一下。这里在「没有任何窗口持有桥接」时补一发；
            // v.bridged 是会话级判据，别的内嵌窗正持有时不会抢（两个窗口不会互相踢来踢去）。
            if (autoBridge && Date.now() - lastAcquireAt > 5000) acquire()
            return null
          }
          setBridge({ phase: 'bridged', note: null })
          var items = Array.isArray(v.items) ? v.items : []
          if (!items.length) return null
          var done = []
          for (var i = 0; i < items.length; i++) {
            if (writeToComposer(actions, sessionId, items[i].text, items[i].mode)) done.push(items[i].id)
          }
          if (!done.length) return null
          return post('/unity-pool/api/compose/ack', { sessionId: sessionId, ids: done, probe: caretProbe[sessionId] || null })
        }

        // 取件（v0.17.7）：长轮询。请求挂住等事件，submit/acquire/release 一到立即返回；
        // 返回即处理、再挂 —— 延迟从「最多 1.5s」变成「差不多一次回环」。
        // host 若是旧版（没有 /compose/wait）就退回 1.5s 短轮询，两条路都在。
        var waitOk = true
        var firstPull = true
        var inflight = null
        var wakeTimer = null

        function schedule(ms) {
          if (stopped) return
          if (wakeTimer) clearTimeout(wakeTimer)
          wakeTimer = setTimeout(function () { wakeTimer = null; pull() }, ms)
        }

        function pull() {
          if (stopped) return
          if (!waitOk) { tickLegacy(); return }
          inflight = typeof AbortController === 'function' ? new AbortController() : null
          var opt = { cache: 'no-store' }
          if (inflight) opt.signal = inflight.signal
          // 第一次立即取（拿挂载时的桥接/存量），之后才挂起等事件。
          // 否则空队列时首屏要等 25s 超时才知道自己有没有桥接。
          var immediate = firstPull
          firstPull = false
          var tail = '?sessionId=' + encodeURIComponent(sessionId) + '&windowId=' + encodeURIComponent(myWindowId)
          var url = immediate
            ? '/unity-pool/api/compose' + tail
            : '/unity-pool/api/compose/wait' + tail + '&timeout=25000'
          fetch(url, opt)
            .then(function (r) { return r.status === 404 ? null : r.json() })
            .then(function (res) {
              if (res === null) { waitOk = false; schedule(1500); return null }   // 旧 host：下一轮走短轮询
              return applyDrain(res)
            })
            .then(function () { if (!stopped && waitOk) schedule(0) })
            .catch(function () { if (!stopped) schedule(waitOk ? 800 : 1500) })
        }

        /** 旧 host 兼容：立即取件 + 1.5s 定时（与 0.17.6 及以前一致）。 */
        function tickLegacy() {
          fetch('/unity-pool/api/compose?sessionId=' + encodeURIComponent(sessionId)
            + '&windowId=' + encodeURIComponent(myWindowId), { cache: 'no-store' })
            .then(function (r) { return r.json() })
            .then(applyDrain)
            .catch(function () { /* 网络抖动不打断轮询 */ })
            .then(function () { schedule(1500) })
        }

        // 内嵌窗口自动桥接；普通标签等用户点「桥接」再申请（避免随便一个网页抢走 Unity 的投递目标）
        if (autoBridge) acquire()
        else fetch('/unity-pool/api/bridge?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
          .then(function (r) { return r.json() })
          .then(function (res) {
            var v = (res && res.ok && res.value) || {}
            var list = Array.isArray(v.bridges) ? v.bridges : []
            // 只看"本窗口"是否持有 —— 同会话被内嵌窗口桥接时，标签页必须显示未桥接（否则两处都消费队列）
            var mine = list.some(function (b) { return b.sessionId === sessionId && b.windowId === myWindowId })
            setBridge({ phase: mine ? 'bridged' : 'idle', windows: list })
          })
          .catch(function () { /* 首次探测失败保持 idle */ })

        pull()   // 挂起等件；有件立刻写，没件就挂着（25s 超时后自动重挂）
        return function () {
          stopped = true
          if (wakeTimer) clearTimeout(wakeTimer)
          if (inflight) { try { inflight.abort() } catch (e) { /* 已结束 */ } }
          if (autoBridge) release()
        }
      }, [sessionId, autoBridge])

      return null
    }

    /** dock 上的「桥接」胶囊。
     *
     *  v0.16 语义（用户 2026-11-19 修正）：点「桥接」= **让 Unity 打开这个会话的内嵌窗口**，
     *  由那个窗口来桥接（它导航带 ?dshEmbed= 所以自动 acquire），而不是把当前浏览器标签
     *  当成投递目标 —— 否则 Unity 发的东西会进浏览器，用户还得自己切过去。
     *
     *  三态：
     *    idle           → 点击：先 POST /embed/open 让 Unity 开窗；失败（无 Unity / 未装入口）
     *                     才回退到把本标签桥接（并提示原因），不静默失败。
     *    bridged(tab)   → 点一下断开（本标签桥接中）
     *    bridged(embed) → 显示"Unity 已桥接"，点一下只断开桥接（窗口不关，由 Unity 侧关闭）
     */
    /** 从当前页 URL 取 dsh web 的 ?token=…（内嵌窗没有 cookie，必须显式带）。 */
  function currentToken() {
    try {
      if (typeof location === 'undefined' || !location.search) return ''
      return new URLSearchParams(location.search).get('token') || ''
    } catch (e) { return '' }
  }

  function BridgeChip(props) {
      var sessionId = props.sessionId
      var bound = props.bound === true
      var [busy, setBusy] = useState(false)
      var st = useBridgeState(sessionId)
      if (!sessionId) return null
      var bridged = st.phase === 'bridged'
      // 没绑定就没有投递目标：只在"正在开窗/已桥接"（可断开）时保留胶囊，其余隐藏。
      if (!bound && !bridged && st.phase !== 'connecting') return null
      var connecting = st.phase === 'connecting' || busy
      var kind = !bridged ? '' : (st.windowKind || '')
      var label = connecting ? '开窗中…' : bridged ? (kind === 'embed' ? 'Unity 已桥接' : '本标签已桥接') : '桥接'
      var title = bridged
        ? (kind === 'embed'
          ? 'Unity 内嵌窗口已桥接：Unity 里右键对象/组件/属性会直接进那个窗口的输入框（点一下断开）'
          : '当前浏览器标签已桥接：Unity 内容会进这个页面的输入框（点一下断开）')
        : '点一下让 Unity 打开这个会话的内嵌窗口并桥接（Unity 未连接时回退到本标签）'
      return h('button', {
        style: Object.assign({}, S.dockChip, bridged ? S.dockChipOn : null),
        title: title + (st.note ? '｜' + st.note : ''),
        onClick: function (e) {
          e.stopPropagation()
          if (busy) return
          setBusy(true)
          function postJson(url, body) {
            return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
              .then(function (r) { return r.json() })
          }
          function settle(phase, note, windowKind) {
            setBusy(false)
            bridgeSet(sessionId, { phase: phase, note: note || null, windowKind: windowKind || null })
          }
          if (bridged) {
            postJson('/unity-pool/api/bridge', { action: 'release', sessionId: sessionId })
              .then(function () { settle('idle', null) })
              .catch(function (err) { settle('bridged', String((err && err.message) || err), kind) })
            return
          }
          // 主路径：请 Unity 开内嵌窗（窗口自己桥接，本页面保持 idle，不抢投递目标）
          // 带上页面自身的 token：内嵌窗是全新 WebView2 user-data，没有浏览器 cookie，
          // 不带 token 只会看到 "dsh web authentication required"。
          postJson('/unity-pool/api/embed/open', { sessionId: sessionId, token: currentToken() })
            .then(function (res) {
              if (res && res.ok) {
                // 只有内嵌一种 transport（Edge 外挂窗口已废弃：会切应用焦点，不是"嵌在 Unity 里"）
                settle('idle', '已让 Unity 打开内嵌窗口（在 Unity 里继续）')
                return
              }
              // 回退：Unity 侧不可用 → 本标签桥接，并把原因说清楚
              var why = (res && res.error && res.error.message) || 'Unity 未连接'
              postJson('/unity-pool/api/bridge', { action: 'acquire', sessionId: sessionId, windowId: 'tab' })
                .then(function (r2) {
                  if (r2 && r2.ok) settle('bridged', 'Unity 不可用，已回退本标签：' + why, 'tab')
                  else settle('idle', (r2 && r2.error && r2.error.message) || '桥接失败')
                })
                .catch(function (err) { settle('idle', String((err && err.message) || err)) })
            })
            .catch(function (err) { settle('idle', String((err && err.message) || err)) })
        },
      }, label)
    }

    return {
      inject: ['slots', 'sessions'],
      apply: function (ctx) {

        // 零全局副作用：不注入 <style>，全部行内样式
        ctx.slots.inject('conversation.session.header.utilities', function () {
          return ctx.slots.register(
            { name: 'conversation.session.header.utilities', id: 'unity-pool', order: 110, label: 'Unity' },
            UnityPoolUtility
          )
        })
        // 输入框上方快速开关条（v0.4.0 UX）
        ctx.slots.inject('conversation.input.dock', function () {
          return ctx.slots.register(
            { name: 'conversation.input.dock', id: 'unity-pool', order: 90, label: 'Unity 状态携带' },
            UnityPoolStateDock
          )
        })
        // v0.14：compose 注入泵（无渲染，只轮询 + 写入 + ack）
        ctx.slots.inject('conversation.input.dock', function () {
          return ctx.slots.register(
            { name: 'conversation.input.dock', id: 'unity-pool-compose', order: 91, label: 'Unity 桥接/注入' },
            ComposeBridgePump
          )
        })
      },
    }
  },
})
