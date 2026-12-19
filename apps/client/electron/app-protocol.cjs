'use strict'
// app:// 的 IO 层：把 protocol.cjs 的决策落成真实 Response。
//
// 设计要点（对应 design D）：
//   - 不把整个资源无条件读进内存：一律 createReadStream + 区间读，47MB wasm 也不会整块进堆；
//   - HEAD 只回头不回体；Range 返回 206，越界 416 + bytes */size；
//   - 路径先用决策层挡越界，再用 realpath 二次确认（防止 dist 里放符号链接指向系统文件）。
const fsSync = require('node:fs')
const fsp = require('node:fs/promises')
const nodePath = require('node:path')
const { Readable } = require('node:stream')

const { parseAppUrl, normalizePathname, resolveDistPath, planResponse } = require('./protocol.cjs')

const TEXT_HEADERS = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' }

function createAppProtocolHandler({ rootDir, fsPromises = fsp, fsStream = fsSync, pathImpl = nodePath } = {}) {
  if (!rootDir) throw new Error('createAppProtocolHandler 需要 rootDir')
  const root = pathImpl.resolve(String(rootDir))
  let realRootPromise = null
  const getRealRoot = () => {
    if (!realRootPromise) {
      realRootPromise = Promise.resolve()
        .then(() => fsPromises.realpath(root))
        .catch(() => root)
    }
    return realRootPromise
  }

  const forbidden = () => new Response('Forbidden', { status: 403, headers: TEXT_HEADERS })
  const notFound = () => new Response('Not found', { status: 404, headers: TEXT_HEADERS })

  return async function handler(request) {
    const parsed = parseAppUrl(request.url)
    if (!parsed.ok) return forbidden()

    const normalized = normalizePathname(parsed.pathname)
    if (!normalized.ok) return forbidden()

    const resolved = resolveDistPath(root, normalized.pathname)
    if (!resolved.ok) return forbidden()

    let real
    try {
      real = await fsPromises.realpath(resolved.filePath)
    } catch {
      return notFound()
    }
    const realRoot = await getRealRoot()
    const realRootPrefix = realRoot.endsWith(pathImpl.sep) ? realRoot : realRoot + pathImpl.sep
    if (real !== realRoot && !real.startsWith(realRootPrefix)) return forbidden()

    let stat
    try {
      stat = await fsPromises.stat(real)
    } catch {
      return notFound()
    }
    if (!stat.isFile()) return notFound()

    const method = String(request.method || 'GET').toUpperCase()
    const rangeHeader =
      request.headers && typeof request.headers.get === 'function' ? request.headers.get('range') : undefined
    const plan = planResponse({ filePath: real, size: stat.size, method, rangeHeader })

    if (plan.body === null || method === 'HEAD') {
      return new Response(null, { status: plan.status, headers: plan.headers })
    }

    const stream = fsStream.createReadStream(real, {
      start: plan.body.offset,
      end: plan.body.offset + plan.body.length - 1,
    })
    // 读流出错时不要把错误变成未处理异常：转成流错误，由 Chromium 侧表现为请求失败
    stream.on('error', () => {})
    return new Response(Readable.toWeb(stream), { status: plan.status, headers: plan.headers })
  }
}

module.exports = { createAppProtocolHandler }
