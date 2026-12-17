// dsh-unity-pool client bundle VM 冒烟：结构 + 共享状态源（pub-sub store）两处开关同步逻辑。
// 背景（v0.4.1）：头部「Unity」面板与输入条 dock 曾各自本地 state + 各自拉取/轮询 → 不同步；
// 现在两处组件都从模块级 store 读、切换成功后写 store 广播 → 一处切换两处即时同步。
// 本脚本在 VM 里加载 lib/client.js（ModuleLoader + mock React + mock fetch + mock slots），
// 渲染两个组件，模拟「dock 切总开关 → 面板即时变；面板切子开关 → dock 即时变」。
import vm from 'node:vm'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const LIB = process.env.UNITY_POOL_CLIENT_LIB
  ? process.env.UNITY_POOL_CLIENT_LIB
  : path.join(os.homedir(), 'dsh-unity-pool', 'lib', 'client.js')

let failures = 0
function check(name, cond, detail) {
  if (cond) console.log('  OK ' + name)
  else { failures++; console.log('  FAIL ' + name + (detail !== undefined ? '  → ' + String(detail).slice(0, 400) : '')) }
}

const code = fs.readFileSync(LIB, 'utf8')

// ---------- mock 环境 ----------
const hookCtx = new Map() // component fn -> { cursor, states, effects }
function makeReact() {
  const React = {
    createElement: function (type, props) {
      const children = Array.prototype.slice.call(arguments, 2)
      const p = Object.assign({}, props || {})
      if (children.length > 0) p.children = children.length === 1 ? children[0] : children
      return { type, props: p }
    },
  }
  React.useState = function (initial) {
    const ctx = currentHookCtx
    const i = ctx.cursor++
    if (i >= ctx.states.length) ctx.states.push(initial)
    const set = function (v) {
      ctx.states[i] = typeof v === 'function' ? v(ctx.states[i]) : v
      ctx.updated = true
    }
    return [ctx.states[i], set]
  }
  React.useEffect = function (fn) { currentHookCtx.effects.push(fn) }
  React.useCallback = function (fn) { return fn }
  React.useRef = function (initial) {
    // wrapRef（useRef(null)，面板定位）需要 getBoundingClientRect；reqSeq（useRef(0)）等数值 ref 用真实初始值（++ 才有意义）
    if (initial === undefined || initial === null) return { current: { getBoundingClientRect: () => ({ right: 400, bottom: 300 }) } }
    return { current: initial }
  }
  return React
}

let currentHookCtx = null
function render(comp, props) {
  let ctx = hookCtx.get(comp)
  if (!ctx) { ctx = { cursor: 0, states: [], effects: [], updated: false }; hookCtx.set(comp, ctx) }
  ctx.cursor = 0
  ctx.updated = false
  currentHookCtx = ctx
  const tree = comp(props)
  currentHookCtx = null
  return { tree, ctx }
}

// 渲染 → 手动跑全部已收集 effects → 等微任务；重复 rounds 轮（effect 里的 setState 会派生新 effect）
async function settle(comp, props, rounds = 3) {
  let tree = null
  for (let i = 0; i < rounds; i++) {
    const r = render(comp, props)
    tree = r.tree
    r.ctx.effects.forEach(fn => { try { fn() } catch (e) {} })
    await new Promise(r2 => setTimeout(r2, 0))
  }
  return tree
}

function collect(tree, pred, out) {
  if (Array.isArray(tree)) { tree.forEach(c => collect(c, pred, out)); return out }
  if (!tree || typeof tree !== 'object') return out
  if (pred(tree)) out.push(tree)
  const ch = tree.props && tree.props.children
  if (Array.isArray(ch)) ch.forEach(c => collect(c, pred, out))
  else collect(ch, pred, out)
  return out
}
function inputs(tree) { return collect(tree, n => n.type === 'input', []) }
function buttons(tree) { return collect(tree, n => n.type === 'button', []) }
function clickables(tree) { return collect(tree, n => typeof n.props.onClick === 'function', []) }
// v0.5.9：取节点的纯文本（断言按钮文案/悬浮浮层正文）
function textOf(node) {
  const out = []
  ;(function walk(n) {
    if (n == null || n === false) return
    if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return }
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (n.props) walk(n.props.children)
  })(node)
  return out.join('')
}

// fetch mock：按 URL 返回（同步 resolve 的 promise）
const MOCK_SESSION = 'sess-M'
const STATE_OFF = { enabled: false, switches: { stateEnabled: false, stateGameScreenshot: false, stateSceneScreenshot: false, stateSelection: false, stateUiSnapshot: false, stateSerialized: false, stateConsoleAll: false, stateConsoleSelected: false }, refreshMs: 3000, maxChars: 8000, cache: null }
const STATE_ON = { enabled: true, switches: { stateEnabled: true, stateGameScreenshot: true, stateSceneScreenshot: false, stateSelection: false, stateUiSnapshot: false, stateSerialized: false, stateConsoleAll: false, stateConsoleSelected: false }, refreshMs: 3000, maxChars: 8000, cache: { at: Date.now(), instanceId: 'ProjX@aaaa1111', entries: [{ key: 'stateGameScreenshot', label: 'Game 截图', ok: true, file: 'C:/tmp/1.png' }] } }
let serverState = JSON.parse(JSON.stringify(STATE_OFF))
const fetched = []
let clipboardItems = []
let lastBindBody = null // 最近一次 /api/bind 请求体（断言不再发 force=false）
let lastLaunchBody = null // 最近一次 /api/launch 请求体（v0.5.8）
let lastCloseBody = null // 最近一次 /api/close 请求体（v0.5.8）
let lastRefreshBody = null // 最近一次 /api/state-refresh 请求体（v0.5.9 手动采集）
// v0.9.1：工具面板（GET ?view=panel + POST hide/unhide/resetHidden/addTag/setTags/removeTag）
const TOOLS_DEFAULT = ['ui_snapshot', 'gfind', 'execute_code', 'manage_scene', 'read_console', 'manage_gameobject']
const toolsOrder = TOOLS_DEFAULT.slice()
const toolsHidden = new Set() // 面板工具名（umcp_* / unity_pool_* / read / pwsh）
const toolsUsage = { gfind: 7, ui_snapshot: 3 }
let tagList = []
let toolTagMap = {}
let groupTagMap = {}
let lastToolsBody = null
let lastUiActiveBody = null // v0.17.6：内嵌窗自报「我在看哪个会话」
const POOL_TOOLS = ['unity_pool_status', 'unity_pool_tool', 'unity_mcp']
const captureItems = [
  { id: 'cap-new', kind: 'game', title: 'Game 截图', path: '.dsh/unity-captures/g.png', workspace: 'C:/w', tags: ['game', 'ui'], builtinTags: ['game'], createdAt: Date.now() - 60000, updatedAt: Date.now() - 60000, hash: 'c1', size: 2048, expiresAt: 0, pinned: false, deletedAt: 0 },
  { id: 'cap-old', kind: 'console', title: '旧 Console', path: '.dsh/unity-captures/c.md', workspace: 'C:/w', tags: ['console'], builtinTags: ['console'], createdAt: Date.now() - 2 * 3600000, updatedAt: Date.now() - 2 * 3600000, hash: 'c2', size: 512, expiresAt: 0, pinned: false, deletedAt: 0 },
]
let capturePrefs = { timeRange: '30m' }
let lastCaptureBody = null
function capturesValue() {
  const items = captureItems.filter(x => !x.deletedAt).slice().sort((a, b) => b.updatedAt - a.updatedAt)
  const del = captureItems.filter(x => x.deletedAt > 0)
  return {
    items, prefs: { ...capturePrefs },
    stats: { count: items.length, size: items.reduce((a, b) => a + b.size, 0), trashCount: del.length, trashSize: del.reduce((a, b) => a + b.size, 0), totalCount: items.length, totalSize: items.reduce((a, b) => a + b.size, 0) },
  }
}
const skillsHidden = new Set()
const SKILLS = [
  { name: 'unity-scene-locate', description: '定位场景物体与来源', path: 'C:/Users/PC/.dsh/skills/unity-scene-locate/SKILL.md', modelInvocable: true },
  { name: 'project-only-skill', description: '项目技能', path: 'C:/Users/Public/Project/.dsh/skills/project-only-skill/SKILL.md', modelInvocable: false },
]
function panelOfSkills() {
  const mk = (sk) => ({
    name: sk.name, description: sk.description, whenToUse: '', path: sk.path, provider: 'filesystem',
    modelInvocable: sk.modelInvocable, hidden: skillsHidden.has(sk.name), tags: (toolTagMap[sk.name] || []).slice(),
  })
  const globalSkills = SKILLS.filter(x => /^C:\/Users\/PC\//.test(x.path)).map(mk)
  const projectSkills = SKILLS.filter(x => !/^C:\/Users\/PC\//.test(x.path)).map(mk)
  const groups = [
    { id: 'skill:global', label: '全局技能（~/.dsh/skills）', tags: (groupTagMap['skill:global'] || []).slice(), tools: globalSkills },
    { id: 'skill:project', label: '项目技能', tags: (groupTagMap['skill:project'] || []).slice(), tools: projectSkills },
  ]
  const all = groups.reduce((a, g) => a.concat(g.tools), [])
  return {
    sessionId: MOCK_SESSION, pluginVersion: '0.10.0', tags: tagList.map(t => ({ ...t })), groups,
    hiddenSkills: [...skillsHidden], stats: { tools: all.length, hidden: all.filter(x => x.hidden).length, visible: all.filter(x => !x.hidden).length },
  }
}
const OTHER_TOOLS = ['read', 'pwsh']
function panelOf() {
  const mk = (name, description, extra) => Object.assign({
    name, description, custom: false, protected: false, hidden: toolsHidden.has(name),
    tags: (toolTagMap[name] || []).slice(), size: { desc: 40, params: 120, total: 160 }, usage: { count: 0, lastAt: 0 },
  }, extra || {})
  const mcp = toolsOrder.map(o => mk('umcp_' + o, 'tool ' + o, { custom: o === 'gfind' || o === 'ui_snapshot', usage: { count: toolsUsage[o] || 0, lastAt: 0 } }))
  const pool = POOL_TOOLS.map(n => mk(n, 'unity-pool tool ' + n))
  const other = OTHER_TOOLS.map(n => mk(n, 'DSH tool ' + n, { protected: true }))
  const groups = [
    { id: 'unity-mcp', label: 'Unity MCP 工具（umcp_*）', tags: (groupTagMap['unity-mcp'] || []).slice(), tools: mcp },
    { id: 'unity-pool', label: 'unity-pool 工具', tags: (groupTagMap['unity-pool'] || []).slice(), tools: pool },
    { id: 'other', label: '其它 DSH 工具', tags: (groupTagMap['other'] || []).slice(), tools: other },
  ]
  const all = groups.reduce((a, g) => a.concat(g.tools), [])
  const vis = all.filter(t => !t.hidden)
  return {
    sessionId: MOCK_SESSION, pluginVersion: '0.9.1', bound: true, serviceId: 'S1',
    tags: tagList.map(t => ({ ...t })), groups, hidden: [...toolsHidden], protectedTools: ['pwsh', 'read', 'run_code'],
    stats: { tools: all.length, hidden: all.length - vis.length, visible: vis.length, declChars: vis.reduce((n, t) => n + t.size.total, 0), declTokensEstimate: 200 },
  }
}
let launchHold = false // true 时 /api/launch 挂起不返回（测「只有被点的工程显示启动中」）
let launchHoldResolve = null
let staleStatus = false // 下一次 /api/status 返回"请求发出时"的旧快照（延迟 30ms），模拟轮询响应晚于用户切换
// viewOf.binding 可变：模拟宿主侧绑定/解绑（面板锁定按钮 / agent 工具 / 其它标签页）
// ProjY 模拟被其它会话占用：普通 bind 409，force 才成功
const viewOf = { binding: { serviceId: 'S1', instance: { name: 'ProjX', id: 'ProjX@aaaa1111' } }, state: () => JSON.parse(JSON.stringify(serverState)) }
// v0.5.8：启动 Unity 入口的工程清单（dock 浮窗上部）
let launchRunning = false
let dialogOpenFlag = true // 模态窗（/api/dialog）
function launchOf() {
  return {
    enabled: true,
    waitReadyMs: 120000,
    projects: [
      { name: 'ProjX', path: 'C:/Proj/ProjX', version: '2022.3.62f3c1', exists: true, valid: true, hasMcpPackage: true, mcpSource: 'packages', running: launchRunning },
      { name: 'ProjY', path: 'C:/Proj/ProjY', version: '2022.3.62f3c1', exists: true, valid: true, hasMcpPackage: false, mcpSource: null, running: false },
    ],
    launches: [],
  }
}
function servicesOf() {
  const bi = viewOf.binding && viewOf.binding.instance && viewOf.binding.instance.id
  return [{
    id: 'S1', name: '服务1', alive: true,
    instances: [
      { id: 'ProjX@aaaa1111', name: 'ProjX', hash: 'aaaa1111', active: bi === 'ProjX@aaaa1111' },
      { id: 'ProjY@oooo2222', name: 'ProjY', hash: 'oooo2222', active: bi === 'ProjY@oooo2222' },
    ],
  }]
}
function mockFetch(url, opts) {
  fetched.push(url)
  // v0.17.6：内嵌窗「当前会话」上报（新会话没有 header 槽，dock 也要报）
  if (typeof url === 'string' && url.includes('/unity-pool/api/ui-active')) {
    lastUiActiveBody = JSON.parse((opts && opts.body) || '{}')
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: lastUiActiveBody }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/dialog')) {
    if (opts && opts.method === 'POST') {
      const body = JSON.parse((opts && opts.body) || '{}')
      dialogOpenFlag = false
      if (body.action === 'close') {
        return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { closed: true, remaining: [] } }) })
      }
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { clicked: true, option: { text: body.option === 1 ? 'Quit' : 'Continue' }, remaining: [] } }) })
    }
    const dialogs = dialogOpenFlag
      ? [{ hwnd: 100, pid: 1234, title: 'Opening project', message: 'The project was last opened in a newer version', options: [{ index: 0, text: 'Continue', enabled: true }, { index: 1, text: 'Quit', enabled: true }] }]
      : []
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { supported: true, dialogs, hint: dialogs.length ? null : '没有模态窗' } }) })
  }
  // v0.8.0：工具管理（可见性勾选 / 拖拽排序 / ↑ 置顶 / 使用次数）
  // v0.9.1：工具面板（panel 视图 + hide/tag 动作）
  if (typeof url === 'string' && url.includes('/api/clipboard')) {
    const body = opts && opts.method === 'POST' ? JSON.parse((opts && opts.body) || '{}') : {}
    if (body.action === 'add') {
      if (!clipboardItems.some(x => x.text === String(body.text || '') && String(body.text || '') !== '')) {
        clipboardItems.push({ id: 'clip-' + clipboardItems.length, kind: body.kind || 'text', text: String(body.text || ''), path: '', source: body.source || 'paste', createdAt: Date.now(), pinned: false, hits: 1, size: String(body.text || '').length })
      }
    } else if (body.action === 'pin' && body.id) {
      const it = clipboardItems.find(x => x.id === body.id); if (it) it.pinned = !it.pinned
    } else if (body.action === 'delete' && body.id) {
      clipboardItems = clipboardItems.filter(x => x.id !== body.id)
    } else if (body.action === 'materialize') {
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { path: 'C:/w/.dsh/unity-clipboard/clip-vm.md', title: 'hello text' } }) })
    } else if (body.action === 'clear') {
      clipboardItems = clipboardItems.filter(x => x.pinned)
    }
    const items = clipboardItems.slice()
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { items, stats: { count: items.length, size: items.reduce((acc, x) => acc + x.size, 0), pinned: items.filter(x => x.pinned).length, images: 0 }, prefs: { autoCapture: true } } }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/captures')) {
    if (opts && opts.method === 'POST') {
      const body = JSON.parse((opts && opts.body) || '{}')
      lastCaptureBody = body
      if (body.action === 'setPrefs' && body.prefs) capturePrefs = { ...capturePrefs, ...body.prefs }
      if (body.action === 'delete' && body.id) { const it = captureItems.find(x => x.id === body.id); if (it) it.deletedAt = Date.now() }
      if (body.action === 'purge') captureItems.forEach(x => { if (x.deletedAt) x.deletedAt = 0 })
      if (body.action === 'restore' && body.id) { const it = captureItems.find(x => x.id === body.id); if (it) it.deletedAt = 0 }
      if (body.action === 'pin' && body.id) { const it = captureItems.find(x => x.id === body.id); if (it) it.pinned = body.pinned !== false }
      if (body.action === 'bundle') return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { ...capturesValue(), bundle: { id: 'cap-bundle', kind: 'bundle', title: '采集包 · 1 项', path: 'C:/w/.dsh/unity-captures/bundle-x.md', workspace: 'C:/w', tags: ['bundle'], builtinTags: ['bundle'], createdAt: Date.now(), updatedAt: Date.now(), hash: 'b', size: 100, expiresAt: 0, pinned: false, deletedAt: 0 } } }) })
      if (body.action === 'setMode') return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { ...capturesValue(), captureMode: body.value === true } }) })
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: capturesValue() }) })
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: capturesValue() }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/tools')) {
    const isSkills = String(url || '').includes('view=skills')
    if (opts && opts.method === 'POST') {
      lastToolsBody = JSON.parse((opts && opts.body) || '{}')
      const a = lastToolsBody.action
      if (a === 'hide' && lastToolsBody.name) toolsHidden.add(lastToolsBody.name)
      else if (a === 'unhide' && lastToolsBody.name) toolsHidden.delete(lastToolsBody.name)
      else if (a === 'resetHidden') toolsHidden.clear()
      else if (a === 'addTag') tagList.push({ id: 't' + tagList.length, label: String(lastToolsBody.label || ''), color: '#22c55e' })
      else if (a === 'setTags') {
        const target = lastToolsBody.target === 'group' ? groupTagMap : toolTagMap
        target[String(lastToolsBody.id || '')] = Array.isArray(lastToolsBody.tags) ? lastToolsBody.tags.slice() : []
      } else if (a === 'removeTag') {
        tagList = tagList.filter(t => t.id !== lastToolsBody.id)
      } else if (a === 'hideSkill' && lastToolsBody.name) skillsHidden.add(lastToolsBody.name)
      else if (a === 'unhideSkill' && lastToolsBody.name) skillsHidden.delete(lastToolsBody.name)
      else if (a === 'resetHiddenSkills') skillsHidden.clear()
      else if (a === 'setSkillTags' && lastToolsBody.id) toolTagMap[lastToolsBody.id] = Array.isArray(lastToolsBody.tags) ? lastToolsBody.tags.slice() : []
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { sessionId: MOCK_SESSION, action: a, panel: panelOf(), skills: panelOfSkills() } }) })
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: isSkills ? panelOfSkills() : panelOf() }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/state-switch')) {
    const body = JSON.parse((opts && opts.body) || '{}')
    if (body.key === 'stateEnabled') {
      serverState.enabled = body.value
      if (body.value === false) serverState.switches.stateEnabled = false
    } else {
      serverState.switches[body.key] = body.value
    }
    const v = { sessionId: MOCK_SESSION, state: JSON.parse(JSON.stringify(serverState)), view: { binding: viewOf.binding, services: servicesOf(), launch: launchOf() } }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: v }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/bind')) {
    const body = JSON.parse((opts && opts.body) || '{}')
    lastBindBody = body
    const inst = String(body.instance || '')
    if (inst === 'ProjY@oooo2222' && body.force === false) {
      // 与真实宿主一致（v0.5.1）：force 默认 true，仅显式 force=false 才按 enforceExclusive 拒绝
      return Promise.resolve({ json: () => Promise.resolve({ ok: false, error: { message: '实例 [ProjY@oooo2222] 正被其他会话并行使用（enforceExclusive 默认开启；并行开发同一实例属正常用法）。如需同时绑定可传 force=true' } }) })
    }
    viewOf.binding = { serviceId: 'S1', instance: { name: inst.startsWith('ProjY') ? 'ProjY' : 'ProjX', id: inst } }
    const v = { sessionId: MOCK_SESSION, view: { binding: viewOf.binding, services: servicesOf(), state: JSON.parse(JSON.stringify(serverState)), launch: launchOf() } }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: v }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/launch')) {
    const body = JSON.parse((opts && opts.body) || '{}')
    lastLaunchBody = body
    const proj = String(body.project || 'ProjX')
    const response = { json: () => Promise.resolve({ ok: true, value: {
      sessionId: MOCK_SESSION, launched: true, pid: 4242, ready: true,
      instance: { name: proj, id: proj + '@aaaa1111' },
      binding: { toolsCount: 12 },
      view: { binding: viewOf.binding, services: servicesOf(), state: JSON.parse(JSON.stringify(serverState)), launch: launchOf() },
    } }) }
    if (launchHold) return new Promise(resolve => { launchHoldResolve = () => resolve(response) })
    return Promise.resolve(response)
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/close')) {
    const body = JSON.parse((opts && opts.body) || '{}')
    lastCloseBody = body
    launchRunning = false
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: {
      closed: true, forced: false, pids: [4242],
      view: { binding: viewOf.binding, services: servicesOf(), state: JSON.parse(JSON.stringify(serverState)), launch: launchOf() },
    } }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/unbind')) {
    viewOf.binding = null
    const v = { sessionId: MOCK_SESSION, view: { binding: null, services: servicesOf(), state: JSON.parse(JSON.stringify(serverState)), launch: launchOf() } }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: v }) })
  }
  // v0.5.9：手动「采集」——唯一采集入口，返回 cache + injectText（下一条消息将注入的原文）
  if (typeof url === 'string' && url.includes('/unity-pool/api/state-refresh')) {
    lastRefreshBody = JSON.parse((opts && opts.body) || '{}')
    serverState.cache = { at: Date.now(), instanceId: 'ProjX@aaaa1111', entries: [{ key: 'stateSelection', label: '当前选中项', ok: true, textLength: 9 }] }
    serverState.injectText = '<unity_pool_state>\nUnity 状态（ProjX@aaaa1111，采集于 10:00:00）：\n- [当前选中项] count=1\n</unity_pool_state>'
    const v = {
      sessionId: MOCK_SESSION,
      cache: serverState.cache,
      error: null,
      injectText: serverState.injectText,
      view: { binding: viewOf.binding, services: servicesOf(), state: JSON.parse(JSON.stringify(serverState)), launch: launchOf() },
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: v }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/state')) {
    // 与真实宿主一致：value = {sessionId, cache, view}（state 在 view.state，无顶层 state）
    const v = { sessionId: MOCK_SESSION, cache: null, view: { binding: viewOf.binding, services: servicesOf(), state: JSON.parse(JSON.stringify(serverState)), launch: launchOf() } }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: v }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/status') && staleStatus) {
    staleStatus = false
    const old = JSON.parse(JSON.stringify(STATE_OFF)) // 请求发出时的旧状态快照
    return new Promise(res => setTimeout(() => res({ json: () => Promise.resolve({ ok: true, value: { sessionId: MOCK_SESSION, binding: viewOf.binding, services: servicesOf(), state: old, launch: launchOf() } }) }), 30))
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/status')) {
    const v = { sessionId: MOCK_SESSION, binding: viewOf.binding, services: servicesOf(), state: JSON.parse(JSON.stringify(serverState)), launch: launchOf() }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: v }) })
  }
  // v0.14：compose 注入——Unity 侧令牌队列
  if (typeof url === 'string' && url.includes('/unity-pool/api/compose/ack')) {
    lastComposeAck = JSON.parse((opts && opts.body) || '{}')
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { removed: (lastComposeAck.ids || []).length } }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/embed/open')) {
    // v0.16：web 点「桥接」→ 先请 Unity 开内嵌窗口
    lastEmbedOpen = JSON.parse((opts && opts.body) || '{}')
    embedOpenCalls += 1
    if (embedShouldFail) {
      return Promise.resolve({ json: () => Promise.resolve({ ok: false, error: { code: 'no-unity', message: '未绑定 Unity 实例' } }) })
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { sessionId: lastEmbedOpen.sessionId, windowId: 'embed-x', transport: embedTransport } }) })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/bridge')) {
    if (opts && opts.method === 'POST') {
      lastBridgeBody = JSON.parse((opts && opts.body) || '{}')
      return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { sessionId: MOCK_SESSION, bridged: lastBridgeBody.action !== 'release' } }) })
    }
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { sessionId: MOCK_SESSION, bridged: composeBridged, bridges: [] } }) })
  }
  // v0.17.7：事件驱动取件。空队列就挂起，pushCompose 唤醒；waitMissing 模拟旧 host（404）
  if (typeof url === 'string' && url.includes('/unity-pool/api/compose/wait')) {
    lastComposeWait = url
    if (waitMissing) return Promise.resolve({ status: 404, json: () => Promise.resolve({ ok: false }) })
    if (composeQueue.length) return Promise.resolve(waitResult())
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        cleanup()
        const e = new Error('aborted')
        e.name = 'AbortError'
        reject(e)
      }
      const cleanup = () => {
        pendingWaits = pendingWaits.filter(x => x !== wake)
        if (opts && opts.signal) opts.signal.removeEventListener('abort', onAbort)
      }
      const wake = () => { cleanup(); resolve(waitResult()) }
      pendingWaits.push(wake)
      if (opts && opts.signal) opts.signal.addEventListener('abort', onAbort)
    })
  }
  if (typeof url === 'string' && url.includes('/unity-pool/api/compose')) {
    lastComposePoll = url
    const items = composeQueue.splice(0, composeQueue.length)
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, value: { bridged: composeBridged, items: items } }) })
  }
  return Promise.resolve({ json: () => Promise.resolve({ ok: false, error: { message: 'no mock for ' + url } }) })
}
const clipboardWrites = []
// compose 测试用的可变装置
let lastComposePoll = ''
let lastComposeWait = ''
let lastComposeAck = null
let lastBridgeBody = null
let composeBridged = true
const composeQueue = []
// v0.17.7：长轮询装置 —— 空队列时挂起，push 时唤醒（模拟宿主的事件驱动）
let pendingWaits = []
let waitMissing = false
function waitResult() {
  const items = composeQueue.splice(0, composeQueue.length)
  return { json: () => Promise.resolve({ ok: true, value: { bridged: composeBridged, items: items } }) }
}
function pushCompose(item) {
  composeQueue.push(item)
  const ws = pendingWaits
  pendingWaits = []
  ws.forEach(w => w())
}
// v0.16：embed/open 装置
let lastEmbedOpen = null
let embedOpenCalls = 0
let embedShouldFail = false
let embedTransport = 'embed'
const fakeDom = { composer: null, execText: [] }
const fakeComposer = {
  tagName: 'TEXTAREA',
  value: '',
  disabled: false,
  readOnly: false,
  offsetParent: {},
  style: {},
  selectionStart: 0,
  selectionEnd: 0,
  dispatchEvent: () => true,
}
const sandbox = {
  window: {
    __ModuleLoader__: { load: (x) => { mod = x } },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    // v0.17.6：ui-active 上报靠 ?dshEmbed= 认「这扇窗」。默认空（普通标签）＝不上报，与线上一致。
    location: { search: '' },
  },
  fetch: mockFetch,
  navigator: { clipboard: { writeText: (t) => { clipboardWrites.push(t); return Promise.resolve() } } },
  setInterval: () => 0,
  clearInterval: () => {},
  // v0.17.7：取件改成事件挂起 + 定时重挂，沙箱要给真实定时器（否则 schedule 直接 ReferenceError）
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  Event: class { constructor(type) { this.type = type } },
  HTMLTextAreaElement: class { },
  HTMLInputElement: class { },
  document: {
    querySelectorAll(sel) {
      if (!fakeDom.composer) return []
      return /textarea/i.test(String(sel)) ? [fakeDom.composer] : []
    },
    createRange: () => ({ selectNodeContents: () => {}, collapse: () => {} }),
    execCommand: (cmd, ui, value) => { fakeDom.execText.push(value); return true },
    // v0.17.3：seekCaret 用 document.hasFocus() 判「用户此刻就在输入框」，假 DOM 必须给
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  },
  console,
}
let mod = null
vm.createContext(sandbox)
vm.runInContext(code, sandbox)
check('bundle 加载并注册到 ModuleLoader', Boolean(mod) && typeof mod.factory === 'function', String(mod))

// ---------- 加载 factory ----------
const React = makeReact()
const registrations = []
const slotsMock = {
  inject: (slot, fn) => { fn() },
  register: (opts, Comp) => { registrations.push({ opts, Comp }); return { opts, Comp } },
}
const bundle = mod.factory((name) => { if (name === 'react') return React; return undefined })
check('factory 返回 apply + inject', Boolean(bundle) && typeof bundle.apply === 'function' && Array.isArray(bundle.inject))
const insertedRefs = []
const insertedQuotes = []
const conversationMock = { input: { shell: (sid) => ({ addFiles: (refs) => { insertedRefs.push({ sid, refs }); return true }, insertQuote: (text) => { insertedQuotes.push({ sid, text }); return true } }) } }
 // v0.12.26：生产路径 = 会话作用域（sessions.scope(sessionId).get('conversation')）；不提供全局 conversation/inject
 const sessionsMock = { scope: () => ({ get: (name) => (name === 'conversation' ? conversationMock : undefined) }) }
 bundle.apply({ slots: slotsMock, sessions: sessionsMock, inject: () => {}, get: () => undefined })
const ut = registrations.find(r => r.opts.name === 'conversation.session.header.utilities')
const dock = registrations.find(r => r.opts.name === 'conversation.input.dock')
check('注册头部面板槽（order 110）', Boolean(ut) && ut.opts.id === 'unity-pool' && ut.opts.order === 110)
check('注册输入条 dock 槽（order 90）', Boolean(dock) && dock.opts.id === 'unity-pool' && dock.opts.order === 90)

// ---------- 渲染两处组件（绑定态：sess-M） ----------
const props = { sessionId: MOCK_SESSION }
const dockTree = await settle(dock.Comp, props)
const dockInputs = inputs(dockTree)
check('P0：dock 已无采集模式 checkbox（四箱与采集模式全部移除）', dockInputs.length === 0, 'inputs=' + dockInputs.length)

// ---------- v0.17.6：新会话（hero 页没有 header 槽）也要上报「我在看哪个会话」 ----------
// 只挂 header 上报时，空白新会话里 host 仍以为窗口停在旧会话：标题不更新、Unity 拖拽投进旧会话。
{
  sandbox.window.location.search = '?dshEmbed=embed-w'
  lastUiActiveBody = null
  await settle(dock.Comp, { sessionId: 'sess-NEW' }, 2)
  check('v0.17.6：dock 切到新会话即上报 ui-active', Boolean(lastUiActiveBody)
    && lastUiActiveBody.ui === 'embed-w' && lastUiActiveBody.sessionId === 'sess-NEW', JSON.stringify(lastUiActiveBody))
  sandbox.window.location.search = ''
}

let utTree = await settle(ut.Comp, props)
// 打开面板（点击 chip）：open=true → effect 设 pos → 面板渲染
const chip = clickables(utTree).find(n => n.type === 'div')
check('面板 chip 可点击', Boolean(chip), 'clickables=' + clickables(utTree).length)
chip.props.onClick()
utTree = await settle(ut.Comp, props)
const panelInputs = inputs(utTree)
check('面板打开后渲染出开关区（9 个 input：master + 8 子项）', panelInputs.length === 9, 'inputs=' + panelInputs.length)
check('面板总开关初始为关（与 dock 同源）', panelInputs[0].props.checked === false, JSON.stringify(panelInputs[0] && panelInputs[0].props))

// ---------- P0：采集模式已删除（dock 不再有开关，也不再 POST setMode） ----------
const before = fetched.length
lastCaptureBody = null
check('P0：dock 不会 POST /api/captures', fetched.filter(u => String(u).includes('/api/captures')).length === 0,
  JSON.stringify(fetched.filter(u => String(u).includes('/api/captures'))))
const dockTree2 = await settle(dock.Comp, props)
check('P0：dock 仍渲染（未因删减变空）', inputs(dockTree2).length === 0 && dockTree2 != null, 'tree=' + Boolean(dockTree2))
const utTree2 = await settle(ut.Comp, props)
const ut2 = inputs(utTree2)
check('★ 面板仍渲染 9 个状态开关（状态携带只剩右上角面板）', ut2.length === 9, 'inputs=' + ut2.length)
check('★ 面板 Game 截图子开关与服务端一致（服务端未开 → 关）', ut2[1].props.checked === false, JSON.stringify(ut2[1] && ut2[1].props))

// 面板切 Game 截图关（面板 input[1]）
ut2[1].props.onChange({ target: { checked: false } })
await new Promise(r => setTimeout(r, 0))
const dockTree3 = await settle(dock.Comp, props)
const utTree3 = await settle(ut.Comp, props)
const ut3 = inputs(utTree3)
check('面板自身 Game 截图变关', ut3[1].props.checked === false, JSON.stringify(ut3[1] && ut3[1].props))
const dockChk = collect(dockTree3, n => n.type === 'input' && n.props.type === 'checkbox', [])
check('P0：dock 无任何 checkbox（状态开关只在右上角面板）', dockChk.length === 0, 'inputs=' + dockChk.length)
ut3[1].props.onChange({ target: { checked: true } })
await new Promise(r => setTimeout(r, 0))
const ut4 = inputs(await settle(ut.Comp, props))
check('★ 面板再开 Game 截图：状态变开', ut4[1].props.checked === true, JSON.stringify(ut4[1] && ut4[1].props))

// 其他会话：store 按 sessionId 隔离，渲染不崩
const otherTree = await settle(ut.Comp, { sessionId: 'sess-other' }, 2)
check('其他会话渲染不崩（store 按 sessionId 隔离）', otherTree !== null, String(otherTree))

// ---------- 绑定态同步：胶囊 chip 的锁定状态（v0.4.1） ----------
// chip 辅助：找 chip（div.onClick），取第二个 span（label 文本）与第一个 span（dot 颜色）
function chipOf(tree) {
  const chipEl = clickables(tree).find(n => n.type === 'div')
  if (!chipEl) return null
  const spans = collect(chipEl, n => n.type === 'span', [])
  const dot = spans[0] && spans[0].props && spans[0].props.style && spans[0].props.style.background
  const label = spans[1] && spans[1].props.children
  return { dot, label }
}
// 初始（mock 已绑定 ProjX）：轮询已把绑定信息写入 store → chip 显示实例名
const c0 = chipOf(await settle(ut.Comp, props))
check('胶囊初始显示绑定实例名（ProjX）', c0 && c0.label === 'ProjX' && c0.dot === '#30a46c', JSON.stringify(c0))

// 模拟外部解绑（agent 工具 / 其它标签页）：改 mock 后触发一次轮询（settle 重跑 effects → load）
viewOf.binding = null
const c1 = chipOf(await settle(ut.Comp, props, 2))
check('★ 外部解绑后胶囊自动变回 Unity（无需手动刷新）', c1 && c1.label === 'Unity' && c1.dot === '#888', JSON.stringify(c1))
const dockUnbound = await settle(dock.Comp, props, 2)
const dockLbl = collect(dockUnbound, n => n.type === 'span' && n.props.children === '未绑定 Unity，绑定后生效', [])
check('★ 解绑后 dock 仍有「绑定 Unity」入口（P0 后 dock 只剩这一个入口）', buttons(dockUnbound).some(b => String(textOf(b)).indexOf('绑定 Unity') >= 0), 'buttons=' + buttons(dockUnbound).map(b => String(textOf(b))).join(','))
// P0：状态开关与采集模式都已撤掉，未绑定的 dock 不应再有任何 checkbox
const dockUnboundInputs = collect(dockUnbound, n => n.type === 'input' && n.props.type === 'checkbox', [])
check('P0：未绑定 dock 也无 checkbox', dockUnboundInputs.length === 0, 'inputs=' + dockUnboundInputs.length)

// 模拟外部绑定：改回后轮询感知 → chip 恢复实例名
viewOf.binding = { serviceId: 'S1', instance: { name: 'ProjX', id: 'ProjX@aaaa1111' } }
const c2 = chipOf(await settle(ut.Comp, props, 2))
check('★ 外部绑定后胶囊自动恢复实例名', c2 && c2.label === 'ProjX' && c2.dot === '#30a46c', JSON.stringify(c2))

// 面板内点「锁定」→ post bind 响应 → 立即更新（不等轮询）
// 面板在之前流程已打开；先解绑 mock，重渲染后实例行显示「锁定」按钮
viewOf.binding = null
let utTreeB = await settle(ut.Comp, props, 2)
const lockBtn = buttons(utTreeB).find(b => b.props.children === '锁定')
check('未绑定后面板显示「锁定」按钮', Boolean(lockBtn), 'buttons=' + buttons(utTreeB).map(b => b.props.children).join(','))
const beforeBind = fetched.length
lockBtn.props.onClick()
await new Promise(r => setTimeout(r, 0))
const c3 = chipOf(await settle(ut.Comp, props, 2))
check('★ 面板点「锁定」后胶囊即时显示实例名（不等轮询）', c3 && c3.label === 'ProjX' && c3.dot === '#30a46c' && fetched.slice(beforeBind).some(u => u.includes('/api/bind')), JSON.stringify(c3))
const utTreeC = await settle(ut.Comp, props)
const lockBtn2 = buttons(utTreeC).find(b => b.props.children === '已锁定')
check('面板内实例行变为「已锁定」', Boolean(lockBtn2), 'buttons=' + buttons(utTreeC).map(b => b.props.children).join(','))

// 面板内点「解绑」（底部 actions 区按钮）→ 胶囊即时变回
const beforeUnbind = fetched.length
const unbindBtn = buttons(utTreeC).find(b => b.props.children === '解绑')
check('面板显示「解绑」按钮', Boolean(unbindBtn), 'buttons=' + buttons(utTreeC).map(b => b.props.children).join(','))
unbindBtn.props.onClick()
await new Promise(r => setTimeout(r, 0))
const c4 = chipOf(await settle(ut.Comp, props, 2))
check('★ 面板点「解绑」后胶囊即时变回 Unity', c4 && c4.label === 'Unity' && c4.dot === '#888' && fetched.slice(beforeUnbind).some(u => u.includes('/api/unbind')), JSON.stringify(c4))

// ---------- 并行锁定（v0.5.3 修复）：直接默认绑定，不再先 force=false 试探 ----------
// 旧实现先发 force=false、再按错误文案 /已被会话/ 自动重试；v0.5.1 改了拒绝文案 → 匹配失效 →
// 用户点「锁定」只看到 enforceExclusive 报错、根本绑不上。现在一次默认绑定（force 交给服务端默认 true）。
const utTreeF = await settle(ut.Comp, props, 2)
const lockBtns = buttons(utTreeF).filter(b => b.props.children === '锁定')
check('未绑定后面板显示两个「锁定」按钮（ProjX/ProjY 行）', lockBtns.length === 2, 'buttons=' + lockBtns.length)
const beforeForce = fetched.length
lockBtns[1].props.onClick() // ProjY（被占用）
await new Promise(r => setTimeout(r, 0))
const bindCalls = fetched.slice(beforeForce).filter(u => u.includes('/api/bind'))
check('★ 并行锁定：只发一次 bind（不再 force=false 试探后重试）', bindCalls.length === 1, JSON.stringify(bindCalls))
check('★ 并行锁定：请求体不带 force=false（默认并行可绑）', lastBindBody && lastBindBody.force === undefined, JSON.stringify(lastBindBody))
const c5 = chipOf(await settle(ut.Comp, props, 2))
check('★ 并行锁定：胶囊即时显示 ProjY（默认即允许并行）', c5 && c5.label === 'ProjY' && c5.dot === '#30a46c', JSON.stringify(c5))
const utTreeG = await settle(ut.Comp, props)
const lockedRows = buttons(utTreeG).filter(b => b.props.children === '已锁定')
check('面板 ProjY 行变为「已锁定」', lockedRows.length >= 1, 'locked=' + lockedRows.length)

// ---------- 旧轮询快照不覆盖新切换（v0.4.1 修复；状态开关现在只在右上角面板） ----------
let utPanel0 = await settle(ut.Comp, props)
inputs(utPanel0)[0].props.onChange({ target: { checked: false } })
await new Promise(r => setTimeout(r, 0))
staleStatus = true
const rr = render(ut.Comp, props)
rr.ctx.effects.forEach(fn => { try { fn() } catch (e) {} })
utPanel0 = await settle(ut.Comp, props)
inputs(utPanel0)[0].props.onChange({ target: { checked: true } })
await new Promise(r => setTimeout(r, 60))
const utAfter = await settle(ut.Comp, props, 1)
check('★ 旧轮询快照晚到不覆盖新切换：面板总开关保持开', inputs(utAfter).length === 9 && inputs(utAfter)[0].props.checked === true, JSON.stringify(inputs(utAfter)[0] && inputs(utAfter)[0].props))


// ---------- v0.5.3：dock 内绑定入口（新会话没有会话头部槽 → 头部胶囊不渲染，绑定入口必须在 dock） ----------
const EV = { stopPropagation() {} }
viewOf.binding = null
let dTree = await settle(dock.Comp, props, 2)
function dockBindBtnOf(tree) {
  return buttons(tree).find(b => {
    const t = String((b.props && b.props.title) || '')
    return /未锁定 Unity 实例|已锁定：/.test(t)
  })
}
let bindBtn = dockBindBtnOf(dTree)
check('★ dock 渲染绑定入口按钮（未绑定时提示可提前绑定）', Boolean(bindBtn) && /新会话也可提前绑定/.test(String(bindBtn.props.title)), bindBtn && String(bindBtn.props.title))
const bindLabelSpans = collect(bindBtn, n => n.type === 'span' && n.props.children === '绑定 Unity', [])
check('dock 绑定入口未绑定时文案为「绑定 Unity」', bindLabelSpans.length === 1, JSON.stringify(collect(bindBtn, n => n.type === 'span', []).map(s => s.props.children)))

const beforeOpen = fetched.length
bindBtn.props.onClick(EV)
dTree = await settle(dock.Comp, props, 2)
check('dock 点开绑定浮窗：拉取服务池 /api/status', fetched.slice(beforeOpen).some(u => u.includes('/api/status')), fetched.slice(beforeOpen).join(','))
const dockLockBtns = buttons(dTree).filter(b => b.props.children === '锁定')
check('★ dock 浮窗列出实例并给「锁定」按钮（ProjX/ProjY）', dockLockBtns.length === 2, 'buttons=' + buttons(dTree).map(b => b.props.children).join(','))

const beforeDockBind = fetched.length
lastBindBody = null
dockLockBtns[0].props.onClick()
await new Promise(r => setTimeout(r, 0))
check('★ dock 浮窗锁定：发一次 bind 且不带 force=false', fetched.slice(beforeDockBind).filter(u => u.includes('/api/bind')).length === 1 && lastBindBody && lastBindBody.force === undefined, JSON.stringify(lastBindBody))
dTree = await settle(dock.Comp, props, 2)
bindBtn = dockBindBtnOf(dTree)
check('★ dock 绑定后入口显示实例名（不等轮询）', Boolean(bindBtn) && collect(bindBtn, n => n.type === 'span' && n.props.children === 'ProjX', []).length === 1, bindBtn && JSON.stringify(collect(bindBtn, n => n.type === 'span', []).map(s => s.props.children)))
const c6 = chipOf(await settle(ut.Comp, props, 2))
check('★ dock 绑定即时同步到头部胶囊（共享 store）', c6 && c6.label === 'ProjX', JSON.stringify(c6))

const beforeDockUnbind = fetched.length
const dockUnbindBtn = buttons(dTree).find(b => b.props.children === '解绑')
check('dock 浮窗已绑定时显示「解绑」', Boolean(dockUnbindBtn), 'buttons=' + buttons(dTree).map(b => b.props.children).join(','))
dockUnbindBtn.props.onClick()
await new Promise(r => setTimeout(r, 0))
check('dock 浮窗解绑：走 /api/unbind', fetched.slice(beforeDockUnbind).some(u => u.includes('/api/unbind')), fetched.slice(beforeDockUnbind).join(','))
dTree = await settle(dock.Comp, props, 2)
bindBtn = dockBindBtnOf(dTree)
check('★ dock 解绑后入口回到「绑定 Unity」', Boolean(bindBtn) && collect(bindBtn, n => n.type === 'span' && n.props.children === '绑定 Unity', []).length === 1, bindBtn && JSON.stringify(collect(bindBtn, n => n.type === 'span', []).map(s => s.props.children)))
const dockScanBtn = buttons(dTree).find(b => b.props.children === '扫描')
check('dock 浮窗提供「扫描」（实例不在列表时可重扫）', Boolean(dockScanBtn), 'buttons=' + buttons(dTree).map(b => b.props.children).join(','))

// ---------- v0.5.8 启动 Unity 入口（用户要求放在右上角胶囊弹窗，不放 dock） ----------
const utFinal = await settle(ut.Comp, props, 2)
const panelLaunchBtns = buttons(utFinal).filter(b => b.props.children === '启动')
check('★ 右上角胶囊弹窗列出工程清单（2 个「启动」按钮）', panelLaunchBtns.length === 2, 'buttons=' + buttons(utFinal).map(b => b.props.children).join(','))
const dockFinal = await settle(dock.Comp, props, 2)
check('★ 输入条 dock 不再有「启动 Unity」入口（已移到胶囊弹窗）', !buttons(dockFinal).some(b => b.props.children === '启动 Unity'), 'buttons=' + buttons(dockFinal).map(b => b.props.children).join(','))
// 启动：先挂起响应，验证「只有被点的工程显示启动中」（旧 bug 是所有工程都显示）
launchHold = true
const beforeLaunch = fetched.length
lastLaunchBody = null
panelLaunchBtns[0].props.onClick()
await new Promise(r => setTimeout(r, 0))
const utLaunching = await settle(ut.Comp, props, 1)
const launchingLabels = buttons(utLaunching).map(b => b.props.children)
check('★ 启动中只标记被点的工程（其余仍是「启动」）', launchingLabels.filter(x => x === '启动中…').length === 1 && launchingLabels.filter(x => x === '启动').length === 1, launchingLabels.join('|'))
check('★ 胶囊弹窗点「启动」：POST /api/launch 带工程名', fetched.slice(beforeLaunch).some(u => u.includes('/api/launch')) && lastLaunchBody && lastLaunchBody.project === 'ProjX', JSON.stringify(lastLaunchBody))
launchHold = false
launchHoldResolve()
await new Promise(r => setTimeout(r, 0))
const utAfterLaunch = await settle(ut.Comp, props, 2)
const noteNodes = collect(utAfterLaunch, n => n.type === 'div' && typeof n.props.children === 'string' && /已启动并绑定/.test(n.props.children), [])
check('★ 启动后就绪提示「已启动并绑定」', noteNodes.length === 1, 'notes=' + collect(utAfterLaunch, n => n.type === 'div', []).map(n => String(n.props.children)).filter(s => s.indexOf('启动') >= 0).join('|'))

// 关闭（配套能力）：模拟 ProjX 运行中 → 行内显示「关闭」→ 点击走 /api/close
launchRunning = true
const refreshBtn = buttons(utAfterLaunch).find(b => b.props.children === '刷新')
refreshBtn.props.onClick()
await new Promise(r => setTimeout(r, 0))
const utRunning = await settle(ut.Comp, props, 2)
const closeBtns = buttons(utRunning).filter(b => b.props.children === '关闭')
// ---------- P0：四箱与采集模式已删除（dock 只剩 Unity 胶囊） ----------
{
  viewOf.binding = { serviceId: 'S1', instance: { name: 'ProjX', id: 'ProjX@aaaa1111' } }
  const d = await settle(dock.Comp, props, 2)
  const labels = buttons(d).map(b => String(b.props.children)).join(',')
  const allText = String(textOf(d))
  check('P0：dock 无「采集箱」', !/采集箱/.test(labels + allText), labels + ' | ' + allText.slice(0, 80))
  check('P0：dock 无「工具」按钮', !/(^|,)工具(,|$)/.test(labels), labels)
  check('P0：dock 无「采集模式」', !/采集模式/.test(allText), allText.slice(0, 120))
  check('P0：dock 保留绑定入口', /绑定 Unity|解绑|锁定/.test(labels), labels)
}

// ---------- v0.15：桥接 + 注入泵（Unity 令牌 → 输入框，走 InputActions 契约） ----------
{
  const reg = registrations.find(r => r.opts && String(r.opts.id || '').indexOf('compose') >= 0)
  check('v0.15：注册了桥接/注入泵', Boolean(reg), JSON.stringify(registrations.map(r => r.opts && r.opts.id)))
  const pump = reg && reg.Comp
  if (pump) {
    const quotes = []
    const drafts = []
    const actions = {
      insertQuote: (t) => { quotes.push(t); return true },
      setDraft: (t) => { drafts.push(t) },
    }
    const p2 = { sessionId: MOCK_SESSION, inputActions: actions }

    // 1) 挂载：探测桥接状态 + 事件驱动取件带 sessionId
    lastComposeWait = ''
    composeBridged = true
    await settle(pump, p2, 2)
    const seenPull1 = lastComposeWait + ' ' + lastComposePoll
    check('v0.17.7：取件带 sessionId + windowId（首拉立即，之后挂起）',
      seenPull1.includes('/unity-pool/api/compose?sessionId=' + MOCK_SESSION) || seenPull1.includes('/unity-pool/api/compose/wait?sessionId=' + MOCK_SESSION), seenPull1)
    check('v0.15：空队列不写输入框', quotes.length === 0 && drafts.length === 0, JSON.stringify({ quotes, drafts }))

    // 2) append：走 insertQuote（原子引用块），并 ack
    pushCompose({ id: 201, text: '[unity:obj] Panel/Button', mode: 'append' })
    lastComposeAck = null
    await settle(pump, p2, 2)
    await new Promise(r => setTimeout(r, 10))
    check('v0.15：append → insertQuote', quotes.length === 1 && quotes[0] === '[unity:obj] Panel/Button', JSON.stringify(quotes))
    check('v0.15：写入后 ack 出队', Boolean(lastComposeAck) && (lastComposeAck.ids || []).indexOf(201) >= 0, JSON.stringify(lastComposeAck))
    check('v0.15：ack 带 sessionId', Boolean(lastComposeAck) && lastComposeAck.sessionId === MOCK_SESSION, JSON.stringify(lastComposeAck))

    // 3) replace：走 setDraft（整体替换，不叠加引用块）
    pushCompose({ id: 202, text: 'ONLY-THIS', mode: 'replace' })
    await settle(pump, p2, 2)
    await new Promise(r => setTimeout(r, 10))
    check('v0.15：replace → setDraft', drafts.length === 1 && drafts[0] === 'ONLY-THIS', JSON.stringify(drafts))

    // 4) 未桥接：不消费队列（避免把令牌喂给错会话）
    composeBridged = false
    pushCompose({ id: 203, text: 'SHOULD-STAY', mode: 'append' })
    lastComposeAck = null
    const qBefore = quotes.length
    await settle(pump, p2, 2)
    await new Promise(r => setTimeout(r, 10))
    check('v0.15：未桥接不写入也不 ack', quotes.length === qBefore && lastComposeAck === null, JSON.stringify({ quotes: quotes.length, ack: lastComposeAck }))
    composeQueue.length = 0
    composeBridged = true

    // 5) 泵不渲染任何 UI（占位槽不能撑高 composer）
    const pumpTree = await settle(pump, p2, 1)
    check('v0.15：泵不渲染 UI（返回 null）', pumpTree === null || pumpTree === undefined, JSON.stringify(pumpTree))
    composeQueue.length = 0

    // 6) 旧 host（没有 /compose/wait）⇒ 退回 1.5s 短轮询，功能不中断
    waitMissing = true
    lastComposePoll = ''
    await settle(pump, p2, 1)
    await new Promise(r => setTimeout(r, 1600))
    check('v0.17.7：wait 404 ⇒ 退回 /compose 短轮询',
      lastComposePoll.indexOf('/unity-pool/api/compose?sessionId=') >= 0, lastComposePoll)
    waitMissing = false
  }

  // 6) v0.17.3：未桥接才有独立「桥接」胶囊；桥接后收进实例胶囊的 ⇄ 标志（不再两粒并排）
  {
    const sid = 'sess-capsule'
    let tree = await settle(dock.Comp, { sessionId: sid }, 2)
    let chipNode = collect(tree, n => n && typeof n.type === 'function' && n.type.name === 'BridgeChip', [])[0]
    check('v0.17.3：未桥接 → dock 仍挂「桥接」胶囊', Boolean(chipNode),
      JSON.stringify(collect(tree, n => typeof n.type === 'function', []).map(n => n.type.name)))
    check('v0.17.3：未桥接 → 实例胶囊不显示 ⇄ 标志',
      !collect(tree, n => n.type === 'span' && textOf(n) === '⇄', [])[0], String(textOf(tree)))
    if (chipNode) {
      const chipTree = await settle(chipNode.type, { sessionId: 'sess-fresh', bound: true }, 2)
      check('v0.15：未桥接会话的胶囊显示「桥接」', String(textOf(chipTree)) === '桥接', String(textOf(chipTree)))
    }

    // 用真实泵把该会话标成 bridged（compose 轮询回 bridged=true → bridgeSet），再看 dock 的呈现
    const reg = registrations.find(r => r.opts && String(r.opts.id || '').indexOf('compose') >= 0)
    if (reg) {
      composeBridged = true
      composeQueue.length = 0
      await settle(reg.Comp, { sessionId: sid, inputActions: { insertQuote: () => true } }, 2)
      tree = await settle(dock.Comp, { sessionId: sid }, 2)
      chipNode = collect(tree, n => n && typeof n.type === 'function' && n.type.name === 'BridgeChip', [])[0]
      check('v0.17.3：已桥接 → 不再渲染独立桥接胶囊', !chipNode, String(textOf(tree)))
      const mark = collect(tree, n => n.type === 'span' && textOf(n) === '⇄', [])[0]
      check('v0.17.3：已桥接 → 实例胶囊出现 ⇄ 标志', Boolean(mark), String(textOf(tree)))
      const capsule = buttons(tree)[0]
      const border = capsule && capsule.props.style && capsule.props.style.borderColor
      check('v0.17.3：已桥接 → 实例胶囊边框换桥接色（区别于存活绿）', border === '#0ea5e9', JSON.stringify(border))
      if (mark) {
        lastBridgeBody = null
        mark.props.onClick({ stopPropagation() { } })
        await new Promise(r => setTimeout(r, 20))
        check('v0.17.3：点 ⇄ = release（窗口不关，只断投递）',
          Boolean(lastBridgeBody) && lastBridgeBody.action === 'release', JSON.stringify(lastBridgeBody))
        tree = await settle(dock.Comp, { sessionId: sid }, 2)
        check('v0.17.3：断开后 ⇄ 标志跟手消失',
          !collect(tree, n => n.type === 'span' && textOf(n) === '⇄', [])[0], String(textOf(tree)))
      }
    }
  }
}

// ---------- v0.16：点「桥接」= 让 Unity 开内嵌窗（失败才回退本标签） ----------
{
  // sess-M 到这一步已被泵标成 bridged（独立胶囊按 v0.17.3 收起）→ 用全新会话取胶囊
  const dockNow = await settle(dock.Comp, { sessionId: 'sess-open-fresh' }, 2)
  const chipNode = collect(dockNow, n => n && typeof n.type === 'function' && n.type.name === 'BridgeChip', [])[0]
  if (chipNode) {
    // 1) 主路径：embed 可用 → 只调 /embed/open，不把本标签当投递目标
    const sid = 'sess-open-1'
    lastEmbedOpen = null; embedOpenCalls = 0; embedShouldFail = false; lastBridgeBody = null
    let tree = await settle(chipNode.type, { sessionId: sid, bound: true }, 2)
    const btn = collect(tree, n => n.type === 'button' && typeof n.props.onClick === 'function', [])[0]
    btn.props.onClick({ stopPropagation() { } })
    await new Promise(r => setTimeout(r, 20))
    tree = await settle(chipNode.type, { sessionId: sid, bound: true }, 1)
    check('v0.16：点桥接先请 Unity 开窗', embedOpenCalls === 1 && lastEmbedOpen && lastEmbedOpen.sessionId === sid,
      JSON.stringify({ calls: embedOpenCalls, body: lastEmbedOpen }))
    check('v0.16：开窗成功不把本标签当桥', lastBridgeBody === null, JSON.stringify(lastBridgeBody))
    check('v0.16：开窗成功提示在 Unity 里继续', /Unity/.test(String((tree && tree.props && tree.props.title) || '')),
      String(tree && tree.props && tree.props.title))

    // 2) 回退：Unity 不可用 → acquire(windowId=tab) 并说明原因
    const sid2 = 'sess-open-2'
    lastBridgeBody = null; embedShouldFail = true; embedOpenCalls = 0
    tree = await settle(chipNode.type, { sessionId: sid2, bound: true }, 2)
    const btn2 = collect(tree, n => n.type === 'button' && typeof n.props.onClick === 'function', [])[0]
    btn2.props.onClick({ stopPropagation() { } })
    await new Promise(r => setTimeout(r, 30))
    tree = await settle(chipNode.type, { sessionId: sid2, bound: true }, 1)
    check('v0.16：Unity 不可用回退 acquire 本标签',
      Boolean(lastBridgeBody) && lastBridgeBody.action === 'acquire' && lastBridgeBody.windowId === 'tab',
      JSON.stringify(lastBridgeBody))
    check('v0.16：回退后胶囊显示「本标签已桥接」', String(textOf(tree)) === '本标签已桥接', String(textOf(tree)))
    embedShouldFail = false

    // 3) 已桥接时再点 = release（窗口不关，桥接断开）
    lastBridgeBody = null
    const btn3 = collect(tree, n => n.type === 'button' && typeof n.props.onClick === 'function', [])[0]
    btn3.props.onClick({ stopPropagation() { } })
    await new Promise(r => setTimeout(r, 20))
    check('v0.16：桥接中再点 = release', Boolean(lastBridgeBody) && lastBridgeBody.action === 'release', JSON.stringify(lastBridgeBody))
  }

  // 4) 泵轮询带 windowId（同一会话在多个窗口打开时，只有持有者消费队列）
  const reg2 = registrations.find(r => r.opts && String(r.opts.id || '').indexOf('compose') >= 0)
  if (reg2) {
    lastComposeWait = ''
    lastComposePoll = ''
    composeBridged = true
    await settle(reg2.Comp, { sessionId: 'sess-wid', inputActions: { insertQuote: () => true } }, 2)
    check('v0.16：取件带 windowId', (lastComposeWait + ' ' + lastComposePoll).includes('windowId='), lastComposeWait + ' ' + lastComposePoll)
  }
}

console.log(failures === 0 ? '\nALL PASS' : '\nFAILED: ' + failures)
process.exit(failures === 0 ? 0 : 1)
