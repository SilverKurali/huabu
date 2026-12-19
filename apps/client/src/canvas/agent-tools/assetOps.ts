/**
 * `asset_operator`：素材库的查询 / 改名 / 打标签 / 取链接，以及"删除"的确认回路。
 *
 * 分工是刻意的：
 * - **查 / 改名 / 打标签 / 取链接**走既有 `/api/library` 接口（归属校验、引用检查
 *   服务端本来就有，这里不重写一遍）；
 * - **删除不在这里执行**。素材在本项目是硬删（删行 + 删文件），既进不了画布撤销栈，
 *   也不进回收站（`routers/recycle.py` 只管项目/画布）。所以模型发来的 delete 只
 *   产出一张**待确认卡**（见 `index.ts`），用户点了确认才由 `deleteAgentAsset()`
 *   打 `POST /api/agent/asset/delete` —— 服务端会把行快照 + 文件挪进暂存区，
 *   再用 `restoreAgentAsset()` 可以放回来。模型自己写的 `confirm:true` 不算授权。
 *
 * 改名（只改显示名，`storage_key` 与文件不动）和打标签（整体替换）都是可改回的。
 */

import {
  fetchLibraryCatalog,
  getServerBase,
  listLibrary,
  renameAsset,
  REQUEST_TIMEOUT_MS,
  RequestTimeoutError,
  updateAssetTags,
  type LibraryItem,
} from '@/api/client'

import { clip, type ToolResult } from './types'

/** 素材列表一页的数量（与素材中心一致，别一次拉太多进上下文） */
const PAGE_SIZE = 20

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function describe(item: LibraryItem): string {
  const tags = item.tags.length > 0 ? `｜标签：${item.tags.join('/')}` : ''
  const kb = Math.max(1, Math.round(item.bytes / 1024))
  return `${item.id}｜${item.kind}｜${item.label || '未命名'}｜${kb}KB${tags}`
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败'
}

async function listAssets(op: Record<string, unknown>): Promise<ToolResult> {
  const kind = asString(op.kind)
  const query = asString(op.query)?.trim()
  const page = Number.parseInt(asString(op.cursor) ?? '1', 10)
  try {
    const result = await fetchLibraryCatalog({
      kind: kind === 'image' || kind === 'audio' || kind === 'video' ? kind : undefined,
      q: query,
      page: Number.isFinite(page) && page > 0 ? page : 1,
      page_size: PAGE_SIZE,
    })
    if (result.items.length === 0) {
      return { tool: 'asset_operator', ok: true, summary: '没有匹配的素材。', data: { total: result.total } }
    }
    const hasMore = result.page * result.page_size < result.total
    return {
      tool: 'asset_operator',
      ok: true,
      summary: clip(
        `素材 ${result.total} 条，第 ${result.page} 页（每页 ${result.page_size} 条）：\n`
          + result.items.map((item) => `- ${describe(item)}`).join('\n')
          + (hasMore ? `\n还有更多，用 cursor:"${result.page + 1}" 继续。` : ''),
      ),
      data: { total: result.total, page: result.page },
    }
  } catch (error) {
    return { tool: 'asset_operator', ok: false, summary: `查素材失败：${errorText(error)}` }
  }
}

async function getAsset(op: Record<string, unknown>): Promise<ToolResult> {
  const id = asString(op.asset_id)
  if (!id) return { tool: 'asset_operator', ok: false, summary: 'action=get 需要 asset_id' }
  const kind = asString(op.kind)
  try {
    // 没有"按 id 查单条"的接口：从最近 100 条里找（素材中心那一页够用）
    const items = await listLibrary(
      kind === 'image' || kind === 'audio' || kind === 'video' ? kind : undefined,
    )
    const hit = items.find((item) => item.id === id)
    if (!hit) {
      return {
        tool: 'asset_operator',
        ok: false,
        summary: `素材 ${id} 不在最近 100 条里（可能已删除或不是你的素材）`,
      }
    }
    const detail = {
      id: hit.id,
      kind: hit.kind,
      label: hit.label,
      mime: hit.mime,
      bytes: hit.bytes,
      tags: hit.tags,
      rating: hit.rating,
      created_at: hit.created_at,
    }
    return {
      tool: 'asset_operator',
      ok: true,
      summary: `素材详情：\n${JSON.stringify(detail, null, 1)}`,
      data: detail,
    }
  } catch (error) {
    return { tool: 'asset_operator', ok: false, summary: `读素材失败：${errorText(error)}` }
  }
}

async function renameAssetOp(op: Record<string, unknown>): Promise<ToolResult> {
  const id = asString(op.asset_id)
  const filename = asString(op.filename)?.trim()
  if (!id || !filename) {
    return { tool: 'asset_operator', ok: false, summary: 'action=rename 需要 asset_id 和 filename' }
  }
  try {
    const result = await renameAsset(id, filename)
    return {
      tool: 'asset_operator',
      ok: true,
      summary: `已把素材 ${id} 改名为「${result.label}」（只改显示名，文件不动）`,
      data: { id: result.id, label: result.label },
    }
  } catch (error) {
    return { tool: 'asset_operator', ok: false, summary: `改名失败：${errorText(error)}` }
  }
}

async function tagAssetOp(op: Record<string, unknown>): Promise<ToolResult> {
  const id = asString(op.asset_id)
  const tags = asStringArray(op.tags).slice(0, 20)
  if (!id || tags.length === 0) {
    return { tool: 'asset_operator', ok: false, summary: 'action=tag 需要 asset_id 和非空 tags' }
  }
  try {
    const result = await updateAssetTags(id, tags)
    return {
      tool: 'asset_operator',
      ok: true,
      // 打标签是整体替换：说清楚"现在是这些"，避免模型以为是在追加
      summary: `素材 ${id} 的标签已整体替换为：${result.tags.join('/') || '（空）'}`,
      data: { id, tags: result.tags },
    }
  } catch (error) {
    return { tool: 'asset_operator', ok: false, summary: `打标签失败：${errorText(error)}` }
  }
}

/** 素材访问地址：`/api/assets/<id>`，**需要登录态**，不是公开链接 */
async function getAssetUrl(op: Record<string, unknown>): Promise<ToolResult> {
  const id = asString(op.asset_id)
  if (!id) return { tool: 'asset_operator', ok: false, summary: 'action=get_url 需要 asset_id' }
  try {
    const items = await listLibrary()
    const hit = items.find((item) => item.id === id)
    if (!hit) {
      return {
        tool: 'asset_operator',
        ok: false,
        summary: `素材 ${id} 不在你的素材库里（可能已删除或不是你的素材）`,
      }
    }
    const path = `/api/assets/${id}`
    return {
      tool: 'asset_operator',
      ok: true,
      // 说清"要登录态"：否则模型会把它当公开链接贴给用户或喂给 web_fetch
      summary: `${hit.label || '素材'}（${hit.kind}）的访问地址：${path}\n`
        + '这个地址需要登录态（浏览器里打开即可，不能当公开链接分享，也不能用 web_fetch 抓）。',
      data: { id, path, absolute: `${getServerBase()}${path}` },
    }
  } catch (error) {
    return { tool: 'asset_operator', ok: false, summary: `取素材地址失败：${errorText(error)}` }
  }
}

/** 删除回执（服务端 `AssetDeleteOut`） */
export interface AssetDeleteReceipt {
  ok: boolean
  id: string
  label: string
  file_trashed: boolean
  restorable: boolean
}

/**
 * 删除/恢复请求的超时。取 15s：这两个接口在服务端只是"一次 SQLite 写 + 挪文件"，
 * 正常 100ms 内就回来；15s 还没响应基本就是网络断了或服务端卡住。
 *
 * 数字与文案都**只从 `api/client.ts` 取**（`REQUEST_TIMEOUT_MS` / `RequestTimeoutError`）：
 * 素材二进制下载（`fetchAssetBlobData`）用的是同一套，两处各拍一个数字就会出现
 * "删素材等 15 秒、下视频等 30 秒"这种说不清的不一致。
 */
export const ASSET_TIMEOUT_MS = REQUEST_TIMEOUT_MS

/**
 * 请求超时（**不等于失败**，语义见 `requestTimeoutMessage`）。
 *
 * 超时时请求很可能**已经到服务端并执行了** —— 删除尤其如此：服务端先写快照
 * 再删行，网络只是没把回执带回来。所以对外**不许**说"操作失败"，
 * 必须如实说"结果未知，请刷新确认"。
 *
 * 只保留 `action` 的窄类型（'删除' | '恢复'）给界面挑措辞用；文案本身继承自公共基类。
 */
export class AssetOpTimeout extends RequestTimeoutError {
  declare readonly action: '删除' | '恢复'

  constructor(timeoutMs: number, action: '删除' | '恢复') {
    super(timeoutMs, action)
    this.name = 'AssetOpTimeout'
  }
}

/** 与 `api/client.ts` 同源的鉴权头：只读 localStorage 里的 token，不引入新依赖 */
function authHeaders(): Record<string, string> {
  const token = typeof localStorage === 'undefined' ? null : localStorage.getItem('huabu_token')
  return token ? { Authorization: `Bearer ${token}` } : {}
}

/**
 * 带超时的 POST。超时抛 `AssetOpTimeout`，其它网络错误原样抛（那是"没连上"，不是"未知"）。
 *
 * 用自建 `AbortController` 而不是 `AbortSignal.timeout()`：后者在部分测试环境 /
 * 老 WebView 里没有，且这里还要区分"是超时"还是"别的原因中断"。
 */
async function postWithTimeout(
  path: string,
  body: unknown,
  action: '删除' | '恢复',
): Promise<Response> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, ASSET_TIMEOUT_MS)
  try {
    return await fetch(`${getServerBase()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (error) {
    if (timedOut) throw new AssetOpTimeout(ASSET_TIMEOUT_MS, action)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 从错误响应里取一句能给用户看的话。
 *
 * 两种形状都要认，否则真实报错会被吞成"HTTP 409"：
 * 1. 本项目 `app/main.py:127` 的 `HTTPException` 处理器把 `{code, message}`
 *    的 detail **原样铺在顶层**（`{"code":"asset_in_use","message":"…"}`）；
 * 2. FastAPI 默认形状是 `{"detail": "文本"}` 或 `{"detail": {…}}`。
 */
function errorDetail(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const body = payload as Record<string, unknown>
  const top = body.message
  if (typeof top === 'string' && top) return top
  const detail = body.detail
  if (typeof detail === 'string') return detail
  if (detail !== null && typeof detail === 'object') {
    const message = (detail as Record<string, unknown>).message
    if (typeof message === 'string') return message
  }
  const code = body.code
  if (typeof code === 'string' && code) return code
  return undefined
}

/**
 * 真正执行素材删除。**只能**由用户点确认卡之后调用。
 *
 * `confirm` 由前端写死成 `true`：它代表"用户刚刚在界面上点了确认"，
 * 而不是模型说的。服务端 `confirm_required` 拦的就是没有用户点击的情况。
 */
export async function deleteAgentAsset(assetId: string): Promise<AssetDeleteReceipt> {
  const res = await postWithTimeout('/api/agent/asset/delete', { asset_id: assetId, confirm: true }, '删除')
  const payload: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    throw new Error(errorDetail(payload) ?? `删除失败（HTTP ${res.status}）`)
  }
  return payload as AssetDeleteReceipt
}

/** 撤销一次 Agent 删除（把行与文件一起放回素材库） */
export async function restoreAgentAsset(assetId: string): Promise<{ ok: boolean; id: string }> {
  const res = await postWithTimeout('/api/agent/asset/restore', { asset_id: assetId }, '恢复')
  const payload: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    throw new Error(errorDetail(payload) ?? `恢复失败（HTTP ${res.status}）`)
  }
  return payload as { ok: boolean; id: string }
}

/** `asset_operator` 的唯一入口 */
export async function executeAssetOp(op: Record<string, unknown>): Promise<ToolResult> {
  const action = asString(op.action)
  switch (action) {
    case 'list':
      return listAssets(op)
    case 'get':
      return getAsset(op)
    case 'rename':
      return renameAssetOp(op)
    case 'tag':
      return tagAssetOp(op)
    case 'get_url':
      return getAssetUrl(op)
    case 'delete':
      // 真正的删除在确认卡之后由 deleteAgentAsset() 执行；这里只说明"没删"
      return {
        tool: 'asset_operator',
        ok: false,
        summary: '删除需要用户在确认卡上点确认，这里不会直接删（等用户点）',
        data: { pending_delete: true },
      }
    default:
      return {
        tool: 'asset_operator',
        ok: false,
        summary: `不支持的素材动作：${action ?? '（空）'}；只能 list/get/get_url/rename/tag/delete`,
      }
  }
}
