/**
 * 资源可用性探测：dist/公共目录里到底有没有真资源。
 *
 * 缺资源时必须明确告诉用户「未安装、去跑取包脚本」，并且**不渲染编辑器 iframe**，
 * 避免出现一个白板假界面让人以为能编辑。
 */
import type { StudioKind } from '@/studios/types'

import { studioResource } from './registry'

export type StudioResourceState =
  | { status: 'ready'; baseUrl: string; entryUrl: string }
  | { status: 'missing'; baseUrl: string; entryUrl: string; message: string }
  | { status: 'unverified'; baseUrl: string; entryUrl: string; message: string }
  | { status: 'error'; baseUrl: string; entryUrl: string; message: string }

/**
 * 解析入口的绝对 URL。
 *
 * vite 的 base 是 './'，所以不能写死 '/'；用 document.baseURI 解析，
 * 这样 dev（http://localhost:5173/studios/...）、生产 http、Electron file:// 都对。
 */
export function studioBaseUrl(kind: StudioKind, baseHref?: string): string {
  const pin = studioResource(kind)
  const href = baseHref ?? (typeof document !== 'undefined' ? document.baseURI : 'http://localhost/')
  const dir = pin.entry.replace(/[^/]+$/, '')
  return new URL(dir, href).toString()
}

export function studioEntryUrl(kind: StudioKind, baseHref?: string): string {
  const pin = studioResource(kind)
  const href = baseHref ?? (typeof document !== 'undefined' ? document.baseURI : 'http://localhost/')
  return new URL(pin.entry, href).toString()
}

export function missingResourceMessage(kind: StudioKind): string {
  const pin = studioResource(kind)
  // 随应用发布的自建工作台没有发行包可装：缺文件只可能是没跑构建，别让人去 fetch-vendor。
  if (pin.bundled) {
    return [
      `${pin.displayName}资源未构建：缺少 ${pin.entry}。`,
      `在项目根执行 pnpm --filter client studios:bridges 生成入口页与模块（three 从 node_modules 拷到 vendor/，不联网）。`,
    ].join('')
  }
  return [
    `${pin.displayName}资源未安装：缺少 ${pin.entry}。`,
    `在项目根执行 node integrations/studios/fetch-vendor.mjs --install 安装 ${pin.product} ${pin.version}（${pin.releaseAsset}，sha256 已固定）。`,
  ].join('')
}

/**
 * 探测入口页是否真的存在。
 * - http(s)：HEAD 入口页，200 + text/html 视为就绪，404 视为缺失，其它视为错误。
 * - file://：无法 HEAD，返回 unverified，由 iframe 的 load/error 事件兜底判定。
 */
export async function probeStudioResource(
  kind: StudioKind,
  options?: { fetchImpl?: typeof fetch; baseHref?: string },
): Promise<StudioResourceState> {
  const baseUrl = studioBaseUrl(kind, options?.baseHref)
  const entryUrl = studioEntryUrl(kind, options?.baseHref)
  const fetchImpl = options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (entryUrl.startsWith('file:')) {
    return {
      status: 'unverified',
      baseUrl,
      entryUrl,
      message: 'file:// 环境无法预检资源，改用加载结果判定',
    }
  }
  if (!fetchImpl) {
    return { status: 'unverified', baseUrl, entryUrl, message: '当前环境不支持 fetch 预检' }
  }
  try {
    let res = await fetchImpl(entryUrl, { method: 'HEAD', cache: 'no-store' })
    const isHttp = /^https?:/i.test(entryUrl)
    // 自定义协议（Electron 的 app://）或某些静态托管对 HEAD 支持不全（405/501/403）。
    // 直接据此报"资源未安装"会在打包后制造假阴性，所以非 http(s) 场景用 GET 复核一次。
    if (!res.ok && !isHttp && res.status !== 404 && res.status !== 410) {
      try {
        res = await fetchImpl(entryUrl, { method: 'GET', cache: 'no-store' })
      } catch {
        /* 保留 HEAD 的结果用于报错 */
      }
    }
    if (res.status === 404 || res.status === 410) {
      return { status: 'missing', baseUrl, entryUrl, message: missingResourceMessage(kind) }
    }
    if (!res.ok) {
      return {
        status: 'error',
        baseUrl,
        entryUrl,
        message: `资源预检失败：HTTP ${res.status}`,
      }
    }
    const type = res.headers.get('content-type') ?? ''
    if (type && !type.includes('html')) {
      return {
        status: 'error',
        baseUrl,
        entryUrl,
        message: `资源预检异常：入口返回 ${type}，不是 HTML 页面`,
      }
    }
    return { status: 'ready', baseUrl, entryUrl }
  } catch (error) {
    return {
      status: 'error',
      baseUrl,
      entryUrl,
      message: `资源预检失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
