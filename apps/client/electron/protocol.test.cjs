'use strict'
// 协议决策层单元测试（纯 Node，无 Electron）。
// 只覆盖「决策」，不碰 fs / 网络：真实 asar 行为由 protocol-selfcheck 负责。
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const {
  APP_SCHEME,
  APP_HOST,
  mimeForPath,
  parseAppUrl,
  normalizePathname,
  resolveDistPath,
  parseRangeHeader,
  planResponse,
} = require('./protocol.cjs')

const ROOT = path.join(path.sep === '/' ? '/tmp' : 'C:\\tmp', 'huabu-dist')

test('常量与入口协议名固定', () => {
  assert.equal(APP_SCHEME, 'app')
  assert.equal(APP_HOST, 'huabu')
})

test('MIME：脚本/样式/字体/WASM/图片基表保持', () => {
  assert.equal(mimeForPath('/a/index.html'), 'text/html; charset=utf-8')
  assert.equal(mimeForPath('/a/b.js'), 'text/javascript; charset=utf-8')
  assert.equal(mimeForPath('/a/b.mjs'), 'text/javascript; charset=utf-8')
  assert.equal(mimeForPath('/a/b.css'), 'text/css; charset=utf-8')
  assert.equal(mimeForPath('/a/b.json'), 'application/json; charset=utf-8')
  assert.equal(mimeForPath('/a/b.wasm'), 'application/wasm')
  assert.equal(mimeForPath('/a/b.png'), 'image/png')
  assert.equal(mimeForPath('/a/b.svg'), 'image/svg+xml')
  assert.equal(mimeForPath('/a/b.woff2'), 'font/woff2')
  assert.equal(mimeForPath('/a/b.ttf'), 'font/ttf')
  assert.equal(mimeForPath('/a/b.unknown'), 'application/octet-stream')
})

test('MIME：编辑台媒体类型不再退化成 octet-stream', () => {
  assert.equal(mimeForPath('/m/a.mp4'), 'video/mp4')
  assert.equal(mimeForPath('/m/a.m4v'), 'video/mp4')
  assert.equal(mimeForPath('/m/a.mov'), 'video/quicktime')
  assert.equal(mimeForPath('/m/a.webm'), 'video/webm')
  assert.equal(mimeForPath('/m/a.mkv'), 'video/x-matroska')
  assert.equal(mimeForPath('/m/a.mp3'), 'audio/mpeg')
  assert.equal(mimeForPath('/m/a.wav'), 'audio/wav')
  assert.equal(mimeForPath('/m/a.m4a'), 'audio/mp4')
  assert.equal(mimeForPath('/m/a.ogg'), 'audio/ogg')
  assert.equal(mimeForPath('/m/a.flac'), 'audio/flac')
  assert.equal(mimeForPath('/m/a.avif'), 'image/avif')
})

test('URL：只接受 app://huabu', () => {
  assert.deepEqual(parseAppUrl('app://huabu/index.html'), { ok: true, pathname: '/index.html' })
  assert.deepEqual(parseAppUrl('app://huabu/'), { ok: true, pathname: '/' })
  assert.equal(parseAppUrl('app://evil/index.html').reason, 'host')
  assert.equal(parseAppUrl('https://huabu/index.html').reason, 'scheme')
  assert.equal(parseAppUrl('file:///etc/passwd').reason, 'scheme')
  assert.equal(parseAppUrl('not a url').reason, 'invalid-url')
})

test('路径归一：目录补 index.html，拒绝非法编码与 NUL', () => {
  assert.deepEqual(normalizePathname('/'), { ok: true, pathname: '/index.html' })
  assert.deepEqual(normalizePathname('/studios/'), { ok: true, pathname: '/studios/index.html' })
  assert.deepEqual(normalizePathname('/a%20b.js'), { ok: true, pathname: '/a b.js' })
  assert.equal(normalizePathname('/%E0%A4%A').reason, 'invalid-encoding')
  assert.equal(normalizePathname('/a%00.js').reason, 'invalid-path')
})

test('越界：..、反斜杠、编码穿越都被挡在根外', () => {
  const ok = resolveDistPath(ROOT, '/index.html')
  assert.equal(ok.ok, true)
  assert.equal(ok.filePath, path.join(ROOT, 'index.html'))

  for (const bad of [
    '/../../etc/passwd',
    '/a/../../../etc/passwd',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/..%2f..%2fetc/passwd',
    '/\\..\\..\\etc\\passwd',
    '/a\\b.js',
  ]) {
    const normalized = normalizePathname(bad)
    assert.equal(normalized.ok, true, `${bad} 应能归一但被根校验拒绝`)
    const resolved = resolveDistPath(ROOT, normalized.pathname)
    assert.equal(resolved.ok, false, `${bad} 不应落在 dist 内`)
    assert.equal(resolved.reason, 'outside-root')
  }
})

test('Range：单段、开区间、后缀、越界、非法', () => {
  const size = 1000
  assert.deepEqual(parseRangeHeader(undefined, size), { kind: 'none' })
  assert.deepEqual(parseRangeHeader('bytes=0-99', size), { kind: 'satisfiable', start: 0, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=100-', size), { kind: 'satisfiable', start: 100, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=-100', size), { kind: 'satisfiable', start: 900, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=0-9999', size), { kind: 'satisfiable', start: 0, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=1000-', size), { kind: 'unsatisfiable' })
  assert.deepEqual(parseRangeHeader('bytes=-0', size), { kind: 'unsatisfiable' })
  assert.deepEqual(parseRangeHeader('bytes=0-9,20-29', size), { kind: 'invalid' })
  assert.deepEqual(parseRangeHeader('bytes=abc', size), { kind: 'invalid' })
  assert.deepEqual(parseRangeHeader('items=0-9', size), { kind: 'invalid' })
  assert.deepEqual(parseRangeHeader('bytes=9-0', size), { kind: 'invalid' })
  assert.deepEqual(parseRangeHeader('bytes=0-9', 0), { kind: 'unsatisfiable' })
})

test('响应计划：200 / HEAD / 206 / 416 与缓存头', () => {
  const html = planResponse({ filePath: '/r/index.html', size: 1234, method: 'GET' })
  assert.equal(html.status, 200)
  assert.equal(html.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(html.headers['content-length'], '1234')
  assert.equal(html.headers['accept-ranges'], 'bytes')
  assert.equal(html.headers['x-content-type-options'], 'nosniff')
  assert.equal(html.headers['cache-control'], 'no-cache')
  assert.deepEqual(html.body, { offset: 0, length: 1234 })
  assert.equal(html.headers['content-range'], undefined)

  const head = planResponse({ filePath: '/r/index.html', size: 1234, method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.body, null)

  const asset = planResponse({ filePath: '/r/assets/index-ABC.js', size: 99, method: 'GET' })
  assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable')

  const wasm = planResponse({ filePath: '/r/x/filmcraft_web_bg.wasm', size: 47828208, method: 'GET' })
  assert.equal(wasm.headers['content-type'], 'application/wasm')
  assert.equal(wasm.headers['cache-control'], 'public, max-age=31536000, immutable')

  const parts = planResponse({ filePath: '/r/p/app/parts.txt', size: 58, method: 'GET' })
  assert.equal(parts.headers['cache-control'], 'no-cache')

  const partial = planResponse({ filePath: '/r/x.mp4', size: 1000, method: 'GET', rangeHeader: 'bytes=10-19' })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers['content-range'], 'bytes 10-19/1000')
  assert.equal(partial.headers['content-length'], '10')
  assert.deepEqual(partial.body, { offset: 10, length: 10 })

  const headRange = planResponse({ filePath: '/r/x.mp4', size: 1000, method: 'HEAD', rangeHeader: 'bytes=0-9' })
  assert.equal(headRange.status, 206)
  assert.equal(headRange.body, null)

  const beyond = planResponse({ filePath: '/r/x.mp4', size: 1000, method: 'GET', rangeHeader: 'bytes=2000-' })
  assert.equal(beyond.status, 416)
  assert.equal(beyond.headers['content-range'], 'bytes */1000')
  assert.equal(beyond.body, null)

  const malformed = planResponse({ filePath: '/r/x.mp4', size: 1000, method: 'GET', rangeHeader: 'bytes=zzz' })
  assert.equal(malformed.status, 200)
  assert.equal(malformed.headers['content-length'], '1000')

  const empty = planResponse({ filePath: '/r/empty.txt', size: 0, method: 'GET' })
  assert.equal(empty.status, 200)
  assert.equal(empty.headers['content-length'], '0')
  assert.equal(empty.body, null)
})
