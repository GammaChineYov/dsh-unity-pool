/**
 * 桥接 + compose 的 HTTP 端点：只做协议适配，逻辑全在 compose.mjs。
 *
 *   POST /unity-pool/api/bridge            { sessionId, action: 'acquire'|'release', windowId?, label? }
 *   GET  /unity-pool/api/bridge?sessionId=  当前桥接状态（含全部桥接窗口）
 *   POST /unity-pool/api/compose           { text, mode, source, sessionId?, windowId? }   ← Unity 侧
 *   GET  /unity-pool/api/compose?sessionId=                              ← 立即取件（兼容旧页面）
 *   GET  /unity-pool/api/compose/wait?sessionId=&windowId=&timeout=       ← 事件驱动取件（挂起到有件/超时）
 *   POST /unity-pool/api/compose/ack       { sessionId, ids: [...] }     ← 浏览器端确认
 *   GET  /unity-pool/api/compose/view                                    ← 诊断
 */

const COMPOSE = '/unity-pool/api/compose'
const COMPOSE_WAIT = '/unity-pool/api/compose/wait'
const COMPOSE_ACK = '/unity-pool/api/compose/ack'
const COMPOSE_VIEW = '/unity-pool/api/compose/view'
const BRIDGE = '/unity-pool/api/bridge'

const norm = (p) => (p.endsWith('/') ? p.slice(0, -1) : p)

export function createComposeHttp({ readJson, respond, hub, hooks }) {
  /**
   * @returns {Promise<boolean>} true = 已处理（调用方应直接 return）
   */
  return async function handle(req, res, p, url) {
    const path = norm(String(p || ''))
    if (path !== COMPOSE && path !== COMPOSE_WAIT && path !== COMPOSE_ACK && path !== COMPOSE_VIEW && path !== BRIDGE) return false

    if (req.method === 'GET' && path === BRIDGE) {
      const sid = url.searchParams.get('sessionId') || ''
      const view = hub.view()
      respond(res, 200, { ok: true, value: { sessionId: sid, bridged: view.bridges.some(b => b.sessionId === sid), bridges: view.bridges, embeds: view.embeds, activeSession: view.activeSession } })
      return true
    }

    if (req.method === 'POST' && path === BRIDGE) {
      try {
        const body = (await readJson(req)) || {}
        const action = String(body.action || 'acquire')
        // 桥接即绑定（v0.17.4）：内嵌窗挂载即自动 acquire，此时若该会话没绑定 / 绑在别的实例上，
        // 按窗口归属改绑到「开这个窗的那台 Unity」（用户 2026-11-20 的需求）。
        // 失败只带回原因，不阻断桥接 —— 桥接是投递通道，绑定是拖拽目标，两者解耦。
        let bindInfo = null
        let bindError = null
        if (action !== 'release' && typeof hooks?.onBridgeAcquire === 'function') {
          try { bindInfo = await hooks.onBridgeAcquire(body.sessionId, body.windowId, body.project) }
          catch (err) { bindError = String((err && err.message) ?? err) }
        }
        const out = action === 'release'
          ? hub.release(body.sessionId)
          : hub.acquire(body.sessionId, { label: body.label, windowId: body.windowId })
        const value = Object.assign({}, out,
          bindInfo ? { binding: bindInfo } : null,
          bindError ? { bindingError: bindError } : null)
        respond(res, out.ok === false ? 409 : 200, out.ok === false ? { ok: false, error: { code: out.code, message: out.message } } : { ok: true, value })
      } catch (err) {
        respond(res, 400, { ok: false, error: { code: 'bad-body', message: String(err?.message ?? err) } })
      }
      return true
    }

    if (req.method === 'GET' && path === COMPOSE) {
      respond(res, 200, { ok: true, value: hub.drain(url.searchParams.get('sessionId') || '', url.searchParams.get('windowId')) })
      return true
    }

    // 事件驱动取件：挂住，submit/acquire/release 一来就带着当前状态返回；超时也返回空手（兼心跳）。
    // 页面若发现本路由 404（host 是旧版）会退回上面的短轮询，所以两条路都留着。
    if (req.method === 'GET' && path === COMPOSE_WAIT) {
      const sid = url.searchParams.get('sessionId') || ''
      const wid = url.searchParams.get('windowId') || sid
      const value = await hub.wait(sid, wid, Number(url.searchParams.get('timeout') || 0))
      if (!res.writableEnded && !res.destroyed) respond(res, 200, { ok: true, value })
      return true
    }

    if (req.method === 'GET' && path === COMPOSE_VIEW) {
      respond(res, 200, { ok: true, value: hub.view() })
      return true
    }

    if (req.method === 'POST' && path === COMPOSE_ACK) {
      try {
        const body = (await readJson(req)) || {}
        respond(res, 200, { ok: true, value: hub.ack(body.sessionId, body.ids || [], body.probe) })
      } catch (err) {
        respond(res, 400, { ok: false, error: { code: 'bad-body', message: String(err?.message ?? err) } })
      }
      return true
    }

    if (req.method === 'POST' && path === COMPOSE) {
      try {
        const raw = (await readJson(req)) || {}
        // 目标会话校正（v0.17.6）：调用方报的 sessionId 可能落后于窗口里刚切过去的会话，
        // 钩子按"页面自报 > 本窗桥接 > 报来的是否有人接 > 最近心跳"重新定目标。
        const body = (typeof hooks?.onComposeSubmit === 'function' ? hooks.onComposeSubmit(raw) : null) || raw
        const out = hub.submit(body)
        respond(res, out.ok ? 200 : 409, out.ok ? { ok: true, value: out } : { ok: false, error: { code: out.code, message: out.message } })
      } catch (err) {
        respond(res, 400, { ok: false, error: { code: 'bad-body', message: String(err?.message ?? err) } })
      }
      return true
    }

    respond(res, 405, { ok: false, error: { code: 'method-not-allowed', message: req.method + ' ' + path } })
    return true
  }
}
