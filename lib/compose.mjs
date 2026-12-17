/**
 * 桥接（bridge）+ 注入队列。
 *
 * 架构（2026-11-19 用户定的方案，替代 DOM 注入与改上游）：
 *
 *   Unity Editor ──POST /api/compose──▶ 本模块（队列，按"已桥接会话"投递）
 *                                           │  轮询 GET /api/compose?sessionId=…
 *                                           ▼
 *                            dsh 页面里的插件 dock 组件
 *                                           │  props.inputActions.insertQuote() / setDraft()
 *                                           ▼
 *                                      dsh 原生 composer
 *
 * 为什么这条路能同时避开"DOM 注入脆弱"和"改 dsh 本体"：
 *   dsh 的 session-scope 插槽组件本来就收到 `props.inputActions`（源码
 *   `packages/client/ui-conversation/src/client/apply.ts` 里
 *   `uiSession.provide({ props: ['inputActions'] })` → `shell.actions`），
 *   而 `InputActions` 提供 insertQuote / insertText / setDraft 三个**公开动作**。
 *   插件是官方插槽消费者，用它的 props 写输入框 = 走契约，不是爬 DOM。
 *
 * 桥接语义（用户约束）：
 *   - 一个窗口同一时刻只桥接一个会话（切会话时旧会话自动释放）；
 *   - 可以开多个窗口 → 多个会话各自桥接；
 *   - Unity 侧只知道"要发给谁"，不知道 sessionId ⇒ 投给**最近心跳的已桥接会话**。
 */

const TTL_MS = 60_000
const MAX_PENDING = 50
const BRIDGE_STALE_MS = 90_000

/**
 * 写入模式白名单。
 *   append / replace 是 v0.15 就有的；caret 是 v0.17 加的（Unity 拖拽落点用）：
 *   插到「输入框上次光标处」而不是末尾，用户在写半句话时拖东西进来不会被推到后面。
 * 白名单而不是透传：mode 会原样进前端分支，拼错一个字母就静默走 append。
 */
function normalizeMode(mode) {
  const m = String(mode || 'append')
  if (m === 'replace' || m === 'caret') return m
  return 'append'
}

export function createComposeHub() {
  /** @type {Map<number, {id:number,text:string,mode:string,at:number}>} 按会话排队 */
  const queues = new Map()
  /** @type {Map<string, {at:number,seq:number,label:string,windowId:string}>} sessionId → 桥接心跳 */
  const bridges = new Map()
  /** 心跳单调序号：同一毫秒内多次心跳也能排出先后（只比 at 会出现"两个都相同 → 先遍历者永远赢"）。 */
  let beatSeq = 0
  let seq = 0
  /** @type {Map<string, {sessionId:string, at:number, transport:string}>} 已请求 Unity 打开的内嵌窗口（诊断 + 客户端状态显示） */
  const embeds = new Map()
  const stats = { submitted: 0, delivered: 0, expired: 0, rejected: 0, bridged: 0, released: 0 }
  /**
   * 每个会话最近一次"页面写入现场"：页面在 ack 里自报 cursor 相关的实测值。
   * 光标落点这类问题只能从页面侧取证（宿主机看不到 Lexical 的 selection），
   * 出问题时先看这里，别再靠猜。
   */
  const lastWrite = new Map()

  // ---- 桥接登记 ----

  /**
   * 声明"我这个页面要接这个会话的注入"。
   * 同一 windowId 换绑到别的会话时，自动释放它原来桥接的会话 —— 这是"一窗口一桥接"的落点。
   */
  function acquire(sessionId, { label, windowId } = {}) {
    const sid = String(sessionId || '')
    if (!sid) return { ok: false, code: 'no-session', message: '缺少 sessionId' }
    const wid = String(windowId || sid)

    for (const [other, rec] of bridges) {
      if (other !== sid && rec.windowId === wid) {
        bridges.delete(other)
        stats.released += 1
      }
    }
    const isNew = !bridges.has(sid)
    bridges.set(sid, { at: Date.now(), seq: ++beatSeq, label: String(label || wid).slice(0, 60), windowId: wid })
    if (isNew) stats.bridged += 1
    notify(sid)                      // 桥接态变了：挂起的取件立刻返回，页面不用等 25s 超时
    return { ok: true, sessionId: sid, windowId: wid, bridgedCount: liveBridges().length }
  }

  function release(sessionId) {
    const sid = String(sessionId || '')
    const had = bridges.delete(sid)
    if (had) stats.released += 1
    notify(sid)                      // 解除桥接也要叫醒等待者：它该看到 bridged:false
    return { ok: true, released: had }
  }

  /** 心跳：轮询即心跳，无需单独接口。 */
  function touch(sessionId) {
    const rec = bridges.get(String(sessionId || ''))
    if (rec) { rec.at = Date.now(); rec.seq = ++beatSeq }
    return Boolean(rec)
  }

  function liveBridges(now = Date.now()) {
    const out = []
    for (const [sid, rec] of bridges) {
      if (now - rec.at > BRIDGE_STALE_MS) { bridges.delete(sid); continue }
      out.push({ sessionId: sid, label: rec.label, windowId: rec.windowId, at: rec.at, seq: rec.seq })
    }
    return out
  }

  /** 最近心跳的已桥接会话 = Unity 注入的投递目标。 */
  function activeSession(now = Date.now()) {
    let best = ''
    let bestSeq = -1
    for (const b of liveBridges(now)) {
      if (b.seq > bestSeq) { bestSeq = b.seq; best = b.sessionId }
    }
    return best
  }

  // ---- 队列 ----

  /**
   * 取该会话的**活队列本体**（原地剪掉过期项后返回同一引用）。
   * 必须返回本体：submit 往里 push，若返回过滤副本会在下次调用时被本体覆盖 —— 表现为
   * "提交成功但 drain 永远空"。
   */
  function q(sid) {
    let list = queues.get(sid)
    if (!list) { list = []; queues.set(sid, list) }
    const now = Date.now()
    for (let i = list.length - 1; i >= 0; i--) {
      if (now - list[i].at > TTL_MS) { list.splice(i, 1); stats.expired += 1 }
    }
    return list
  }

  /**
   * Unity 侧提交。
   * @returns {{ok:true,id:number,sessionId:string,queued:number} | {ok:false,code:string,message:string}}
   */
  function submit({ text, mode, source, sessionId } = {}) {
    const body = String(text || '').trim()
    if (!body) return { ok: false, code: 'empty', message: 'text 为空' }
    if (body.length > 64 * 1024) return { ok: false, code: 'too-large', message: '单次注入超过 64KB' }

    // 目标会话到这一步已经由宿主校正过（compose-http 的 onComposeSubmit 钩子：按 windowId 取页面自报/桥接）。
    // 这里的 sessionId 只是兜底：老客户端不带 windowId，或这扇窗当前没有任何页面在接。
    const sid = String(sessionId || '').trim() || activeSession()
    if (!sid) {
      stats.rejected += 1
      return { ok: false, code: 'no-bridge', message: '没有已桥接的会话：在 dsh 输入框上方点「桥接」，或打开 Unity 内嵌窗口（它会自动桥接）' }
    }

    const list = q(sid)
    if (list.length >= MAX_PENDING) {
      stats.rejected += 1
      return { ok: false, code: 'queue-full', message: `待写入队列已满（${MAX_PENDING} 条），等输入框消化` }
    }
    const item = {
      id: ++seq,
      text: body,
      mode: normalizeMode(mode),
      source: String(source || 'editor').slice(0, 32),
      at: Date.now(),
    }
    list.push(item)
    stats.submitted += 1
    notify(sid)                      // 有件立即送达：挂着的长轮询马上带着这一条返回
    return { ok: true, id: item.id, sessionId: sid, queued: list.length }
  }

  /**
   * 浏览器端拉取（不删除，等 ack）。同时刷新桥接心跳。
   *
   * windowId 校验（v0.16）：同一会话可能在**多个窗口**打开（浏览器标签 + Unity 内嵌窗），
   * 若都来消费队列，同一令牌会被 insertQuote 两次。桥接记录里的 windowId 才是"持有投递权"的窗口，
   * 其它窗口一律拿到 bridged:false 且不拉取 —— 顺带**不刷新心跳**（避免把投递目标抢过去）。
   * 不传 windowId 时保持旧行为（仅诊断/测试用）。
   */
  function drain(sessionId, windowId) {
    const sid = String(sessionId || '')
    if (!sid) return { ok: true, items: [], bridged: false }
    const wid = windowId === undefined || windowId === null ? '' : String(windowId)
    if (wid) {
      const rec = bridges.get(sid)
      if (!rec || rec.windowId !== wid) {
        return { ok: true, bridged: false, items: [], reason: rec ? 'other-window' : 'not-bridged' }
      }
      rec.at = Date.now()
      rec.seq = ++beatSeq
      return { ok: true, bridged: true, items: q(sid).map(item => ({ id: item.id, text: item.text, mode: item.mode, source: item.source })) }
    }
    const bridged = touch(sid)
    return { ok: true, bridged, items: q(sid).map(item => ({ id: item.id, text: item.text, mode: item.mode, source: item.source })) }
  }

  /**
   * 事件驱动的取件（v0.17.7）。
   *
   * 桥的上行（Unity → host）本来就是 POST 推送；下行（host → 页面）原来是 1.5s 短轮询 ——
   * 数据明明由 submit/acquire/release 产生，却让页面靠定时器去猜。这里把下行改成**长轮询**：
   * 请求挂住，一有变化立刻按当前状态返回，超时才空手而归。语义与 drain 完全一致
   * （同一套 windowId 校验、同一次心跳刷新），只是"何时返回"由事件决定。
   *
   * 不用 SSE/WebSocket：Unity 是投递方，不需要下行通道；页面侧用普通 GET 挂起即可，
   * 不必引入新协议栈，dsh 重启/切会话时 abort 重连就好。
   */
  const waiters = new Map()          // windowId → entry
  const WAIT_MAX_MS = 30_000
  const WAIT_DEFAULT_MS = 25_000

  function wait(sessionId, windowId, timeoutMs) {
    const sid = String(sessionId || '')
    const wid = String(windowId || sid)
    const prev = waiters.get(wid)
    if (prev) prev.finish()          // 同窗重复挂起：旧的先按当前状态返回，别攒两个连接
    return new Promise((resolve) => {
      const entry = {
        sessionId: sid,
        done: false,
        timer: null,
        finish: null,
      }
      entry.finish = () => {
        if (entry.done) return
        entry.done = true
        clearTimeout(entry.timer)
        if (waiters.get(wid) === entry) waiters.delete(wid)
        resolve(drain(sid, wid))
      }
      const budget = Number(timeoutMs)
      const ms = Number.isFinite(budget) && budget > 0 ? Math.min(budget, WAIT_MAX_MS) : WAIT_DEFAULT_MS
      entry.timer = setTimeout(entry.finish, ms)
      waiters.set(wid, entry)
    })
  }

  /** 唤醒等待者。sessionId 为空 = 全部唤醒（桥接表整体变化时用）。 */
  function notify(sessionId) {
    const sid = String(sessionId || '')
    for (const w of waiters.values()) {
      if (sid && w.sessionId !== sid) continue
      w.finish()
    }
  }

  /** 浏览器写入成功后 ack，出队。probe 是页面自报的写入现场（光标坐标），只进诊断视图。 */
  function ack(sessionId, ids, probe) {
    const sid = String(sessionId || '')
    if (probe && typeof probe === 'object') lastWrite.set(sid, { at: Date.now(), ...probe })
    const want = new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(n => Number.isFinite(n)))
    if (!sid || want.size === 0) return { ok: true, removed: 0 }
    const list = queues.get(sid) || []
    const keep = list.filter(item => {
      if (want.has(item.id)) { stats.delivered += 1; return false }
      return true
    })
    if (keep.length === 0) queues.delete(sid)
    else queues.set(sid, keep)
    return { ok: true, removed: list.length - keep.length }
  }

  // ---- 内嵌窗口（web 点「桥接」→ 让 Unity 开窗） ----

  /** 记录 host 已请求 Unity 打开的内嵌窗口；它随后靠 `?dshEmbed=` 自动 acquire。 */
  function openEmbed(sessionId, windowId, transport) {
    const wid = String(windowId || '')
    if (!wid) return null
    const rec = { sessionId: String(sessionId || ''), at: Date.now(), transport: String(transport || 'embed') }
    embeds.set(wid, rec)
    return { windowId: wid, ...rec }
  }

  function closeEmbed(windowId) {
    const wid = String(windowId || '')
    return embeds.delete(wid)
  }

  /** 内嵌窗口超过 10 分钟没有对应桥接 = 窗口已关或导航失败，清出诊断列表。 */
  function liveEmbeds(now = Date.now()) {
    const out = []
    for (const [wid, rec] of embeds) {
      if (now - rec.at > 10 * 60_000) { embeds.delete(wid); continue }
      out.push({ windowId: wid, ...rec })
    }
    return out
  }

  function view() {
    const now = Date.now()
    const rows = []
    for (const [sid] of queues) {
      const alive = q(sid)
      rows.push({ sessionId: sid, queued: alive.length, oldestMs: alive.length ? now - alive[0].at : 0 })
    }
    const live = liveBridges(now)
    const writes = []
    for (const [sid, rec] of lastWrite) {
      if (now - rec.at > 5 * 60_000) { lastWrite.delete(sid); continue }
      writes.push({ sessionId: sid, ...rec })
    }
    return { stats: { ...stats }, activeSession: activeSession(now), bridges: live, embeds: liveEmbeds(now), queues: rows, writes, waiting: waiters.size }
  }

  return { acquire, release, touch, activeSession, liveBridges, submit, drain, wait, ack, openEmbed, closeEmbed, liveEmbeds, view }
}
