// 桥接 / 内嵌窗 host 侧路由冒烟（纯 node，不起 dsh web）。
//
// 覆盖：
//   1. 未桥接时 Unity 投递被拒（409 no-bridge，不静默吞）
//   2. acquire 后可投递；非持有窗口（windowId 不符）拉不到队列 —— 同会话多窗口不重复消费
//   3. ack 出队；重复 ack 不报错
//   4. 同 windowId 换绑会话 → 旧会话自动释放
//   5. 投递目标是"最近心跳"的桥接会话
//   6. openEmbed / closeEmbed 记录
import { createComposeHub } from '../lib/compose.mjs'
import { createComposeHttp } from '../lib/compose-http.mjs'
import { pickComposeTarget } from '../lib/index.js'

let failures = 0
function check(name, cond, detail) {
  if (cond) console.log('  OK ' + name)
  else { failures++; console.log('  FAIL ' + name + (detail !== undefined ? '  → ' + String(detail).slice(0, 300) : '')) }
}

const hub = createComposeHub()

async function readJson(req) {
  return req.__body || {}
}

function makeReq(method, url, body) {
  return { method, headers: { host: '127.0.0.1:3080' }, url, __body: body }
}

let lastStatus = 0
let lastBody = null
function respond(_res, status, obj) { lastStatus = status; lastBody = obj }

const handle = createComposeHttp({ readJson, respond, hub })

async function call(method, url, body) {
  lastStatus = 0
  lastBody = null
  const handled = await handle(makeReq(method, url, body), {}, url.split('?')[0], new URL(url, 'http://127.0.0.1:3080'))
  return { handled, status: lastStatus, body: lastBody }
}

// 1) 未桥接
{
  const r = await call('POST', '/unity-pool/api/compose', { text: '[unity:obj] A' })
  check('未桥接：409 + no-bridge', r.status === 409 && r.body.error && r.body.error.code === 'no-bridge', JSON.stringify(r.body))
}

// 2) acquire + 只有持有窗口能拉
{
  const a = await call('POST', '/unity-pool/api/bridge', { action: 'acquire', sessionId: 's1', windowId: 'tab' })
  check('acquire 成功', a.status === 200 && a.body.ok === true, JSON.stringify(a.body))

  const sub = await call('POST', '/unity-pool/api/compose', { text: '[unity:obj] B' })
  check('桥接后可投递', sub.status === 200 && sub.body.value.sessionId === 's1', JSON.stringify(sub.body))

  const other = await call('GET', '/unity-pool/api/compose?sessionId=s1&windowId=embed-x')
  check('非持有窗口拉不到队列', other.body.value.bridged === false && other.body.value.items.length === 0,
    JSON.stringify(other.body.value))

  const mine = await call('GET', '/unity-pool/api/compose?sessionId=s1&windowId=tab')
  check('持有窗口拉到 1 条', mine.body.value.bridged === true && mine.body.value.items.length === 1,
    JSON.stringify(mine.body.value))

  const id = mine.body.value.items[0].id
  const ack = await call('POST', '/unity-pool/api/compose/ack', { sessionId: 's1', ids: [id] })
  check('ack 出队', ack.body.value.removed === 1, JSON.stringify(ack.body))

  const again = await call('GET', '/unity-pool/api/compose?sessionId=s1&windowId=tab')
  check('ack 后队列空', again.body.value.items.length === 0, JSON.stringify(again.body.value))

  const ack2 = await call('POST', '/unity-pool/api/compose/ack', { sessionId: 's1', ids: [id] })
  check('重复 ack 不报错', ack2.status === 200 && ack2.body.value.removed === 0, JSON.stringify(ack2.body))
}

// 3) 同 windowId 换绑会话 → 旧会话释放
{
  const b = await call('POST', '/unity-pool/api/bridge', { action: 'acquire', sessionId: 's2', windowId: 'tab' })
  check('换绑成功', b.status === 200, JSON.stringify(b.body))
  const st = await call('GET', '/unity-pool/api/bridge?sessionId=s1')
  const held = (st.body.value.bridges || []).map(x => x.sessionId)
  check('旧会话 s1 已被释放', held.indexOf('s1') < 0, JSON.stringify(held))
  check('新会话 s2 在桥接表里', held.indexOf('s2') >= 0, JSON.stringify(held))
}

// 4) 最近心跳为投递目标
{
  await call('POST', '/unity-pool/api/bridge', { action: 'acquire', sessionId: 's3', windowId: 'embed-a' })
  await call('GET', '/unity-pool/api/compose?sessionId=s3&windowId=embed-a') // 刷新 s3 心跳
  const sub = await call('POST', '/unity-pool/api/compose', { text: '[unity:comp] C' })
  check('投给最近心跳会话', sub.body.ok === true && sub.body.value.sessionId === 's3', JSON.stringify(sub.body))
  const mine3 = await call('GET', '/unity-pool/api/compose?sessionId=s3&windowId=embed-a')
  check('令牌落在 s3 队列', mine3.body.value.items.length === 1, JSON.stringify(mine3.body.value))
  const s2q = await call('GET', '/unity-pool/api/compose?sessionId=s2&windowId=tab')
  check('s2 队列没被污染', s2q.body.value.items.length === 0, JSON.stringify(s2q.body.value))
}

// 5) 内嵌窗记录
{
  const rec = hub.openEmbed('s3', 'embed-a', 'embed')
  check('openEmbed 记录', Boolean(rec) && rec.windowId === 'embed-a', JSON.stringify(rec))
  const v = hub.view()
  check('view 带 embeds', Array.isArray(v.embeds) && v.embeds.some(e => e.windowId === 'embed-a'), JSON.stringify(v.embeds))
  check('closeEmbed 删除', hub.closeEmbed('embed-a') === true && !hub.view().embeds.some(e => e.windowId === 'embed-a'))
}

// 6) 投递目标校正（v0.17.6）：窗口里刚点「新会话」，Unity 报的还是旧 sessionId
{
  const now = Date.now()
  const store = {
    uiActive: new Map([['embed-a', { sessionId: 's-new', at: now }]]),
    embedOwner: new Map([['embed-a', { project: '_P4_总装车间E线' }]]),
  }
  const view = { bridges: [{ sessionId: 's-new', windowId: 'embed-a' }], activeSession: 's-new' }
  const ws = 'D:/Project/_P4_总装车间E线'

  const a = pickComposeTarget(store, { text: 'x', sessionId: 's-old', windowId: 'embed-a', workspace: ws }, view, now)
  check('页面自报新会话 ⇒ 改投新会话', a.sessionId === 's-new' && a.retargetedFrom === 's-old', JSON.stringify(a))

  // 桥的句柄是 windowId：Unity 报什么都不影响目标
  const g = pickComposeTarget(store, { text: 'x', windowId: 'embed-a', workspace: ws }, view, now)
  check('无 sessionId + 本窗在接 ⇒ 按 windowId 投', g.sessionId === 's-new' && g.retargetedFrom === null, JSON.stringify(g))

  const noRep = { ...store, uiActive: new Map() }
  const h = pickComposeTarget(noRep, { text: 'x', sessionId: 's-old', windowId: 'embed-a', workspace: ws }, view, now)
  check('页面未自报 ⇒ 按本窗桥接投（不采信轮询来的 sid）', h.sessionId === 's-new' && h.retargetedFrom === 's-old', JSON.stringify(h))

  // 同一台 Unity 上另开了别的工程窗：窗口归属对不上就不能用它的自报
  const view2 = { bridges: [{ sessionId: 's-old', windowId: 'embed-b' }, { sessionId: 's-new', windowId: 'embed-a' }], activeSession: 's-new' }
  const b = pickComposeTarget(store, { text: 'x', sessionId: 's-old', windowId: 'embed-a', workspace: 'D:/Project/_Other' }, view2, now)
  check('窗口归属工程不符 ⇒ 不按该窗校正', b.sessionId === 's-old' && !b.retargetedFrom, JSON.stringify(b))

  const c = pickComposeTarget(store, { text: 'x', sessionId: 's-old', windowId: 'embed-a', workspace: ws }, view2, now)
  check('归属相符 ⇒ 仍按该窗校正', c.sessionId === 's-new', JSON.stringify(c))

  // 没带 windowId：报来的会话没人在接 ⇒ 投最近心跳，别让它躺在没人拉的队列里
  const d = pickComposeTarget(store, { text: 'x', sessionId: 's-gone' }, view, now)
  check('无 windowId + 旧会话无桥接 ⇒ 投最近心跳', d.sessionId === 's-new', JSON.stringify(d))

  // 报来的会话确实有窗口在接 ⇒ 尊重它（多开窗口各自桥接）
  const e = pickComposeTarget(store, { text: 'x', sessionId: 's-old' }, view2, now)
  check('报来的会话有人接 ⇒ 不改', e.sessionId === 's-old' && !e.retargetedFrom, JSON.stringify(e))

  // 自报过期（页面已关 / host 重启前）⇒ 不采信，退回本窗桥接
  const stale = { ...store, uiActive: new Map([['embed-a', { sessionId: 's-stale', at: now - 6 * 60 * 1000 }]]) }
  const f = pickComposeTarget(stale, { text: 'x', sessionId: 's-new', windowId: 'embed-a', workspace: ws }, view, now)
  check('过期自报不采信 ⇒ 用本窗桥接', f.sessionId === 's-new', JSON.stringify(f))
}

// 7) 事件驱动取件（v0.17.7）：挂起 → submit/release 唤醒，超时空手返回
{
  hub.acquire('s-wait', { windowId: 'embed-w' })
  const t0 = Date.now()
  const p = hub.wait('s-wait', 'embed-w', 5000)
  setTimeout(() => hub.submit({ text: '[unity:obj] X', mode: 'append', sessionId: 's-wait' }), 10)
  const v = await p
  check('wait：submit 立即唤醒并带回条目',
    v.bridged === true && v.items.length === 1 && v.items[0].text === '[unity:obj] X', JSON.stringify(v))
  check('wait：唤醒不等超时（<1s）', Date.now() - t0 < 1000, Date.now() - t0)

  const p2 = hub.wait('s-wait', 'embed-w', 5000)
  setTimeout(() => hub.release('s-wait'), 10)
  const v2 = await p2
  check('wait：release 唤醒并回 bridged:false', v2.bridged === false && v2.items.length === 0, JSON.stringify(v2))

  const t1 = Date.now()
  const v3 = await hub.wait('s-wait', 'embed-w', 200)
  check('wait：无事件 ⇒ 到点返回空手（兼心跳）',
    v3.items.length === 0 && Date.now() - t1 >= 150, JSON.stringify({ ms: Date.now() - t1, v: v3 }))

  hub.acquire('s-wait', { windowId: 'embed-w' })
  const p4 = hub.wait('s-wait', 'embed-w', 5000)
  const p5 = hub.wait('s-wait', 'embed-w', 5000)   // 同窗重复挂起：旧的应先返回
  const v4 = await p4
  check('wait：同窗重复挂起时旧连接立即返回', v4.bridged === true, JSON.stringify(v4))
  hub.release('s-wait')
  await p5
}

// 8) 不拦其它路由（返回 false 交回主 handler）
{
  const r = await call('GET', '/unity-pool/api/status')
  check('其它路由不被拦', r.handled === false, JSON.stringify(r))
}

console.log(failures === 0 ? '\nALL PASS' : '\nFAILED: ' + failures)
process.exit(failures === 0 ? 0 : 1)
