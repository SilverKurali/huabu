import type { CanvasEdgeDto, CanvasGroupDto, CanvasNodeDto } from '@/api/client'
import { resultDataFromDto, resultVersionsToDto } from '@/api/client'

import { draftKey, type LocalIdentity } from './identity'
import type { StudioSceneState } from './studioScenes'

/**
 * 本机草稿：保存失败时的最后一道防线。
 *
 * 只放编辑快照（节点/边/分组/视口 + 基础版本 + 时间），不含钱包、token、原始媒体字节。
 * 任何存储异常都必须如实返回失败原因 —— 界面不允许在这种情况下说"已备份到本机"。
 */
export const DRAFT_SCHEMA = 'huabu.draft/1'
/** localStorage 通常 5MB/源；留出余量，超限直接拒绝而不是写半截。 */
export const MAX_DRAFT_BYTES = 2_000_000
/** 结构上限：超过就当作坏草稿，不拿一份畸形数据去冻结界面 */
export const MAX_DRAFT_NODES = 5000
export const MAX_DRAFT_EDGES = 20_000
export const MAX_DRAFT_GROUPS = 500

export interface CanvasDraft {
  schema: string
  canvasId: string
  server: string
  userId: string
  /** 写下草稿时画布的服务端版本，用于判断草稿是否比服务器内容新 */
  baseVersion: number
  savedAt: number
  /**
   * 视图对象**原样保留**（服务端 viewport_json 是自由 JSON）。
   * 历史实现把它压成 `{x,y,zoom}`，等于在建草稿这一步就把画布级附加信息丢了。
   */
  viewport: { x: number; y: number; zoom: number } & Record<string, unknown>
  /** 画布级 3D 场景（借 `viewport.studios` 落库，见 store/studioScenes.ts） */
  studios?: StudioSceneState
  nodes: CanvasNodeDto[]
  edges: CanvasEdgeDto[]
  groups: CanvasGroupDto[]
}

export type DraftFailureReason = 'unavailable' | 'quota' | 'denied' | 'unknown'
export type DraftWriteResult =
  | { ok: true }
  | { ok: false; reason: DraftFailureReason; message: string }

function storage(): Storage | null {
  try {
    const ls = window.localStorage
    return ls ?? null
  } catch {
    return null
  }
}

/** 探测本机存储是否真的可写；隐私模式或企业策略下会不可用 */
export function draftStorageState(): 'ok' | 'unavailable' {
  const ls = storage()
  if (!ls) return 'unavailable'
  const probe = 'huabu_draft:probe'
  try {
    ls.setItem(probe, '1')
    ls.removeItem(probe)
    return 'ok'
  } catch {
    return 'unavailable'
  }
}

function failureOf(error: unknown): { reason: DraftFailureReason; message: string } {
  const name = (error as { name?: string } | null)?.name ?? ''
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return { reason: 'quota', message: '本机存储已满，本机备份未写入，请清理后重试' }
  }
  if (name === 'SecurityError' || name === 'NotAllowedError') {
    return { reason: 'denied', message: '当前环境不允许写入本机存储，本机备份未写入' }
  }
  return { reason: 'unknown', message: '本机备份写入失败，请检查客户端存储空间' }
}

export function writeDraft(draft: CanvasDraft): DraftWriteResult {
  const ls = storage()
  if (!ls) return { ok: false, reason: 'unavailable', message: '本机存储不可用，本机备份未写入' }

  let payload: string
  try {
    payload = JSON.stringify(draft)
  } catch {
    return { ok: false, reason: 'unknown', message: '草稿无法序列化，本机备份未写入' }
  }
  if (payload.length > MAX_DRAFT_BYTES) {
    return {
      ok: false,
      reason: 'quota',
      message: `画布过大（约 ${Math.round(payload.length / 1024)}KB），本机备份未写入`,
    }
  }

  try {
    ls.setItem(draftKey(draft, draft.canvasId), payload)
    return { ok: true }
  } catch (error) {
    return { ok: false, ...failureOf(error) }
  }
}

/** 只读回同身份同画布的草稿；任何不匹配或损坏都当作没有 */
export function readDraft(identity: LocalIdentity, canvasId: string): CanvasDraft | null {
  const ls = storage()
  if (!ls) return null
  let raw: string | null
  try {
    raw = ls.getItem(draftKey(identity, canvasId))
  } catch {
    return null
  }
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  return sanitizeDraft(parsed, identity, canvasId)
}

const isNum = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)
const isText = (value: unknown): value is string => typeof value === 'string'

const NODE_STATUSES = new Set(['idle', 'queued', 'running', 'succeeded', 'failed'])

/**
 * 校验并规整一份草稿。
 *
 * 原则：宁可判定"没有草稿"，也不把 NaN 坐标、悬空边、畸形结构带进画布；
 * 但空画布草稿是合法内容（离线清空），不能因为"空"就丢掉。
 * 视口数据坏了只回退默认视口，不值得为它扔用户一整份编辑。
 */
export function sanitizeDraft(
  raw: unknown, identity: LocalIdentity, canvasId: string,
): CanvasDraft | null {
  if (!raw || typeof raw !== 'object') return null
  const input = raw as Record<string, unknown>
  if (input.schema !== DRAFT_SCHEMA) return null
  if (input.canvasId !== canvasId) return null
  if (input.server !== identity.server || input.userId !== identity.userId) return null
  if (!isNum(input.baseVersion) || input.baseVersion < 0) return null

  if (!Array.isArray(input.nodes) || input.nodes.length > MAX_DRAFT_NODES) return null
  if (!Array.isArray(input.edges) || input.edges.length > MAX_DRAFT_EDGES) return null
  const rawGroups = input.groups === undefined ? [] : input.groups
  if (!Array.isArray(rawGroups) || rawGroups.length > MAX_DRAFT_GROUPS) return null

  const nodes: CanvasDraft['nodes'] = []
  for (const item of input.nodes) {
    if (!item || typeof item !== 'object') return null
    const node = item as Record<string, unknown>
    if (!isText(node.id) || !node.id) return null
    if (!isText(node.kind) || !node.kind) return null
    if (!isNum(node.x) || !isNum(node.y)) return null
    const params = node.params && typeof node.params === 'object'
      ? (node.params as Record<string, unknown>)
      : {}
    const result = resultDataFromDto({
      asset_id: isText(node.asset_id) ? node.asset_id : null,
      params,
      result_versions: node.result_versions as CanvasNodeDto['result_versions'],
      selected_asset_id: node.selected_asset_id as string | null | undefined,
    })
    if (params.result_versions !== undefined || result.resultVersions) {
      params.result_versions = resultVersionsToDto(result.resultVersions)
    }
    if (params.selected_asset_id !== undefined || result.assetId) {
      params.selected_asset_id = result.assetId ?? null
    }
    nodes.push({
      id: node.id,
      kind: node.kind,
      title: isText(node.title) ? node.title : '',
      x: node.x,
      y: node.y,
      status: isText(node.status) && NODE_STATUSES.has(node.status) ? node.status : 'idle',
      params,
      asset_id: result.assetId ?? null,
    })
  }

  const nodeIds = new Set(nodes.map((node) => node.id))
  const edges: CanvasDraft['edges'] = []
  for (const item of input.edges) {
    if (!item || typeof item !== 'object') return null
    const edge = item as Record<string, unknown>
    if (!isText(edge.id) || !isText(edge.source) || !isText(edge.target)) return null
    // 端点不存在的边进画布只会变成幽灵线
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue
    edges.push({ id: edge.id, source: edge.source, target: edge.target })
  }

  const groups: CanvasDraft['groups'] = []
  for (const item of rawGroups) {
    if (!item || typeof item !== 'object') return null
    const group = item as Record<string, unknown>
    if (!isText(group.id) || !isText(group.name)) return null
    if (!isNum(group.x) || !isNum(group.y) || !isNum(group.w) || !isNum(group.h)) return null
    if (group.w <= 0 || group.h <= 0) return null
    const members = Array.isArray(group.member_ids) ? group.member_ids : []
    const memberIds = members.filter((id): id is string => isText(id) && nodeIds.has(id))
    if (memberIds.length === 0) continue
    groups.push({ id: group.id, name: group.name, x: group.x, y: group.y, w: group.w, h: group.h, member_ids: memberIds })
  }

  const viewportRaw = (input.viewport ?? {}) as Record<string, unknown>
  // 未知键原样透传（只校准 x/y/zoom）：丢弃它们会让"画布级附加信息"在草稿这一步消失
  const viewport = {
    ...viewportRaw,
    x: isNum(viewportRaw.x) ? viewportRaw.x : 0,
    y: isNum(viewportRaw.y) ? viewportRaw.y : 0,
    zoom: isNum(viewportRaw.zoom) && viewportRaw.zoom > 0 ? viewportRaw.zoom : 1,
  }
  // 场景结构不认识就当作草稿里没有（不拿畸形数据去覆盖画布里的好数据）
  const studios = input.studios && typeof input.studios === 'object' && !Array.isArray(input.studios)
    ? (input.studios as StudioSceneState)
    : undefined

  return {
    schema: DRAFT_SCHEMA,
    canvasId,
    server: identity.server,
    userId: identity.userId,
    baseVersion: input.baseVersion,
    savedAt: isNum(input.savedAt) ? input.savedAt : Date.now(),
    viewport,
    ...(studios ? { studios } : {}),
    nodes,
    edges,
    groups,
  }
}

export function removeDraft(identity: LocalIdentity, canvasId: string): void {
  const ls = storage()
  if (!ls) return
  try {
    ls.removeItem(draftKey(identity, canvasId))
  } catch {
    /* 删不掉不影响编辑，草稿最多多存一份 */
  }
}

interface ContentLike {
  nodes: unknown[]
  edges: unknown[]
  groups?: unknown[]
}

function normParams(params: unknown): unknown[] {
  const p = (params ?? {}) as Record<string, unknown>
  const refs = Array.isArray(p.ref_asset_ids) ? [...p.ref_asset_ids].sort() : null
  return [p.prompt ?? '', p.model_id ?? null, p.voice ?? null, refs]
}

/**
 * 内容指纹：只比对"编辑内容"，忽略 task_id / billing / 字段顺序 / 多余键。
 * 用它判断草稿和服务器内容是否真的不同 —— 相同就不打扰用户。
 */
export function draftFingerprint(content: ContentLike): string {
  const nodes = (content.nodes as Record<string, unknown>[]).map((node) => {
    const result = resultDataFromDto(node as unknown as CanvasNodeDto)
    return [
      node.id,
      node.kind,
      node.title ?? '',
      node.x,
      node.y,
      normParams(node.params),
      result.assetId ?? null,
      (result.resultVersions ?? []).map((version) => [
        version.assetId,
        version.taskId ?? null,
        version.createdAt ?? null,
      ]),
    ] as unknown[]
  })
  nodes.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const edges = (content.edges as Record<string, unknown>[]).map((edge) => [edge.id, edge.source, edge.target] as unknown[])
  edges.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const groups = ((content.groups ?? []) as Record<string, unknown>[]).map((group) => [
    group.id,
    group.name ?? '',
    group.x,
    group.y,
    group.w,
    group.h,
    Array.isArray(group.member_ids) ? [...group.member_ids].map(String).sort() : [],
  ] as unknown[])
  groups.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  return JSON.stringify({ nodes, edges, groups })
}

export interface DraftOffer {
  draft: CanvasDraft
  /** 草稿基线版本落后于服务器：服务器已被别处改过 */
  stale: boolean
  /** 草稿是空画布：可能是在离线时清空的 */
  blank: boolean
}

/**
 * 是否值得提示恢复。
 *
 * 只要草稿内容与服务器不同就提示 —— 包括基线落后、包括空画布。
 * 之前按"基线不旧于服务器且有内容"过滤，会把"离线清空后关窗"和
 * "离线编辑期间别处改过远端"这两种真实未保存工作直接藏起来，
 * 那等于用防覆盖的理由替用户决定放弃编辑。
 */
export function describeDraftOffer(
  draft: CanvasDraft,
  server: ContentLike & { version?: number },
): DraftOffer | null {
  if (draftFingerprint(draft) === draftFingerprint(server)) return null
  return {
    draft,
    stale: draft.baseVersion < (server.version ?? 0),
    blank: draft.nodes.length + draft.edges.length + draft.groups.length === 0,
  }
}
