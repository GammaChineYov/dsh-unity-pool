/**
 * dsh-auth 回归：签名规则必须与 dsh 的 browser-auth.ts 完全一致，否则内嵌窗必然 401。
 *
 *   node scripts/dsh-auth-smoke.mjs
 *
 * 最后一项是真机验证（对运行中的 dsh 发请求）：不可达时跳过，不算失败。
 */

import { createHmac } from 'node:crypto'
import {
  cookieName, mintSessionCookie, readSessionSecret, signSessionCookie, verifySessionCookie,
} from '../lib/dsh-auth.mjs'

let failures = 0
function ok(name, cond, extra) {
  if (cond) console.log('  ok   ' + name)
  else { failures += 1; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')) }
}

const AUTHORITY = '127.0.0.1:3080'
const DAY = 24 * 60 * 60 * 1000

console.log('\n# dsh-auth: 密钥读取')
const secret = readSessionSecret()
ok('能读到 32 字节密钥', secret instanceof Buffer && secret.byteLength === 32, secret ? 'len=' + secret.byteLength : 'undefined')

console.log('\n# dsh-auth: 签名/校验')
const now = 1_700_000_000_000
const c = signSessionCookie(secret, AUTHORITY, now)
ok('cookie 名带 dsh-auth- 前缀', c.name.startsWith('dsh-auth-'))
ok('cookie 名是 base64url(sha256(authority))', c.name.length === 'dsh-auth-'.length + 43)
ok('值是 v1.<body>.<sig> 三段', c.value.split('.').length === 3 && c.value.startsWith('v1.'))
ok('自签自验通过', verifySessionCookie(secret, AUTHORITY, c.value, now).ok)

const body = c.value.split('.')[1]
const expectSig = createHmac('sha256', secret).update(body).digest('base64')
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
ok('HMAC 与独立计算结果一致', c.value.split('.')[2] === expectSig)

console.log('\n# dsh-auth: 拒绝非法输入')
ok('换 authority 被拒', !verifySessionCookie(secret, '127.0.0.1:9999', c.value, now).ok)
ok('篡改 body 被拒', !verifySessionCookie(secret, AUTHORITY, 'v1.' + body + '.' + 'A'.repeat(43), now).ok)
ok('篡改签名被拒', !verifySessionCookie(secret, AUTHORITY, c.value.slice(0, -4) + 'AAAA', now).ok)
ok('换密钥被拒', !verifySessionCookie(Buffer.alloc(32, 7), AUTHORITY, c.value, now).ok)
ok('过期被拒', !verifySessionCookie(secret, AUTHORITY, c.value, now + 30 * DAY).ok)
ok('结构不完整被拒', !verifySessionCookie(secret, AUTHORITY, 'v1.abc', now).ok)
ok('空值被拒', !verifySessionCookie(secret, AUTHORITY, '', now).ok)

console.log('\n# dsh-auth: Cookie 属性')
ok('含 HttpOnly', c.header.includes('HttpOnly'))
ok('含 SameSite=Strict', c.header.includes('SameSite=Strict'))
ok('Path=/', c.header.includes('Path=/'))
ok('有效期 <= 30 天（dsh 上限）', c.expiresAt - now <= 30 * DAY, String((c.expiresAt - now) / DAY) + ' 天')
ok('cookieName 对同一 authority 稳定', cookieName(AUTHORITY) === cookieName(AUTHORITY))

console.log('\n# dsh-auth: mintSessionCookie 一步到位')
const minted = mintSessionCookie(AUTHORITY)
ok('mint 成功', minted.ok, minted.ok ? '' : minted.reason)
ok('还给了 header', minted.ok && minted.cookie.header.includes('Max-Age='))

console.log('\n# 真机验证（对运行中的 dsh 发请求）')
try {
  const res = await fetch('http://127.0.0.1:3080/', {
    headers: { cookie: `${minted.cookie.name}=${minted.cookie.value}` },
    signal: AbortSignal.timeout(4000),
  })
  const html = await res.text()
  ok('带 cookie 首页返回 200', res.status === 200, 'status=' + String(res.status))
  ok('返回的是 dsh 页面', /<html/i.test(html) && html.length > 2000, 'len=' + String(html.length))
  const plain = await fetch('http://127.0.0.1:3080/', { signal: AbortSignal.timeout(4000) })
  ok('不带 cookie 仍是 401（证明 cookie 是有效因子）', plain.status === 401, 'status=' + String(plain.status))
} catch (err) {
  console.log('  skip dsh 未运行：' + String(err?.message ?? err))
}

console.log(failures === 0 ? '\nALL PASS' : '\nFAILED: ' + String(failures))
process.exit(failures === 0 ? 0 : 1)
