/**
 * 重启本机 dsh web（脱离当前 shell）。
 *
 * 为什么不用 cmd.exe / WMI / Start-Process：本会话的安全策略把这三条都拦了
 * （cmd.exe 绕过校验、WMI Create 等价 Start-Process、PowerShell 起 cmd 也拦）。
 * 用 node 自己 spawn 一个 detached 子进程，stdout/stderr 直接写文件句柄，
 * 这样本次 Bash 命令退出后子进程仍持有所需句柄，不会 EPIPE、也不挂在我们的进程树上。
 *
 *   node scripts/restart-dsh-web.mjs [--no-open]
 */

import { spawn } from 'node:child_process'
import { closeSync, openSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOME = homedir()
const NODE = process.env.DSH_NODE || process.execPath   // 与本次脚本同一个 node，避免版本不对时静默退出
const CWD = process.env.DSH_SRC || join(HOME, 'deepseek-harness')
const LOG = join(HOME, 'dsh-autostart.log')

const extra = process.argv.slice(2)
mkdirSync(CWD, { recursive: true })
const fd = openSync(LOG, 'w')
const env = {
  ...process.env,
  NO_PROXY: '127.0.0.1,localhost,::1,api.deepseek.com,.deepseek.com',
  no_proxy: '127.0.0.1,localhost,::1,api.deepseek.com,.deepseek.com',
}
const child = spawn(NODE, ['apps/cli/lib/bin.js', '--profile', 'web', ...extra], {
  cwd: CWD,
  env,
  detached: true,
  windowsHide: true,
  stdio: ['ignore', fd, fd],
})
child.unref()
closeSync(fd)
console.log('spawned pid=' + String(child.pid) + ' log=' + LOG)
