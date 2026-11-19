// dsh-unity-pool v2 集成测试：mock mcp-for-unity server（per MCP-Session-Id active 隔离）。
import http from 'node:http'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { spawn } from 'node:child_process'

const PLUGIN = process.env.UNITY_POOL_LIB
  ? 'file:///' + process.env.UNITY_POOL_LIB.replace(/\\/g, '/')
  : 'file:///' + path.join(os.homedir(), '.dsh', 'profiles', 'web', 'node_modules', 'dsh-unity-pool', 'lib', 'index.js').replace(/\\/g, '/')
const mod = await import(PLUGIN)
const { UnityPool, createPool, apply, Config } = mod

let failures = 0
function check(name, cond, detail) {
  if (cond) { console.log('  ✔ ' + name) }
  else { failures++; console.log('  ✘ ' + name + (detail ? '  → ' + String(detail).slice(0, 400) : '')) }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// ---------- mock mcp-for-unity server ----------
function makeMcpServer(instances, opts = {}) {
  // instances: [{id, name, hash}]; opts.failToolsList: true 时 tools/list 报错
  // opts.toolDefs: 初始工具定义数组（可随后 addTool 动态增删）
  // opts.busyPattern: execute_code 探测模式数组（每调用消费一个；true=忙, false=空闲, 'error'=探测返回 isError；耗尽后默认空闲）
  // opts.failTool: 指定工具名在 tools/call 时返回 isError
  const sessions = new Map() // sessionId -> { active: string|null }
  const calls = []           // {sessionId, active, tool, args}（execute_code 探测不在此列）
  const probes = []          // execute_code 探测调用记录
  const busyPattern = Array.isArray(opts.busyPattern) ? [...opts.busyPattern] : []
  const tools = opts.toolDefs ? JSON.parse(JSON.stringify(opts.toolDefs)) : [
    { name: 'execute_code', description: '执行任意 C#（忙状态探测）', inputSchema: { type: 'object', properties: { action: { type: 'string' }, code: { type: 'string' } } } },
    { name: 'manage_scene', description: '场景操作（get_hierarchy 等）', inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] } },
    { name: 'manage_gameobject', description: 'GameObject 操作', inputSchema: { type: 'object', properties: { action: { type: 'string' }, name: { type: 'string' }, filter: { type: 'object', properties: { name: { type: 'string' } } } } } },
    { name: 'read_console', description: '读控制台', inputSchema: { type: 'object', properties: { count: { type: 'number' } } } },
  ]
  let listCalls = 0
  let nextSession = 1
  let offlineFlag = false      // setOffline(true)：模拟服务离线（所有请求 503）
  // v0.5.5 回归：模拟「只回响应头、响应体永不结束」的服务（SSE 保活 / 非 MCP 服务）。
  // opts.hangBody=true → 所有 POST 都挂起；= N → 前 N 个 POST 挂起（用于验证串行链自愈）。
  let hangLeft = opts.hangBody === true ? Infinity : (Number(opts.hangBody) > 0 ? Number(opts.hangBody) : 0)
  let failInstancesFlag = false // setFailInstances(true)：模拟实例发现失败（resources/read 报错）
  let failToolsListFlag = opts.failToolsList === true // setFailToolsList(v)：运行时切换 tools/list 失败
  // 选中项返回（真实场景：场景内 GameObject 的 InstanceID 为负数——插件解析必须支持负号）
  let selectionResult = 'count=1\n- Cube | type=GameObject | id=-101 | path=Root/Cube' // setSelectionResult(v)：切换选中项
  // v0.5.2 错误日志携带：opts.consoleCounts=true 时探测响应带 Console 计数（e/w/n），read_console(types:['error']) 回放错误日志
  const consoleCounts = opts.consoleCounts === true
  let errorLog = Array.isArray(opts.errorLog) ? [...opts.errorLog] : []
  let errorOnRead = null // setErrorOnRead(msg)：模拟「读明细期间 Console 又冒出新错误」的竞态（只生效一次）
  // v0.5.4 工具排序：opts.customTools = 本工程自定义工具名（官方 mcpforunity://custom-tools 资源）；
  // 不传 = 老服务端没有该资源（resources/read 报错）→ 插件退化为服务端原序
  const customToolNames = Array.isArray(opts.customTools) ? opts.customTools : null
  let snapshotFile = null // setSnapshotFile(v)：ui_snapshot 返回 absolutePath → 走快照地图模式
  const server = http.createServer(async (req, res) => {
    if (offlineFlag) {
      // 模拟服务离线 = 连接拒绝（fetch 对 HTTP 状态码不抛错，只有网络错误才抛）；
      // 必须放在读 body 之前——probe 探活是 GET 请求，JSON.parse('') 会先走 400 分支
      req.socket.destroy()
      return
    }
    let body = ''
    for await (const c of req) body += c
    let msg
    try { msg = JSON.parse(body) } catch {
      // GET 探活（无 body）：返回空 JSON，fetch 视为服务在线
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    // v0.5.5 回归：只发响应头、响应体永不结束（永不 res.end()）。
    // 历史故障：插件在 fetch 拿到响应头后就 clearTimeout → res.text() 永久挂起 →
    // 该 client 的串行链被一个永不 settle 的任务占住 → unity_pool_scan 永远「运行中」。
    if (hangLeft > 0) {
      hangLeft--
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': keep-alive\n\n')
      return
    }
    const sid = req.headers['mcp-session-id'] || null
    const method = msg.method
    if (method === 'initialize') {
      const mySid = 'sess-' + (nextSession++)
      sessions.set(mySid, { active: null })
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': mySid })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock-mcp-for-unity', version: '1.0' } } }))
      return
    }
    if (method === 'notifications/initialized') { res.writeHead(202); res.end(); return }
    if (!sid || !sessions.has(sid)) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'unknown session' } }))
      return
    }
    const st = sessions.get(sid)
    let result
    if (method === 'tools/list' && failToolsListFlag) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'tools/list boom' } }))
      return
    }
    if (method === 'tools/list') {
      listCalls++
      result = { tools: JSON.parse(JSON.stringify(tools)) }
    } else if (method === 'resources/read' && msg.params && msg.params.uri === 'mcpforunity://instances') {
      if (failInstancesFlag) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'instances boom' } }))
        return
      }
      result = {
        contents: [{ type: 'text', text: JSON.stringify({ success: true, transport: 'http', instance_count: instances.length, instances }) }],
      }
    } else if (method === 'resources/read' && msg.params && msg.params.uri === 'mcpforunity://custom-tools') {
      // v0.5.4：工程自定义工具注册表（按当前激活实例）；老服务端没有该资源 → 报错
      if (!customToolNames) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown resource: mcpforunity://custom-tools' } }))
        return
      }
      // 与真实服务端一致：该资源列出「本实例注册的全部工具」，官方内置也包含在内；插件需剔除官方名
      const official = ['execute_code', 'manage_scene', 'read_console', 'manage_gameobject']
      const all = official.concat(customToolNames)
      result = {
        contents: [{ type: 'text', text: JSON.stringify({
          success: true, message: 'Custom tools retrieved successfully.', error: null,
          data: { project_id: 'proj', tool_count: all.length, tools: all.map(n => ({ name: n, description: n })) },
        }) }],
      }
    } else if (method === 'resources/read' && msg.params && /^mcpforunity:\/\/scene\/gameobject\/-?\d+\/components$/.test(msg.params.uri)) {
      // 选中物体序列化字段（v0.4.0 状态携带）；场景 GameObject 的 InstanceID 为负数
      result = {
        contents: [{ type: 'text', text: JSON.stringify({
          success: true, message: null, error: null,
          data: {
            gameObjectID: 101, gameObjectName: 'Cube',
            components: [
              { typeName: 'UnityEngine.Transform', instanceID: 102, properties: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, localScale: { x: 1, y: 1, z: 1 }, m_ConstrainProportionsScale: false, m_Children: [], m_Father: null } },
              { typeName: 'UnityEngine.BoxCollider', instanceID: 103, properties: { center: { x: 0, y: 0, z: 0 }, size: { x: 1, y: 1, z: 1 }, isTrigger: false, m_Material: null } },
            ],
          },
        }) }],
      }
    } else if (method === 'tools/call') {
      const name = msg.params.name
      const args = msg.params.arguments || {}
      if (name === 'set_active_instance') {
        const target = String(args.instance || '')
        const found = instances.find(i => i.id === target || i.hash.startsWith(target))
        if (!found) {
          result = { isError: true, content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'instance not found: ' + target + '; available: ' + instances.map(i => i.id).join(',') }) }] }
        } else {
          st.active = found.id
          result = { content: [{ type: 'text', text: JSON.stringify({ success: true, message: 'Active instance set to ' + found.id, data: { instance: found.id, session_id: sid } }) }] }
        }
      } else if (name === 'execute_code') {
        probes.push({ sessionId: sid, active: st.active })
        const code = String(args.code || '')
        // v0.4.0 状态携带：Selection 读取代码 → 回显选中项（id 为负数=场景 GameObject）
        if (code.includes('UnityEditor.Selection.objects')) {
          result = { content: [{ type: 'text', text: JSON.stringify({ success: true, message: 'Code executed successfully.', data: { result: selectionResult, compiler: 'roslyn' } }) }] }
        } else if (code.includes('ConsoleWindow')) {
          result = { content: [{ type: 'text', text: JSON.stringify({ success: true, message: 'Code executed successfully.', data: { result: 'selectedRow=3\nACTIVE_TEXT:\n[传输>>] mock console selected entry (at Assets/Test.cs:10)\nUnityEngine.Debug:Log (object,UnityEngine.Object)\nUnityEngine.Events.UnityEvent:Invoke ()\nTMPro.TMP_Dropdown:SetValue (int,bool) (at ./Library/PackageCache/com.unity.textmeshpro@3.0.7/Scripts/Runtime/TMP_Dropdown.cs:431)\nTMPro.TMP_Dropdown:SetValue (int,bool) (at ./Library/PackageCache/com.unity.textmeshpro@3.0.7/Scripts/Runtime/TMP_Dropdown.cs:431)\nGameObject:OnValueChanged (int) (at Assets/Script/Test.cs:88)', compiler: 'roslyn' } }) }] }
        } else {
          // 忙状态探测：按 busyPattern 消费（true=忙, false=空闲, 'error'=探测报错），耗尽后默认空闲
          const b = busyPattern.length > 0 ? busyPattern.shift() : false
          if (b === 'error') {
            result = { isError: true, content: [{ type: 'text', text: 'execute_code boom' }] }
          } else {
            const base = b ? 'c=1;u=1;p=2' : 'c=0;u=0;p=0'
            // consoleCounts=false 保持老响应（不带计数）→ 插件按 -1 降级，只跟踪编译跃迁
            const tail = consoleCounts ? ';e=' + errorLog.length + ';w=0;n=0' : ''
            result = { content: [{ type: 'text', text: base + tail }] }
          }
        }
      } else if (st.active && !instances.some(i => i.id === st.active)) {
        // 目标实例已掉线（从实例列表消失）：官方服务端此时无法路由 → JSON-RPC 错误
        // （插件 proxyMcp 捕获后返回「调用失败（实例离线/重连超时）」失败原因，不抛出）
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'instance offline: ' + st.active } }))
        return
      } else {
        calls.push({ sessionId: sid, active: st.active, tool: name, args })
        if (!st.active) {
          result = { isError: true, content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'no active instance; available: ' + instances.map(i => i.id).join(',') }) }] }
        } else if (opts.failTool && name === opts.failTool) {
          result = { isError: true, content: [{ type: 'text', text: 'tool boom: ' + name }] }
        } else if (name === 'ui_snapshot') {
          // v0.4.0 状态携带：ui-snapshot 快照（自定义工具，LBTools 风格返回）
          const summary = { nodeCount: 6, refCount: 2, backrefCount: 2, rootCount: 1, cached: false, libraryPath: 'Library/LBTools/UISnapshots/mock.json', markdownPath: 'Library/LBTools/UISnapshots/mock.md' }
          if (snapshotFile) summary.absolutePath = snapshotFile // 地图模式：指向可解析的 Library JSON
          result = {
            content: [{ type: 'text', text: JSON.stringify({ success: true, message: 'UI snapshot - 6 nodes, 2 refs', error: null, data: { summary, roots: [{ instanceID: 101 }], text: '# UI Snapshot: 6 nodes, 2 refs, 2 backrefs\r\nRoots: [101]\r\nTree:\r\n- [101] Cube (Transform,BoxCollider) R:2 B:2 (inactive) rect:[0,0,10,10]\r\n  - [102] Template (Image,ScrollRect) R:2 B:1 (inactive) rect:[0,0,0,0]\r\n    - [104] Viewport (Image,Mask) R:1 B:1 (inactive) rect:[0,0,0,0]\r\n      - [105] Content R:0 B:1 (inactive) rect:[0,0,0,0]\r\n  - [106] Template (Image,ScrollRect) R:2 B:1 (inactive) rect:[0,0,0,0]\r\n    - [107] Viewport (Image,Mask) R:1 B:1 (inactive) rect:[0,0,0,0]\r\n      - [108] Content R:0 B:1 (inactive) rect:[0,0,0,0]\r\n  - [110] label_0_0 R:0 B:0 (inactive) rect:[0,0,0,0]\r\n    - [111] Icon (Image) R:0 B:0 (inactive) rect:[0,0,0,0]\r\n    - [112] Text (Text) R:1 B:0 (inactive) rect:[0,0,0,0]\r\n  - [113] label_0_1 R:0 B:0 (inactive) rect:[0,0,0,0]\r\n    - [114] Icon (Image) R:0 B:0 (inactive) rect:[0,0,0,0]\r\n    - [115] Text (Text) R:1 B:0 (inactive) rect:[0,0,0,0]\r\nRefs (outgoing):\r\n[101] Cube.Comp.fieldA -> [103] TargetA (Material)\r\n[101] Cube.Comp.fieldB -> [109] TargetB\r\n[101] Cube.Comp.fieldC -> [111] TargetC\r\n[101] Cube.Comp.fieldC -> [111] TargetC\r\nBackrefs (incoming, 快照内):\r\n[102] <- [101] Cube.Comp.fieldA\r\n[102] <- [104] Viewport.Image.m_Sprite' } }) }],
          }
        } else if (name === 'read_console' && args.action === 'get' && Array.isArray(args.types) && args.types.includes('error')) {
          // v0.5.2 错误日志携带：只回错误条目（最新 count 条，官方语义）
          if (errorOnRead) { errorLog.push(errorOnRead); errorOnRead = null } // 竞态：读之前又新增一条
          const n = Math.max(0, Number(args.count) || 0)
          const picked = n > 0 ? errorLog.slice(-n) : []
          // 官方语义：format=detailed 回结构化条目（含 file/line/stackTrace），plain 回纯文案数组
          const data = args.format === 'detailed'
            ? picked.map(m => ({ type: 'Error', message: m, file: 'Assets/Mock.cs', line: 42, stackTrace: 'MockClass:Method ()\nUnityEngine.Debug:LogError (object)' }))
            : picked
          result = {
            content: [{ type: 'text', text: JSON.stringify({ success: true, message: 'Retrieved ' + picked.length + ' log entries.', data }) }],
          }
        } else if (name === 'read_console' && args.action === 'get') {
          // v0.4.0 状态携带：Console 全文
          result = {
            content: [{ type: 'text', text: JSON.stringify({ success: true, message: 'Retrieved 3 log entries.', data: ['mock console line 1', 'mock console line 2', 'mock console line 3'] }) }],
          }
        } else if (name === 'manage_camera' && args.action === 'screenshot') {
          // 模拟官方 manage_camera include_image=true 的 ImageContent 块
          result = {
            content: [
              { type: 'text', text: JSON.stringify({ success: true, data: { width: 640, height: 480, imageWidth: 320, imageHeight: 180 } }) },
              { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', mimeType: 'image/png' },
            ],
          }
        } else if (!tools.some(t => t.name === name)) {
          // 模拟官方服务端：工具不在 tools/list 里 → Unknown tool
          result = { isError: true, content: [{ type: 'text', text: "Unknown tool: '" + name + "'" }] }
        } else {
          result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, active: st.active, tool: name, args }) }] }
        }
      }
    } else {
      result = { content: [{ type: 'text', text: '{}' }] }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  })
  return {
    server, sessions, calls, probes, tools, listCalls: () => listCalls, probeCount: () => probes.length,
    addTool(name) { if (!tools.some(t => t.name === name)) tools.push({ name, description: 'dynamic tool', inputSchema: { type: 'object', properties: {} } }) },
    setOffline(v) { offlineFlag = v },
    setFailInstances(v) { failInstancesFlag = v },
    setFailToolsList(v) { failToolsListFlag = v },
    setSelectionResult(v) { selectionResult = v },
    addErrors(...msgs) { for (const m of msgs) errorLog.push(String(m)) },
    clearErrors() { errorLog = [] },
    setErrorOnRead(msg) { errorOnRead = msg === undefined ? null : String(msg) },
    errorCount: () => errorLog.length,
    pushBusy(...pattern) { for (const b of pattern) busyPattern.push(b) },
    setSnapshotFile(v) { snapshotFile = v },
    instancesRef: instances,
    listen: () => new Promise(r => server.listen(0, '127.0.0.1', r)), port: () => server.address().port, close: () => server.close(),
  }
}

const s1 = makeMcpServer([
  { id: 'ProjA@aaaa1111', name: 'ProjA', hash: 'aaaa1111' },
  { id: 'ProjB@bbbb2222', name: 'ProjB', hash: 'bbbb2222' },
])
const s2 = makeMcpServer([
  { id: 'ProjC@cccc3333', name: 'ProjC', hash: 'cccc3333' },
])
await s1.listen()
await s2.listen()

// ---------- 池 ----------
const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unity-pool-v2-'))
const dataFile = path.join(dir, 'state.json')
const ctx = { logger: { info() {}, warn() {}, error() {} } }
const pool = createPool(ctx, {
  services: [
    { id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' },
    { id: 'S2', name: '服务2', url: 'http://127.0.0.1:' + s2.port() + '/mcp' },
  ],
  dataFile,
  probeIntervalMs: 5000,
  probeTimeoutMs: 3000,
  scanPorts: [],
})
await pool.probe()

check('S1 在线', pool.serviceById('S1').alive === true)
check('S1 发现 2 实例', pool.serviceById('S1').instances.length === 2)
check('S2 在线', pool.serviceById('S2').alive === true)
check('S2 发现 1 实例', pool.serviceById('S2').instances.length === 1)

// ---------- 会话锁定目标实例 ----------
const bX = await pool.bind('sess-X') // 自动分配 → ProjA@aaaa1111 (S1 第一个，无占用)
check('sess-X 自动分配 → ProjA', bX.instanceId === 'ProjA@aaaa1111', JSON.stringify(bX))
check('sess-X 首次绑定返回工具列表', Array.isArray(bX.tools) && bX.toolsCount === 4 && bX.tools.some(t => t.name === 'manage_scene' && typeof t.inputSchema === 'object'), JSON.stringify(bX.tools).slice(0, 200))
const bY = await pool.bind('sess-Y') // 自动分配 → ProjB@bbbb2222 (ProjA 被占)
check('sess-Y 自动分配 → ProjB', bY.instanceId === 'ProjB@bbbb2222', JSON.stringify(bY))
check('sess-Y 首次绑定返回工具列表', Array.isArray(bY.tools) && bY.toolsCount === 4, JSON.stringify(bY.tools).slice(0, 200))
const bZ = await pool.bind('sess-Z') // 自动分配 → ProjC@cccc3333 (S2)
check('sess-Z 自动分配 → ProjC', bZ.instanceId === 'ProjC@cccc3333', JSON.stringify(bZ))
check('sess-Z 首次绑定返回工具列表（S2 服务）', Array.isArray(bZ.tools) && bZ.toolsCount === 4, JSON.stringify(bZ.tools).slice(0, 200))

let conflict = null
// force 默认 true（并行是正常用法）；显式 force=false 且 enforceExclusive=true 时才拒绝并行
try { await pool.bind('sess-W', { instance: 'ProjA@aaaa1111', force: false }) } catch (e) { conflict = e.message }
check('排他：force=false 时并行绑定被拒（enforceExclusive）', /并行使用|force=true/.test(conflict || ''), conflict)

const vX = pool.view('sess-X')
const s1v = vX.services.find(s => s.id === 'S1')
check('view：ProjA 在本会话 active', s1v.instances.find(i => i.id === 'ProjA@aaaa1111').active === true)
check('view：ProjB 非本会话 active', s1v.instances.find(i => i.id === 'ProjB@bbbb2222').active === false)

// ---------- unity_mcp 代理：会话隔离 ----------
// sess-X 调 manage_scene → 自动 setActive(ProjA)
const r1 = await pool.proxyMcp('sess-X', 'manage_scene', { action: 'get_hierarchy' })
check('sess-X unity_mcp 成功且 active=ProjA', r1.success === true && r1.activeInstance === 'ProjA@aaaa1111', JSON.stringify(r1).slice(0, 300))

// sess-Y 调 manage_scene → 自动 setActive(ProjB)
const r2 = await pool.proxyMcp('sess-Y', 'manage_scene', { action: 'get_hierarchy' })
check('sess-Y unity_mcp 成功且 active=ProjB', r2.success === true && r2.activeInstance === 'ProjB@bbbb2222', JSON.stringify(r2).slice(0, 300))

// 同一服务上两个会话各自独立 session（per MCP-Session-Id 隔离）
// 注意：S1 的 sessions 里还含 discovery client 的会话（active=null），过滤掉
const activeOnS1 = [...s1.sessions.values()].filter(s => s.active).map(s => s.active)
check('S1 上两个独立 MCP 会话，active 互不干扰（A 与 B 并存）',
  activeOnS1.includes('ProjA@aaaa1111') && activeOnS1.includes('ProjB@bbbb2222') && activeOnS1.length === 2,
  JSON.stringify(activeOnS1))

// mock 记录的调用：sess-X 的会话 active=ProjA，sess-Y 的会话 active=ProjB
const callX = s1.calls.find(c => c.active === 'ProjA@aaaa1111')
const callY = s1.calls.find(c => c.active === 'ProjB@bbbb2222')
check('mock 收到两个路由到不同实例的调用', Boolean(callX) && Boolean(callY))
check('mock 调用透传工具名与参数', callX.tool === 'manage_scene' && callX.args.action === 'get_hierarchy')

// 再次调用复用同一 session（不重复 setActive 也无需新 session）
const callsBefore = s1.calls.length
await pool.proxyMcp('sess-X', 'manage_gameobject', { action: 'create', name: 'Cube' })
check('sess-X 第二次调用走同一 MCP 会话', s1.calls.length === callsBefore + 1)
check('sess-X 第二次调用 active 仍为 ProjA', s1.calls[s1.calls.length - 1].active === 'ProjA@aaaa1111')

// 未绑定会话调用 unity_mcp → 报错
let noBind = null
try { await pool.proxyMcp('sess-NO', 'manage_scene', {}) } catch (e) { noBind = e.message }
check('未锁定实例调用 unity_mcp 被拒', /unity_pool_bind/.test(noBind || ''), noBind)

// ---------- 轻量一致性：缓存外工具自动重拉 tools/list ----------
const listCallsBefore = s1.listCalls()
s1.addTool('gfind') // Unity 运行时新注册的自定义工具（首次绑定时不存在）
const rg = await pool.proxyMcp('sess-X', 'gfind', { pattern: 'Cube' })
check('缓存外工具自动重拉 tools/list 后调用成功', rg.success === true && rg.tool === 'gfind', JSON.stringify(rg).slice(0, 200))
check('缓存外工具触发重拉（listCalls +1）', s1.listCalls() === listCallsBefore + 1, 'listCalls=' + s1.listCalls())

const listCallsBefore2 = s1.listCalls()
await pool.proxyMcp('sess-X', 'manage_scene', { action: 'get_hierarchy' })
check('缓存内工具不触发重拉', s1.listCalls() === listCallsBefore2, 'listCalls=' + s1.listCalls())

// ---------- 图片内容块占位（manage_camera include_image=true） ----------
const shot = await pool.proxyMcp('sess-X', 'manage_camera', { action: 'screenshot' })
check('image 内容块以占位标记出现（不静默丢弃）', /\[image: image\/png/.test(shot.text), shot.text.slice(0, 200))

// ---------- 全量 53 工具逐一经代理（对照官方 tools/list，验证无缺失） ----------
const OFFICIAL_TOOLS = ['batch_execute','debug_request_context','execute_code','execute_custom_tool','execute_menu_item','find_gameobjects','find_in_file','generate_audio','generate_image','generate_model','import_model','import_model_file','manage_animation','manage_asset','manage_build','manage_camera','manage_components','manage_editor','manage_gameobject','manage_graphics','manage_material','manage_packages','manage_physics','manage_prefabs','manage_probuilder','manage_profiler','manage_scene','refresh_unity','apply_text_edits','create_script','delete_script','validate_script','manage_script','manage_script_capabilities','get_sha','manage_scriptable_object','manage_shader','manage_texture','manage_tools','manage_ui','manage_vfx','read_console','run_tests','get_test_job','script_apply_edits','set_active_instance','unity_docs','unity_reflect','gcall','gmouse','gfind','gset','project_search']
check('官方工具名清单 53 个', OFFICIAL_TOOLS.length === 53, String(OFFICIAL_TOOLS.length))
const s5 = makeMcpServer([{ id: 'ProjF@ffff6666', name: 'ProjF', hash: 'ffff6666' }], {
  toolDefs: OFFICIAL_TOOLS.map(n => ({ name: n, description: 'official tool ' + n, inputSchema: { type: 'object', properties: { action: { type: 'string' } } } })),
})
await s5.listen()
const pool5 = createPool(ctx, {
  services: [{ id: 'S5', name: '服务5', url: 'http://127.0.0.1:' + s5.port() + '/mcp' }],
  dataFile: dataFile + '.s5',
  probeIntervalMs: 5000,
})
await pool5.probe()
await pool5.bind('sess-F')
let missing = []
for (const name of OFFICIAL_TOOLS) {
  try {
    const r = await pool5.proxyMcp('sess-F', name, { action: 'ping' })
    if (!r.success) missing.push(name + ':' + JSON.stringify(r.text).slice(0, 60))
  } catch (e) { missing.push(name + ':throw:' + String(e.message || e).slice(0, 60)) }
}
check('53 个官方工具逐一经 unity_mcp 代理全部成功（无缺失）', missing.length === 0, missing.join('; ').slice(0, 400))
pool5.stop()

// ---------- scan ----------
const s3 = makeMcpServer([{ id: 'ProjD@dddd4444', name: 'ProjD', hash: 'dddd4444' }])
await s3.listen()
pool.cfg.scanPorts = [s3.port()]
const found = await pool.scan()
check('scan 发现新服务并纳入池', found.length === 1 && pool.services.some(s => s.instances.some(i => i.id === 'ProjD@dddd4444')), JSON.stringify(found))

// ---------- 持久化 ----------
const pool2 = createPool(ctx, {
  services: [
    { id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' },
    { id: 'S2', name: '服务2', url: 'http://127.0.0.1:' + s2.port() + '/mcp' },
  ],
  dataFile,
  probeIntervalMs: 5000,
})
check('持久化：重启后 sess-X→ProjA、sess-Y→ProjB、sess-Z→ProjC',
  pool2.bindingOf('sess-X')?.instanceId === 'ProjA@aaaa1111' &&
  pool2.bindingOf('sess-Y')?.instanceId === 'ProjB@bbbb2222' &&
  pool2.bindingOf('sess-Z')?.instanceId === 'ProjC@cccc3333')

// 再次绑定（同服务换实例）：每次绑定都返回最新工具列表（同服务也重拉，保持动态工具集合新鲜）
const s1ListCallsRepeat = s1.listCalls()
const bX2 = await pool.bind('sess-X', { instance: 'ProjB@bbbb2222', force: true })
check('sess-X 重复绑定（换实例）仍返回工具列表', bX2.instanceId === 'ProjB@bbbb2222' && Array.isArray(bX2.tools) && bX2.toolsCount >= 4 && bX2.tools.some(t => t.name === 'manage_scene'), JSON.stringify(bX2).slice(0, 200))
check('sess-X 重复绑定触发重拉（listCalls +1）', s1.listCalls() === s1ListCallsRepeat + 1, 'listCalls=' + s1.listCalls())
// 解绑后重新绑定 → 又一次完整拉取工具列表
await pool.unbind('sess-X')
const bX3 = await pool.bind('sess-X', { instance: 'ProjA@aaaa1111', force: true })
check('解绑后重新绑定再次返回工具列表', Array.isArray(bX3.tools) && bX3.toolsCount >= 3 && bX3.tools.some(t => t.name === 'manage_scene') && bX3.instanceId === 'ProjA@aaaa1111', JSON.stringify(bX3.tools).slice(0, 200))
// 跨服务切换（S1 → S2）：工具集可能不同 → 重新拉取工具列表
const s2ListCallsBefore = s2.listCalls()
const bX4 = await pool.bind('sess-X', { instance: 'ProjC@cccc3333', force: true })
check('跨服务重绑定返回工具列表', Array.isArray(bX4.tools) && bX4.toolsCount >= 3 && bX4.serviceId === 'S2' && bX4.tools.some(t => t.name === 'manage_scene'), JSON.stringify(bX4).slice(0, 200))
check('跨服务重绑定触发 S2 重拉（listCalls +1）', s2.listCalls() === s2ListCallsBefore + 1, 's2 listCalls=' + s2.listCalls())

// view：已绑定会话带工具名速查（tools: {count, names}）；未绑定为 null
const vTools = pool.view('sess-X').tools
check('view：已绑定会话带工具名速查', vTools && vTools.serviceId === 'S2' && vTools.count >= 4 && vTools.names.includes('manage_scene'), JSON.stringify(vTools))
check('view：未绑定会话 tools 为 null', pool.view('sess-NO').tools === null, JSON.stringify(pool.view('sess-NO').tools))

// ---------- Unknown tool 错误附可用工具名列表 + 相似工具提示 ----------
const s1u = makeMcpServer([{ id: 'ProjU@uuuu9999', name: 'ProjU', hash: 'uuuu9999' }])
await s1u.listen()
const poolU = createPool(ctx, {
  services: [{ id: 'SU', name: '服务U', url: 'http://127.0.0.1:' + s1u.port() + '/mcp' }],
  dataFile: dataFile + '.u',
  probeIntervalMs: 5000,
})
await poolU.probe()
await poolU.bind('sess-U')
const unk = await poolU.proxyMcp('sess-U', 'read_editor_state', {})
check('未知工具：错误附可用工具名列表', unk.success === false && /Unknown tool: 'read_editor_state'/.test(unk.text) && /可用工具（4 个）：execute_code, manage_scene, manage_gameobject, read_console/.test(unk.text), unk.text.slice(0, 300))
check('未知工具：附编辑器状态工具指引（unity_pool_state）', /unity_pool_state/.test(unk.text), unk.text.slice(0, 300))
const unk2 = await poolU.proxyMcp('sess-U', 'manage_scen', {})
check('未知工具：相似工具提示命中（manage_scen → manage_scene）', unk2.success === false && /相似工具：manage_scene/.test(unk2.text), unk2.text.slice(0, 300))
poolU.stop()

// ---------- v0.5.8 启动 Unity 编辑器 ----------
// 用一个临时「工程 + 编辑器安装目录」验证：路径/版本解析、重复打开保护、启动参数、
// 等待实例出现、自动绑定、未就绪路径、版本不匹配、allowAnyProject、MCP 包标记。
const launchRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'unity-pool-launch-'))
const launchProj = path.join(launchRoot, 'ProjLaunch')
await fsp.mkdir(path.join(launchProj, 'Assets'), { recursive: true })
await fsp.mkdir(path.join(launchProj, 'ProjectSettings'), { recursive: true })
await fsp.mkdir(path.join(launchProj, 'Packages'), { recursive: true })
await fsp.writeFile(path.join(launchProj, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 2022.3.62f3c1\n')
await fsp.writeFile(path.join(launchProj, 'Packages', 'manifest.json'), JSON.stringify({ dependencies: { 'com.coplaydev.unity-mcp': 'https://example.invalid/unity-mcp.git' } }))
const editorRoot = path.join(launchRoot, 'Editors')
const fakeUnityDir = path.join(editorRoot, '2022.3.62f3c1', 'Editor')
await fsp.mkdir(fakeUnityDir, { recursive: true })
await fsp.writeFile(path.join(fakeUnityDir, 'Unity.exe'), 'stub')
const launchLogDir = path.join(launchRoot, 'logs')

const sL = makeMcpServer([]) // 启动前没有实例
await sL.listen()
const launchCtx = { logger: { info() {}, warn() {}, error() {} } }
const poolL = createPool(launchCtx, {
  services: [{ id: 'SL', name: '启动服务', url: 'http://127.0.0.1:' + sL.port() + '/mcp' }],
  dataFile: dataFile + '.launch',
  probeIntervalMs: 600000, probeTimeoutMs: 300, scanPorts: [],
  projects: [{ name: 'ProjLaunch', path: launchProj }],
  editorRoots: [editorRoot],
  launchLogDir,
  launchWaitReadyMs: 4000,
  launchPollIntervalMs: 100,
})
let spawnedL = null
poolL._spawnEditor = (exe, args) => { spawnedL = { exe, args }; return { pid: 424242 } }
poolL.isPidAlive = (pid) => Number(pid) === 424242
// 编辑器「启动」后 250ms 让 mock 服务出现该工程实例（实例名 = 工程名）
setTimeout(() => { sL.instancesRef.push({ id: 'ProjLaunch@deadbeef', name: 'ProjLaunch', hash: 'deadbeef' }) }, 250)
const rLaunch = await poolL.launch('sess-LAUNCH', { project: 'ProjLaunch' })
check('launch：解析已装编辑器版本并启动', rLaunch.launched === true && rLaunch.pid === 424242 && rLaunch.editor.version === '2022.3.62f3c1' && rLaunch.editor.mismatch === false, JSON.stringify({ e: rLaunch.editor, pid: rLaunch.pid }).slice(0, 300))
check('launch：命令行带 -projectPath / -logFile', spawnedL && spawnedL.args[0] === '-projectPath' && spawnedL.args[1] === launchProj && spawnedL.args.includes('-logFile'), JSON.stringify(spawnedL && spawnedL.args).slice(0, 300))
check('launch：实例出现后自动绑定本会话', rLaunch.ready === true && rLaunch.instance && rLaunch.instance.id === 'ProjLaunch@deadbeef' && rLaunch.binding && rLaunch.binding.instanceId === 'ProjLaunch@deadbeef', JSON.stringify(rLaunch.instance))
check('launch：view.launch 带工程清单与 MCP 包标记', poolL.view('sess-LAUNCH').launch.projects[0].name === 'ProjLaunch' && poolL.view('sess-LAUNCH').launch.projects[0].hasMcpPackage === true && poolL.view('sess-LAUNCH').launch.projects[0].mcpSource === 'packages', JSON.stringify(poolL.view('sess-LAUNCH').launch.projects).slice(0, 300))
// 老岛：MCP 装在 Assets（Assets/Plugins/CoplayDev/MCPForUnity），manifest 里没有 → 也要识别
const launchProjAssets = path.join(launchRoot, 'ProjAssets')
await fsp.mkdir(path.join(launchProjAssets, 'Assets', 'Plugins', 'CoplayDev', 'MCPForUnity', 'Editor'), { recursive: true })
await fsp.mkdir(path.join(launchProjAssets, 'ProjectSettings'), { recursive: true })
await fsp.writeFile(path.join(launchProjAssets, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 2022.3.62f3c1\n')
const projAssets = poolL.resolveProject({ projectPath: launchProjAssets })
check('launch：MCP 装在 Assets 时识别为 assets 来源', projAssets.hasMcpPackage === true && projAssets.mcpSource === 'assets', JSON.stringify({ has: projAssets.hasMcpPackage, src: projAssets.mcpSource }))
// 只有 Assets/UnityMCP/Log（旧日志目录）不算装了 MCP 包
const launchProjLogs = path.join(launchRoot, 'ProjLogs')
await fsp.mkdir(path.join(launchProjLogs, 'Assets', 'UnityMCP', 'Log'), { recursive: true })
await fsp.mkdir(path.join(launchProjLogs, 'ProjectSettings'), { recursive: true })
await fsp.writeFile(path.join(launchProjLogs, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 2022.3.62f3c1\n')
const projLogs = poolL.resolveProject({ projectPath: launchProjLogs })
check('launch：Assets/UnityMCP/Log 不误判为 MCP 包', projLogs.hasMcpPackage === false && projLogs.mcpSource === null, JSON.stringify({ has: projLogs.hasMcpPackage, src: projLogs.mcpSource }))
const rAgain = await poolL.launch('sess-LAUNCH', { project: 'ProjLaunch' })
check('launch：工程已在运行时不再重复启动', rAgain.alreadyRunning === true && rAgain.launched === false && rAgain.ready === true, JSON.stringify(rAgain).slice(0, 300))

// 未就绪路径：实例一直不出现 → 超时返回 ready:false + 后续指引
const sL2 = makeMcpServer([])
await sL2.listen()
const poolL2 = createPool(launchCtx, {
  services: [{ id: 'SL2', name: '启动服务2', url: 'http://127.0.0.1:' + sL2.port() + '/mcp' }],
  dataFile: dataFile + '.launch2',
  probeIntervalMs: 600000, probeTimeoutMs: 300, scanPorts: [],
  editorRoots: [editorRoot], launchLogDir, launchWaitReadyMs: 700, launchPollIntervalMs: 100,
})
poolL2._spawnEditor = () => ({ pid: 434343 })
poolL2.isPidAlive = () => true
const rNotReady = await poolL2.launch('sess-L2', { projectPath: launchProj, waitMs: 700 })
check('launch：未就绪时 ready:false 且有后续指引', rNotReady.launched === true && rNotReady.ready === false && /稍后调 unity_pool_status/.test(String(rNotReady.hint)), JSON.stringify(rNotReady).slice(0, 400))
check('launch：未就绪的启动记录可在 view.launch 看到', poolL2.view('sess-L2').launch.launches.some(l => l.pid === 434343 && l.ready === false))

// 服务离线 + services[].startCommand → launch 先拉起服务；服务仍未监听时返回 server.alive:false + 日志/提示
const poolSrv = createPool(launchCtx, {
  services: [{ id: 'SS', name: '服务启动', url: 'http://127.0.0.1:9/mcp', startCommand: ['fake-server', '--port', '9'] }],
  dataFile: dataFile + '.srv',
  probeIntervalMs: 600000, probeTimeoutMs: 200, scanPorts: [],
  editorRoots: [editorRoot], launchLogDir, launchWaitReadyMs: 400, launchPollIntervalMs: 100, serverStartWaitMs: 400,
})
let spawnedSrv = null
poolSrv._spawnServer = (cmd, log) => { spawnedSrv = { cmd, log }; return { pid: 5150 } }
poolSrv._spawnEditor = () => ({ pid: 6160 })
poolSrv.isPidAlive = () => true
const rSrv = await poolSrv.launch('sess-SRV', { projectPath: launchProj, waitMs: 400 })
check('launch：服务离线时按 startCommand 拉起服务', rSrv.server && rSrv.server.started === true && spawnedSrv && spawnedSrv.cmd[0] === 'fake-server', JSON.stringify(rSrv.server))
check('launch：服务未监听时返回 alive:false 与日志/提示', rSrv.server && rSrv.server.alive === false && /server-SS-/.test(String(rSrv.server.logFile)) && /未监听/.test(String(rSrv.server.hint)), JSON.stringify(rSrv.server).slice(0, 300))
// 服务已在线时不再重复拉起
const poolSrv2 = createPool(launchCtx, {
  services: [{ id: 'SL3', name: '启动服务3', url: 'http://127.0.0.1:' + sL.port() + '/mcp', startCommand: ['should-not-run'] }],
  dataFile: dataFile + '.srv2', probeIntervalMs: 600000, probeTimeoutMs: 300, scanPorts: [],
  editorRoots: [editorRoot], launchLogDir,
})
let srv2Spawned = false
poolSrv2._spawnServer = () => { srv2Spawned = true; return { pid: 1 } }
poolSrv2._spawnEditor = () => ({ pid: 7171 })
poolSrv2.isPidAlive = () => true
const rSrv2 = await poolSrv2.launch('sess-SRV2', { projectPath: launchProj, waitReady: false })
check('launch：服务已在线时不重复拉起服务', rSrv2.server && rSrv2.server.started === false && srv2Spawned === false, JSON.stringify(rSrv2.server))
// 子进程 env：no_proxy 去掉 httpx 无法解析的 [::1]
const oldNoProxy = process.env.no_proxy
process.env.no_proxy = 'localhost,127.0.0.1,::1,[::1]'
const cleanedEnv = poolL._childEnv()
process.env.no_proxy = oldNoProxy
check('launch：子进程 no_proxy 去掉 [::1]（避免 httpx InvalidURL）', cleanedEnv.no_proxy === 'localhost,127.0.0.1,::1' && !/\[/.test(cleanedEnv.no_proxy), cleanedEnv.no_proxy)
poolSrv.stop(); poolSrv2.stop()

// 版本不匹配：工程写 f2c1、本机只有 f3c1 → 默认用已装版本并标 mismatch
const projMismatch = path.join(launchRoot, 'ProjMismatch')
await fsp.mkdir(path.join(projMismatch, 'Assets'), { recursive: true })
await fsp.mkdir(path.join(projMismatch, 'ProjectSettings'), { recursive: true })
await fsp.writeFile(path.join(projMismatch, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 2022.3.62f2c1\n')
const planMismatch = poolL.planLaunch({ projectPath: projMismatch })
check('launch：版本不匹配默认用已装版本并标 mismatch', planMismatch.editor.version === '2022.3.62f3c1' && planMismatch.editor.mismatch === true, JSON.stringify(planMismatch.editor))
const poolStrict = createPool(launchCtx, { services: [], dataFile: dataFile + '.strict', editorRoots: [editorRoot], allowVersionMismatch: false, launchLogDir })
let strictErr = null
try { poolStrict.planLaunch({ projectPath: projMismatch }) } catch (err) { strictErr = String(err && err.message) }
check('launch：allowVersionMismatch=false 时版本不匹配报错', /未安装/.test(String(strictErr)), String(strictErr))

// allowAnyProject=false：只允许清单内工程
const poolNoAny = createPool(launchCtx, { services: [], dataFile: dataFile + '.noany', projects: [{ name: 'P', path: launchProj }], editorRoots: [editorRoot], allowAnyProject: false, launchLogDir })
let anyErr = null
try { poolNoAny.planLaunch({ projectPath: projMismatch }) } catch (err) { anyErr = String(err && err.message) }
check('launch：allowAnyProject=false 拒绝清单外工程', /只允许启动配置清单内/.test(String(anyErr)), String(anyErr))

// 非 Unity 工程 / 路径不存在
let badErr = null
try { poolL.planLaunch({ projectPath: path.join(launchRoot, 'not-unity') }) } catch (err) { badErr = String(err && err.message) }
check('launch：非 Unity 工程被拒绝', /不是有效的 Unity 工程/.test(String(badErr)), String(badErr))

// 陈旧 Temp/UnityLockfile（能正常 r+ 打开 = 没有 Unity 独占持有）→ 不判运行中，并清理
await fsp.mkdir(path.join(projMismatch, 'Temp'), { recursive: true })
const staleLock = path.join(projMismatch, 'Temp', 'UnityLockfile')
await fsp.writeFile(staleLock, '')
const oldTime = new Date(Date.now() - 60000)
await fsp.utimes(staleLock, oldTime, oldTime)
check('launch：陈旧 UnityLockfile 不判运行中（旧实现只看文件存在）', poolL.projectRunning(projMismatch) === null)
const staleStillThere = await fsp.access(staleLock).then(() => true).catch(() => false)
check('launch：陈旧 UnityLockfile 自动清理', staleStillThere === false)

// 被独占持有的锁文件（Windows FileShare.None）→ 判运行中；用 PowerShell 持有 5s 模拟 Unity
if (process.platform === 'win32') {
  await fsp.writeFile(staleLock, '')
  const ps = "$fs=[System.IO.File]::Open('" + staleLock.replace(/'/g, "''") + "','Open','ReadWrite','None'); Start-Sleep -Seconds 5; $fs.Close()"
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' })
  await sleep(1000)
  const held = poolL.projectRunning(projMismatch)
  check('launch：被独占持有的 UnityLockfile 判运行中', Boolean(held) && held.source === 'lockfile', JSON.stringify(held))
  try { holder.kill() } catch { /* ignore */ }
  await sleep(300)
  try { await fsp.rm(staleLock, { force: true }) } catch { /* ignore */ }
}

// ---------- v0.5.8 关闭编辑器（unity_pool_close 配套能力）----------
const poolC = createPool(launchCtx, {
  services: [], dataFile: dataFile + '.close',
  projects: [{ name: 'ProjLaunch', path: launchProj }],
  editorRoots: [editorRoot], launchLogDir, closeWaitMs: 1200,
})
let cAlive = new Set([5555])
const cKilled = []
poolC.isPidAlive = (pid) => cAlive.has(Number(pid))
poolC.findEditorPids = async () => [5555]
poolC._killPid = async (pid, force) => { cKilled.push({ pid: Number(pid), force }); cAlive.delete(Number(pid)); return true }
const rClose = await poolC.closeProject('sess-CLOSE', { project: 'ProjLaunch' })
check('close：优雅关闭成功（未强杀）', rClose.closed === true && rClose.pids.includes(5555) && rClose.forced === false && cKilled.every(k => k.force === false), JSON.stringify(rClose))
// 未运行 + 陈旧锁 → alreadyClosed 并清理
await fsp.writeFile(staleLock, '')
await fsp.utimes(staleLock, oldTime, oldTime)
poolC.findEditorPids = async () => []
const rClosedIdle = await poolC.closeProject('sess-CLOSE', { projectPath: projMismatch })
check('close：未运行时 alreadyClosed 且清理陈旧锁', rClosedIdle.alreadyClosed === true && rClosedIdle.staleLockfileRemoved === true, JSON.stringify(rClosedIdle))
// 优雅超时 → stillRunning 且不强杀；force=true 才强杀
cAlive = new Set([6666])
const cKilled2 = []
poolC.isPidAlive = (pid) => cAlive.has(Number(pid))
poolC.findEditorPids = async () => [6666]
poolC._killPid = async (pid, force) => { cKilled2.push({ pid: Number(pid), force }); if (force) cAlive.delete(Number(pid)); return true }
poolC.findModalDialogs = async () => ({ supported: true, pids: [6666], dialogs: [{ hwnd: 100, title: 'Save changes?', message: 'Save scene before closing?', options: [{ index: 0, text: 'Save', enabled: true }, { index: 1, text: "Don't Save", enabled: true }] }] })
const rStuck = await poolC.closeProject('sess-CLOSE', { projectPath: launchProj, waitMs: 300 })
check('close：优雅超时返回 stillRunning 且不强杀', rStuck.stillRunning === true && rStuck.closed === false && cKilled2.length === 1 && cKilled2[0].force === false, JSON.stringify(rStuck))
check('close：优雅超时附带模态窗选项', Array.isArray(rStuck.dialogs) && rStuck.dialogs.length === 1 && /Don't Save/.test(JSON.stringify(rStuck.dialogs[0].options)), JSON.stringify(rStuck.dialogs))
const rForced = await poolC.closeProject('sess-CLOSE', { projectPath: launchProj, force: true, waitMs: 800 })
check('close：force=true 强杀成功', rForced.closed === true && rForced.forced === true && cKilled2.some(k => k.force === true), JSON.stringify(rForced))

// 关闭后收掉「在线但无实例」的服务（残留 uvx/终端）；stopServer:false 保留
const sIdle = makeMcpServer([])
await sIdle.listen()
const poolIdle = createPool(launchCtx, {
  services: [{ id: 'IDLE', name: '空闲服务', url: 'http://127.0.0.1:' + sIdle.port() + '/mcp', startCommand: ['x'] }],
  dataFile: dataFile + '.idle', probeIntervalMs: 600000, probeTimeoutMs: 300, scanPorts: [],
  projects: [{ name: 'IdleProj', path: launchProj }], editorRoots: [editorRoot], launchLogDir,
})
const idleKilled = []
poolIdle.findEditorPids = async () => []
poolIdle.findPortOwnerPids = async () => [7777]
poolIdle._killPid = async (pid, force, tree) => { idleKilled.push({ pid: Number(pid), force, tree }); return true }
poolIdle.serverProcesses.set('IDLE', { pid: 7777, logFile: 'x', startedAt: Date.now(), command: ['x'] })
const rIdle = await poolIdle.closeProject('sess-IDLE', { projectPath: launchProj })
check('close：关闭后停掉无实例的空闲服务（含子进程树）', rIdle.alreadyClosed === true && Array.isArray(rIdle.serverStopped) && rIdle.serverStopped.some(x => x.serviceId === 'IDLE') && idleKilled.some(k => k.pid === 7777 && k.tree === true), JSON.stringify(rIdle.serverStopped))
const rIdleKeep = await poolIdle.closeProject('sess-IDLE', { projectPath: launchProj, stopServer: false })
check('close：stopServer=false 保留服务', rIdleKeep.alreadyClosed === true && Array.isArray(rIdleKeep.serverStopped) && rIdleKeep.serverStopped.length === 0, JSON.stringify(rIdleKeep.serverStopped))
poolIdle.stop()
sIdle.close()
// 服务已离线但 Unity 侧「MCP Server」终端（cmd /k）还在 → 也要清掉
const poolTerm = createPool(launchCtx, {
  services: [{ id: 'TOFF', name: '离线服务', url: 'http://127.0.0.1:9/mcp' }],
  dataFile: dataFile + '.term', probeIntervalMs: 600000, probeTimeoutMs: 200, scanPorts: [],
  projects: [{ name: 'TermProj', path: launchProj }], editorRoots: [editorRoot], launchLogDir,
})
const termKilled = []
poolTerm.findEditorPids = async () => []
poolTerm.findServerTerminalPids = async () => [8888]
poolTerm._killPid = async (pid, force, tree) => { termKilled.push({ pid: Number(pid), force, tree }); return true }
const rTerm = await poolTerm.closeProject('sess-TERM', { projectPath: launchProj })
check('close：服务已离线也清理 Unity 侧残留终端（cmd /k）', Array.isArray(rTerm.serverStopped) && rTerm.serverStopped.some(x => x.reason === 'server-terminal' && x.pids.includes(8888)) && termKilled.some(k => k.pid === 8888 && k.tree === true), JSON.stringify(rTerm.serverStopped))
poolTerm.stop()

// ---------- v0.5.8 模态窗（枚举 / 选择 / 启动阻塞提前返回） ----------
const poolDlg = createPool(launchCtx, { services: [], dataFile: dataFile + '.dlg' })
let dialogOpen = true
const dialogSample = JSON.stringify([{
  Hwnd: 100, Pid: 1234, Title: 'Opening project', ClassName: '#32770',
  Children: [
    { Hwnd: 101, Text: 'The project was last opened in a newer version', ClassName: 'Static', Id: 0, Enabled: true },
    { Hwnd: 102, Text: 'Continue', ClassName: 'Button', Id: 1, Enabled: true },
    { Hwnd: 103, Text: 'Quit', ClassName: 'Button', Id: 2, Enabled: true },
  ],
}])
poolDlg.findUnityPids = async () => [1234]
poolDlg._execText = async (file, args) => {
  const cmd = String((args || []).join(' '))
  if (cmd.includes('DlgClose')) { dialogOpen = false; return '' }
  if (cmd.includes('DlgClick')) { dialogOpen = false; return '' }
  if (cmd.includes('DlgApi')) return dialogOpen ? dialogSample : '[]'
  return ''
}
// PowerShell 输出 UTF-8：中文模态窗标题/按钮不乱码（实测默认 GBK 会变 ???）
const poolEnc = createPool(launchCtx, { services: [], dataFile: dataFile + '.enc' })
const encText = await poolEnc._execText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '"中文测试-ABC"'], 15000)
check('dialog：PowerShell 输出按 UTF-8 解码（中文不乱码）', /中文测试-ABC/.test(encText), JSON.stringify(encText))
poolEnc.stop()

const foundD = await poolDlg.findModalDialogs()
check('dialog：枚举标题/正文/按钮选项', foundD.supported === true && foundD.dialogs.length === 1 && foundD.dialogs[0].title === 'Opening project' && /newer version/.test(foundD.dialogs[0].message) && foundD.dialogs[0].options.map(o => o.text).join('|') === 'Continue|Quit', JSON.stringify(foundD.dialogs))
const clickedD = await poolDlg.clickModalDialogOption({ hwnd: 100, option: 'Continue' })
check('dialog：按文案选择选项并返回 remaining 为空', clickedD.clicked === true && clickedD.option.text === 'Continue' && Array.isArray(clickedD.remaining) && clickedD.remaining.length === 0, JSON.stringify(clickedD))
// 关闭窗口（WM_CLOSE）
dialogOpen = true
const closedD = await poolDlg.closeModalDialog({ hwnd: 100 })
check('dialog：close 用 WM_CLOSE 关闭窗口并返回 remaining', closedD.closed === true && Array.isArray(closedD.remaining) && closedD.remaining.length === 0, JSON.stringify(closedD))
poolDlg.stop()

// 后台扫描缓存 + autoDismissDialogs 自动选择
const poolWatch = createPool(launchCtx, { services: [], dataFile: dataFile + '.watch' })
poolWatch.unityExpected = () => true
poolWatch.findModalDialogs = async () => ({ supported: true, pids: [1], dialogs: [{ hwnd: 1, title: 'Opening project', message: 'x', options: [{ index: 0, text: 'Continue', enabled: true }] }] })
const watchCache = await poolWatch.refreshDialogs()
check('dialog：后台扫描写入 view.dialogs 缓存', Array.isArray(watchCache.dialogs) && watchCache.dialogs.length === 1 && poolWatch.view('x').dialogs.dialogs.length === 1, JSON.stringify(watchCache.dialogs))
poolWatch.stop()

const poolAuto = createPool(launchCtx, { services: [], dataFile: dataFile + '.auto', autoDismissDialogs: [{ match: 'Opening project', option: 'Continue' }] })
poolAuto.unityExpected = () => true
let autoOpen = true
poolAuto.findModalDialogs = async () => ({ supported: true, pids: [1], dialogs: autoOpen ? [{ hwnd: 9, title: 'Opening project', message: '', options: [{ index: 0, text: 'Continue', enabled: true }] }] : [] })
poolAuto.clickModalDialogOption = async () => { autoOpen = false; return { clicked: true, option: { text: 'Continue' }, remaining: [] } }
const autoCache = await poolAuto.refreshDialogs()
check('dialog：autoDismissDialogs 自动选择匹配项', Array.isArray(autoCache.dialogs) && autoCache.dialogs.length === 0 && autoCache.dismissed && autoCache.dismissed.clicked.length === 1, JSON.stringify(autoCache))
poolAuto.stop()

// MCP 掉线失败：自动附带模态窗，提示（可能自动处理）
const poolOff = createPool(launchCtx, {
  services: [{ id: 'OFF', name: '离线', url: 'http://127.0.0.1:9/mcp' }],
  dataFile: dataFile + '.off', probeTimeoutMs: 200, probeIntervalMs: 600000,
  busyWaitEnabled: false, errorWatchEnabled: false,
})
poolOff.bindings['sess-OFF'] = { serviceId: 'OFF', instanceId: 'X@1', boundAt: Date.now() }
poolOff.sessionClient = () => ({
  activeInstance: 'X@1',
  tools: [{ name: 'manage_scene' }],
  ensureInit: async () => {},
  callTool: async () => { throw new Error('MCP 请求失败: fetch failed（实例掉线）') },
})
poolOff.refreshDialogs = async () => ({ supported: true, pids: [1], dialogs: [{ hwnd: 1, title: 'Opening project', message: 'x', options: [{ index: 0, text: 'Continue', enabled: true }] }] })
const rOff = await poolOff.proxyMcp('sess-OFF', 'manage_scene', {})
check('proxyMcp：掉线失败附带模态窗与处理提示', rOff.isError === true && Array.isArray(rOff.dialogs) && rOff.dialogs.length === 1 && /模态窗/.test(rOff.text) && /unity_pool_dialog/.test(rOff.text), String(rOff.text).slice(0, 300))
poolOff.stop()

// 启动等待期间检测到模态窗 → 提前返回选项（不等满 waitMs）
const sDlg = makeMcpServer([])
await sDlg.listen()
const poolDlgLaunch = createPool(launchCtx, {
  services: [{ id: 'SDLG', name: '对话框服务', url: 'http://127.0.0.1:' + sDlg.port() + '/mcp' }],
  dataFile: dataFile + '.dlg2', probeIntervalMs: 600000, probeTimeoutMs: 300, scanPorts: [],
  editorRoots: [editorRoot], launchLogDir, launchWaitReadyMs: 5000, launchPollIntervalMs: 100,
  launchDialogCheckAfterMs: 100, launchDialogCheckEnabled: true,
})
poolDlgLaunch._spawnEditor = () => ({ pid: 9090 })
poolDlgLaunch.isPidAlive = () => true
poolDlgLaunch.findModalDialogs = async () => ({ supported: true, pids: [9090], dialogs: [{ hwnd: 1, title: 'Version mismatch', message: 'Continue?', options: [{ index: 0, text: 'Continue', enabled: true }] }] })
const rDlgLaunch = await poolDlgLaunch.launch('sess-DLG', { projectPath: launchProj })
check('launch：检测到模态窗提前返回（dialogBlocked + 选项）', rDlgLaunch.dialogBlocked === true && Array.isArray(rDlgLaunch.dialogs) && rDlgLaunch.dialogs.length === 1 && rDlgLaunch.waitedMs < 3000, JSON.stringify({ blocked: rDlgLaunch.dialogBlocked, waitedMs: rDlgLaunch.waitedMs, d: rDlgLaunch.dialogs }))
poolDlgLaunch.stop(); sDlg.close()
poolC.stop()
poolL.stop(); poolL2.stop(); poolStrict.stop(); poolNoAny.stop()
sL.close(); sL2.close()

// ---------- apply() 装配 ----------
const routes = []
const registered = []
const disposed = [] // v0.5.0：记录 tools.register 返回的 disposer 被调用（模拟 DSH 注销）
const sections = []
const promptContexts = []
const fakeCtx = {
  logger: { info() {}, warn() {}, error() {} },
  effect(fn) { fn(); return () => {} },
  inject(services, fn) { fn({ effect: fakeCtx.effect, webServer: fakeCtx.webServer }) },
  tools: { register(def) { registered.push(def); return () => { disposed.push(def.name) } } },
  systemPrompt: { section(s) { sections.push(s) }, context(c) { promptContexts.push(c) } },
  webServer: { register(route) { routes.push(route); return () => {} } },
}
apply(fakeCtx, { services: [{ id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' }], dataFile: dataFile + '.apply', probeIntervalMs: 5000 })
check('apply：注册 10 个工具', registered.length === 10 && ['unity_pool_status','unity_pool_scan','unity_pool_bind','unity_pool_launch','unity_pool_close','unity_pool_dialog','unity_mcp','unity_pool_unbind','unity_pool_state','unity_pool_tool'].every(n => registered.some(t => t.name === n)), registered.map(t => t.name).join(','))
check('apply：unity_pool_launch 描述含工程清单/排期提示', /projectPath/.test(registered.find(t => t.name === 'unity_pool_launch').description) && /台账/.test(registered.find(t => t.name === 'unity_pool_launch').description))
check('apply：系统提示段含 unity_mcp', sections.some(s => s.name === 'unity-pool' && /unity_mcp/.test(s.text)))
check('apply：HTTP 路由注册', routes.length === 1 && routes[0].path === '/unity-pool/api')

// 工具执行：先 scan（apply 池探活+实例发现），再 bind + unity_mcp 链路
await registered.find(t => t.name === 'unity_pool_scan').execute({}, { agent: { id: 'sess-T' } })
const bindTool = registered.find(t => t.name === 'unity_pool_bind')
const bindRes = await bindTool.execute({ instance: 'ProjB@bbbb2222' }, { agent: { id: 'sess-T' } })
check('工具 unity_pool_bind 锁定 ProjB', bindRes.instanceId === 'ProjB@bbbb2222')
check('工具 unity_pool_bind 绑定附带工具列表', Array.isArray(bindRes.tools) && bindRes.toolsCount >= 3 && bindRes.tools.some(t => t.name === 'manage_scene'), JSON.stringify(bindRes.tools).slice(0, 200))

const mcpTool = registered.find(t => t.name === 'unity_mcp')
const mcpRes = await mcpTool.execute({ tool: 'manage_camera', params: { action: 'screenshot' } }, { agent: { id: 'sess-T' } })
check('工具 unity_mcp 代理成功 active=ProjB', mcpRes.success === true && mcpRes.activeInstance === 'ProjB@bbbb2222', JSON.stringify(mcpRes).slice(0, 300))

// HTTP API
const handler = routes[0].handler
function fakeRes() { const out = { status: 0, body: '' }; return { writeHead(s) { out.status = s; return this }, end(b) { out.body = String(b) }, _out: out } }
function fakeReq(method, url, body) {
  const handlers = {}
  const req = { method, url, headers: { host: '127.0.0.1:3080' }, on(ev, fn) { handlers[ev] = fn }, destroy() {} }
  req._emit = (ev, arg) => { if (handlers[ev]) handlers[ev](arg) }
  req._body = body
  return req
}
{
  const res = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/status?sessionId=sess-T'), res)
  const pb = JSON.parse(res._out.body)
  check('HTTP GET /status：带实例列表', pb.ok === true && Array.isArray(pb.value.services[0].instances) && pb.value.binding.instanceId === 'ProjB@bbbb2222')
}
{
  const res = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/config'), res)
  const pb = JSON.parse(res._out.body)
  check('HTTP GET /config：ok', pb.ok === true && typeof pb.value.connectHint === 'string')
}
{
  const res = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/launch?sessionId=sess-T'), res)
  const pb = JSON.parse(res._out.body)
  check('HTTP GET /launch：返回启动能力摘要', pb.ok === true && pb.value && typeof pb.value.enabled === 'boolean' && Array.isArray(pb.value.projects), res._out.body.slice(0, 300))
}
{
  const res = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/config'), res)
  const pb = JSON.parse(res._out.body)
  check('HTTP GET /config：带 launch 配置', pb.ok === true && pb.value.launch && typeof pb.value.launch.projectCount === 'number' && typeof pb.value.launch.serverStartWaitMs === 'number')
}
{
  // 回环守卫
  const res = fakeRes()
  await handler({ method: 'GET', url: '/unity-pool/api/status', headers: { host: 'evil.example.com' }, on() {} }, res)
  check('HTTP 非回环被拒(403)', res._out.status === 403)
}

// v0.7.0：工具管理 HTTP（GET 读视图 / POST 改顺序）
{
  const res = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/tools?sessionId=sess-T'), res)
  const pb = JSON.parse(res._out.body)
  check('HTTP GET /api/tools：返回工具管理视图', pb.ok === true && pb.value && pb.value.bound === true && Array.isArray(pb.value.tools) && pb.value.tools.length >= 3 && pb.value.budgets && pb.value.budgets.source === 'config', res._out.body.slice(0, 220))
  const out = { status: 0, body: '' }
  let resolveEnd
  const done = new Promise(r => { resolveEnd = r })
  const res2 = { writeHead(s) { out.status = s; return this }, end(b) { out.body = String(b); resolveEnd(out); return this } }
  const req2 = fakeReq('POST', '/unity-pool/api/tools')
  handler(req2, res2)
  req2._emit('data', Buffer.from(JSON.stringify({ sessionId: 'sess-T', action: 'promote', name: 'read_console' })))
  req2._emit('end')
  await done
  const pb2 = JSON.parse(out.body)
  check('HTTP POST /api/tools：置顶生效并返回新顺序', pb2.ok === true && pb2.value.manager.order[0] === 'read_console' && pb2.value.manager.managed === true, out.body.slice(0, 240))
  // 复位，避免影响后续断言
  const out3 = { status: 0, body: '' }
  let resolveEnd3
  const done3 = new Promise(r => { resolveEnd3 = r })
  const res3 = { writeHead(s) { out3.status = s; return this }, end(b) { out3.body = String(b); resolveEnd3(out3); return this } }
  const req3 = fakeReq('POST', '/unity-pool/api/tools')
  handler(req3, res3)
  req3._emit('data', Buffer.from(JSON.stringify({ sessionId: 'sess-T', action: 'reset' })))
  req3._emit('end')
  await done3
  const pb3 = JSON.parse(out3.body)
  check('HTTP POST /api/tools：reset 恢复默认顺序', pb3.ok === true && pb3.value.manager.managed === false, out3.body.slice(0, 200))
  // v0.8.0：可见性动作走同一路由（allow/deny/resetAllowlist）
  const p4 = await postTools({ sessionId: 'sess-T', action: 'deny', name: 'read_console' })
  check('HTTP POST /api/tools：deny 后 exposed=false', p4.ok === true && p4.value.manager.tools.find(t => t.name === 'read_console').exposed === false && p4.value.manager.allowlistManaged === true, JSON.stringify(p4).slice(0, 240))
  const p5 = await postTools({ sessionId: 'sess-T', action: 'resetAllowlist' })
  check('HTTP POST /api/tools：resetAllowlist 恢复全部', p5.ok === true && p5.value.manager.allowlistManaged === false && p5.value.manager.exposedCount === p5.value.manager.count, JSON.stringify(p5).slice(0, 200))
}

// v0.8.0：unity_pool_tool（按需读工具详情，补回精简声明丢掉的信息）
async function postTools(body) {
  const out = { status: 0, body: '' }
  let resolveEnd
  const done = new Promise(r => { resolveEnd = r })
  const res = { writeHead(s) { out.status = s; return this }, end(b) { out.body = String(b); resolveEnd(out); return this } }
  const req = fakeReq('POST', '/unity-pool/api/tools')
  handler(req, res)
  req._emit('data', Buffer.from(JSON.stringify(body)))
  req._emit('end')
  await done
  return JSON.parse(out.body)
}
{
  const toolDetailTool = registered.find(t => t.name === 'unity_pool_tool')
  check('v0.8.0 工具：注册 unity_pool_tool', Boolean(toolDetailTool), registered.map(t => t.name).join(','))
  const listRes = await toolDetailTool.execute({}, { agent: { id: 'sess-T' } })
  check('v0.8.0 工具：unity_pool_tool 无参返回清单（含暴露与使用次数）', listRes.count >= 4 && listRes.tools.every(t => typeof t.exposed === 'boolean' && typeof t.usage.count === 'number'), JSON.stringify(listRes).slice(0, 240))
  const oneRes = await toolDetailTool.execute({ name: 'manage_scene' }, { agent: { id: 'sess-T' } })
  check('v0.8.0 工具：unity_pool_tool 返回完整 description + inputSchema', oneRes.name === 'manage_scene' && oneRes.inputSchema && oneRes.inputSchema.properties && Boolean(oneRes.inputSchema.properties.action), JSON.stringify(oneRes).slice(0, 240))
  let missing = null
  try { await toolDetailTool.execute({ name: 'read_editor_state' }, { agent: { id: 'sess-T' } }) } catch (err) { missing = err.message }
  check('v0.8.0 工具：unity_pool_tool 未知工具报错并给可用清单指引', /不存在/.test(missing || '') && /unity_pool_tool/.test(missing || ''), missing)
}

// ---------- v0.5.0 原生工具注册（umcp_*，Claude 式工具清单） ----------
// apply 池的 bind（上面）已触发 syncNativeTools → fakeCtx.tools.register 收到 umcp_* 工具
const umcpScene = registered.find(t => t.name === 'umcp_manage_scene')
check('v0.5.0：绑定后注册原生工具 umcp_manage_scene', Boolean(umcpScene), registered.map(t => t.name).join(','))
check('v0.8.0：umcp 描述去掉逐工具样板（不再含服务名/原生代理前缀）', Boolean(umcpScene) && !/unity-pool 原生代理/.test(umcpScene.description) && !/S1/.test(umcpScene.description) && !/调用前需先用 unity_pool_bind/.test(umcpScene.description), umcpScene && umcpScene.description)
check('v0.8.0：umcp 描述正文 = 原工具描述（官方工具无 ★ 前缀）', Boolean(umcpScene) && umcpScene.description === '场景操作（get_hierarchy 等）', umcpScene && umcpScene.description)
check('v0.8.1：compact schema 只留类型（不再带参数说明）', Boolean(umcpScene) && umcpScene.parameters.properties && umcpScene.parameters.properties.action && umcpScene.parameters.properties.action.type === 'string' && umcpScene.parameters.properties.action.description === undefined, JSON.stringify(umcpScene && umcpScene.parameters))
  const specSynth = pool._mcpParamsToSpec({ type: 'object', properties: { action: { type: 'string', enum: ['a', 'b'] }, n: { type: 'number', enum: [1, 2] }, obj: { type: 'object', properties: { x: { type: 'string' } } } }, required: ['action'] })
  check('v0.8.1：compact schema 保留 enum（string/number，无说明）', Array.isArray(specSynth.action.enum) && specSynth.action.enum.join(',') === 'a,b' && specSynth.action.description === undefined && Array.isArray(specSynth.n.enum) && specSynth.n.enum.join(',') === '1,2' && specSynth.action.required === true, JSON.stringify(specSynth))
{
  // compact：复杂嵌套参数降级（不展开嵌套子 schema，参数由 Unity 侧裁决）
  const umcpGo = registered.find(t => t.name === 'umcp_manage_gameobject')
  check('v0.8.1：compact schema 复杂参数降级为宽松参数且无说明', Boolean(umcpGo) && umcpGo.parameters.properties.filter && umcpGo.parameters.properties.filter.properties === undefined && umcpGo.parameters.properties.filter.description === undefined, JSON.stringify(umcpGo && umcpGo.parameters.properties.filter))
}
// 未绑定会话调 umcp_* → proxyMcp 报「未锁定目标实例」
let unboundErr = null
try { await umcpScene.execute({ action: 'get_hierarchy' }, { agent: { id: 'sess-UNBOUND' } }) } catch (e) { unboundErr = e.message }
check('v0.5.0：未绑定会话调 umcp_* 报未锁定', /未锁定目标实例/.test(unboundErr || ''), unboundErr)
// 已绑定会话（sess-T 绑 ProjB）调 umcp_manage_scene → 成功且 active=ProjB
const umcpRes = await umcpScene.execute({ action: 'get_hierarchy' }, { agent: { id: 'sess-T' } })
check('v0.5.0：已绑定会话调 umcp_manage_scene 成功 active=ProjB', umcpRes.success === true && umcpRes.activeInstance === 'ProjB@bbbb2222', JSON.stringify(umcpRes).slice(0, 200))
// view.nativeTools 摘要
{
  const res4 = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/status?sessionId=sess-T'), res4)
  const pb4 = JSON.parse(res4._out.body)
  check('v0.5.0：view.nativeTools 含 S1 摘要', Array.isArray(pb4.value.nativeTools) && pb4.value.nativeTools.some(n => n.serviceId === 'S1' && n.count >= 4), JSON.stringify(pb4.value.nativeTools))
  check('v0.5.0：view.rules 暴露 nativeToolsEnabled/Schema', pb4.value.rules.nativeToolsEnabled === true && pb4.value.rules.nativeToolSchema === 'compact', JSON.stringify(pb4.value.rules))
}
// full schema（nativeToolSchema: full）
{
  const regF = []
  const ctxF = { logger: { info() {}, warn() {}, error() {} }, tools: { register(def) { regF.push(def); return () => {} } } }
  const poolF = createPool(ctxF, {
    services: [{ id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' }],
    dataFile: dataFile + '.full',
    probeIntervalMs: 5000,
    nativeToolSchema: 'full',
  })
  await poolF.probe()
  await poolF.bind('sess-F')
  const umcpFull = regF.find(t => t.name === 'umcp_manage_scene')
  check('v0.5.0：full schema 参数带完整类型', Boolean(umcpFull) && umcpFull.parameters.properties && umcpFull.parameters.properties.action && umcpFull.parameters.properties.action.type === 'string', JSON.stringify(umcpFull && umcpFull.parameters))
  check('v0.5.0：full schema 必填进顶层 required 数组', Boolean(umcpFull) && Array.isArray(umcpFull.parameters.required) && umcpFull.parameters.required.includes('action'), JSON.stringify(umcpFull && umcpFull.parameters.required))
  {
    // full：复杂嵌套参数展开为 object 子 schema
    const umcpFullGo = regF.find(t => t.name === 'umcp_manage_gameobject')
    check('v0.5.0：full schema 复杂参数展开 object', Boolean(umcpFullGo) && umcpFullGo.parameters.properties.filter && umcpFullGo.parameters.properties.filter.type === 'object' && umcpFullGo.parameters.properties.filter.properties.name.type === 'string', JSON.stringify(umcpFullGo && umcpFullGo.parameters.properties.filter))
  }
  const beforeDispose = regF.length
  poolF.stop()
  check('v0.5.0：stop() 注销全部原生工具（disposer 均被调用）', poolF.nativeDisposers.size === 0 && poolF.nativeToolOwner.size === 0, 'regs=' + poolF.nativeDisposers.size + ' owner=' + poolF.nativeToolOwner.size)
}
// nativeToolAllowlist（白名单收窄原生工具 schema；空数组 = 全量旧行为）
{
  const baseline = []
  const ctxB = { logger: { info() {}, warn() {}, error() {} }, tools: { register(def) { baseline.push(def); return () => {} } } }
  const poolB = createPool(ctxB, {
    services: [{ id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' }],
    dataFile: dataFile + '.allow-empty',
    probeIntervalMs: 5000,
  })
  await poolB.probe()
  await poolB.bind('sess-AL0')
  const baselineNames = baseline.map(t => t.name)
  check('allowlist：空数组 = 全量注册（旧行为不变）', baselineNames.includes('umcp_manage_scene') && baselineNames.includes('umcp_manage_gameobject') && baselineNames.length >= 4, baselineNames.join(','))
  check('allowlist：config 默认空数组', Array.isArray(Config({}).nativeToolAllowlist) && Config({}).nativeToolAllowlist.length === 0, JSON.stringify(Config({}).nativeToolAllowlist))
  poolB.stop()

  const narrowed = []
  const ctxN = { logger: { info() {}, warn() {}, error() {} }, tools: { register(def) { narrowed.push(def); return () => {} } } }
  const poolN = createPool(ctxN, {
    services: [{ id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' }],
    dataFile: dataFile + '.allow-set',
    probeIntervalMs: 5000,
    nativeToolAllowlist: ['manage_scene'],
  })
  await poolN.probe()
  await poolN.bind('sess-AL1')
  const narrowedNames = narrowed.map(t => t.name)
  check('allowlist：只注册列表内工具', narrowedNames.length === 1 && narrowedNames[0] === 'umcp_manage_scene', narrowedNames.join(','))
  check('allowlist：列表外的工具不注册', !narrowedNames.includes('umcp_manage_gameobject'), narrowedNames.join(','))
  check('allowlist：view.rules 暴露 allowlist', Array.isArray(poolN.view().rules.nativeToolAllowlist) && poolN.view().rules.nativeToolAllowlist[0] === 'manage_scene', JSON.stringify(poolN.view().rules.nativeToolAllowlist))
  // 收窄后代理通道必须仍可用：未注册的原生工具走 unity_mcp 转发
  const proxyRes = await poolN.proxyMcp('sess-AL1', 'manage_gameobject', { action: 'find' })
  check('allowlist：列表外工具仍可经 unity_mcp 代理调用', proxyRes && proxyRes.success === true, JSON.stringify(proxyRes).slice(0, 200))
  poolN.stop()
  check('allowlist：stop() 后无残留', poolN.nativeDisposers.size === 0 && poolN.nativeToolOwner.size === 0, 'disposers=' + poolN.nativeDisposers.size)
}
// 同名刷新 + 跨服务同名接管（S1/S2 都有 manage_scene；S2 绑定后接管 umcp_manage_scene）
{
  const reg2 = []
  const dis2 = []
  const ctx2 = { logger: { info() {}, warn() {}, error() {} }, tools: { register(def) { reg2.push(def); return () => { dis2.push(def.name) } } } }
  const pool2b = createPool(ctx2, {
    services: [
      { id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' },
      { id: 'S2', name: '服务2', url: 'http://127.0.0.1:' + s2.port() + '/mcp' },
    ],
    dataFile: dataFile + '.owner',
    probeIntervalMs: 5000,
  })
  await pool2b.probe()
  await pool2b.bind('sess-A1', { instance: 'ProjA@aaaa1111' }) // S1 → 注册 umcp_*
  const firstSceneRegs = reg2.filter(t => t.name === 'umcp_manage_scene').length
  check('v0.5.0：绑 S1 注册 umcp_manage_scene', firstSceneRegs === 1, 'regs=' + firstSceneRegs)
  await pool2b.bind('sess-A2', { instance: 'ProjC@cccc3333' }) // S2 → 接管同名
  const secondSceneRegs = reg2.filter(t => t.name === 'umcp_manage_scene').length
  check('v0.5.0：绑 S2 后 umcp_manage_scene 重新注册（接管）', secondSceneRegs === 2, 'regs=' + secondSceneRegs)
  check('v0.5.0：接管时旧注册被注销（disposer 调用）', dis2.includes('umcp_manage_scene'), dis2.join(','))
  check('v0.5.0：nativeToolOwner 指向 S2', pool2b.nativeToolOwner.get('umcp_manage_scene') === 'S2', pool2b.nativeToolOwner.get('umcp_manage_scene'))
  // 解绑收敛（v0.5.0）：服务不再被任何会话绑定 → 注销该服务 umcp_*；仍有会话绑定 → 保留
  pool2b.unbind('sess-A1')   // S1 无其他会话 → 注销 S1
  check('v0.5.0：解绑后无会话绑定该服务 → 注销原生工具', pool2b.nativeDisposers.size === 1 && !pool2b.nativeDisposers.has('S1'), 'size=' + pool2b.nativeDisposers.size + ' S1=' + pool2b.nativeDisposers.has('S1'))
  pool2b.unbind('sess-A2')   // S2 无其他会话 → 注销 S2
  check('v0.5.0：全部解绑后注册清空', pool2b.nativeDisposers.size === 0 && pool2b.nativeToolOwner.size === 0, 'size=' + pool2b.nativeDisposers.size)
  pool2b.stop()
  check('v0.5.0：stop 后全量注销（幂等）', pool2b.nativeDisposers.size === 0 && pool2b.nativeToolOwner.size === 0)
}
// 同服务多会话：一个解绑不注销（另一会话仍绑定）
{
  const reg3 = []
  const ctx3 = { logger: { info() {}, warn() {}, error() {} }, tools: { register(def) { reg3.push(def); return () => {} } } }
  const pool3 = createPool(ctx3, {
    services: [{ id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' }],
    dataFile: dataFile + '.samed',
    probeIntervalMs: 5000,
  })
  await pool3.probe()
  await pool3.bind('sess-U1', { instance: 'ProjA@aaaa1111' })
  await pool3.bind('sess-U2', { instance: 'ProjB@bbbb2222' }) // 同服务第二会话
  check('v0.5.0：同服务两会话各自注册正常', reg3.filter(t => t.name === 'umcp_manage_scene').length === 2, 'regs=' + reg3.length)
  pool3.unbind('sess-U1')
  check('v0.5.0：同服务另一会话仍绑定 → 不注销', pool3.nativeDisposers.size === 1 && pool3.nativeDisposers.has('S1'), 'size=' + pool3.nativeDisposers.size)
  pool3.unbind('sess-U2')
  check('v0.5.0：同服务最后一个会话解绑 → 注销', pool3.nativeDisposers.size === 0, 'size=' + pool3.nativeDisposers.size)
  pool3.stop()
}
// 禁用 nativeToolsEnabled 时不注册
{
  const regD = []
  const ctxD = { logger: { info() {}, warn() {}, error() {} }, tools: { register(def) { regD.push(def); return () => {} } } }
  const poolD = createPool(ctxD, {
    services: [{ id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + s1.port() + '/mcp' }],
    dataFile: dataFile + '.dis',
    probeIntervalMs: 5000,
    nativeToolsEnabled: false,
  })
  await poolD.probe()
  await poolD.bind('sess-D')
  check('v0.5.0：nativeToolsEnabled=false 不注册 umcp_*', regD.filter(t => t.name.startsWith('umcp_')).length === 0, regD.map(t => t.name).join(','))
  poolD.stop()
}

// ---------- 归档语义（v0.5.1 设计修正）：实例掉线/域重载对已绑定会话无感，仅「会话归档」才解绑 ----------
// 归档 = 会话被归档（DSH session/disposed）；实例掉线不做 probe 主动解绑、也不注入通知。
// 这里用 apply 池验证：实例从列表消失 + 探测 → 绑定保持；调用时实例不可用 → 返回失败原因（不抛出）。
{
  const res2 = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/config'), res2)
  const pb2 = JSON.parse(res2._out.body)
  check('HTTP /api/config 返回 callReconnectTimeoutMs', pb2.ok === true && typeof pb2.value.callReconnectTimeoutMs === 'number')
  check('HTTP /api/config 不再暴露 notifyUnbindOnArchive（不注入通知）', pb2.ok === true && pb2.value.notifyUnbindOnArchive === undefined)
}
// 实例掉线：移除 ProjB（模拟 Unity 域重载/关闭窗口）→ probe(scan) → 绑定保持（实例掉线对运行时会话无感）
const idxProjB = s1.instancesRef.findIndex(i => i.id === 'ProjB@bbbb2222')
if (idxProjB >= 0) s1.instancesRef.splice(idxProjB, 1)
await registered.find(t => t.name === 'unity_pool_scan').execute({}, { agent: { id: 'sess-T' } })
{
  const res3 = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/status?sessionId=sess-T'), res3)
  const pb3 = JSON.parse(res3._out.body)
  check('实例掉线 + 探测：绑定保持（probe 不主动解绑）', pb3.ok === true && pb3.value.binding && pb3.value.binding.instanceId === 'ProjB@bbbb2222', JSON.stringify(pb3.value.binding))
}
// （调用时实例离线 → 返回失败原因的覆盖见下面 poolR 场景——apply 池 activeInstance 已缓存且 mock 不模拟 WebSocket 断连，此处不重复验证）
// 恢复 s1 实例数组（保持后续独立测试互不影响）
if (idxProjB >= 0 && !s1.instancesRef.some(i => i.id === 'ProjB@bbbb2222')) s1.instancesRef.push({ id: 'ProjB@bbbb2222', name: 'ProjB', hash: 'bbbb2222' })

// ---------- tools/list 失败不阻断绑定 ----------
const s4 = makeMcpServer([{ id: 'ProjE@eeee5555', name: 'ProjE', hash: 'eeee5555' }], { failToolsList: true })
await s4.listen()
const pool4 = createPool(ctx, {
  services: [{ id: 'S4', name: '服务4', url: 'http://127.0.0.1:' + s4.port() + '/mcp' }],
  dataFile: dataFile + '.s4',
  probeIntervalMs: 5000,
})
await pool4.probe()
const b4 = await pool4.bind('sess-E')
check('tools/list 失败时绑定仍成功', b4.instanceId === 'ProjE@eeee5555', JSON.stringify(b4))
check('tools/list 失败附带 toolsError', Array.isArray(b4.tools) && b4.toolsCount === 0 && /tools\/list boom/.test(b4.toolsError || ''), JSON.stringify(b4.toolsError))
pool4.stop()

// ---------- tools/list 失败回退缓存（重复绑定仍带上次成功的列表） ----------
const s10 = makeMcpServer([{ id: 'ProjK@kkkk0001', name: 'ProjK', hash: 'kkkk0001' }])
await s10.listen()
const pool10 = createPool(ctx, {
  services: [{ id: 'S10', name: '服务10', url: 'http://127.0.0.1:' + s10.port() + '/mcp' }],
  dataFile: dataFile + '.s10',
  probeIntervalMs: 5000,
})
await pool10.probe()
const b10a = await pool10.bind('sess-K')
check('首次绑定成功拉取工具列表', Array.isArray(b10a.tools) && b10a.toolsCount === 4, JSON.stringify(b10a.tools).slice(0, 100))
s10.setFailToolsList(true)
const b10b = await pool10.bind('sess-K', { force: true })
check('tools/list 失败回退缓存列表 + toolsError', Array.isArray(b10b.tools) && b10b.toolsCount === 4 && /tools\/list boom/.test(b10b.toolsError || ''), JSON.stringify(b10b).slice(0, 250))
pool10.stop()

// ---------- v0.3.7 忙时等待 + 失败附状态 ----------
// 忙时等待：2 次忙探测 + 1 次空闲 → 等待后调用成功
const s6 = makeMcpServer([{ id: 'ProjG@gggg7777', name: 'ProjG', hash: 'gggg7777' }], { busyPattern: [true, true, false] })
await s6.listen()
const pool6 = createPool(ctx, {
  services: [{ id: 'S6', name: '服务6', url: 'http://127.0.0.1:' + s6.port() + '/mcp' }],
  dataFile: dataFile + '.s6',
  probeIntervalMs: 5000,
  errorWatchEnabled: false, // 本组只测忙等待语义（v0.5.2 错误携带会额外加一次「调用后」探测）
  busyWaitEnabled: true,
  busyMaxWaitMs: 2000,
  busyWaitIntervalMs: 50,
})
await pool6.probe()
await pool6.bind('sess-G')
const t0 = Date.now()
const r6 = await pool6.proxyMcp('sess-G', 'manage_scene', { action: 'get_hierarchy' })
const elapsed6 = Date.now() - t0
check('忙时等待：探测 3 次（2 忙 + 1 空闲）', s6.probeCount() === 3, 'probes=' + s6.probeCount())
check('忙时等待：等待后调用成功', r6.success === true && r6.tool === 'manage_scene', JSON.stringify(r6).slice(0, 200))
check('忙时等待：总耗时 ≥ 2×interval（约 100ms）', elapsed6 >= 60, 'elapsed=' + elapsed6)
check('忙时等待：calls 里 execute_code 不计入业务调用', s6.calls.every(c => c.tool !== 'execute_code') && s6.calls.length === 1, 'calls=' + s6.calls.length)

// 失败附状态：目标工具失败（isError）→ 返回附带 editorState
const s7 = makeMcpServer([{ id: 'ProjH@hhhh8888', name: 'ProjH', hash: 'hhhh8888' }], { failTool: 'manage_scene' })
await s7.listen()
const pool7 = createPool(ctx, {
  services: [{ id: 'S7', name: '服务7', url: 'http://127.0.0.1:' + s7.port() + '/mcp' }],
  dataFile: dataFile + '.s7',
  probeIntervalMs: 5000,
  errorWatchEnabled: false,
  busyWaitIntervalMs: 20,
})
await pool7.probe()
await pool7.bind('sess-H')
const r7 = await pool7.proxyMcp('sess-H', 'manage_scene', { action: 'get_hierarchy' })
check('失败附状态：isError 且带 editorState', r7.isError === true && /^isCompiling=0,isUpdating=0,progressCount=0$/.test(r7.editorState || ''), JSON.stringify(r7).slice(0, 300))

// 关闭忙时等待：不探测直接调用；失败时补一次探测附状态
const s8 = makeMcpServer([{ id: 'ProjI@iiii9999', name: 'ProjI', hash: 'iiii9999' }], { failTool: 'manage_scene' })
await s8.listen()
const pool8 = createPool(ctx, {
  services: [{ id: 'S8', name: '服务8', url: 'http://127.0.0.1:' + s8.port() + '/mcp' }],
  dataFile: dataFile + '.s8',
  probeIntervalMs: 5000,
  errorWatchEnabled: false,
  busyWaitEnabled: false,
})
await pool8.probe()
await pool8.bind('sess-I')
const r8ok = await pool8.proxyMcp('sess-I', 'manage_gameobject', { action: 'create', name: 'Cube' })
check('关闭忙时等待：成功调用不探测', r8ok.success === true && s8.probeCount() === 0, 'probes=' + s8.probeCount())
const r8 = await pool8.proxyMcp('sess-I', 'manage_scene', { action: 'get_hierarchy' })
check('关闭忙时等待：失败后补探测附状态', s8.probeCount() === 1 && r8.isError === true && /^isCompiling=0,isUpdating=0,progressCount=0$/.test(r8.editorState || ''), JSON.stringify(r8).slice(0, 300))

// 探测失败保守等待：探测返回 isError → 视为可能忙等待后继续；第二次探测空闲 → 调用成功
const s9 = makeMcpServer([{ id: 'ProjJ@jjjj0000', name: 'ProjJ', hash: 'jjjj0000' }], { busyPattern: ['error', false] })
await s9.listen()
const pool9 = createPool(ctx, {
  services: [{ id: 'S9', name: '服务9', url: 'http://127.0.0.1:' + s9.port() + '/mcp' }],
  dataFile: dataFile + '.s9',
  probeIntervalMs: 5000,
  errorWatchEnabled: false,
  busyWaitEnabled: true,
  busyMaxWaitMs: 2000,
  busyWaitIntervalMs: 50,
})
await pool9.probe()
await pool9.bind('sess-J')
const t9 = Date.now()
const r9 = await pool9.proxyMcp('sess-J', 'manage_scene', { action: 'get_hierarchy' })
const elapsed9 = Date.now() - t9
check('探测失败保守等待：探测 2 次（1 错 + 1 空闲）', s9.probeCount() === 2, 'probes=' + s9.probeCount())
check('探测失败保守等待：等待后调用成功', r9.success === true, JSON.stringify(r9).slice(0, 200))
check('探测失败保守等待：总耗时 ≥ 1×interval', elapsed9 >= 30, 'elapsed=' + elapsed9)

pool6.stop(); pool7.stop(); pool8.stop(); pool9.stop()
s6.close(); s7.close(); s8.close(); s9.close()

// ---------- v0.5.2 错误日志携带（调用前后各检查一次 → 新增错误随本次结果返回一次） ----------
const sE = makeMcpServer([{ id: 'ProjE1@eeee1111', name: 'ProjE1', hash: 'eeee1111' }], { consoleCounts: true, errorLog: ['历史错误 A', '历史错误 B'] })
await sE.listen()
const poolE = createPool(ctx, {
  services: [{ id: 'SE', name: '服务E', url: 'http://127.0.0.1:' + sE.port() + '/mcp' }],
  dataFile: dataFile + '.sE',
  probeIntervalMs: 5000,
  busyMaxWaitMs: 500,
  busyWaitIntervalMs: 20,
})
await poolE.probe()
await poolE.bind('sess-E1')
const callE = () => poolE.proxyMcp('sess-E1', 'manage_scene', { action: 'get_hierarchy' })

const e1 = await callE()
check('错误携带：首次调用只建立基线（历史错误不回溯）', e1.success === true && e1.errorWatch === undefined, JSON.stringify(e1).slice(0, 200))

sE.addErrors('Assets/A.cs(12,34): error CS0246: 找不到类型 Foo', '运行时错误 1', '运行时错误 2')
const e2 = await callE()
check('错误携带：新增 3 条 → 本次调用带回明细', e2.errorWatch && e2.errorWatch.newErrorCount === 3 && e2.errorWatch.shown === 3, JSON.stringify(e2.errorWatch))
check('错误携带：明细同时进 text（模型直接可见）', /新增错误日志 3 条/.test(e2.text || '') && /error CS0246/.test(e2.text || ''), String(e2.text).slice(0, 300))
check('错误携带：编译错误特征被识别', e2.errorWatch.compileErrors === true, JSON.stringify(e2.errorWatch))
check('错误携带：明细带类型/文件行/堆栈（read_console format=detailed）', /^\[Error\] /.test(e2.errorWatch.entries[0]) && /\(at Assets\/Mock\.cs:42\)/.test(e2.errorWatch.entries[0]) && /MockClass:Method/.test(e2.errorWatch.entries[0]), String(e2.errorWatch.entries[0]).slice(0, 200))
check('错误携带：调用后探测状态回传 editorStateAfter', /^isCompiling=0,isUpdating=0,progressCount=0,consoleErrors=5$/.test(e2.editorStateAfter || ''), e2.editorStateAfter)

const e3 = await callE()
check('错误携带：同一批只在一次工具调用返回（游标推进）', e3.errorWatch === undefined, JSON.stringify(e3).slice(0, 200))

sE.addErrors(...Array.from({ length: 8 }, (_, i) => '批量错误 ' + (i + 1)))
const e4 = await callE()
check('错误携带：新增 8 条只显示前 5 条', e4.errorWatch && e4.errorWatch.newErrorCount === 8 && e4.errorWatch.shown === 5 && e4.errorWatch.entries[0].includes('批量错误 1'), JSON.stringify(e4.errorWatch).slice(0, 300))
check('错误携带：其余条数在文案里交代', /另有 3 条新增错误/.test(e4.text || ''), String(e4.text).slice(0, 300))

sE.addErrors('X'.repeat(2500))
const e5 = await callE()
check('错误携带：单条超 2000 字符截断并标注', e5.errorWatch.entries[0].length < 2200 && /已截断 \d+ 字符，仅显示前 2000 字符/.test(e5.errorWatch.entries[0]), String(e5.errorWatch.entries[0]).slice(-120))

sE.clearErrors()
const e6 = await callE()
check('错误携带：Console 被 Clear（计数回落）不误报', e6.errorWatch === undefined, JSON.stringify(e6).slice(0, 200))
sE.addErrors('清空后的新错误')
const e6b = await callE()
check('错误携带：Clear 后的新错误照常上报', e6b.errorWatch && e6b.errorWatch.newErrorCount === 1 && /清空后的新错误/.test(e6b.text || ''), JSON.stringify(e6b.errorWatch))

sE.pushBusy(true, false) // 调用前探测=编译中 → 等待 → 空闲：一次编译跃迁
const e7 = await callE()
check('错误携带：编译完成且无新增错误 → 回一行「编译完成」', e7.errorWatch && e7.errorWatch.compileDetected === true && e7.errorWatch.newErrorCount === 0 && /编译完成/.test(e7.text || ''), JSON.stringify(e7.errorWatch))

sE.pushBusy(true, false)
sE.addErrors('Assets/B.cs(3,5): error CS1002: 应输入 ;')
const e8 = await callE()
check('错误携带：编译 + 编译错误 → compileDetected + compileErrors', e8.errorWatch && e8.errorWatch.compileDetected === true && e8.errorWatch.compileErrors === true && /发生了编译，含编译错误/.test(e8.text || ''), JSON.stringify(e8.errorWatch))

const vE = poolE.view('sess-E1')
check('错误携带：view.errorWatch 摘要可见（游标 + 最近一次上报）', vE.errorWatch && typeof vE.errorWatch.cursor === 'number' && vE.errorWatch.lastReport !== null, JSON.stringify(vE.errorWatch))
check('错误携带：view.rules 暴露开关与上限（5 条 / 2000 字符）', vE.rules.errorWatchEnabled === true && vE.rules.errorWatchCount === 5 && vE.rules.errorWatchMaxChars === 2000, JSON.stringify(vE.rules))

poolE.unbind('sess-E1')
await poolE.bind('sess-E1')
sE.addErrors('解绑期间冒出的错误')
const e9 = await callE()
check('错误携带：解绑→重绑重建基线（不回溯解绑期间的错误）', e9.errorWatch === undefined, JSON.stringify(e9).slice(0, 200))

// 自定义上限：errorWatchCount=2 / errorWatchMaxChars=40
const sH = makeMcpServer([{ id: 'ProjH2@hhhh2222', name: 'ProjH2', hash: 'hhhh2222' }], { consoleCounts: true })
await sH.listen()
const poolH = createPool(ctx, {
  services: [{ id: 'SH', name: '服务H', url: 'http://127.0.0.1:' + sH.port() + '/mcp' }],
  dataFile: dataFile + '.sH',
  probeIntervalMs: 5000,
  busyWaitEnabled: false,
  errorWatchCount: 2,
  errorWatchMaxChars: 40,
})
await poolH.probe()
await poolH.bind('sess-H2')
await poolH.proxyMcp('sess-H2', 'manage_scene', { action: 'get_hierarchy' }) // 基线
sH.addErrors('错误 1 ' + 'y'.repeat(80), '错误 2', '错误 3')
const h1 = await poolH.proxyMcp('sess-H2', 'manage_scene', { action: 'get_hierarchy' })
check('错误携带：errorWatchCount 生效（只显示 2 条）', h1.errorWatch && h1.errorWatch.newErrorCount === 3 && h1.errorWatch.shown === 2, JSON.stringify(h1.errorWatch).slice(0, 300))
check('错误携带：errorWatchMaxChars 生效（单条按 40 字符截断）', /仅显示前 40 字符/.test(h1.errorWatch.entries[0]), String(h1.errorWatch.entries[0]))

// 漂移校正：读明细期间 Console 又冒出新错误（read_console 回「最新 N 条」会把窗口后移）
sE.addErrors('本批第 1 条', '本批第 2 条')
sE.setErrorOnRead('读取期间冒出的错误')
const e10 = await callE()
check('错误携带：读明细竞态下仍从本批第 1 条开始（窗口按全局下标对齐）', e10.errorWatch && /本批第 1 条/.test(e10.errorWatch.entries[0]), JSON.stringify(e10.errorWatch).slice(0, 400))
check('错误携带：漂移期间新增的错误一并纳入本批计数', e10.errorWatch.newErrorCount === 3, JSON.stringify(e10.errorWatch).slice(0, 300))
const e11 = await callE()
check('错误携带：漂移条目已消费，不再重复上报', e11.errorWatch === undefined, JSON.stringify(e11).slice(0, 200))

// 关闭堆栈：errorWatchStacktrace=false → read_console 用 plain（只回文案，省字符）
const sS = makeMcpServer([{ id: 'ProjS@ssss1111', name: 'ProjS', hash: 'ssss1111' }], { consoleCounts: true })
await sS.listen()
const poolS = createPool(ctx, {
  services: [{ id: 'SS', name: '服务S', url: 'http://127.0.0.1:' + sS.port() + '/mcp' }],
  dataFile: dataFile + '.sS',
  probeIntervalMs: 5000,
  busyWaitEnabled: false,
  errorWatchStacktrace: false,
})
await poolS.probe()
await poolS.bind('sess-S1')
await poolS.proxyMcp('sess-S1', 'manage_scene', { action: 'get_hierarchy' }) // 基线
sS.addErrors('无堆栈错误 1')
const sr1 = await poolS.proxyMcp('sess-S1', 'manage_scene', { action: 'get_hierarchy' })
check('错误携带：errorWatchStacktrace=false → 纯文案（无文件行/堆栈）', sr1.errorWatch && sr1.errorWatch.entries[0] === '无堆栈错误 1', JSON.stringify(sr1.errorWatch))
poolS.stop(); sS.close()

// 关闭开关：不检查、不携带（零额外探测）
const sF = makeMcpServer([{ id: 'ProjF1@ffff1111', name: 'ProjF1', hash: 'ffff1111' }], { consoleCounts: true })
await sF.listen()
const poolF = createPool(ctx, {
  services: [{ id: 'SF', name: '服务F', url: 'http://127.0.0.1:' + sF.port() + '/mcp' }],
  dataFile: dataFile + '.sF',
  probeIntervalMs: 5000,
  busyWaitEnabled: false,
  errorWatchEnabled: false,
})
await poolF.probe()
await poolF.bind('sess-F1')
sF.addErrors('错误 1', '错误 2')
const f1 = await poolF.proxyMcp('sess-F1', 'manage_scene', { action: 'get_hierarchy' })
check('错误携带：errorWatchEnabled=false 关闭后不检查也不携带', f1.success === true && f1.errorWatch === undefined && sF.probeCount() === 0, 'probes=' + sF.probeCount())

// 降级：Unity 侧计数不可用（老版本/反射失败）→ 只跟踪编译跃迁，不误报错误
const sG = makeMcpServer([{ id: 'ProjG2@gggg2222', name: 'ProjG2', hash: 'gggg2222' }], { consoleCounts: false, busyPattern: [true, false] })
await sG.listen()
const poolG = createPool(ctx, {
  services: [{ id: 'SG', name: '服务G', url: 'http://127.0.0.1:' + sG.port() + '/mcp' }],
  dataFile: dataFile + '.sG',
  probeIntervalMs: 5000,
  busyMaxWaitMs: 500,
  busyWaitIntervalMs: 20,
})
await poolG.probe()
await poolG.bind('sess-G2')
const g1 = await poolG.proxyMcp('sess-G2', 'manage_scene', { action: 'get_hierarchy' })
check('错误携带：Console 计数不可用时降级为只报编译事件', g1.errorWatch && g1.errorWatch.compileDetected === true && g1.errorWatch.newErrorCount === 0, JSON.stringify(g1.errorWatch))
check('错误携带：降级时不误读 read_console（无错误明细请求）', sG.calls.every(c => c.tool !== 'read_console'), JSON.stringify(sG.calls.map(c => c.tool)))

poolE.stop(); poolF.stop(); poolG.stop(); poolH.stop()
sE.close(); sF.close(); sG.close(); sH.close()

// ---------- v0.5.4 工具排序：本工程自定义工具排在官方 Unity MCP 工具之前 ----------
// 自定义名单取自官方资源 mcpforunity://custom-tools（按当前激活实例）；组内保持服务端原序。
const ORDER_TOOLDEFS = [
  { name: 'execute_code', description: '官方：执行 C#', inputSchema: { type: 'object', properties: {} } },
  { name: 'manage_scene', description: '官方：场景', inputSchema: { type: 'object', properties: {} } },
  { name: 'read_console', description: '官方：控制台', inputSchema: { type: 'object', properties: {} } },
  { name: 'ui_snapshot', description: '自定义：UI 快照', inputSchema: { type: 'object', properties: {} } },
  { name: 'manage_gameobject', description: '官方：GameObject', inputSchema: { type: 'object', properties: {} } },
  { name: 'gfind', description: '自定义：场景查找', inputSchema: { type: 'object', properties: {} } },
]
{
  const sO = makeMcpServer([{ id: 'ProjO@oooo1111', name: 'ProjO', hash: 'oooo1111' }], {
    toolDefs: ORDER_TOOLDEFS,
    customTools: ['gfind', 'ui_snapshot', 'tsvp_diag'], // tsvp_diag 已在 Unity 注册但服务端未暴露 → 求交后不列
  })
  await sO.listen()
  const regO = []
  const ctxO = { logger: { info() {}, warn() {}, error() {} }, tools: { register(def) { regO.push(def); return () => {} } } }
  const poolO = createPool(ctxO, {
    services: [{ id: 'SO', name: '服务O', url: 'http://127.0.0.1:' + sO.port() + '/mcp' }],
    dataFile: dataFile + '.sO',
    probeIntervalMs: 5000,
  })
  await poolO.probe()
  const bO = await poolO.bind('sess-O')
  const namesO = bO.tools.map(t => t.name)
  check('工具排序：bind 返回列表自定义工具排最前', namesO.slice(0, 2).join(',') === 'ui_snapshot,gfind', namesO.join(','))
  check('工具排序：官方工具随后且组内保持服务端原序', namesO.slice(2).join(',') === 'execute_code,manage_scene,read_console,manage_gameobject', namesO.join(','))
  check('工具排序：bind 附 customTools 名单（与服务端暴露列表求交，未暴露的 tsvp_diag 不列）', bO.customToolsCount === 2 && bO.customTools.includes('gfind') && !bO.customTools.includes('tsvp_diag'), JSON.stringify(bO.customTools))
  const umcpO = regO.filter(t => t.name.startsWith('umcp_')).map(t => t.name)
  check('★ 工具排序：umcp_* 原生工具注册顺序也是自定义在前（模型工具清单顺序）', umcpO.slice(0, 2).join(',') === 'umcp_ui_snapshot,umcp_gfind', umcpO.join(','))
  const gfindDef = regO.find(t => t.name === 'umcp_gfind')
  const sceneDef = regO.find(t => t.name === 'umcp_manage_scene')
  check('工具排序：自定义工具描述带「★本工程自定义工具」标记', Boolean(gfindDef) && /★本工程自定义工具/.test(gfindDef.description) && !/★本工程自定义工具/.test(sceneDef.description), String(gfindDef && gfindDef.description).slice(0, 120))
  const vO = poolO.view('sess-O')
  check('工具排序：view.tools.names 自定义在前 + customNames 单列', vO.tools.names.slice(0, 2).join(',') === 'ui_snapshot,gfind' && vO.tools.customCount === 2, JSON.stringify(vO.tools))
  check('工具排序：view.nativeTools 摘要保留注册顺序（自定义在前）', vO.nativeTools[0].names.slice(0, 2).join(',') === 'umcp_ui_snapshot,umcp_gfind', JSON.stringify(vO.nativeTools[0].names))
  check('工具排序：view.rules 暴露 customToolsFirst', vO.rules.customToolsFirst === true, JSON.stringify(vO.rules))
  // 代理转发后重拉 tools/list 也保持排序（动态工具集合变化场景）
  sO.addTool('gnew')
  const rO = await poolO.proxyMcp('sess-O', 'gnew', {})
  check('工具排序：动态新增工具触发重拉后仍不打乱（自定义仍在前）', rO.success === true && poolO.view('sess-O').tools.names.slice(0, 2).join(',') === 'ui_snapshot,gfind', JSON.stringify(poolO.view('sess-O').tools.names))
  poolO.stop(); sO.close()
}
// 关闭开关：保持服务端原序，不附 customTools
{
  const sN = makeMcpServer([{ id: 'ProjN@nnnn1111', name: 'ProjN', hash: 'nnnn1111' }], { toolDefs: ORDER_TOOLDEFS, customTools: ['gfind', 'ui_snapshot'] })
  await sN.listen()
  const poolN = createPool(ctx, {
    services: [{ id: 'SN', name: '服务N', url: 'http://127.0.0.1:' + sN.port() + '/mcp' }],
    dataFile: dataFile + '.sN',
    probeIntervalMs: 5000,
    customToolsFirst: false,
  })
  await poolN.probe()
  const bN = await poolN.bind('sess-N')
  check('工具排序：customToolsFirst=false 保持服务端原序', bN.tools.map(t => t.name).join(',') === ORDER_TOOLDEFS.map(t => t.name).join(','), bN.tools.map(t => t.name).join(','))
  check('工具排序：关闭时不附 customTools 字段', bN.customTools === undefined && poolN.view('sess-N').rules.customToolsFirst === false, JSON.stringify(bN.customTools))
  poolN.stop(); sN.close()
}
// 老服务端（无 mcpforunity://custom-tools 资源）：退化为服务端原序，不报错
{
  const sL = makeMcpServer([{ id: 'ProjL2@llll1111', name: 'ProjL2', hash: 'llll1111' }], { toolDefs: ORDER_TOOLDEFS })
  await sL.listen()
  const poolL = createPool(ctx, {
    services: [{ id: 'SL', name: '服务L', url: 'http://127.0.0.1:' + sL.port() + '/mcp' }],
    dataFile: dataFile + '.sL',
    probeIntervalMs: 5000,
  })
  await poolL.probe()
  const bL = await poolL.bind('sess-L2')
  check('工具排序：老服务端无 custom-tools 资源 → 原序不崩', bL.tools.map(t => t.name).join(',') === ORDER_TOOLDEFS.map(t => t.name).join(',') && bL.customTools === undefined, bL.tools.map(t => t.name).join(','))
  const rL = await poolL.proxyMcp('sess-L2', 'manage_scene', { action: 'get_hierarchy' })
  check('工具排序：老服务端下代理调用照常成功', rL.success === true, JSON.stringify(rL).slice(0, 150))
  poolL.stop(); sL.close()
}

// ---------- v0.7.0 工具管理：人工顺序（拖拽/置顶）+ 注入裁剪可见性 ----------
// 判定口径 = 宿主 dsh-compaction-tool-result-pruner：工具清单是**工具结果**，超过 thresholdChars 时只保留
// 头部 headChars + 尾部 tailChars，中段整段省略 → 排在后面的工具 agent 看不到（state:'cut'）。
{
  const sT = makeMcpServer([{ id: 'ProjT@tttt1111', name: 'ProjT', hash: 'tttt1111' }], { toolDefs: ORDER_TOOLDEFS, customTools: ['gfind', 'ui_snapshot'] })
  await sT.listen()
  const ctxTiny = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register() { return () => {} } },
    // 模拟宿主组合了 tool-result-pruner：预算必须优先取它的运行时配置（部署改了预算，面板跟着变）
    get(name) { return name === 'toolResultPruner' ? { config: { thresholdChars: 900, headChars: 500, tailChars: 100 } } : undefined },
  }
  const poolT = createPool(ctxTiny, {
    services: [{ id: 'ST', name: '服务T', url: 'http://127.0.0.1:' + sT.port() + '/mcp' }],
    dataFile: dataFile + '.sT',
    probeIntervalMs: 5000,
  })
  await poolT.probe()
  const unboundM = poolT.toolManager('sess-NOTM')
  check('v0.7.0 工具管理：未绑定会话 bound=false + 可读提示', unboundM.bound === false && typeof unboundM.hint === 'string' && unboundM.tools.length === 0, JSON.stringify(unboundM).slice(0, 200))
  await poolT.bind('sess-TM')
  const m0 = poolT.toolManager('sess-TM')
  check('v0.7.0 工具管理：预算优先读宿主 tool-result-pruner', m0.budgets.source === 'toolResultPruner' && m0.budgets.thresholdChars === 900 && m0.budgets.headChars === 500 && m0.budgets.tailChars === 100, JSON.stringify(m0.budgets))
  check('v0.7.0 工具管理：默认顺序 = 自定义优先（与 bind 一致）', m0.order.slice(0, 2).join(',') === 'ui_snapshot,gfind', m0.order.join(','))
  check('v0.7.0 工具管理：默认无人工顺序 managed=false', m0.managed === false, String(m0.managed))
  check('v0.7.0 工具管理：每个工具带起始字符位置 + 可见性', m0.tools.length === ORDER_TOOLDEFS.length && m0.tools.every(t => typeof t.start === 'number' && ['head', 'tail', 'cut'].includes(t.state)), JSON.stringify(m0.tools.map(t => t.name + ':' + t.start + ':' + t.state)))
  check('v0.7.0 工具管理：字符位置随顺序递增', m0.tools.every((t, i) => i === 0 || t.start >= m0.tools[i - 1].start), JSON.stringify(m0.tools.map(t => t.start)))
  // v0.7.1：每个工具的「介绍长度」（description 字符数）+ 条目实际占用
  const gfindM = m0.tools.find(t => t.name === 'gfind')
  check('v0.7.1 工具管理：每个工具带介绍长度（description 字符数）', Boolean(gfindM) && gfindM.descChars === '自定义：场景查找'.length && m0.tools.every(t => typeof t.descChars === 'number' && t.descChars > 0), JSON.stringify(m0.tools.map(t => t.name + ':' + t.descChars)))
  check('v0.7.1 工具管理：描述合计 = 各工具描述长度之和', m0.descCharsTotal === m0.tools.reduce((n, t) => n + t.descChars, 0), String(m0.descCharsTotal))
  check('v0.7.1 工具管理：每个工具带条目占用字符（到下一个工具起点）', m0.tools.every(t => typeof t.entryChars === 'number' && t.entryChars > 0) && m0.tools[m0.tools.length - 1].start < m0.totalChars, JSON.stringify(m0.tools.map(t => t.entryChars)))
  check('v0.7.0 工具管理：超预算判 pruned，且同时存在可见与被裁', m0.pruned === true && m0.visibleCount >= 1 && m0.visibleCount < m0.count && m0.tools.some(t => t.state === 'cut'), 'total=' + m0.totalChars + ' visible=' + m0.visibleCount + ' headEnd=' + m0.headEnd)
  // 置顶一个被裁掉的工具 → 落进头部窗口（agent 就能看到）
  const cutName = (m0.tools.find(t => t.state === 'cut') || {}).name
  const mp = poolT.setToolOrder('sess-TM', { action: 'promote', name: cutName })
  const promoted = mp.tools.find(t => t.name === cutName) || {}
  check('v0.7.0 工具管理：置顶后排第一且状态变 head（agent 看得到）', mp.order[0] === cutName && promoted.state === 'head', JSON.stringify({ cutName, first: mp.order[0], state: promoted.state, start: promoted.start }))
  check('v0.7.0 工具管理：置顶后 view.tools.names 同步（服务级顺序）', mp.order.join(',') === (poolT.view('sess-TM').tools.names || []).join(','), mp.order.join(','))
  check('v0.7.0 工具管理：置顶后 managed=true', mp.managed === true, String(mp.managed))
  // 拖拽后的完整顺序（reorder）
  const rev = mp.order.slice().reverse()
  const mr = poolT.setToolOrder('sess-TM', { action: 'reorder', order: rev })
  check('v0.7.0 工具管理：reorder 按提交顺序生效', mr.order.join(',') === rev.join(','), mr.order.join(','))
  const mr2 = poolT.setToolOrder('sess-TM', { action: 'reorder', order: [rev[0], 'nope', rev[0]] })
  check('v0.7.0 工具管理：reorder 忽略未知/重复名并补全剩余工具', mr2.order[0] === rev[0] && mr2.order.length === ORDER_TOOLDEFS.length && new Set(mr2.order).size === ORDER_TOOLDEFS.length, mr2.order.join(','))
  // 持久化：新池读同一 dataFile → 顺序按服务保留
  {
    const poolT2 = createPool({ logger: { info() {}, warn() {}, error() {} }, tools: { register() { return () => {} } } }, {
      services: [{ id: 'ST', name: '服务T', url: 'http://127.0.0.1:' + sT.port() + '/mcp' }],
      dataFile: dataFile + '.sT',
      probeIntervalMs: 5000,
    })
    await poolT2.probe()
    await poolT2.bind('sess-TM2')
    const m2 = poolT2.toolManager('sess-TM2')
    check('v0.7.0 工具管理：顺序按服务持久化（新池重绑后保留）', m2.managed === true && m2.order[0] === rev[0], JSON.stringify(m2.order))
    check('v0.7.0 工具管理：宿主未组合 pruner → 预算 source=config（默认 8192/4096/1024）', m2.budgets.source === 'config' && m2.budgets.thresholdChars === 8192 && m2.budgets.headChars === 4096 && m2.budgets.tailChars === 1024, JSON.stringify(m2.budgets))
    const m3 = poolT2.setToolOrder('sess-TM2', { action: 'reset' })
    check('v0.7.0 工具管理：reset 恢复默认顺序（自定义优先）', m3.managed === false && m3.order.slice(0, 2).join(',') === 'ui_snapshot,gfind', m3.order.join(','))
    poolT2.stop()
  }
  let badAction = null
  try { poolT.setToolOrder('sess-TM', { action: 'bogus' }) } catch (err) { badAction = err.message }
  check('v0.7.0 工具管理：未知操作明确报错', /未知操作/.test(badAction || ''), badAction)
  let unboundOrderErr = null
  try { poolT.setToolOrder('sess-NOTM', { action: 'promote', name: 'gfind' }) } catch (err) { unboundOrderErr = err.message }
  check('v0.7.0 工具管理：未绑定会话调整顺序明确报未锁定', /未锁定/.test(unboundOrderErr || ''), unboundOrderErr)

  // ---------- v0.8.0：声明体积拆分 + 使用频率 + 可见性（allowlist）+ unity_pool_tool ----------
  const mDecl = poolT.toolManager('sess-TM')
  const gfindDecl = mDecl.tools.find(t => t.name === 'gfind') || {}
  check('v0.8.0 工具管理：每工具带声明体积拆分（描述/参数/合计）', mDecl.tools.every(t => typeof t.declDescChars === 'number' && typeof t.paramChars === 'number' && typeof t.declChars === 'number' && t.declChars === t.declDescChars + t.paramChars), JSON.stringify(mDecl.tools.map(t => t.name + ':' + t.declChars)))
  check('v0.8.0 工具管理：描述按实际注册文本（去掉样板后明显变短）', gfindDecl.declDescChars === '★本工程自定义工具：自定义：场景查找'.length, JSON.stringify({ declDescChars: gfindDecl.declDescChars }))
  check('v0.8.0 工具管理：声明合计与 token 估算', mDecl.declTotalChars === mDecl.tools.reduce((n, t) => n + t.declChars, 0) && mDecl.declTokensEstimate > 0, JSON.stringify({ declTotalChars: mDecl.declTotalChars, est: mDecl.declTokensEstimate }))
  check('v0.8.0 工具管理：enum 字符单列（manage_scene 的 action enum）', (mDecl.tools.find(t => t.name === 'manage_scene') || {}).enumChars >= 0 && typeof gfindDecl.enumChars === 'number', JSON.stringify(mDecl.tools.map(t => t.name + ':' + t.enumChars)))
  // 使用频率：proxyMcp 调用后累加
  await poolT.proxyMcp('sess-TM', 'gfind', { query: 'Root' })
  await poolT.proxyMcp('sess-TM', 'gfind', { query: 'Root/Cube' })
  const mUse = poolT.toolManager('sess-TM')
  check('v0.8.0 使用频率：调用 gfind 两次后 usage.count=2', (mUse.tools.find(t => t.name === 'gfind') || {}).usage.count === 2, JSON.stringify((mUse.tools.find(t => t.name === 'gfind') || {}).usage))
  check('v0.8.0 使用频率：未调用工具 count=0', (mUse.tools.find(t => t.name === 'manage_scene') || {}).usage.count === 0)
  check('v0.8.0 使用频率：toolUsageOf 直接读统计', poolT.toolUsageOf('ST', 'gfind').count === 2 && poolT.toolUsageOf('ST', 'nope').count === 0)
  // 可见性：deny → 不再暴露给 agent（原生注册被裁掉）
  const mDeny = poolT.setToolAllowlist('sess-TM', { action: 'deny', name: 'gfind' })
  check('v0.8.0 可见性：deny 后 exposed=false，exposedCount-1', (mDeny.tools.find(t => t.name === 'gfind') || {}).exposed === false && mDeny.exposedCount === mDeny.count - 1 && mDeny.allowlistManaged === true, JSON.stringify({ exposed: (mDeny.tools.find(t => t.name === 'gfind') || {}).exposed, exposedCount: mDeny.exposedCount, count: mDeny.count }))
  check('v0.8.0 可见性：deny 后原生工具注册相应减少', !poolT.nativeToolsSummary().some(x => x.names.includes('umcp_gfind')), JSON.stringify(poolT.nativeToolsSummary()))
  check('v0.8.0 可见性：effectiveAllowlist 返回覆盖集合', poolT.effectiveAllowlist('ST').length === mDeny.count - 1 && !poolT.effectiveAllowlist('ST').includes('gfind'), JSON.stringify(poolT.effectiveAllowlist('ST')))
  const mAllow = poolT.setToolAllowlist('sess-TM', { action: 'allow', name: 'gfind' })
  check('v0.8.0 可见性：allow 后 exposed=true 且重新注册', (mAllow.tools.find(t => t.name === 'gfind') || {}).exposed === true && poolT.nativeToolsSummary().some(x => x.names.includes('umcp_gfind')))
  const mSet = poolT.setToolAllowlist('sess-TM', { action: 'setAllowlist', names: ['gfind', 'ui_snapshot'] })
  check('v0.8.0 可见性：setAllowlist 只留指定集合', mSet.exposedCount === 2 && mSet.tools.filter(t => t.exposed).map(t => t.name).sort().join(',') === 'gfind,ui_snapshot', JSON.stringify(mSet.tools.filter(t => t.exposed).map(t => t.name)))
  const mResetAllow = poolT.setToolAllowlist('sess-TM', { action: 'resetAllowlist' })
  check('v0.8.0 可见性：resetAllowlist 恢复全部', mResetAllow.allowlistManaged === false && mResetAllow.exposedCount === mResetAllow.count)
  let emptySetErr = null
  try { poolT.setToolAllowlist('sess-TM', { action: 'setAllowlist', names: [] }) } catch (err) { emptySetErr = err.message }
  check('v0.8.0 可见性：空集合按「全部」处理（不会一个都看不到）', poolT.toolManager('sess-TM').exposedCount === poolT.toolManager('sess-TM').count, String(emptySetErr))
  // 持久化：覆盖集合 + 使用频率落到 state 文件，新池可读
  {
    poolT.setToolAllowlist('sess-TM', { action: 'setAllowlist', names: ['gfind', 'ui_snapshot', 'manage_scene'] })
    const poolT3 = createPool({ logger: { info() {}, warn() {}, error() {} }, tools: { register() { return () => {} } } }, {
      services: [{ id: 'ST', name: '服务T', url: 'http://127.0.0.1:' + sT.port() + '/mcp' }],
      dataFile: dataFile + '.sT',
      probeIntervalMs: 5000,
    })
    await poolT3.probe()
    await poolT3.bind('sess-TM3')
    check('v0.8.0 可见性：覆盖集合按服务持久化（新池重绑后保留）', poolT3.effectiveAllowlist('ST').sort().join(',') === 'gfind,manage_scene,ui_snapshot', JSON.stringify(poolT3.effectiveAllowlist('ST')))
    check('v0.8.0 使用频率：统计持久化（新池读到 gfind=2）', poolT3.toolUsageOf('ST', 'gfind').count === 2, JSON.stringify(poolT3.toolUsageOf('ST', 'gfind')))
    const m3b = poolT3.toolManager('sess-TM3')
    check('v0.8.0 可见性：新池 manager 反映持久化集合', m3b.exposedCount === 3 && m3b.allowlistManaged === true)
    poolT3.stop()
    poolT.setToolAllowlist('sess-TM', { action: 'resetAllowlist' })
  }
  // unity_pool_tool：清单 / 详情 / 未知工具
  const detList = poolT.toolDetail('sess-TM', {})
  check('v0.8.0 unity_pool_tool：无 name 返回清单（名字+一行描述+暴露+使用）', detList.count === ORDER_TOOLDEFS.length && detList.tools.every(t => typeof t.name === 'string' && typeof t.exposed === 'boolean' && typeof t.usage.count === 'number'), JSON.stringify(detList.tools[0]))
  const detOne = poolT.toolDetail('sess-TM', { name: 'gfind' })
  check('v0.8.0 unity_pool_tool：有 name 返回完整 description + inputSchema', detOne.name === 'gfind' && detOne.description === '自定义：场景查找' && detOne.inputSchema && typeof detOne.inputSchema === 'object' && detOne.usage.count === 2, JSON.stringify(detOne).slice(0, 200))
  let detUnknown = null
  try { poolT.toolDetail('sess-TM', { name: 'gfnid' }) } catch (err) { detUnknown = err.message }
  check('v0.8.0 unity_pool_tool：未知工具报错并给相似名', /不存在/.test(detUnknown || '') && /gfind/.test(detUnknown || ''), detUnknown)
  poolT.stop(); sT.close()
  fsp.rm(dataFile + '.sT', { force: true }).catch(() => {})
}

// ---------- 归档语义（v0.5.1）：实例掉线/域重载对绑定会话无感，仅「会话归档」才解绑 ----------
// 实例掉线/服务离线 → probe 不主动解绑（绑定保持）；真正的实例离线只在调用时由 proxyMcp
// 自动重连并在超时后返回失败原因；唯一自动解绑入口 = 会话归档（session/disposed → _onSessionDisposed）。
const instA = [
  { id: 'ProjK@kkkk1111', name: 'ProjK', hash: 'kkkk1111' },
  { id: 'ProjL@llll2222', name: 'ProjL', hash: 'llll2222' },
]
const sA = makeMcpServer(instA)
await sA.listen()
const poolA = createPool(ctx, {
  services: [{ id: 'SA', name: '服务A', url: 'http://127.0.0.1:' + sA.port() + '/mcp' }],
  dataFile: dataFile + '.sA',
  probeIntervalMs: 5000,
})
await poolA.probe()
await poolA.bind('sess-K', { instance: 'ProjK@kkkk1111' })
await poolA.bind('sess-L', { instance: 'ProjL@llll2222' })
check('绑定：sess-K → ProjK、sess-L → ProjL', poolA.bindingOf('sess-K')?.instanceId === 'ProjK@kkkk1111' && poolA.bindingOf('sess-L')?.instanceId === 'ProjL@llll2222')
// 实例掉线：移除 ProjK → probe → 不解绑（实例掉线对运行时会话无感）
instA.splice(0, 1)
await poolA.probe()
check('实例掉线 + 探测：sess-K 保持绑定（不主动解绑）', poolA.bindingOf('sess-K')?.instanceId === 'ProjK@kkkk1111', JSON.stringify(poolA.bindingOf('sess-K')))
check('实例掉线：view 显示实例消失（列表仅剩 ProjL）', poolA.view('sess-K').services[0].instances.length === 1 && poolA.view('sess-K').services[0].instances[0].id === 'ProjL@llll2222')
// 再移除 ProjL → probe → 仍不解绑
instA.splice(0, 1)
await poolA.probe()
check('实例全部掉线 + 探测：sess-L 仍绑定（不主动解绑）', poolA.bindingOf('sess-L')?.instanceId === 'ProjL@llll2222', JSON.stringify(poolA.bindingOf('sess-L')))
// 服务离线 → probe → 仍不解绑（服务离线对已绑定会话无感）
sA.setOffline(true)
await poolA.probe()
check('服务离线 + 探测：sess-L 仍绑定（不主动解绑）', poolA.bindingOf('sess-L')?.instanceId === 'ProjL@llll2222', JSON.stringify(poolA.bindingOf('sess-L')))
sA.setOffline(false)
// 发现失败（instancesValid=false）：保留上次列表，仍不解绑
sA.setFailInstances(true)
await poolA.probe()
check('发现失败：instancesValid=false', poolA.serviceById('SA').instancesValid === false)
check('发现失败：不误解绑', poolA.bindingOf('sess-L')?.instanceId === 'ProjL@llll2222')
sA.setFailInstances(false)
// 会话归档（session/disposed）→ 自动解绑该会话锁定的实例（唯一自动解绑入口）
poolA._onSessionDisposed({ id: 'sess-K' })
check('会话归档：sess-K 被自动解绑', poolA.bindingOf('sess-K') === null, JSON.stringify(poolA.bindingOf('sess-K')))
check('会话归档：sess-L 不受影响', poolA.bindingOf('sess-L')?.instanceId === 'ProjL@llll2222')
check('view.rules 反映 autoUnbindOnArchive + callReconnectTimeoutMs', (() => { const rv = poolA.view('sess-L').rules; return rv.autoUnbindOnArchive === true && typeof rv.callReconnectTimeoutMs === 'number' })())
poolA.stop()
sA.close()

// autoUnbindOnArchive=false：会话归档不解绑
const instB = [{ id: 'ProjM@mmmm3333', name: 'ProjM', hash: 'mmmm3333' }]
const sB = makeMcpServer(instB)
await sB.listen()
const poolB = createPool(ctx, {
  services: [{ id: 'SB', name: '服务B', url: 'http://127.0.0.1:' + sB.port() + '/mcp' }],
  dataFile: dataFile + '.sB',
  probeIntervalMs: 5000,
  autoUnbindOnArchive: false,
})
await poolB.probe()
await poolB.bind('sess-M', { instance: 'ProjM@mmmm3333' })
poolB._onSessionDisposed({ id: 'sess-M' })
check('autoUnbindOnArchive=false：会话归档不解绑', poolB.bindingOf('sess-M')?.instanceId === 'ProjM@mmmm3333', JSON.stringify(poolB.bindingOf('sess-M')))
check('autoUnbindOnArchive=false：view.rules 反映 false', poolB.view('sess-M').rules.autoUnbindOnArchive === false)
poolB.stop()
sB.close()

// 调用时实例离线：返回失败原因（不抛出），重连后调用成功（无感）
const instR = [{ id: 'ProjX@xxxx7777', name: 'ProjX', hash: 'xxxx7777' }]
const sR = makeMcpServer(instR)
await sR.listen()
const poolR = createPool(ctx, {
  services: [{ id: 'SR', name: '服务R', url: 'http://127.0.0.1:' + sR.port() + '/mcp' }],
  dataFile: dataFile + '.sR',
  probeIntervalMs: 5000,
  callReconnectTimeoutMs: 2000, // 缩短真实等待
})
await poolR.probe()
await poolR.bind('sess-X', { instance: 'ProjX@xxxx7777' })
check('绑定：sess-X → ProjX', poolR.bindingOf('sess-X')?.instanceId === 'ProjX@xxxx7777')
// 实例掉线 → 调用返回失败原因（不抛出）
instR.splice(0, 1)
let threwR = null
let rOut = null
try { rOut = await poolR.proxyMcp('sess-X', 'manage_scene', { action: 'get_hierarchy' }) } catch (e) { threwR = e.message }
check('调用时实例离线：返回失败原因（不抛出）', threwR === null && rOut && rOut.success === false && /实例不可用|重连超时|离线/.test(rOut.text || ''), JSON.stringify({ threwR, text: rOut && rOut.text }).slice(0, 300))
// 实例重连（恢复列表）+ 探测 → 再次调用成功（实例掉线对运行时会话无感）
instR.push({ id: 'ProjX@xxxx7777', name: 'ProjX', hash: 'xxxx7777' })
await poolR.probe()
const rOut2 = await poolR.proxyMcp('sess-X', 'manage_scene', { action: 'get_hierarchy' })
check('实例重连后调用成功（无感）', rOut2 && rOut2.success === true && rOut2.activeInstance === 'ProjX@xxxx7777', JSON.stringify(rOut2).slice(0, 200))
// view.rules 反映 callReconnectTimeoutMs
check('view.rules 反映 callReconnectTimeoutMs', (() => { const rv = poolR.view('sess-X').rules; return rv.callReconnectTimeoutMs === 2000 })())
poolR.stop()
sR.close()

// 供后续状态携带默认值检查使用的默认池
const poolA2 = createPool(ctx, {
  services: [{ id: 'SA', name: '服务A', url: 'http://127.0.0.1:9/mcp' }],
  dataFile: dataFile + '.sA2',
  probeIntervalMs: 5000,
})
// 默认全关：不显式传 state* → enabled=false，stateCarryEnabled=false，context 注入空串
check('状态携带：默认 stateEnabled=false', poolA2.cfg.stateEnabled === false)
check('状态携带：默认所有子开关 false', ['stateGameScreenshot','stateSceneScreenshot','stateSelection','stateUiSnapshot','stateSerialized','stateConsoleAll','stateConsoleSelected'].every(k => poolA2.cfg[k] === false), JSON.stringify(poolA2.cfg))
check('状态携带：stateCarryEnabled=false（全关）', poolA2.stateCarryEnabled('any') === false)
check('状态携带：context 注入空串（默认关）', poolA2.stateContextText('any') === '')

// 开启全部开关的池：mock S1 已支持 manage_camera 截图 / ui_snapshot / read_console / execute_code(Selection/Console) / components 资源
const sState = makeMcpServer([{ id: 'ProjM@mmmm3333', name: 'ProjM', hash: 'mmmm3333' }])
await sState.listen()
const stateDir = path.join(dir, 'state-carry')
const poolState = createPool(ctx, {
  services: [{ id: 'SS', name: '服务S', url: 'http://127.0.0.1:' + sState.port() + '/mcp' }],
  dataFile: dataFile + '.state',
  probeIntervalMs: 5000,
  stateEnabled: true,
  stateGameScreenshot: true,
  stateSceneScreenshot: true,
  stateSelection: true,
  stateUiSnapshot: true,
  stateSerialized: true,
  stateConsoleAll: true,
  stateConsoleSelected: true,
  stateRefreshMs: 5000,
  stateScreenshotMaxRes: 320,
  stateDir,
  stateMaxChars: 8000,
  stateSnapshotMaxChars: 4000,
  stateSnapshotStyle: 'map', // v0.5.9：本节专门测「地图形态」
  stateConsoleMaxChars: 6000,
  stateConsoleCount: 50,
})
await poolState.probe()
await poolState.bind('sess-S')
check('状态携带：绑定后 stateCarryEnabled=true', poolState.stateCarryEnabled('sess-S') === true)

// collectState 全项采集（bind 已触发过一次后台采集，轮询等其落定；再显式采一次刷新）
for (let i = 0; i < 60 && !poolState.stateCaches.has('sess-S'); i++) await new Promise(r => setTimeout(r, 50))
let cacheS = await poolState.collectState('sess-S')
if (!cacheS) { // 上轮采集仍持锁（并发极低，几乎不会走到）；再等一轮
  for (let i = 0; i < 60 && poolState._stateCollecting; i++) await new Promise(r => setTimeout(r, 50))
  cacheS = await poolState.collectState('sess-S')
}
check('状态携带：collectState 返回缓存', Boolean(cacheS) && Array.isArray(cacheS.entries) && cacheS.entries.length >= 7, JSON.stringify(cacheS && cacheS.entries && cacheS.entries.map(e => e.key)).slice(0, 300))
const byKey = Object.fromEntries((cacheS?.entries || []).map(e => [e.key, e]))
check('状态携带：Game 截图成功且落盘', byKey.gameShot && byKey.gameShot.ok === true && byKey.gameShot.file && byKey.gameShot.file.endsWith('game.png'), JSON.stringify(byKey.gameShot))
check('状态携带：Scene 截图成功且落盘', byKey.sceneShot && byKey.sceneShot.ok === true && byKey.sceneShot.file && byKey.sceneShot.file.endsWith('scene.png'), JSON.stringify(byKey.sceneShot))
check('状态携带：选中项包含 Cube', byKey.selection && byKey.selection.ok === true && /Cube/.test(byKey.selection.text), JSON.stringify(byKey.selection).slice(0, 200))
check('状态携带：ui-snapshot 含节点树', byKey.uiSnapshot && byKey.uiSnapshot.ok === true && /UI Snapshot/.test(byKey.uiSnapshot.text || ''), JSON.stringify(byKey.uiSnapshot).slice(0, 200))
check('状态携带：ui-snapshot 含引用明细（Refs/Backrefs 可见）', byKey.uiSnapshot && /Refs \(outgoing\):/.test(byKey.uiSnapshot.text || '') && /Cube\.Comp\.fieldA/.test(byKey.uiSnapshot.text || '') && /Backrefs \(incoming/.test(byKey.uiSnapshot.text || ''), JSON.stringify(byKey.uiSnapshot).slice(0, 300))
// v0.4.1 规则压缩（2026-08-20 用户要求提信息密度）：树去 rect、(inactive) 聚合、重复子树占位、Refs 同源聚合
const snapTxt = (byKey.uiSnapshot && byKey.uiSnapshot.text) || ''
check('压缩：树已去掉 rect 坐标', !/rect:\[/.test(snapTxt), snapTxt.slice(0, 200))
check('压缩：未激活聚合（头部声明，行内无 (inactive)）', /inactive 标记已省略/.test(snapTxt) && !/\(inactive\)/.test(snapTxt), snapTxt.slice(0, 200))
check('压缩：重复子树聚合占位（Template 只保留一份）', /重复子树/.test(snapTxt), snapTxt.slice(0, 300))
check('压缩：名字数字归一聚合（label_0_1 同构被占位，label_0_0 保留）', /label_0_0/.test(snapTxt) && !/label_0_1/.test(snapTxt), snapTxt.slice(0, 300))
check('压缩：Refs 同源聚合（fieldB 不再重复来源前缀）', /fieldB -> \[109\] TargetB/.test(snapTxt) && !/\[101\] Cube\.Comp\.fieldB/.test(snapTxt), snapTxt.slice(0, 400))
check('压缩：Refs 连续相同行合并 ×N（fieldC ×2）', /fieldC -> \[111\] TargetC ×2/.test(snapTxt), snapTxt.slice(0, 400))
check('压缩：Backrefs 同目标合并为逗号列表', /\[102\] <- \[101\] Cube\.Comp\.fieldA, \[104\] Viewport\.Image\.m_Sprite/.test(snapTxt), snapTxt.slice(0, 400))
// ui_snapshot 必须包含未激活物体（选中项常是隐藏 UI 面板；false 会返回 0 nodes 空快照——2026-08-20 实测）
const snapCall = sState.calls.find(c => c.tool === 'ui_snapshot')
check('状态携带：ui_snapshot 调用含 include_inactive=true', Boolean(snapCall) && snapCall.args.include_inactive === true, JSON.stringify(snapCall && snapCall.args))
check('状态携带：ui_snapshot 调用含 names_in_refs=true（引用带名字）', Boolean(snapCall) && snapCall.args.names_in_refs === true, JSON.stringify(snapCall && snapCall.args))
check('状态携带：ui_snapshot 缓存优先（force_refresh=false，不再每次全量重扫）', Boolean(snapCall) && snapCall.args.force_refresh === false, JSON.stringify(snapCall && snapCall.args))
check('状态携带：序列化字段含组件与字段数', byKey.serialized && byKey.serialized.ok === true && /BoxCollider/.test(byKey.serialized.text || '') && /组件数 2/.test(byKey.serialized.text || ''), JSON.stringify(byKey.serialized).slice(0, 200))
check('状态携带：Console 全文含 mock 日志', byKey.consoleAll && byKey.consoleAll.ok === true && /mock console line 1/.test(byKey.consoleAll.text || ''), JSON.stringify(byKey.consoleAll).slice(0, 200))
check('状态携带：Console 选中条目含 ACTIVE_TEXT', byKey.consoleSelected && byKey.consoleSelected.ok === true && /ACTIVE_TEXT/.test(byKey.consoleSelected.text || ''), JSON.stringify(byKey.consoleSelected).slice(0, 200))
// v0.5.9：Console 栈压缩（过滤引擎/包内部行 + 同栈层只留一次 + 省略计数）
const selTxt = (byKey.consoleSelected && byKey.consoleSelected.text) || ''
check('★ Console 栈压缩：过滤引擎/第三方包内部栈帧',
  !/UnityEngine\.Debug:Log|UnityEngine\.Events\.UnityEvent|TMPro\.TMP_Dropdown|PackageCache/.test(selTxt), selTxt.slice(0, 320))
check('★ Console 栈压缩：保留业务栈帧并标注省略行数',
  /Assets\/Script\/Test\.cs:88/.test(selTxt) && /~（省略 \d+ 行通用\/重复栈）/.test(selTxt), selTxt.slice(0, 400))

// ---- 快照地图模式（v0.4.1）：Library JSON 生成分层地图（概览/分支/业务引用/锚点/定位） ----
const mapFile = path.join(dir, 'snap-map.json')
// v0.5.9 增补：一个 List 字段（SoftKeyboard.data -> 10 个 Key）+ 10 个同族锚点（Key_*），
// 用来回归「同一字段多条折叠为 N 项」「同族锚点合并为 Key_* ×N」——此前会各占一行把预算吃光。
const keyNodes = Array.from({ length: 10 }, (_, i) => ({
  id: 110 + i, name: 'Key_' + (i + 1), parentId: 109,
  path: '外部Canvas/设备健康度/软键盘/Key_' + (i + 1), active: true, components: ['SoftKeyboardKey'],
}))
const keyListRefs = keyNodes.map(n => ({
  sourceId: 109, sourceComponent: 'SoftKeyboard', field: 'data',
  targetId: n.id, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: n.id,
}))
const keyNoiseRefs = keyNodes.flatMap(n => Array.from({ length: 5 }, () => ({
  sourceId: n.id, sourceComponent: 'SoftKeyboardKey', field: 'm_Font',
  targetId: 200, targetType: 'Font', targetKind: 'Asset', targetGoId: 0,
})))
await fsp.writeFile(mapFile, JSON.stringify({
  version: '1.0', generatedAt: new Date().toISOString(),
  roots: [101],
  nodes: [
    { id: 101, name: '设备健康度', parentId: 0, path: '外部Canvas/设备健康度', active: true, components: [] },
    { id: 102, name: 'Btn详情', parentId: 101, path: '外部Canvas/设备健康度/Btn详情', active: true, components: ['Image', 'Button'] },
    { id: 103, name: 'BarChart', parentId: 101, path: '外部Canvas/设备健康度/BarChart', active: true, components: ['BarChart', 'TSViewPanel'], prefabPath: 'Assets/Prefabs/BarChart.prefab', isPrefabInstanceRoot: true, prefabOverrides: true },
    { id: 104, name: 'painter_0', parentId: 103, path: '外部Canvas/设备健康度/BarChart/painter_0', active: true, components: ['Painter'], added: true },
    { id: 105, name: 'painter_1', parentId: 103, path: '外部Canvas/设备健康度/BarChart/painter_1', active: false, components: ['Painter'] },
    { id: 106, name: 'popup', parentId: 101, path: '外部Canvas/设备健康度/popup', active: true, components: ['HealthPopupController'] },
    { id: 107, name: 'text', parentId: 106, path: '外部Canvas/设备健康度/popup/text', active: true, components: ['Text'] },
    { id: 109, name: '软键盘', parentId: 101, path: '外部Canvas/设备健康度/软键盘', active: true, components: ['SoftKeyboard'] },
    ...keyNodes,
    // v0.5.9：4 个同族同规模分支（painter_2..5）→ 分支索引应合并成 painter_* ×4
    { id: 120, name: 'painter_2', parentId: 101, path: '外部Canvas/设备健康度/painter_2', active: true, components: ['Painter'] },
    { id: 121, name: 'painter_3', parentId: 101, path: '外部Canvas/设备健康度/painter_3', active: true, components: ['Painter'] },
    { id: 122, name: 'painter_4', parentId: 101, path: '外部Canvas/设备健康度/painter_4', active: true, components: ['Painter'] },
    { id: 123, name: 'painter_5', parentId: 101, path: '外部Canvas/设备健康度/painter_5', active: true, components: ['Painter'] },
    // v0.5.9：深层锚点（父 popup 下两层）→ 锚点行应带「@相对根路径」
    { id: 130, name: 'DeepChart', parentId: 106, path: '外部Canvas/设备健康度/popup/DeepChart', active: true, components: ['DeepPanel'] },
  ],
  refs: [
    { sourceId: 103, sourceComponent: 'BarChart', field: 'm_Font', targetId: 200, targetType: 'Font', targetKind: 'Asset', targetGoId: 0 },
    { sourceId: 103, sourceComponent: 'BarChart', field: 'm_Font', targetId: 200, targetType: 'Font', targetKind: 'Asset', targetGoId: 0 },
    { sourceId: 103, sourceComponent: 'BarChart', field: 'm_Font', targetId: 200, targetType: 'Font', targetKind: 'Asset', targetGoId: 0 },
    { sourceId: 106, sourceComponent: 'HealthPopupController', field: 'barNotifier', targetId: 108, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: 108 },
    { sourceId: 106, sourceComponent: 'HealthPopupController', field: 'btnClose', targetId: 102, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: 102 },
    { sourceId: 102, sourceComponent: 'Button', field: 'm_OnClick[0]', targetId: 106, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: 106, method: 'SetActive' },
    ...keyListRefs,
    ...keyNoiseRefs,
    // 深层锚点的 5 条出引用（R>=5 才会进锚点）
    { sourceId: 130, sourceComponent: 'DeepPanel', field: 'slot0', targetId: 107, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: 107 },
    { sourceId: 130, sourceComponent: 'DeepPanel', field: 'slot1', targetId: 107, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: 107 },
    { sourceId: 130, sourceComponent: 'DeepPanel', field: 'slot2', targetId: 107, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: 107 },
    { sourceId: 130, sourceComponent: 'DeepPanel', field: 'slot3', targetId: 107, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: 107 },
    { sourceId: 130, sourceComponent: 'DeepPanel', field: 'slot4', targetId: 107, targetType: 'GameObject', targetKind: 'GameObject', targetGoId: 107 },
  ],
}, null, 2))
sState.setSnapshotFile(mapFile)
for (let i = 0; i < 60 && poolState._stateCollecting; i++) await new Promise(r => setTimeout(r, 50))
let cacheMap = await poolState.collectState('sess-S')
if (!cacheMap) { for (let i = 0; i < 60 && poolState._stateCollecting; i++) await new Promise(r => setTimeout(r, 50)); cacheMap = await poolState.collectState('sess-S') }
const mapTxt = ((cacheMap?.entries || []).find(e => e.key === 'uiSnapshot') || {}).text || ''
check('地图：注入为分层地图（头/根/分支/业务引用/锚点/定位）', /UI Snapshot 地图/.test(mapTxt) && /根: \[101\]设备健康度/.test(mapTxt) && /分支/.test(mapTxt) && /业务引用/.test(mapTxt) && /锚点/.test(mapTxt) && /定位: /.test(mapTxt), mapTxt.slice(0, 300))
check('地图：分支索引含节点数与自定义组件', /BarChart \[3 节点 R:3\]/.test(mapTxt) && /BarChart,Painter,TSViewPanel/.test(mapTxt), mapTxt.slice(0, 400))
check('★ 地图：根带 Hierarchy 路径（快照物体的路由，便于定位）',
  /路径: 外部Canvas\/设备健康度/.test(mapTxt), mapTxt.split('\n').slice(0, 4).join(' | '))
check('★ 地图：深层锚点带 @相对根路径（直接子级不写）',
  /\[130\] DeepChart \(DeepPanel\) R:5 B:0 @popup\/DeepChart/.test(mapTxt) && !/\[106\] popup .*@/.test(mapTxt),
  (mapTxt.match(/^.*DeepChart.*$/gm) || []).join(' | ').slice(0, 240))
check('地图：业务引用含自定义字段与 m_OnClick', /\.barNotifier\s+->/.test(mapTxt) && /\.m_OnClick\[0\]\s+->.*SetActive/.test(mapTxt), mapTxt.slice(0, 500))
check('地图：资源/自引用噪音聚合（m_Font ×3 不逐条）', /资源\/自引用聚合/.test(mapTxt) && /BarChart\.m_Font ×3/.test(mapTxt) && !/m_Font -> /.test(mapTxt), mapTxt.slice(0, 600))
check('地图：锚点含高价值/自定义组件节点', /\[103\] BarChart/.test(mapTxt) && /\[106\] popup/.test(mapTxt), mapTxt.slice(0, 600))
// v0.5.9：信息密度——List 字段折叠 + 同族锚点合并（用户反馈「一个 list 拆成几十行」）
check('★ 地图：List 字段引用折叠为「N 项」（不再一行一条）',
  /SoftKeyboard\.data\s+->\s+10 项 \[Key_1, Key_2, Key_3, Key_4, …/.test(mapTxt) && !/SoftKeyboard\.data -> \[Key_1\]/.test(mapTxt),
  (mapTxt.match(/SoftKeyboard\.data[^\n]*/g) || []).join(' | ').slice(0, 300))
check('★ 地图：同一来源物只写一次（物体行 → 组件行 → .字段行，三层缩进）',
  /^- \[106\]popup\n {4}HealthPopupController\n {8}\.barNotifier\s+->/m.test(mapTxt)
  && /^ {8}\.btnClose\s+->/m.test(mapTxt)
  && !/\[106\]popup\.HealthPopupController/.test(mapTxt),
  (mapTxt.match(/^.*popup.*$/gm) || []).concat(mapTxt.match(/^ {4,8}\..*$/gm) || []).join(' | ').slice(0, 320))
check('★ 地图：同族锚点合并为「Key_* ×N」（不逐个键位占行）',
  /Key_\* \(SoftKeyboardKey\) R:5 B:1 ×10/.test(mapTxt) && !/\[110\] Key_1 \(SoftKeyboardKey\)/.test(mapTxt),
  (mapTxt.match(/Key_[^\n]*/g) || []).join(' | ').slice(0, 300))
check('★ 地图：同族同规模分支合并（painter_* ×N，不逐个占行）',
  /painter_\* \[1 节点 R:0\] \| Painter ×4/.test(mapTxt) && !/\[120\] painter_2/.test(mapTxt),
  (mapTxt.match(/^.*painter.*$/gm) || []).join(' | ').slice(0, 300))
sState.setSnapshotFile(null)

// ---- v0.5.9：tree 形态（Hierarchy 式缩进树，默认形态；用户口径「跟 Hierarchy 差不多」） ----
{
  const savedStyle = poolState.cfg.stateSnapshotStyle
  poolState.cfg.stateSnapshotStyle = 'tree'
  sState.setSnapshotFile(mapFile)
  const cacheTree = await poolState.collectState('sess-S')
  const treeTxt = ((cacheTree?.entries || []).find(e => e.key === 'uiSnapshot') || {}).text || ''
  check('★ 树：Hierarchy 式缩进（根 0 / 子 2 空格 / 孙 4 空格）',
    /^# UI 层级/m.test(treeTxt) && /^- 设备健康度$/m.test(treeTxt)
    && /^ {2}- BarChart(?: |$)/m.test(treeTxt) && /^ {4}- painter_0(?: |$)/m.test(treeTxt),
    treeTxt.slice(0, 320))
  check('★ 树：不带实例 id（纯层级名字，跟 Hierarchy 一致）', !/\[-?\d+\]/.test(treeTxt), treeTxt.slice(0, 240))
  check('树：未激活节点用 · 标记（省预算）', /^ {4}- ·painter_1$/m.test(treeTxt), treeTxt.slice(0, 320))
  check('树：根带 Hierarchy 路径', /^根路径: 外部Canvas\/设备健康度$/m.test(treeTxt), treeTxt.split('\n').slice(0, 3).join(' | '))
  check('★ 树：预制体实例标 [P:asset 路径+]（对齐 Hierarchy 的预制体图标/加号）',
    /^ {2}- BarChart \[P:Assets\/Prefabs\/BarChart\.prefab\+\]$/m.test(treeTxt), treeTxt.slice(0, 360))
  check('★ 树：预制体实例内新增子物体标 +', /^ {4}- painter_0 \+$/m.test(treeTxt), treeTxt.slice(0, 360))
  // 截断：预算很小的时候只显示前 N 个并标注
  const savedMax = poolState.cfg.stateSnapshotMaxChars
  poolState.cfg.stateSnapshotMaxChars = 420
  const cacheTrunc = await poolState.collectState('sess-S')
  const truncTxt = ((cacheTrunc?.entries || []).find(e => e.key === 'uiSnapshot') || {}).text || ''
  check('树：超预算截断并标注（显示 X/Y 节点）', /…\[已截断：显示 \d+\/\d+ 节点/.test(truncTxt), JSON.stringify(truncTxt))
  poolState.cfg.stateSnapshotMaxChars = savedMax
  poolState.cfg.stateSnapshotStyle = savedStyle
  sState.setSnapshotFile(null)
}

// ---- v0.5.9：实例ID前缀压缩（同快照 id 共享长前缀 → 声明一次，逐行只写后缀） ----
{
  const mapFile2 = path.join(dir, 'snap-map-prefix.json')
  await fsp.writeFile(mapFile2, JSON.stringify({
    version: '1.0', roots: [-22639716],
    nodes: [
      { id: -22639716, name: 'b4', parentId: 0, path: 'Canvas/b4', active: true, components: [] },
      { id: -22639718, name: 'label', parentId: -22639716, path: 'Canvas/b4/label', active: true, components: [] },
      { id: -22639720, name: 'axis_x', parentId: -22639716, path: 'Canvas/b4/axis_x', active: true, components: [] },
    ],
    refs: [
      { sourceId: -22639716, sourceComponent: 'BMTBFPanel', field: 'barChart', targetId: -22639718, targetKind: 'GameObject', targetGoId: -22639718 },
    ],
  }, null, 2))
  sState.setSnapshotFile(mapFile2)
  const cachePrefixed = await poolState.collectState('sess-S')
  const prefixedTxt = ((cachePrefixed?.entries || []).find(e => e.key === 'uiSnapshot') || {}).text || ''
  check('★ 地图：ID 前缀只声明一次（下文 [x] = 前缀+x）', /ID 前缀: -226397（/.test(prefixedTxt), prefixedTxt.slice(0, 200))
  check('★ 地图：各行 ID 只写后缀（可逆：前缀+后缀=完整实例ID）',
    /根: \[16\]b4/.test(prefixedTxt) && /- \[16\]b4/.test(prefixedTxt) && /- \[18\] label/.test(prefixedTxt) && /- \[20\] axis_x/.test(prefixedTxt),
    prefixedTxt.slice(0, 400))
  sState.setSnapshotFile(null)
}

// ---- v0.5.9：忙时不再跳过 —— 手动「采集」在 Unity 读条期间照常执行 ----
// 旧行为（v0.4.1）：probe 到 busy 就整轮 return null → 勾了开关却什么都没注入且无声。
// 新行为：采集只由显式动作触发，用户点了「采集」就必须拿到结果（各项独立容错）。
const sBusy = makeMcpServer([{ id: 'ProjB2@bbbb3333', name: 'ProjB2', hash: 'bbbb3333' }], { busyPattern: [true, true, false] })
await sBusy.listen()
const poolBusy = createPool(ctx, {
  services: [{ id: 'SB', name: '服务B', url: 'http://127.0.0.1:' + sBusy.port() + '/mcp' }],
  dataFile: dataFile + '.busy',
  probeIntervalMs: 5000,
  stateEnabled: true,
  stateSelection: true,
})
await poolBusy.probe()
await poolBusy.bind('sess-B')
check('忙时采集：绑定后不再自动采集（缓存仍为空）', !poolBusy.stateCaches.get('sess-B'), JSON.stringify(poolBusy.stateCaches.get('sess-B')))
const busyCache = await poolBusy.collectState('sess-B')
check('忙时采集：Unity 读条期间手动采集照常返回结果（不再整轮静默丢弃）',
  busyCache !== null && Array.isArray(busyCache.entries) && busyCache.entries.length > 0, JSON.stringify(busyCache).slice(0, 240))
check('忙时采集：忙 ≠ 不采集，选中项仍按开关采到',
  (busyCache.entries || []).some(e => e.key === 'selection' && e.ok === true), JSON.stringify(busyCache.entries || []).slice(0, 240))
poolBusy.stop(); sBusy.close()
fsp.rm(dataFile + '.busy', { force: true }).catch(() => {})

// 截图 PNG 实际落盘且是合法 PNG
const fsState = await import('node:fs')
const gamePng = byKey.gameShot && byKey.gameShot.file ? byKey.gameShot.file : path.join(stateDir, 'sess-S', 'game.png')
const pngBuf = fsState.readFileSync(gamePng)
check('状态携带：截图文件为合法 PNG（魔数）', pngBuf.length > 8 && pngBuf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', pngBuf.length + ' bytes')

// stateContextText：缓存注入文本（同步，含截图路径）
const ctxText = poolState.stateContextText('sess-S')
check('状态携带：context 文本含 unity_pool_state 标记', ctxText.includes('<unity_pool_state>') && ctxText.includes('</unity_pool_state>'))
check('状态携带：context 文本含 Game 截图路径与 read_image 提示', /Game 视图截图/.test(ctxText) && /read_image/.test(ctxText), ctxText.slice(0, 300))
check('状态携带：context 文本含选中项/序列化/Console 各段', /当前选中项/.test(ctxText) && /选中物体序列化字段/.test(ctxText) && /Console 全文/.test(ctxText) && /Console 选中条目/.test(ctxText), ctxText.slice(0, 400))

// 截图按需采集（v0.4.1）：后台轮询跳过截图（截图闪 Unity 窗口/任务栏提醒）；完整采集才含截图。
// 注意：stateContextText 可能已触发异步截图补采（截图过期时），这里再显式做一轮完整采集拿含截图的缓存。
const cacheSkip = await poolState.collectState('sess-S', { skipScreenshots: true })
const byKeySkip = Object.fromEntries((cacheSkip?.entries || []).map(e => [e.key, e]))
check('截图按需采集：skipScreenshots 轮询不含截图条目', Boolean(cacheSkip) && !byKeySkip.gameShot && !byKeySkip.sceneShot && byKeySkip.selection && byKeySkip.consoleAll, 'keys=' + Object.keys(byKeySkip).join(','))
check('截图按需采集：view.state 含 screenshotStaleMs', poolState.view('sess-S').state.screenshotStaleMs === 10000, JSON.stringify(poolState.view('sess-S').state.screenshotStaleMs))
// 完整采集（含截图）恢复缓存，供后续断言使用
await new Promise(r => setTimeout(r, 100))
let cacheFull = await poolState.collectState('sess-S')
if (!cacheFull) { for (let i = 0; i < 60 && poolState._stateCollecting; i++) await new Promise(r => setTimeout(r, 50)); cacheFull = await poolState.collectState('sess-S') }
check('截图按需采集：完整采集恢复截图条目', Boolean(cacheFull) && cacheFull.entries.some(e => e.key === 'gameShot' && e.ok), JSON.stringify(cacheFull && cacheFull.entries.map(e => e.key)))

// 防超长：stateMaxChars=40 → 选中项被截断并标注
const poolTiny = createPool(ctx, {
  services: [{ id: 'ST', name: '服务T', url: 'http://127.0.0.1:' + sState.port() + '/mcp' }],
  dataFile: dataFile + '.tiny',
  probeIntervalMs: 5000,
  stateEnabled: true,
  stateSelection: true,
  stateMaxChars: 40,
})
await poolTiny.probe()
await poolTiny.bind('sess-T2')
for (let i = 0; i < 60 && !poolTiny.stateCaches.has('sess-T2'); i++) await new Promise(r => setTimeout(r, 50))
let cacheTiny = await poolTiny.collectState('sess-T2')
if (!cacheTiny) {
  for (let i = 0; i < 60 && poolTiny._stateCollecting; i++) await new Promise(r => setTimeout(r, 50))
  cacheTiny = await poolTiny.collectState('sess-T2')
}
const tinySel = cacheTiny.entries.find(e => e.key === 'selection')
check('防超长：stateMaxChars=40 截断并标注', tinySel.ok === true && /已截断/.test(tinySel.text || '') && tinySel.text.length < 120, JSON.stringify(tinySel).slice(0, 200))
check('防超长：context 注入截断文本', /已截断/.test(poolTiny.stateContextText('sess-T2')))

// 运行时开关切换（state-switch 同款方法；v0.4.2 按会话独立，签名带 sessionId）
check('状态开关：setStateSwitch 关闭总开关后 context 空串', (poolTiny.setStateSwitch('sess-T2', 'stateEnabled', false), poolTiny.stateContextText('sess-T2') === ''))
check('状态开关：setStateSwitch 重新开启', (poolTiny.setStateSwitch('sess-T2', 'stateEnabled', true), poolTiny.stateContextText('sess-T2') !== ''))
check('状态开关：setStateSwitch 未知 key 拒绝', (() => { try { poolTiny.setStateSwitch('sess-T2', 'nope', true); return false } catch { return true } })())
check('状态开关：setStateSwitch 缺 sessionId 拒绝', (() => { try { poolTiny.setStateSwitch('', 'stateEnabled', true); return false } catch { return true } })())
check('状态开关：switchLog 记录写入流水（含会话）', Array.isArray(poolTiny.stateSwitchLog) && poolTiny.stateSwitchLog.some(e => e.key === 'stateEnabled' && e.value === true && e.sessionId === 'sess-T2') && poolTiny.stateSwitchLog.length <= 40)
// v0.4.2 per-session：sess-T2 关闭总开关不影响其他会话（sess-T 的 cfg 默认层与 per-session 层）
check('状态开关：per-session 隔离——T2 关总开关不影响 T', (poolTiny.setStateSwitch('sess-T2', 'stateEnabled', false), poolTiny.getStateSwitches('sess-T2').stateEnabled === false && poolTiny.stateCarryEnabled('sess-T') === true))
check('状态开关：per-session 隔离——T 切 selection 只影响自己（T2 的 stateEnabled 仍 false、selection 走 cfg 默认）', (poolTiny.setStateSwitch('sess-T', 'stateSelection', true), poolTiny.getStateSwitches('sess-T').stateSelection === true && poolTiny.getStateSwitches('sess-T2').stateEnabled === false && poolTiny.getStateSwitches('sess-T2').stateSelection === true))

// 单项失败不阻断：ui_snapshot 工具未注册（调用失败）→ 该项 error，其余照常
const sNoSnap = makeMcpServer([{ id: 'ProjN@nnnn4444', name: 'ProjN', hash: 'nnnn4444' }], { failTool: 'ui_snapshot' })
await sNoSnap.listen()
const poolNoSnap = createPool(ctx, {
  services: [{ id: 'SN', name: '服务N', url: 'http://127.0.0.1:' + sNoSnap.port() + '/mcp' }],
  dataFile: dataFile + '.nosnap',
  probeIntervalMs: 5000,
  stateEnabled: true,
  stateSelection: true,
  stateUiSnapshot: true,
})
await poolNoSnap.probe()
await poolNoSnap.bind('sess-N')
for (let i = 0; i < 60 && !poolNoSnap.stateCaches.has('sess-N'); i++) await new Promise(r => setTimeout(r, 50))
let cacheN = await poolNoSnap.collectState('sess-N')
if (!cacheN) {
  for (let i = 0; i < 60 && poolNoSnap._stateCollecting; i++) await new Promise(r => setTimeout(r, 50))
  cacheN = await poolNoSnap.collectState('sess-N')
}
const nSnap = cacheN.entries.find(e => e.key === 'uiSnapshot')
const nSel = cacheN.entries.find(e => e.key === 'selection')
check('单项失败不阻断：ui-snapshot 采集失败标注', nSnap && nSnap.ok === false && /tool boom/.test(nSnap.error || ''), JSON.stringify(nSnap))
check('单项失败不阻断：失败项进 context 文本', /采集失败/.test(poolNoSnap.stateContextText('sess-N')))
check('单项失败不阻断：选中项仍成功', nSel && nSel.ok === true, JSON.stringify(nSel))

// 选中项非 GameObject（如 Project 资产）：失败信息必须附带选中项摘要（注入块直接可见“选中了什么”）
sNoSnap.setSelectionResult('count=1\n- SomeTexture | type=Texture2D')
await new Promise(r => setTimeout(r, 100))
let cacheN2 = await poolNoSnap.collectState('sess-N')
if (!cacheN2) {
  for (let i = 0; i < 60 && poolNoSnap._stateCollecting; i++) await new Promise(r => setTimeout(r, 50))
  cacheN2 = await poolNoSnap.collectState('sess-N')
}
const nSnap2 = cacheN2.entries.find(e => e.key === 'uiSnapshot')
check('非 GameObject 选中项：失败信息附带选中项摘要', nSnap2 && nSnap2.ok === false && /选中项：/.test(nSnap2.error || '') && /SomeTexture/.test(nSnap2.error || ''), JSON.stringify(nSnap2))

// 未绑定会话：collectState 返回 null
check('状态携带：未绑定会话采集返回 null', (await poolState.collectState('sess-UNBOUND')) === null)

// apply() 装配：注册 unity-pool:state context + unity_pool_state 工具 + HTTP API
const stateCtx = promptContexts.find(c => c.name === 'unity-pool:state')
check('apply：注册状态 context（text 为函数）', Boolean(stateCtx) && typeof stateCtx.text === 'function')
check('apply：注册 unity_pool_state 工具', registered.some(t => t.name === 'unity_pool_state'))
check('apply：默认关时状态 context 注入空串', stateCtx.text({ agent: { id: 'sess-T', session: { id: 'sess-T' } } }) === '')
// HTTP /api/config 返回 state 字段
{
  const res = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/config'), res)
  const pb = JSON.parse(res._out.body)
  check('HTTP /api/config 返回 state 开关', pb.ok === true && pb.value.state && pb.value.state.enabled === false && pb.value.state.selection === false)
}
// HTTP /api/state 返回缓存
{
  const res = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/state?sessionId=sess-T'), res)
  const pb = JSON.parse(res._out.body)
  check('HTTP GET /api/state 返回 cache/view', pb.ok === true && pb.value.view && typeof pb.value.sessionId === 'string')
}

// ---------- v0.4.0 UX：每回合状态只注入一次（同回合共享同一 turn 信号） ----------
{
  // fakeRes 变体：end() 时 resolve，用于异步 POST 断言
  function pRes() {
    const out = { status: 0, body: '' }
    let resolveEnd
    const done = new Promise(r => { resolveEnd = r })
    const res = { writeHead(s) { out.status = s; return this }, end(b) { out.body = String(b); resolveEnd(out); return this }, _out: out }
    return { res, done }
  }
  async function postJson(url, body) {
    const { res, done } = pRes()
    const req = fakeReq('POST', url, body)
    handler(req, res) // 先挂 readJson 监听，再发 data/end
    req._emit('data', Buffer.from(JSON.stringify(body)))
    req._emit('end')
    await done
    return JSON.parse(res._out.body)
  }
  // 归档测试把 sess-T 解绑了，且池未重新探测（ProjB 不在缓存），改绑仍在列表的 ProjA
  const rebind = await bindTool.execute({ instance: 'ProjA@aaaa1111' }, { agent: { id: 'sess-T' } })
  check('状态注入：重新绑定 sess-T', rebind.instanceId === 'ProjA@aaaa1111')
  const rA = await postJson('/unity-pool/api/state-switch', { sessionId: 'sess-T', key: 'stateEnabled', value: true })
  const rB = await postJson('/unity-pool/api/state-switch', { sessionId: 'sess-T', key: 'stateSelection', value: true })
  check('状态开关：HTTP 切换总开关+子项成功', rA.ok === true && rB.ok === true && rB.value.state.enabled === true && rB.value.state.switches.stateSelection === true)
  // v0.5.9：采集改为**手动**（「采集」按钮 → POST /api/state-refresh），不再有自动采集入口。
  // 这里直接打手动采集接口把缓存填上（等价用户在 dock 上点一次「采集」）。
  const rCollect = await postJson('/unity-pool/api/state-refresh', { sessionId: 'sess-T' })
  const resAfter = fakeRes()
  await handler(fakeReq('GET', '/unity-pool/api/state?sessionId=sess-T'), resAfter)
  const pbAfter = JSON.parse(resAfter._out.body)
  const ready = !!(pbAfter.value && pbAfter.value.view && pbAfter.value.view.state && pbAfter.value.view.state.cache
    && Array.isArray(pbAfter.value.view.state.cache.entries) && pbAfter.value.view.state.cache.entries.length > 0)
  check('状态注入：手动「采集」把缓存填上（不再依赖自动采集）', rCollect.ok === true && ready, JSON.stringify({ ok: rCollect.ok, ready }).slice(0, 200))
  check('状态注入：view.state.injectText = 下一条消息将注入的上下文原文（非空且含状态块）',
    typeof pbAfter.value.view.state.injectText === 'string'
    && pbAfter.value.view.state.injectText.includes('<unity_pool_state>'), String(pbAfter.value.view.state.injectText || '').slice(0, 120))
  check('状态注入：手动采集入口未绑定时明确报错（不假装成功）', (await postJson('/unity-pool/api/state-refresh', { sessionId: 'sess-NOBIND' })).ok === false)
  const mkAgent = function (turn) {
    return { agent: { id: 'sess-T', session: { id: 'sess-T', events: turn > 0 ? [{ type: 'turn/start', data: { turn } }] : [] } } }
  }
  // v0.4.1：注入策略改为「每步返回相同状态块文本」（不再 stateInjectOnce 每回合一次）——
  // 去重交给宿主整段 runtime-context 去重（内容未变不注入）；这里断言：任何 step 调用都返回完整状态块
  const once1 = stateCtx.text(mkAgent(5))
  const once2 = stateCtx.text(mkAgent(5))
  check('状态注入：任意 request 携带状态块', once1.includes('<unity_pool_state>') && once1.includes('Unity 状态（'))
  check('状态注入：同回合后续 request 返回相同状态块（供宿主整段去重）', once2 === once1 && once2.includes('<unity_pool_state>'))
  // v0.5.9：状态块现在**带采集时刻**（手动采集才变 → 不影响宿主去重），旧断言「不含时间戳」改为正向断言。
  check('状态注入：状态块带手动采集时刻（仅采集才变，不破坏宿主整段去重）',
    /采集于 \d{2}:\d{2}:\d{2}/.test(once1) && once2 === once1)
  check('状态注入：stateTurnOf 读 turn/start 回合号', poolState.stateTurnOf({ session: { events: [{ type: 'turn/start', data: { turn: 9 } }] } }) === 9)
  check('状态注入：stateTurnOf 无 events 返回 -1', poolState.stateTurnOf({ session: {} }) === -1)
  check('状态注入：stateTurnOf 空事件表返回 0', poolState.stateTurnOf({ session: { events: [] } }) === 0)

  // v0.4.1 回合缓存（2026-08-20 用户纠正设计）：同回合内 Unity 状态变化不得改变注入文本——
  // 用户反复选中物体检查时，回合内每步都返回首步的同一份状态块 → 宿主整段去重零注入；新回合才重新生成。
  // 注：状态注入走 apply 池（sess-T 绑定在 apply 池，其服务是 s1）；无后台轮询（v0.4.1），
  // 换选中后通过 /api/state-refresh 手动触发采集更新缓存（模拟消息驱动采集）。
  s1.setSelectionResult('count=1\n- OtherCube | type=GameObject | id=-202 | path=Root/Other')
  const rRefresh = await postJson('/unity-pool/api/state-refresh', { sessionId: 'sess-T' })
  check('状态注入：state-refresh 手动触发采集成功', rRefresh.ok === true && rRefresh.value && rRefresh.value.cache, JSON.stringify(rRefresh).slice(0, 200))
  const once5 = stateCtx.text(mkAgent(5)) // 同回合（turn 5）→ 必须返回首步缓存（回合号单调，回头访问旧回合）
  check('状态注入：★ 同回合内状态变化不改变注入文本（回合缓存，不再每步注入）', once5 === once1, once5 === once1 ? 'same' : 'CHANGED: ' + once5.slice(0, 120))
  const once6 = stateCtx.text(mkAgent(7)) // 新回合 → 重新生成并携带最新状态
  check('状态注入：新回合重新生成（携带最新状态 OtherCube）', once6 !== once1 && /OtherCube/.test(once6), once6.slice(0, 160))
  const once3 = stateCtx.text(mkAgent(6)) // 另一新回合 → 同样携带最新状态
  const once4 = stateCtx.text(mkAgent(0)) // 无回合号 → 每次重新生成
  check('状态注入：新回合同样返回状态块', once3.includes('<unity_pool_state>'))
  check('状态注入：无回合号同样返回状态块', once4.includes('<unity_pool_state>'))

  // 状态开关持久化（v0.4.1 起；v0.4.2 按会话）：setStateSwitch 写入 dataFile 的
  // stateSwitchesBySession[sessionId]，重建 pool 后该会话恢复上次设置（含"关"）；其他会话不受影响
  await postJson('/unity-pool/api/state-switch', { sessionId: 'sess-T', key: 'stateSelection', value: false })
  await postJson('/unity-pool/api/state-switch', { sessionId: 'sess-T', key: 'stateConsoleAll', value: true })
  await postJson('/unity-pool/api/state-switch', { sessionId: 'sess-T', key: 'stateEnabled', value: false }) // 还原总开关（持久化里应为 false）
  const stateFileRaw = JSON.parse(await fsp.readFile(dataFile + '.apply', 'utf8'))
  const storedSw = stateFileRaw.stateSwitchesBySession && stateFileRaw.stateSwitchesBySession['sess-T']
  check('状态持久化：dataFile 按会话存 stateSwitchesBySession[sess-T] 且为最新值', storedSw
    && storedSw.stateEnabled === false && storedSw.stateConsoleAll === true
    && storedSw.stateSelection === false, JSON.stringify(stateFileRaw.stateSwitchesBySession))
  const poolReborn = createPool(ctx, {
    services: [{ id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + sState.port() + '/mcp' }],
    dataFile: dataFile + '.apply',
    probeIntervalMs: 5000,
    stateEnabled: true, // 配置默认开着，但 sess-T 的 per-session 持久化（false）应覆盖它
  })
  const rebornSw = poolReborn.getStateSwitches('sess-T')
  const rebornOther = poolReborn.getStateSwitches('sess-OTHER')
  check('状态持久化：重建后 sess-T 恢复上次开关状态（覆盖配置默认）',
    rebornSw.stateEnabled === false && rebornSw.stateConsoleAll === true && rebornSw.stateSelection === false,
    JSON.stringify(rebornSw))
  check('状态持久化：cfg 配置默认层不被覆盖（stateEnabled 仍 true）', poolReborn.cfg.stateEnabled === true,
    JSON.stringify({ enabled: poolReborn.cfg.stateEnabled }))
  check('状态持久化：其他会话不受 sess-T 的 per-session 设置影响（走配置默认）',
    rebornOther.stateEnabled === true && rebornOther.stateConsoleAll === false && rebornOther.stateSelection === false,
    JSON.stringify(rebornOther))
  poolReborn.stop()

  // v0.4.2 迁移兼容：旧版全局平铺 stateSwitches（v0.4.1 及之前）作为 base（全局默认层）生效，per-session 覆盖它
  {
    const legacyFile = dataFile + '.legacy'
    await fsp.writeFile(legacyFile, JSON.stringify({ bindings: {}, stateSwitches: { stateEnabled: true, stateUiSnapshot: true, stateSelection: false } }), 'utf8')
    const poolLegacy = createPool(ctx, {
      services: [{ id: 'S1', name: '服务1', url: 'http://127.0.0.1:' + sState.port() + '/mcp' }],
      dataFile: legacyFile,
      probeIntervalMs: 5000,
    })
    const lg = poolLegacy.getStateSwitches('sess-X')
    check('迁移：旧全局平铺 stateSwitches 作为 base 生效', lg.stateEnabled === true && lg.stateUiSnapshot === true && lg.stateSelection === false, JSON.stringify(lg))
    poolLegacy.setStateSwitch('sess-X', 'stateUiSnapshot', false)
    const lg2 = poolLegacy.getStateSwitches('sess-X')
    const lgOther = poolLegacy.getStateSwitches('sess-Y')
    check('迁移：per-session 覆盖 base，其他会话仍吃 base', lg2.stateUiSnapshot === false && lgOther.stateUiSnapshot === true, JSON.stringify({ x: lg2, y: lgOther }))
    poolLegacy.stop()
    fsp.rm(legacyFile, { force: true }).catch(() => {})
  }
}

// ---------- v0.5.5 回归：unity_pool_scan 卡死（响应体永不结束 → 串行链毒化）----------
{
  // 1) 挂起服务：GET 探活正常，POST 只回响应头、响应体永不结束
  const sHang = makeMcpServer([{ id: 'Hang@eeee5555', name: 'Hang', hash: 'eeee5555' }], { hangBody: true })
  await sHang.listen()

  const poolHang = createPool(ctx, {
    services: [{ id: 'HANG', name: '挂起服务', url: 'http://127.0.0.1:' + sHang.port() + '/mcp' }],
    dataFile: dataFile + '.hang',
    probeIntervalMs: 60000,
    probeTimeoutMs: 800,
    scanPorts: [],
  })
  const tProbe = Date.now()
  await poolHang.probe()
  const probeMs = Date.now() - tProbe
  const svcHang = poolHang.serviceById('HANG')
  check('★ 挂起服务：probe 在请求超时内返回（不再永久挂起）', probeMs < 4000, probeMs + 'ms')
  check('★ 挂起服务：标记实例发现失败并附超时原因',
    svcHang.instancesValid === false && /timeout|超时/i.test(String(svcHang.lastError)), JSON.stringify(svcHang.lastError))
  check('★ 挂起服务：探测超时后丢弃发现客户端（下次重建，不留在毒化链上）', poolHang.discoveryClients.has('HANG') === false)
  poolHang.stop()

  // 2) 扫描候选端口命中挂起服务：跳过该端口 + 记入 lastScanSkipped，不拖死整次扫描
  const poolScanHang = createPool(ctx, {
    services: [{ id: 'DEAD', name: '离线服务', url: 'http://127.0.0.1:1/mcp' }],
    dataFile: dataFile + '.hangscan',
    probeIntervalMs: 60000,
    probeTimeoutMs: 800,
    scanPorts: [sHang.port()],
    scanPortTimeoutMs: 1200,
    scanTimeoutMs: 5000,
  })
  const tScan = Date.now()
  const foundHang = await poolScanHang.scan()
  const scanMs = Date.now() - tScan
  check('★ 挂起端口：scan 在单端口预算内返回', scanMs < 4000, scanMs + 'ms')
  check('★ 挂起端口：未并入池 + 记入 lastScanSkipped',
    foundHang.length === 0 && Array.isArray(poolScanHang.lastScanSkipped) && poolScanHang.lastScanSkipped.some(s => s.port === sHang.port()),
    JSON.stringify(poolScanHang.lastScanSkipped))
  poolScanHang.stop()

  // 3) 首个请求挂起 → 本次探测失败；下一次探测重建客户端后恢复（串行链未被永久毒化）
  const sHangFirst = makeMcpServer([{ id: 'First@ffff6666', name: 'First', hash: 'ffff6666' }], { hangBody: 1 })
  await sHangFirst.listen()
  const poolFirst = createPool(ctx, {
    services: [{ id: 'HF', name: '先挂后好', url: 'http://127.0.0.1:' + sHangFirst.port() + '/mcp' }],
    dataFile: dataFile + '.hangfirst',
    probeIntervalMs: 60000,
    probeTimeoutMs: 800,
    scanPorts: [],
  })
  await poolFirst.probe()
  check('★ 首请求挂起：本次探测标记失败（带超时原因）',
    poolFirst.serviceById('HF').instancesValid === false, JSON.stringify(poolFirst.serviceById('HF').lastError))
  await poolFirst.probe()
  const svcFirst = poolFirst.serviceById('HF')
  check('★ 自愈：下一次探测重建客户端后成功发现实例（串行链未被毒化）',
    svcFirst.instancesValid === true && svcFirst.instances.length === 1,
    JSON.stringify({ valid: svcFirst.instancesValid, n: svcFirst.instances.length, err: svcFirst.lastError }))
  poolFirst.stop()

  // 4) 工具级：unity_pool_scan 必须在总预算内返回（不是永久「运行中」）
  const sHang2 = makeMcpServer([], { hangBody: true })
  await sHang2.listen()
  const registeredHang = []
  const fakeCtxHang = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { fn(); return () => {} },
    inject(services, fn) { fn({ effect: fakeCtxHang.effect, webServer: fakeCtxHang.webServer }) },
    tools: { register(def) { registeredHang.push(def); return () => {} } },
    systemPrompt: { section() {}, context() {} },
    webServer: { register() { return () => {} } },
  }
  apply(fakeCtxHang, {
    services: [{ id: 'HANG', name: '挂起服务', url: 'http://127.0.0.1:' + sHang.port() + '/mcp' }],
    dataFile: dataFile + '.hangtool',
    probeIntervalMs: 60000,
    probeTimeoutMs: 800,
    scanPorts: [sHang2.port()],
    scanPortTimeoutMs: 1200,
    scanTimeoutMs: 4000,
  })
  const scanToolHang = registeredHang.find(t => t.name === 'unity_pool_scan')
  const tTool = Date.now()
  const toolRes = await scanToolHang.execute({}, { agent: { id: 'sess-HANG' } })
  const toolMs = Date.now() - tTool
  check('★ 工具 unity_pool_scan：挂起服务下仍在预算内返回', toolMs < 6000, toolMs + 'ms')
  check('★ 工具 unity_pool_scan：返回含 skippedPorts / view（不是卡住无输出）',
    Boolean(toolRes) && Array.isArray(toolRes.view.services) && Array.isArray(toolRes.skippedPorts) && toolRes.skippedPorts.length === 1,
    JSON.stringify({ skipped: toolRes && toolRes.skippedPorts, timedOut: toolRes && toolRes.timedOut }).slice(0, 300))

  sHang.server.closeAllConnections?.(); sHang2.server.closeAllConnections?.(); sHangFirst.server.closeAllConnections?.()
  sHang.close(); sHang2.close(); sHangFirst.close()
  fsp.rm(dataFile + '.hang', { force: true }).catch(() => {})
  fsp.rm(dataFile + '.hangscan', { force: true }).catch(() => {})
  fsp.rm(dataFile + '.hangfirst', { force: true }).catch(() => {})
  fsp.rm(dataFile + '.hangtool', { force: true }).catch(() => {})
}

// ---------- v0.5.6 冷启动补齐：新会话开启状态后首条消息必须带状态块 ----------
{
  const sCold = makeMcpServer([{ id: 'ProjC@cccc3333', name: 'ProjC', hash: 'cccc3333' }])
  await sCold.listen()
  const coldTools = []
  const coldContexts = []
  const coldHandlers = {}
  const coldRoutes = []
  const coldCtx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { fn(); return () => {} },
    inject(services, fn) { fn({ effect: coldCtx.effect, webServer: coldCtx.webServer }) },
    tools: { register(def) { coldTools.push(def); return () => {} }, schemas() { return coldTools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })) } },
    systemPrompt: { section() {}, context(c) { coldContexts.push(c) } },
    webServer: { register(r) { coldRoutes.push(r); return () => {} } },
    get(name) {
      if (name !== 'skills') return undefined
      return {
        list: async () => [
          { name: 'unity-scene-locate', description: '定位场景物体', path: 'C:/Users/PC/.dsh/skills/unity-scene-locate/SKILL.md', provider: 'filesystem', invocation: { model: true } },
          { name: 'keep-me', description: '保留的技能', path: 'C:/Users/Public/Project/.dsh/skills/keep-me/SKILL.md', provider: 'filesystem', invocation: { model: true } },
        ],
      }
    },
    on(ev, fn) { (coldHandlers[ev] = coldHandlers[ev] || []).push(fn); return () => {} },
  }
  apply(coldCtx, {
    services: [{ id: 'SC', name: '服务C', url: 'http://127.0.0.1:' + sCold.port() + '/mcp' }],
    dataFile: dataFile + '.cold',
    probeIntervalMs: 600000,
    probeTimeoutMs: 3000,
    scanPorts: [],
    stateFirstTurnWaitMs: 4000,
    skillScan: false,
  })
  const coldHandler = coldRoutes[0].handler
  function cRes() {
    const out = { status: 0, body: '' }
    let resolveEnd
    const done = new Promise(r => { resolveEnd = r })
    const res = { writeHead(s) { out.status = s; return this }, end(b) { out.body = String(b); resolveEnd(out); return this } }
    return { res, done }
  }
  async function coldPost(url, body) {
    const { res, done } = cRes()
    const req = fakeReq('POST', url, body)
    coldHandler(req, res)
    req._emit('data', Buffer.from(JSON.stringify(body)))
    req._emit('end')
    const out = await done
    return JSON.parse(out.body)
  }
  async function coldGet(url) {
    const { res, done } = cRes()
    await coldHandler(fakeReq('GET', url), res)
    const out = await done
    return JSON.parse(out.body)
  }

  const sidCold = 'sess-COLD'

  // v0.10.0：Skill 面板（列表/隐藏/目录行过滤/标签）
  const skillsRes = await coldGet('/unity-pool/api/tools?view=skills&sessionId=' + sidCold)
  check('v0.10.0 Skill：列表分组与字段', skillsRes.ok === true && Array.isArray(skillsRes.value.groups)
    && skillsRes.value.groups.some(g => g.tools.some(t => t.name === 'unity-scene-locate' && t.modelInvocable === true))
    && skillsRes.value.stats.tools === 2, JSON.stringify(skillsRes.value && skillsRes.value.stats))
  const hideSkillRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'hideSkill', name: 'unity-scene-locate' })
  check('v0.10.0 Skill：hideSkill 生效', hideSkillRes.ok === true && hideSkillRes.value.skills.hiddenSkills.includes('unity-scene-locate'), JSON.stringify(hideSkillRes.value && hideSkillRes.value.skills.hiddenSkills))
  const preListeners = coldHandlers['agent/pre-step'] || []
  const pre = preListeners[0]
  const catalogDecision = {
    kind: 'continue',
    messages: [{
      source: { kind: 'skill-catalog', entries: [{ name: 'unity-scene-locate', description: 'x' }] },
      content: [{ type: 'text', text: '<available_skills>\n- `unity-scene-locate`: 定位\n- `keep-me`: 保留\n</available_skills>' }],
    }],
  }
  let filtered = null
  if (pre) filtered = await pre({}, async () => catalogDecision)
  check('v0.10.0 Skill：pre-step 目录行过滤', Boolean(filtered) && /keep-me/.test(filtered.messages[0].content[0].text) && !/unity-scene-locate/.test(filtered.messages[0].content[0].text), filtered ? filtered.messages[0].content[0].text : 'no listener')
  const resetSkills = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'resetHiddenSkills' })
  check('v0.10.0 Skill：resetHiddenSkills 清空', resetSkills.ok === true && resetSkills.value.skills.hiddenSkills.length === 0)
  const skillTagRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'addSkillTag', label: 'skill标签' })
  const skillTagId = skillTagRes.value.skills.tags[0] && skillTagRes.value.skills.tags[0].id
  check('v0.10.3：工具与技能标签互相独立', skillTagRes.value.panel.tags.length === 0 && skillTagRes.value.skills.tags.length === 1, JSON.stringify({ tool: skillTagRes.value.panel.tags.length, skill: skillTagRes.value.skills.tags.length }))
  const setSkillTagRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'setSkillTags', id: 'keep-me', tags: [skillTagId] })
  check('v0.10.0 Skill：标签归属', setSkillTagRes.ok === true && setSkillTagRes.value.skills.groups.some(g => g.tools.some(t => t.name === 'keep-me' && t.tags.includes(skillTagId))))

  await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'removeSkillTag', id: skillTagId })

  // v0.11.0：采集箱（入箱/去重/软删/回收站/清理/时间范围记忆）
  const capWs = 'C:/work/demo'
  const addCap = (item) => coldPost('/unity-pool/api/captures', { workspace: capWs, action: 'add', item })
  let capRes = await addCap({ kind: 'game', title: '截图1', path: '.dsh/unity-captures/a.png', workspace: capWs, hash: 'h1', size: 1000, tags: ['game'] })
  capRes = await addCap({ kind: 'console', title: 'Console', path: '.dsh/unity-captures/b.md', workspace: capWs, hash: 'h2', size: 200 })
  check('v0.11 采集箱：入箱 + 时间倒序', capRes.ok === true && capRes.value.items.length === 2 && capRes.value.items[0].title === 'Console', JSON.stringify(capRes.value && capRes.value.items.map(x => x.title)))
  capRes = await addCap({ kind: 'game', title: '截图1-更新', path: '.dsh/unity-captures/a.png', workspace: capWs, hash: 'h1', size: 1000 })
  check('v0.11 采集箱：同 hash 去重并冒到最前', capRes.value.items.length === 2 && capRes.value.items[0].title === '截图1-更新', JSON.stringify(capRes.value.items.map(x => x.title)))
  const capId = capRes.value.items[0].id
  const delRes = await coldPost('/unity-pool/api/captures', { workspace: capWs, action: 'delete', id: capId })
  check('v0.11 采集箱：软删除', delRes.value.items.length === 1 && delRes.value.stats.trashCount === 1 && delRes.value.stats.trashSize === 1000, JSON.stringify(delRes.value.stats))
  const trashRes = await coldGet('/unity-pool/api/captures?workspace=' + encodeURIComponent(capWs) + '&trash=1')
  check('v0.11 采集箱：回收站列表', trashRes.value.items.length === 1 && trashRes.value.items[0].id === capId)
  const restoreRes = await coldPost('/unity-pool/api/captures', { workspace: capWs, action: 'restore', id: capId })
  check('v0.11 采集箱：恢复', restoreRes.value.items.length === 2 && restoreRes.value.stats.trashCount === 0)
  await coldPost('/unity-pool/api/captures', { workspace: capWs, action: 'delete', id: capId })
  const purgeRes = await coldPost('/unity-pool/api/captures', { workspace: capWs, action: 'purge' })
  check('v0.11 采集箱：彻底清理（返回条数/空间）', purgeRes.value.purged.removed === 1 && purgeRes.value.purged.freed === 1000 && purgeRes.value.stats.trashCount === 0, JSON.stringify(purgeRes.value.purged))
  const prefsRes = await coldPost('/unity-pool/api/captures', { workspace: capWs, action: 'setPrefs', prefs: { timeRange: '5h' } })
  check('v0.11 采集箱：时间范围按工作区记忆', prefsRes.value.prefs.timeRange === '5h', JSON.stringify(prefsRes.value.prefs))

  // v0.11.3：Unity 采集通道（文本/图片落盘 + 自动标签/时效 + 去重）
  const capRoot = path.join(dir, 'cap-ws')
  const ingestText = await coldPost('/unity-pool/api/capture', { workspace: capRoot, kind: 'console', title: 'Console 3 条', text: 'NullReferenceException\nMissingReferenceException' })
  const ingItem = ingestText.ok === true ? ingestText.value.item : null
  check('v0.11.3 采集通道：文本落盘 + 入库', Boolean(ingItem) && ingItem.kind === 'console' && ingItem.path.indexOf(path.join(capRoot, '.dsh', 'unity-captures')) >= 0 && ingItem.builtinTags.includes('console') && ingItem.expiresAt > Date.now() + 4 * 3600 * 1000, JSON.stringify(ingItem && { path: ingItem.path, exp: ingItem.expiresAt, tags: ingItem.builtinTags }))
  const textFileOk = ingItem ? await fsp.access(ingItem.path).then(() => true, () => false) : false
  check('v0.11.3 采集通道：文件已写入', textFileOk)
  const ingestImg = await coldPost('/unity-pool/api/capture', {
    workspace: capRoot, kind: 'game', title: 'Game 截图',
    imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  })
  const imgItem = ingestImg.ok === true ? ingestImg.value.item : null
  check('v0.11.3 采集通道：图片 base64 解码落盘 + game 标签/24h 时效', Boolean(imgItem) && /\.png$/.test(imgItem.path) && imgItem.builtinTags.includes('game') && imgItem.size > 0 && imgItem.expiresAt > Date.now() + 23 * 3600 * 1000, JSON.stringify(imgItem && { path: imgItem.path, tags: imgItem.builtinTags }))
  const ingestAgain = await coldPost('/unity-pool/api/capture', { workspace: capRoot, kind: 'console', title: 'Console 3 条', text: 'NullReferenceException\nMissingReferenceException' })
  const wsList = await coldGet('/unity-pool/api/captures?workspace=' + encodeURIComponent(capRoot))
  check('v0.11.3 采集通道：同内容去重（不重复入库）', ingestAgain.ok === true && wsList.value.items.length === 2, JSON.stringify(wsList.value.items.map(x => x.title)))
  // v0.11.8：清理过期（未 pin 的过期项 → 软删除）
  await coldPost('/unity-pool/api/capture', { workspace: capRoot, kind: 'console', title: '过期项', text: 'old', expiresInMs: 1 })
  await sleep(5)
  const expPurge = await coldPost('/unity-pool/api/captures', { workspace: capRoot, action: 'purgeExpired' })
  check('v0.11.8 清理过期：过期项移入回收站', expPurge.ok === true && expPurge.value.expiredPurged.removed === 1 && expPurge.value.stats.trashCount === 1, JSON.stringify(expPurge.value && expPurge.value.expiredPurged))
  // v0.13.0：剪切板历史（添加/去重/固定/删除/清理）
  const clipAdd = await coldPost('/unity-pool/api/clipboard', { action: 'add', kind: 'text', text: 'hello clipboard 世界', source: 'paste' })
  const clipId = clipAdd.value && clipAdd.value.added && clipAdd.value.added.id
  check('v0.13 剪切板：添加文本', clipAdd.ok === true && Boolean(clipId) && clipAdd.value.stats.count >= 1, JSON.stringify(clipAdd.value && clipAdd.value.stats))
  const clipDup = await coldPost('/unity-pool/api/clipboard', { action: 'add', kind: 'text', text: 'hello clipboard 世界', source: 'paste' })
  const dupItem = clipDup.value.items.find(x => x.id === clipId)
  check('v0.13 剪切板：同内容去重（hits 递增）', Boolean(dupItem) && dupItem.hits === 2 && clipDup.value.stats.count === clipAdd.value.stats.count, JSON.stringify(dupItem && { hits: dupItem.hits, count: clipDup.value.stats.count }))
  const clipPin = await coldPost('/unity-pool/api/clipboard', { action: 'pin', id: clipId })
  check('v0.13 剪切板：固定', clipPin.ok === true && clipPin.value.items.find(x => x.id === clipId).pinned === true)
  const clipDel = await coldPost('/unity-pool/api/clipboard', { action: 'delete', id: clipId })
  check('v0.13 剪切板：删除单条', clipDel.ok === true && !clipDel.value.items.some(x => x.id === clipId))
  await coldPost('/unity-pool/api/clipboard', { action: 'add', kind: 'text', text: 'to-clear' })
  const clipMatAdd = await coldPost('/unity-pool/api/clipboard', { action: 'add', kind: 'text', text: 'materialize me' })
  const clipMatId = clipMatAdd.value && clipMatAdd.value.added && clipMatAdd.value.added.id
  const clipMat = await coldPost('/unity-pool/api/clipboard', { action: 'materialize', id: clipMatId })
  check('v0.13.1 剪切板：文本可物化为引用文件', clipMat.ok === true && /\.md$/.test(String(clipMat.value && clipMat.value.path)) && await fsp.access(clipMat.value.path).then(() => true, () => false), JSON.stringify(clipMat.value))
  const clipClear = await coldPost('/unity-pool/api/clipboard', { action: 'clear', unpinnedOnly: true })
  check('v0.13 剪切板：清空未固定', clipClear.ok === true && clipClear.value.stats.count === 0, JSON.stringify(clipClear.value && clipClear.value.stats))
  // v0.12.30：发送后胶囊悬停预览（text/image/file）
  const pvText = await coldGet('/unity-pool/api/capture-preview?id=' + encodeURIComponent(ingItem.id))
  check('v0.12.30 预览：文本采集返回原文摘要', pvText.ok === true && pvText.value.kind === 'text' && String(pvText.value.text || '').length > 0, JSON.stringify(pvText.value && { kind: pvText.value.kind, size: pvText.value.size }))
  const pvBad = await coldGet('/unity-pool/api/capture-preview?path=' + encodeURIComponent('C:/Windows/win.ini'))
  check('v0.12.30 预览：非采集路径拒绝', pvBad.ok === false, JSON.stringify(pvBad))
  // v0.12.24：标签编辑（内置只读保留）+ 单条彻底删除（含文件）
  const tagEdit = await coldPost('/unity-pool/api/captures', { workspace: capRoot, action: 'tags', id: ingItem.id, tags: ['我的标签'] })
  const tagItem = tagEdit.value.items.find(x => x.id === ingItem.id)
  check('v0.12.24 采集标签：用户标签 + 内置标签共存', Boolean(tagItem) && tagItem.tags.includes('我的标签') && tagItem.tags.includes('console'), JSON.stringify(tagItem && tagItem.tags))
  await coldPost('/unity-pool/api/captures', { workspace: capRoot, action: 'delete', id: ingItem.id })
  const purgeOne = await coldPost('/unity-pool/api/captures', { workspace: capRoot, action: 'purgeOne', id: ingItem.id })
  const stillThere = await fsp.access(ingItem.path).then(() => true, () => false)
  check('v0.12.24 单条彻底删除：记录移除 + 文件删除', purgeOne.ok === true && purgeOne.value.purgedOne.removed === 1 && purgeOne.value.purgedOne.filesRemoved === 1, JSON.stringify({ purged: purgeOne.value && purgeOne.value.purgedOne, stillThere }))


  const otherWs = await coldGet('/unity-pool/api/captures?workspace=' + encodeURIComponent('C:/work/other'))
  check('v0.11 采集箱：按工作区隔离', otherWs.value.items.length === 0 && otherWs.value.stats.totalCount === 0)

  await coldTools.find(t => t.name === 'unity_pool_scan').execute({}, { agent: { id: sidCold } })
  await coldPost('/unity-pool/api/state-switch', { sessionId: sidCold, key: 'stateEnabled', value: true })
  await coldPost('/unity-pool/api/state-switch', { sessionId: sidCold, key: 'stateSelection', value: true })
  const cacheBefore = (await coldGet('/unity-pool/api/state?sessionId=' + sidCold)).value.cache
  check('冷启动：绑定前无状态缓存（正是首条消息的场景）', cacheBefore === null, JSON.stringify(cacheBefore))
  await coldTools.find(t => t.name === 'unity_pool_bind').execute({ instance: 'ProjC@cccc3333' }, { agent: { id: sidCold } })

  const agentCold = { id: sidCold, session: { id: sidCold, events: [{ type: 'turn/start', data: { turn: 1 } }] } }
  const evalCold = () => coldContexts.map(c => ({ name: c.name, text: typeof c.text === 'function' ? c.text({ agent: agentCold, scope: agentCold }) : c.text }))
  check('冷启动：同步 context 求值为空串（未采集就不注入，不再偷偷采集）', evalCold().find(e => e.name === 'unity-pool:state').text === '')
  // v0.5.9：冷启动补齐钩子已删除（它会在装配时自动采集，与「不自动采集」冲突）。
  // v0.9.0：装配瀑布只用于「隐藏工具」过滤，不再有任何采集副作用。
  const coldAssemble = coldHandlers['system-prompt/assemble'] || []
  check('v0.9.0：装配瀑布只注册「隐藏工具」过滤（1 个监听，不再采集）', coldAssemble.length === 1, String(coldAssemble.length))
  // v0.9.0：隐藏工具（受保护工具拒绝；装配时剔除；resetHidden 恢复）
  const hideRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'hide', name: 'read_console' })
  check('v0.9.0 隐藏：hide 生效并返回隐藏集合', hideRes.ok === true && Array.isArray(hideRes.value.hidden) && hideRes.value.hidden.includes('read_console'), JSON.stringify(hideRes).slice(0, 160))
  const protRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'hide', name: 'read' })
  check('v0.9.0 隐藏：受保护工具（read）拒绝隐藏', protRes.ok === false && /受保护/.test(String(protRes.error && protRes.error.message)), JSON.stringify(protRes).slice(0, 160))
  const asmIn = { tools: [{ name: 'read_console' }, { name: 'pwsh' }, { name: 'read' }, { name: 'unity_pool_state' }], contexts: [], sections: [], variables: {} }
  const asmOut = await coldAssemble[0](asmIn, {}, () => Promise.resolve(asmIn))
  check('v0.9.0 隐藏：装配时剔除隐藏工具、受保护工具保留', asmOut.tools.map(t => t.name).join(',') === 'pwsh,read,unity_pool_state', JSON.stringify(asmOut.tools.map(t => t.name)))
  const resetHide = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'resetHidden' })
  check('v0.9.0 隐藏：resetHidden 清空', resetHide.ok === true && resetHide.value.hidden.length === 0, JSON.stringify(resetHide).slice(0, 120))
  // v0.9.1：面板 v2 数据（分组 / 标签 / 归属 / 统计）
  const panelRes = await coldGet('/unity-pool/api/tools?view=panel&sessionId=' + sidCold)
  check('v0.9.1 面板 v2：返回分组与统计', panelRes.ok === true && Array.isArray(panelRes.value.groups) && panelRes.value.groups.length >= 2 && panelRes.value.stats.tools > 0, JSON.stringify(panelRes.value && panelRes.value.stats))
  const addTagRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'addTag', label: '核心' })
  const tagId = addTagRes.ok === true && addTagRes.value.panel.tags[0] && addTagRes.value.panel.tags[0].id
  check('v0.9.1 面板 v2：新建标签（彩色）', Boolean(tagId) && addTagRes.value.panel.tags[0].label === '核心' && /^#/.test(addTagRes.value.panel.tags[0].color), JSON.stringify(addTagRes.value.panel.tags))
  const setTagRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'setTags', target: 'tool', id: 'unity_pool_tool', tags: [tagId] })
  check('v0.9.1 面板 v2：工具标签归属', setTagRes.ok === true && setTagRes.value.panel.groups.some(g => g.tools.some(t => t.name === 'unity_pool_tool' && t.tags.includes(tagId))), JSON.stringify(setTagRes.value.panel.groups.map(g => g.id)))
  const groupTagRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'setTags', target: 'group', id: 'unity-pool', tags: [tagId] })
  check('v0.9.1 面板 v2：分组标签归属', groupTagRes.ok === true && (groupTagRes.value.panel.groups.find(g => g.id === 'unity-pool') || { tags: [] }).tags.includes(tagId))
  const delTagRes = await coldPost('/unity-pool/api/tools', { sessionId: sidCold, action: 'removeTag', id: tagId })
  check('v0.9.1 面板 v2：删除标签并清掉归属', delTagRes.ok === true && delTagRes.value.panel.tags.length === 0 && (delTagRes.value.panel.groups.find(g => g.id === 'unity-pool') || { tags: [] }).tags.length === 0)
  // 手动「采集」→ 缓存填上 → 同回合（空串不入回合缓存）立即能注入
  const rColdCollect = await coldPost('/unity-pool/api/state-refresh', { sessionId: sidCold })
  check('冷启动：手动采集成功（返回 cache + injectText）',
    rColdCollect.ok === true && rColdCollect.value && rColdCollect.value.cache
    && String(rColdCollect.value.injectText || '').includes('<unity_pool_state>'),
    JSON.stringify(rColdCollect).slice(0, 240))
  const coldText = String((evalCold().find(e => e.name === 'unity-pool:state') || {}).text || '')
  check('★ 冷启动：采集后首条消息即携带状态块（手动采集 → 每条消息注入）',
    coldText.includes('<unity_pool_state>') && coldText.includes('当前选中项'), coldText.slice(0, 200))
  check('冷启动：注入文本与 injectText 完全一致（所见即所注）',
    coldText === String(rColdCollect.value.injectText || ''))
  const agentOff = { id: 'sess-NOCARRY', session: { id: 'sess-NOCARRY', events: [{ type: 'turn/start', data: { turn: 1 } }] } }
  const offText = coldContexts.map(c => typeof c.text === 'function' ? c.text({ agent: agentOff, scope: agentOff }) : c.text).find(Boolean)
  check('冷启动：未开启状态携带的会话不注入', !offText || String(offText) === '', String(offText || '').slice(0, 80))
  sCold.close()
  fsp.rm(dataFile + '.cold', { force: true }).catch(() => {})
}

// v0.5.9：手动采集在服务挂起时有界返回（冷启动等待/冷却语义随自动采集一并移除）
{
  const sColdHang = makeMcpServer([], { hangBody: true })
  await sColdHang.listen()
  const poolColdHang = createPool(ctx, {
    services: [{ id: 'SH', name: '挂起', url: 'http://127.0.0.1:' + sColdHang.port() + '/mcp' }],
    dataFile: dataFile + '.coldhang',
    probeIntervalMs: 600000, probeTimeoutMs: 300, scanPorts: [],
  })
  poolColdHang.setStateSwitch('sess-HANG', 'stateEnabled', true)
  poolColdHang.setStateSwitch('sess-HANG', 'stateSelection', true)
  poolColdHang.bindings['sess-HANG'] = { serviceId: 'SH', instanceId: 'Ghost@1', boundAt: Date.now() }
  check('手动采集：自动补齐入口 ensureStateTextForTurn / waitForStateCache 已删除',
    typeof poolColdHang.ensureStateTextForTurn === 'undefined' && typeof poolColdHang.waitForStateCache === 'undefined')
  const tHang = Date.now()
  const rHang = await poolColdHang.collectState('sess-HANG')
  const msHang = Date.now() - tHang
  check('手动采集：服务挂起时有界返回（不挂死）', msHang < 15000, msHang + 'ms')
  const cacheHang = poolColdHang.stateCaches.get('sess-HANG')
  const entriesHang = (cacheHang && Array.isArray(cacheHang.entries)) ? cacheHang.entries : []
  // 要么给出「有失败原因的条目」，要么显式 null（HTTP 层会转成 error 让按钮显示原因）——
  // 两种都是「有信号」，绝不允许「返回了但没有任何解释」。
  check('手动采集：失败有信号（失败条目带原因，或显式 null）',
    rHang === null || entriesHang.length === 0 || entriesHang.some(e => e.ok === false),
    JSON.stringify({ rHangNull: rHang === null, entries: entriesHang }).slice(0, 240))
  poolColdHang.stop()
  sColdHang.server.closeAllConnections?.()
  sColdHang.close()
  fsp.rm(dataFile + '.coldhang', { force: true }).catch(() => {})
}

poolState.stop(); poolTiny.stop(); poolNoSnap.stop()
sState.close(); sNoSnap.close()
fsp.rm(stateDir, { recursive: true, force: true }).catch(() => {})
fsp.rm(dataFile + '.state', { force: true }).catch(() => {})
fsp.rm(dataFile + '.tiny', { force: true }).catch(() => {})
fsp.rm(dataFile + '.nosnap', { force: true }).catch(() => {})

s1.close(); s2.close(); s3.close(); s4.close(); s5.close()
fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
fsp.rm(dataFile + '.apply', { force: true }).catch(() => {})
fsp.rm(dataFile + '.s4', { force: true }).catch(() => {})
fsp.rm(dataFile + '.s5', { force: true }).catch(() => {})
fsp.rm(dataFile + '.s6', { force: true }).catch(() => {})
fsp.rm(dataFile + '.s7', { force: true }).catch(() => {})
fsp.rm(dataFile + '.s8', { force: true }).catch(() => {})
fsp.rm(dataFile + '.s9', { force: true }).catch(() => {})
fsp.rm(dataFile + '.sA', { force: true }).catch(() => {})
fsp.rm(dataFile + '.sB', { force: true }).catch(() => {})
fsp.rm(dataFile + '.sC', { force: true }).catch(() => {})
fsp.rm(dataFile + '.sD', { force: true }).catch(() => {})
fsp.rm(launchRoot, { recursive: true, force: true }).catch(() => {})
fsp.rm(dataFile + '.launch', { force: true }).catch(() => {})
fsp.rm(dataFile + '.launch2', { force: true }).catch(() => {})
fsp.rm(dataFile + '.srv', { force: true }).catch(() => {})
fsp.rm(dataFile + '.srv2', { force: true }).catch(() => {})
fsp.rm(dataFile + '.strict', { force: true }).catch(() => {})
fsp.rm(dataFile + '.noany', { force: true }).catch(() => {})

console.log(failures === 0 ? '\nALL PASS' : '\nFAILURES: ' + failures)
process.exit(failures === 0 ? 0 : 1)




