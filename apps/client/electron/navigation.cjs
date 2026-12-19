'use strict'
// 导航与外链策略：生产只放行本应用内部导航；开发模式额外放行显式白名单的 vite origin。
// 纯函数，便于 Node 测试；main.cjs/desktop-runtime.cjs 只负责把结果接上 Electron 事件。
const { APP_SCHEME, APP_HOST } = require('./protocol.cjs')

/** 是否是本应用页面（app://huabu/...）。iframe 里的 studios 也算，同源。 */
function isTrustedAppFrameUrl(url) {
  if (typeof url !== 'string' || url === '') return false
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  return parsed.protocol === `${APP_SCHEME}:` && parsed.host === APP_HOST
}

function originOf(url) {
  if (typeof url !== 'string' || url === '') return null
  try {
    const origin = new URL(url).origin
    return origin && origin !== 'null' ? origin : null
  } catch {
    return null
  }
}

/**
 * 页面内导航判定。
 * - 生产：只有 app://huabu；
 * - 开发：额外允许调用方显式给出的 devOrigins（vite 的 localhost/127.0.0.1:5173），
 *   不因为 isDev 就放开任意 http。
 */
function classifyNavigation(url, { devOrigins = [] } = {}) {
  if (isTrustedAppFrameUrl(url)) return 'allow'
  const origin = originOf(url)
  if (origin && Array.isArray(devOrigins) && devOrigins.includes(origin)) return 'allow'
  return 'block'
}

/** 新窗口/外链：只有 http(s) 能交给系统浏览器；file/javascript/data/blob/app 一律拒绝。 */
function classifyNewWindow(url) {
  if (typeof url !== 'string' || url === '') return 'block'
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return 'block'
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return 'external'
  return 'block'
}

module.exports = { isTrustedAppFrameUrl, originOf, classifyNavigation, classifyNewWindow }
