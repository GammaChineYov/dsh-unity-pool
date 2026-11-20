/**
 * 「桥接即绑定」的协议层冒烟测试（v0.17.4）。
 *
 * 只测 compose-http 这一层：acquire 时必须先问钩子（host 用它把会话绑到"开这个窗的那台 Unity"），
 * 钩子失败不能拖垮桥接本身。真实的 pool 匹配逻辑由 index.js 的 bindToWindowOwner 承担，实机验。
 *
 *   node scripts/bridge-bind-smoke.mjs
 */
import { createComposeHttp } from '../lib/compose-http.mjs'
import { createComposeHub } from '../lib/compose.mjs'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  ✓ ' + name) }
  else { fail += 1; console.log('  ✗ ' + name + (detail ? '  → ' + detail : '')) }
}

function makeServer(hooks) {
  const hub = createComposeHub()
  const seen = []
  const handle = createComposeHttp({
    readJson: async (req) => req.body,
    respond: (res, status, obj) => { res.status = status; res.body = obj },
    hub,
    hooks: hooks ? { onBridgeAcquire: (...a) => { seen.push(a); return hooks(...a) } } : undefined,
  })
  return { hub, handle, seen }
}

async function post(handle, body) {
  const req = { method: 'POST', body }
  const res = {}
  const url = new URL('http://127.0.0.1/unity-pool/api/bridge')
  const handled = await handle(req, res, '/unity-pool/api/bridge', url)
  return { handled, res }
}

// ---------- 1) acquire 会先问钩子，且把 windowId 原样传下去 ----------
{
  const { handle, seen } = makeServer(async () => ({ changed: true, instanceId: '_P4_总装车间E线@abc' }))
  const { res } = await post(handle, { action: 'acquire', sessionId: 'sess-a', windowId: 'tab-9f3c1a2b' })
  check('acquire 回调了绑定钩子', seen.length === 1, JSON.stringify(seen))
  check('钩子拿到 (sessionId, windowId) 原样', seen[0] && seen[0][0] === 'sess-a' && seen[0][1] === 'tab-9f3c1a2b', JSON.stringify(seen[0]))
  check('桥接成功', res.status === 200 && res.body.ok === true, JSON.stringify(res.body))
  check('响应里带 binding 结果', res.body.value && res.body.value.binding && res.body.value.binding.changed === true, JSON.stringify(res.body.value))
}

// ---------- 2) 钩子抛错：桥接照旧成功，只附带原因 ----------
{
  const { handle } = makeServer(async () => { throw new Error('实例还没扫到') })
  const { res } = await post(handle, { action: 'acquire', sessionId: 'sess-b', windowId: 'tab-x' })
  check('钩子失败不阻断桥接', res.status === 200 && res.body.ok === true, JSON.stringify(res.body))
  check('失败原因随响应回来', res.body.value && res.body.value.bindingError === '实例还没扫到', JSON.stringify(res.body.value))
}

// ---------- 3) 钩子返回 null（非内嵌窗/找不到归属）→ 不塞 binding 字段 ----------
{
  const { handle, seen } = makeServer(async () => null)
  const { res } = await post(handle, { action: 'acquire', sessionId: 'sess-c', windowId: 'tab' })
  check('普通标签也会问一次（能否绑由 host 判）', seen.length === 1, JSON.stringify(seen))
  check('无归属时不带 binding', res.body.value && res.body.value.binding === undefined, JSON.stringify(res.body.value))
}

// ---------- 4) release 不该触发绑定 ----------
{
  const { handle, seen, hub } = makeServer(async () => ({ changed: true }))
  await post(handle, { action: 'acquire', sessionId: 'sess-d', windowId: 'tab-d' })
  seen.length = 0
  const { res } = await post(handle, { action: 'release', sessionId: 'sess-d' })
  check('release 不调绑定钩子', seen.length === 0, JSON.stringify(seen))
  check('release 成功', res.status === 200 && res.body.ok === true, JSON.stringify(res.body))
  check('release 后桥接表已清', hub.liveBridges().every(b => b.sessionId !== 'sess-d'))
}

// ---------- 5) 没装配 hooks（裸用 compose-http）也不能崩 ----------
{
  const { handle } = makeServer(null)
  const { res } = await post(handle, { action: 'acquire', sessionId: 'sess-e', windowId: 'tab-e' })
  check('无 hooks 时 acquire 照常工作', res.status === 200 && res.body.ok === true, JSON.stringify(res.body))
}

console.log('\n' + (fail === 0 ? 'ALL PASS' : 'FAILED') + '  ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)
