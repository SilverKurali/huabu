'use strict'
// app:// 协议的决策层：只做 URL/路径/Range/MIME 判定，不碰 fs、不依赖 Electron。
//
// 这样这套规则可以在纯 Node 下测，也能被「主进程协议自检 CLI」复用，
// 保证自检跑的就是线上那份判定，而不是另一套仿写实现。
const path = require('node:path')

const APP_SCHEME = 'app'
const APP_HOST = 'huabu'

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
}

function mimeForPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase()
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

/** 只接受 app://huabu/<path>；host/scheme 不符一律拒绝。 */
function parseAppUrl(rawUrl) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'invalid-url' }
  }
  if (url.protocol !== `${APP_SCHEME}:`) return { ok: false, reason: 'scheme' }
  if (url.host !== APP_HOST) return { ok: false, reason: 'host' }
  return { ok: true, pathname: url.pathname || '/' }
}

/**
 * 解码并补全目录入口。返回的 pathname 仍可能是越界的，
 * 根校验由 resolveDistPath 负责（两处职责分开，便于分别测试）。
 */
function normalizePathname(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) {
    return { ok: false, reason: 'invalid-path' }
  }
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return { ok: false, reason: 'invalid-encoding' }
  }
  if (decoded.includes('\u0000')) return { ok: false, reason: 'invalid-path' }
  if (decoded.endsWith('/')) decoded += 'index.html'
  return { ok: true, pathname: decoded }
}

/** 归一化前先把 .. 压平，再用根前缀把结果挡在 dist 内。 */
function resolveDistPath(rootDir, pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) {
    return { ok: false, reason: 'invalid-path' }
  }
  // 反斜杠在 Windows 上也是分隔符，一旦出现就视为穿越尝试
  if (pathname.includes('\\') || pathname.includes('\u0000')) {
    return { ok: false, reason: 'outside-root' }
  }
  const candidate = path.resolve(rootDir, `.${pathname}`)
  const rootPrefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep
  if (candidate !== rootDir && !candidate.startsWith(rootPrefix)) {
    return { ok: false, reason: 'outside-root' }
  }
  return { ok: true, filePath: candidate }
}

/**
 * 解析单段 Range。多段/语法错误按 RFC 视为可忽略（返回 invalid → 200 全量）；
 * 起点越界或空文件上的 Range 返回 unsatisfiable → 416。
 */
function parseRangeHeader(value, size) {
  if (value === undefined || value === null || value === '') return { kind: 'none' }
  const raw = String(value).trim()
  const match = /^bytes=(.+)$/i.exec(raw)
  if (!match) return { kind: 'invalid' }
  const spec = match[1].trim()
  if (spec.includes(',')) return { kind: 'invalid' }
  const parts = /^(\d*)-(\d*)$/.exec(spec)
  if (!parts) return { kind: 'invalid' }
  const [, rawStart, rawEnd] = parts
  if (rawStart === '' && rawEnd === '') return { kind: 'invalid' }
  if (size <= 0) return { kind: 'unsatisfiable' }

  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    const start = Math.max(0, size - suffix)
    return { kind: 'satisfiable', start, end: size - 1 }
  }

  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start >= size) return { kind: 'unsatisfiable' }
  if (rawEnd === '') return { kind: 'satisfiable', start, end: size - 1 }
  const end = Number(rawEnd)
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'invalid' }
  return { kind: 'satisfiable', start, end: Math.min(end, size - 1) }
}

function cacheControlFor(filePath) {
  const p = String(filePath || '')
  const ext = path.extname(p).toLowerCase()
  // 入口页与工作台外壳必须每次校验，否则升级后旧外壳配新 wasm
  if (ext === '.html' || /parts\.txt$/i.test(p) || /studio-(?:app|bridge)\.js$/i.test(p)) return 'no-cache'
  // 带内容哈希的资源可以长缓存
  if (ext === '.wasm' || /[/\\]assets[/\\]/.test(p) || /studio-bridge\.[0-9a-f]+\.js$/i.test(p)) {
    return 'public, max-age=31536000, immutable'
  }
  return 'no-cache'
}

/** 纯决策：给定文件大小/方法/Range，产出状态码、响应头与需要读的字节区间。 */
function planResponse({ filePath, size, method = 'GET', rangeHeader } = {}) {
  const total = Number.isSafeInteger(size) && size >= 0 ? size : 0
  const isHead = String(method).toUpperCase() === 'HEAD'
  const headers = {
    'content-type': mimeForPath(filePath),
    'accept-ranges': 'bytes',
    'x-content-type-options': 'nosniff',
    'cache-control': cacheControlFor(filePath),
  }

  if (total === 0) {
    headers['content-length'] = '0'
    return { status: 200, headers, body: null }
  }

  const range = parseRangeHeader(rangeHeader, total)
  if (range.kind === 'unsatisfiable') {
    headers['content-range'] = `bytes */${total}`
    headers['content-length'] = '0'
    return { status: 416, headers, body: null }
  }
  if (range.kind === 'satisfiable') {
    const length = range.end - range.start + 1
    headers['content-range'] = `bytes ${range.start}-${range.end}/${total}`
    headers['content-length'] = String(length)
    return { status: 206, headers, body: isHead ? null : { offset: range.start, length } }
  }

  headers['content-length'] = String(total)
  return { status: 200, headers, body: isHead ? null : { offset: 0, length: total } }
}

module.exports = {
  APP_SCHEME,
  APP_HOST,
  MIME_BY_EXT,
  mimeForPath,
  parseAppUrl,
  normalizePathname,
  resolveDistPath,
  parseRangeHeader,
  cacheControlFor,
  planResponse,
}
