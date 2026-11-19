/**
 * 给内嵌 WebView2 窗口签发 dsh web 的会话 cookie。
 *
 * 背景（为什么要自己签，而不是拿 ?token=）：
 *   dsh web 的启动 token 是**每进程**随机生成的（browser-auth.ts 里 PROCESS_LAUNCH_TOKENS
 *   是个 WeakMap，32 字节 randomBytes），只出现在启动时打印的 URL 里。WebView2 用独立
 *   user-data 目录、没有浏览器的 cookie，所以必须先把一个有效凭据塞进它的 profile。
 *
 *   抓日志拿 token 的做法能吃，但每次 dsh 重启 token 就变（实测 2026-11-10 三端全 401），
 *   内嵌窗会跟着一起失效。而 dsh 的**浏览器会话 cookie 是用持久化密钥签的**：
 *
 *     cookie 名 = 'dsh-auth-' + base64url(sha256(authority))
 *     cookie 值 = 'v1.' + base64url(JSON{v:1,authority,issuedAt,expiresAt}) + '.' +
 *                 base64url(HMAC-SHA256(secret, body))
 *
 *   密钥永久存放在 `$DSH_HOME/.credentials.yaml` 的
 *   `records['client-connection/browser-session'].payload.secret`（32 字节 base64url）。
 *   只要我们按同一规则签一个，就能拿到一个**跨重启有效**（默认 30 天）的凭据，
 *   不依赖 token、不依赖 dsh 重启时序。
 *
 * 生效方式：同源路由 `/unity-pool/api/embed/auth` 先 Set-Cookie 再 302 到首页，
 * WebView2 收到响应就把 cookie 存进自己的 profile，后续导航自带凭据。
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const COOKIE_PREFIX = 'dsh-auth-'
const SECRET_BYTES = 32
/** dsh 默认 cookieMaxAgeDays=30，这里留一天余量，避免边界上被判超期。 */
const COOKIE_DAYS = 29
const DAY_MS = 24 * 60 * 60 * 1000

function encodeBase64Url(buf) {
  return Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function decodeBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - (value.length % 4)) % 4)
  const buf = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  // 回编码比对，拒绝非规范输入
  return encodeBase64Url(buf) === value ? buf : undefined
}

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * 从 dsh 凭据文件里取浏览器会话签名密钥。
 * 只做最小解析：结构固定（version/refs/records），引 YAML 库不值得。
 * @returns {Buffer|undefined} 32 字节密钥；文件缺失或结构不符返回 undefined
 */
export function readSessionSecret(home = dshHome()) {
  for (const name of ['.credentials.yaml', '.credentials.yml']) {
    let text
    try {
      text = readFileSync(join(home, name), 'utf8')
    } catch {
      continue
    }
    const lines = text.split(/\r?\n/u)
    const at = lines.findIndex(l => l.includes('client-connection/browser-session'))
    if (at === -1) continue
    // 该 key 之后、下一个同级 key 之前找 secret
    for (let i = at + 1; i < Math.min(at + 8, lines.length); i += 1) {
      const m = /^\s+secret:\s*(\S+)\s*$/u.exec(lines[i])
      if (!m) continue
      const raw = decodeBase64Url(m[1])
      if (raw && raw.byteLength === SECRET_BYTES) return raw
      return undefined
    }
  }
  return undefined
}

function signature(secret, body) {
  return createHmac('sha256', secret).update(body).digest()
}

export function cookieName(authority) {
  return COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest())
}

/**
 * 签一个会话 cookie（v1 = 浏览器会话，非 API operator）。
 * @param {Buffer} secret 32 字节签名密钥
 * @param {string} authority 请求的 Host（如 `127.0.0.1:3080`），必须与 dsh 端算的一致
 * @param {number} [now] 便于测试注入时间
 */
export function signSessionCookie(secret, authority, now = Date.now()) {
  const issuedAt = now
  const expiresAt = now + COOKIE_DAYS * DAY_MS
  const body = encodeBase64Url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'))
  const value = `v1.${body}.${encodeBase64Url(signature(secret, body))}`
  return {
    name: cookieName(authority),
    value,
    expiresAt,
    header: `${cookieName(authority)}=${value}; Max-Age=${String(COOKIE_DAYS * 24 * 60 * 60)}; Path=/; `
      + `Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=Strict`,
  }
}

/**
 * 校验：严格按 dsh browser-auth.ts 的 authenticate() 规则重放一遍。
 * 用途不是安全边界（本机回环），而是**在把 URL 交给 Unity 之前先证明这枚 cookie 能用**，
 * 免得内嵌窗打开后又是那句 "dsh web authentication required"。
 * @returns {{ok:boolean, reason?:string}}
 */
export function verifySessionCookie(secret, authority, cookieValue, now = Date.now()) {
  const parts = String(cookieValue || '').split('.')
  const [version, body, encodedSignature] = parts
  if (parts.length !== 3 || version !== 'v1' || body === undefined || encodedSignature === undefined) {
    return { ok: false, reason: 'cookie 结构不对' }
  }
  const actual = decodeBase64Url(encodedSignature)
  if (!actual) return { ok: false, reason: '签名不是合法 base64url' }
  const expected = signature(secret, body)
  if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: '签名不匹配（secret 与 dsh 当前用的一致吗）' }
  }
  let payload
  try {
    const raw = decodeBase64Url(body)
    if (!raw) return { ok: false, reason: 'payload 不是合法 base64url' }
    payload = JSON.parse(raw.toString('utf8'))
  } catch {
    return { ok: false, reason: 'payload 不是 JSON' }
  }
  if (payload.version !== 1) return { ok: false, reason: 'cookie 版本不是浏览器会话' }
  if (payload.authority !== authority) return { ok: false, reason: 'authority 不匹配：' + payload.authority + ' ≠ ' + authority }
  if (payload.issuedAt > now || payload.expiresAt <= now || payload.expiresAt <= payload.issuedAt) {
    return { ok: false, reason: 'cookie 已过期或时间戳非法' }
  }
  if (payload.expiresAt - payload.issuedAt > 30 * DAY_MS) return { ok: false, reason: 'cookie 有效期超过 dsh 上限' }
  return { ok: true }
}

/**
 * 一步到位：读密钥 → 按 authority 签 cookie → 自检。
 * @returns {{ok:true, cookie:object} | {ok:false, reason:string}}
 */
export function mintSessionCookie(authority, home = dshHome(), now = Date.now()) {
  const secret = readSessionSecret(home)
  if (!secret) {
    return { ok: false, reason: '读不到 dsh 凭据密钥：' + join(home, '.credentials.yaml') + ' 里没有 client-connection/browser-session' }
  }
  const cookie = signSessionCookie(secret, authority, now)
  const check = verifySessionCookie(secret, authority, cookie.value, now)
  if (!check.ok) return { ok: false, reason: '自检失败：' + check.reason }
  return { ok: true, cookie }
}
