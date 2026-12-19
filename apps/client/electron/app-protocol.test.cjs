'use strict'
// 协议处理层测试：用真实临时目录 + 真实 fs，验证状态码、头、切片与越界拒绝。
// 不启动 Electron；asar 场景由 protocol-selfcheck 证明。
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const { createAppProtocolHandler } = require('./app-protocol.cjs')

let root
let handler

test.before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'huabu-proto-'))
  await fsp.mkdir(path.join(root, 'assets'), { recursive: true })
  await fsp.mkdir(path.join(root, 'studios', 'filmcraft'), { recursive: true })
  await fsp.writeFile(path.join(root, 'index.html'), '<!doctype html><div id="root"></div>')
  await fsp.writeFile(path.join(root, 'assets', 'index-abc.js'), 'console.log(1)')
  await fsp.writeFile(path.join(root, 'studios', 'filmcraft', 'x.wasm'), Buffer.from([0, 97, 115, 109]))
  await fsp.writeFile(path.join(root, 'empty.txt'), '')
  // 5MB 带规律的二进制，用来验证 Range 只读对应区间
  const big = Buffer.alloc(5 * 1024 * 1024)
  for (let i = 0; i < big.length; i++) big[i] = i % 251
  await fsp.writeFile(path.join(root, 'big.bin'), big)
  // 越界符号链接：dist 里放一个指向 /etc 的链接必须被拒
  try {
    await fsp.symlink('/etc/hostname', path.join(root, 'leak.txt'))
  } catch {
    /* 无权限建链接时跳过该用例 */
  }
  handler = createAppProtocolHandler({ rootDir: root })
})

test.after(async () => {
  await fsp.rm(root, { recursive: true, force: true })
})

function req(pathname, init = {}) {
  return new Request(`app://huabu${pathname}`, init)
}

test('GET 入口页：200 + HTML + 可读正文', async () => {
  const res = await handler(req('/index.html'))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(res.headers.get('accept-ranges'), 'bytes')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.match(await res.text(), /id="root"/)
})

test('目录 URL 归一到 index.html', async () => {
  const res = await handler(req('/'))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8')
})

test('HEAD：有长度、无正文', async () => {
  const expected = Buffer.byteLength(fs.readFileSync(path.join(root, 'index.html')))
  const res = await handler(req('/index.html', { method: 'HEAD' }))
  assert.equal(res.status, 200)
  assert.equal(Number(res.headers.get('content-length')), expected)
  assert.equal(await res.text(), '')
})

test('Range：mid 切片只返回请求区间且字节正确', async () => {
  const res = await handler(req('/big.bin', { headers: { range: 'bytes=1000-1009' } }))
  assert.equal(res.status, 206)
  assert.equal(res.headers.get('content-range'), 'bytes 1000-1009/5242880')
  assert.equal(res.headers.get('content-length'), '10')
  const buf = Buffer.from(await res.arrayBuffer())
  assert.equal(buf.length, 10)
  assert.equal(buf[0], 1000 % 251)
  assert.equal(buf[9], 1009 % 251)
})

test('Range：后缀与开区间', async () => {
  const suffix = await handler(req('/big.bin', { headers: { range: 'bytes=-4' } }))
  assert.equal(suffix.status, 206)
  assert.equal(suffix.headers.get('content-range'), 'bytes 5242876-5242879/5242880')
  assert.equal((await suffix.arrayBuffer()).byteLength, 4)

  const open = await handler(req('/big.bin', { headers: { range: 'bytes=5242878-' } }))
  assert.equal(open.status, 206)
  assert.equal((await open.arrayBuffer()).byteLength, 2)
})

test('Range：越界 416 带 bytes */size', async () => {
  const res = await handler(req('/big.bin', { headers: { range: 'bytes=9999999-' } }))
  assert.equal(res.status, 416)
  assert.equal(res.headers.get('content-range'), 'bytes */5242880')
  assert.equal(res.headers.get('content-length'), '0')
})

test('WASM 头正确（编辑台内核可 instantiateStreaming）', async () => {
  const res = await handler(req('/studios/filmcraft/x.wasm'))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/wasm')
})

test('路径穿越与反斜杠都被拒绝，不返回系统文件', async () => {
  // 字面 ../ 会被 URL 解析器按 RFC 归一成 /etc/passwd，因此在 dist 内找不到 → 404；
  // 编码/反斜杠形式到达决策层后 → 403。两种都绝不能是 200 或系统文件内容。
  for (const bad of ['/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/..%2f..%2fetc/passwd', '/\\..\\..\\etc\\passwd']) {
    const res = await handler(req(bad))
    assert.ok([403, 404].includes(res.status), `${bad} → ${res.status}`)
    const body = await res.text()
    assert.ok(!body.includes('root:'), `${bad} 泄漏了系统文件内容`)
  }
})

test('错误 host / 错误 scheme 一律 403', async () => {
  assert.equal((await handler(new Request('app://evil/index.html'))).status, 403)
  assert.equal((await handler(new Request('https://huabu/index.html'))).status, 403)
})

test('缺文件 404；空文件 200 且 content-length 0', async () => {
  assert.equal((await handler(req('/nope.js'))).status, 404)
  const empty = await handler(req('/empty.txt'))
  assert.equal(empty.status, 200)
  assert.equal(empty.headers.get('content-length'), '0')
  assert.equal(await empty.text(), '')
})

test('dist 内的符号链接越界被真实路径校验拦住', async (t) => {
  if (!fs.existsSync(path.join(root, 'leak.txt'))) return t.skip('当前环境无法创建符号链接')
  const res = await handler(req('/leak.txt'))
  assert.equal(res.status, 403)
})
