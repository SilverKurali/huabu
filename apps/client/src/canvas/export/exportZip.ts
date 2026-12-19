import type { CanvasNodeData } from '@huabu/shared'

import { getServerBase } from '@/api/client'

/**
 * R22 批量导出：把选中的图片/视频/音频打成一个 zip，一次交给用户。
 *
 * 这里直接 `fetch`，没有走 `api/client.ts` 的 `request()`：`request()` 只做
 * `JSON.parse`，而 zip 是二进制，走它必然解析失败。等 `api/client.ts` 有了专门的
 * 导出函数再换过来；冻结的是行为，不是这一层调用细节。
 */

/** 一次最多导出多少项：与服务端 `1..50` 的上限一致 */
export const MAX_EXPORT_ITEMS = 50

/**
 * 超时给到 120 秒：服务端要边读素材边写 zip，512MB 上限下耗时可能是分钟级。
 * 表单接口那套 15 秒会把"正在打包"当成"网络挂了"，用户重试只会更慢。
 */
const EXPORT_TIMEOUT_MS = 120_000

/**
 * 可导出的种类。文本/转文字的产物是字符串，不是文件；剧本、导演台、角色卡
 * 只是画布上的记录，导出它们需要另一套（文本包）设计，不属于本轮。
 */
const EXPORTABLE_KINDS: readonly CanvasNodeData['kind'][] = ['image', 'video', 'audio']

/** 请求体里的一项。字段名必须与服务端契约一致（snake_case） */
export interface ExportItem {
  asset_id: string
  name: string
}

/** 画布节点里"能导出"的那部分，把 id 与 assetId 摊平，调用方不用再判断 */
export interface ExportableNode {
  id: string
  assetId: string
  name: string
}

export interface ExportOutcome {
  ok: boolean
  blob?: Blob
  /** 服务端在响应头里回报的条数 */
  exported?: number
  skipped?: number
  /** 失败时的中文原因 */
  message?: string
}

/** 可导出的节点：只留 image/video/audio 且真有产物（生成中/失败没有 assetId） */
export function exportableNodes(
  nodes: readonly { id: string; data: CanvasNodeData }[],
): ExportableNode[] {
  const result: ExportableNode[] = []
  for (const node of nodes) {
    if (!EXPORTABLE_KINDS.includes(node.data.kind)) continue
    const assetId = node.data.assetId
    if (!assetId) continue
    result.push({ id: node.id, assetId, name: node.data.title })
  }
  return result
}

/**
 * 把选中的节点整理成请求体。
 *
 * 顺序原样保留：服务端按请求顺序写 zip 条目，用户在画布上看到的先后
 * 就是解压出来的先后。过滤（而不是让服务端 403/409）放在客户端，
 * 是为了"选了一个文本节点"这种事不会把整批导出带崩。
 */
export function buildExportItems(
  nodes: readonly { id: string; data: CanvasNodeData }[],
): ExportItem[] {
  return exportableNodes(nodes).map((node) => ({ asset_id: node.assetId, name: node.name }))
}

/**
 * 导出文件名的本地时间戳：`华埠导出-20261102-1830.zip`。
 *
 * 用本地时间而不是 UTC：用户翻下载目录时对的是自己的钟点。
 */
export function exportFileName(now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}`
  return `华埠导出-${date}-${time}.zip`
}

/** 响应头里的计数：缺失或非法时返回 undefined，由调用方决定兜底 */
function headerCount(res: Response, name: string): number | undefined {
  const raw = res.headers.get(name)
  if (!raw) return undefined
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 读服务端的中文原因（`{ code, message }`）。读不出来就交给调用方的通用文案 */
async function serverMessage(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { message?: unknown } | null
    const message = body?.message
    return typeof message === 'string' && message.trim() ? message : undefined
  } catch {
    // 网关错误页是 HTML，`json()` 会抛：这不是新信息，用通用文案即可
    return undefined
  }
}

/**
 * 调 `POST /api/export/zip`。
 *
 * 一律不抛异常：调用方是按钮点击，异常只会变成"点了没反应"。
 * 所有失败都翻译成中文 `message`。
 */
export async function requestExport(items: ExportItem[]): Promise<ExportOutcome> {
  // 空数组不请求：否则服务端必然 422，用户看到的却是"导出失败，请稍后重试"
  if (items.length === 0) return { ok: false, message: '先选中要导出的素材' }
  // 超限在本地先拦：服务端 422 的文案是给开发者看的，用户需要的是"分两批"
  if (items.length > MAX_EXPORT_ITEMS) {
    return {
      ok: false,
      message: `一次最多导出 ${MAX_EXPORT_ITEMS} 项，当前选中 ${items.length} 项，请分批导出`,
    }
  }

  const token = localStorage.getItem('huabu_token')
  let res: Response
  try {
    res = await fetch(`${getServerBase()}/api/export/zip`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    })
  } catch {
    return { ok: false, message: '导出失败，请稍后重试' }
  }

  if (!res.ok) {
    if (res.status === 401) return { ok: false, message: '登录状态已失效，请重新登录' }
    if (res.status === 409) {
      // 409 是"有话说"的那一类（全部被跳过 / 超总量上限），服务端文案带实际数字
      return { ok: false, message: (await serverMessage(res)) ?? '导出失败，请稍后重试' }
    }
    return { ok: false, message: '导出失败，请稍后重试' }
  }

  let blob: Blob
  try {
    blob = await res.blob()
  } catch {
    // 状态 200 但 body 断流：浏览器只有在读完时才知道，这里不能当成功
    return { ok: false, message: '导出失败，请稍后重试' }
  }

  return {
    ok: true,
    blob,
    // 头缺失时用请求条数兜底：zip 已经在手里，报 0 项会让人以为导出失败
    exported: headerCount(res, 'X-Exported-Count') ?? items.length,
    skipped: headerCount(res, 'X-Skipped-Count') ?? 0,
  }
}

/**
 * 触发浏览器下载，用完释放 blob URL。
 *
 * 时序：createObjectURL → 建 `<a download>` → 插进 body → click → 移出 DOM
 * → 1 秒后 revokeObjectURL。三处细节都有原因：
 * - 必须真的插进文档再点：Firefox 对游离节点的 click 不触发下载；
 * - 释放放在延迟里（与本仓库 `DownloadButton` 同一口径）：部分浏览器在 click
 *   返回后仍要去取 blob，立刻 revoke 会把刚发起的下载掐断；
 * - 释放失败不影响下载：`revokeObjectURL` 可能不存在（老 WebView / 测试环境），
 *   而下载在 click 时就已经交给浏览器了，为它抛错等于白丢一次导出。
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = href
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    // 节点必须摘掉：留在 body 里会跟着每次导出累积，直到页面刷新
    anchor.remove()
    setTimeout(() => {
      try {
        URL.revokeObjectURL(href)
      } catch {
        // 释放失败只影响内存，下载已经发出，不要让它变成一次失败的导出
      }
    }, 1000)
  }
}
