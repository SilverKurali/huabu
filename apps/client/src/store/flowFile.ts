import type { CanvasEdgeDto, CanvasGroupDto, CanvasNodeDto } from '@/api/client'
import { nodeDataToDto, resultDataFromDto, resultVersionsToDto } from '@/api/client'
import type { Edge } from '@xyflow/react'

import { DRAFT_SCHEMA } from './draft'
import { type GraphDraft, type GraphIssue, remapGraph, validateGraph } from './graphCodec'
import type { CanvasGroup, CanvasNode } from './canvas'
import type { StudioSceneState } from './studioScenes'

/**
 * 版本化流程文件。
 *
 * 两种输入都要能进来：
 * - `huabu.canvas/1` 与 `huabu.canvas/2`：本项目导出的流程定义（v2 起带画布级场景）；
 * - `huabu.draft/1`：冲突处理时"下载本地备份"得到的画布备份。
 *   用户既然能下载，就必须有路把它恢复回来，否则那个下载按钮等于骗人。
 *
 * 文件里不含登录态、钱包、素材字节；素材只有 id 引用，导入时按归属策略清洗。
 */
/** 当前导出用的版本：v2 起 `graph` 里可以带画布级 3D 场景 */
export const FLOW_SCHEMA = 'huabu.canvas/2'
/** v1 没有场景字段，导入时按"这份文件没有场景"处理，照旧能打开 */
export const FLOW_SCHEMA_V1 = 'huabu.canvas/1'
export const FLOW_SCHEMAS: readonly string[] = [FLOW_SCHEMA, FLOW_SCHEMA_V1]
export const MAX_FLOW_BYTES = 8_000_000

export interface FlowOrigin {
  server: string
  userId: string
}

export interface FlowFile {
  /** 导出时总写当前版本；读取时 v1/v2 都认 */
  schema: string
  exportedAt: string
  app: { name: string; version: string }
  origin: FlowOrigin | null
  canvas: { name: string; viewport: { x: number; y: number; zoom: number } }
  graph: GraphDraft
  /** 依赖的素材 id 清单，仅用于提示，不含字节 */
  materials: { assetIds: string[] }
}

function dtoOfNode(node: CanvasNode): CanvasNodeDto {
  const dto = nodeDataToDto(node.id, node.position, node.data)
  // 执行态不进文件：导入时只应恢复"编辑内容"
  return { ...dto, status: dto.asset_id ? 'succeeded' : 'idle' }
}

export function collectAssetIds(graph: GraphDraft): string[] {
  const ids = new Set<string>()
  for (const node of graph.nodes) {
    const result = resultDataFromDto(node)
    if (result.assetId) ids.add(result.assetId)
    for (const version of result.resultVersions ?? []) ids.add(version.assetId)
    const refs = node.params?.ref_asset_ids
    if (Array.isArray(refs)) for (const ref of refs) if (typeof ref === 'string') ids.add(ref)
  }
  return [...ids]
}

export function buildFlowFile(input: {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
  viewport: { x: number; y: number; zoom: number }
  canvasName: string
  origin: FlowOrigin | null
  appVersion: string
  exportedAt?: number
  /** 画布级场景（导演台）。有就写进 `graph.studios`，没有就不写这个键 */
  studios?: StudioSceneState
}): FlowFile {
  const scenes = input.studios && Object.keys(input.studios).length > 0 ? input.studios : undefined
  const graph: GraphDraft = {
    ...(scenes ? { studios: scenes } : {}),
    nodes: input.nodes.map(dtoOfNode),
    edges: input.edges.map((edge) => ({ id: edge.id, source: edge.source, target: edge.target })),
    groups: input.groups.map((group) => ({
      id: group.id, name: group.name, x: group.x, y: group.y, w: group.w, h: group.h,
      member_ids: group.memberIds,
    })),
  }
  return {
    schema: FLOW_SCHEMA,
    exportedAt: new Date(input.exportedAt ?? Date.now()).toISOString(),
    app: { name: 'huabu', version: input.appVersion },
    origin: input.origin,
    canvas: { name: input.canvasName, viewport: input.viewport },
    graph,
    materials: { assetIds: collectAssetIds(graph) },
  }
}

export interface ParsedFlow {
  ok: true
  graph: GraphDraft
  origin: FlowOrigin | null
  /** 来自 huabu.draft/1 的备份 */
  fromBackup: boolean
  canvasName: string
  viewport: { x: number; y: number; zoom: number } | null
  assetIds: string[]
}
export type FlowParseResult = ParsedFlow | { ok: false; issues: GraphIssue[] }

const issue = (path: string, message: string): GraphIssue[] => [{ path, message }]

function asOrigin(raw: unknown): FlowOrigin | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.server !== 'string' || typeof value.userId !== 'string') return null
  return { server: value.server, userId: value.userId }
}

/**
 * 解析流程文本。任何一步不对就整份拒绝（失败零修改），不做"能读多少算多少"。
 */
export function parseFlowText(text: string): FlowParseResult {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, issues: issue('file', '文件是空的') }
  }
  if (text.length > MAX_FLOW_BYTES) {
    return { ok: false, issues: issue('file', `文件过大（上限 ${Math.round(MAX_FLOW_BYTES / 1024 / 1024)}MB）`) }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, issues: issue('file', '不是合法的 JSON 文件') }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: issue('file', '文件结构不对：顶层应当是对象') }
  }
  const data = raw as Record<string, unknown>

  if (data.schema === DRAFT_SCHEMA) {
    const validated = validateGraph({
      nodes: data.nodes, edges: data.edges, groups: data.groups ?? [],
      // 新版草稿把场景写在 studios 里；老草稿没有这个键，按"没有场景"处理
      ...(data.studios === undefined ? {} : { studios: data.studios }),
    })
    if (!validated.ok) return { ok: false, issues: validated.issues }
    const viewport = data.viewport && typeof data.viewport === 'object'
      ? data.viewport as Record<string, unknown>
      : null
    const zoom = viewport && typeof viewport.zoom === 'number' && Number.isFinite(viewport.zoom) ? viewport.zoom : 1
    return {
      ok: true,
      graph: validated.graph,
      origin: asOrigin({ server: data.server, userId: data.userId }),
      fromBackup: true,
      canvasName: typeof data.canvasId === 'string' ? `备份 ${data.canvasId}` : '画布备份',
      viewport: viewport
        ? {
            x: typeof viewport.x === 'number' && Number.isFinite(viewport.x) ? viewport.x : 0,
            y: typeof viewport.y === 'number' && Number.isFinite(viewport.y) ? viewport.y : 0,
            zoom,
          }
        : null,
      assetIds: collectAssetIds(validated.graph),
    }
  }

  if (typeof data.schema === 'string' && FLOW_SCHEMAS.includes(data.schema)) {
    const graphRaw = data.graph
    if (!graphRaw || typeof graphRaw !== 'object') {
      return { ok: false, issues: issue('graph', '流程文件缺少 graph 字段') }
    }
    const graphObject = graphRaw as Record<string, unknown>
    const validated = validateGraph({
      nodes: graphObject.nodes, edges: graphObject.edges, groups: graphObject.groups ?? [],
      ...(graphObject.studios === undefined ? {} : { studios: graphObject.studios }),
    })
    if (!validated.ok) return { ok: false, issues: validated.issues }
    const canvas = data.canvas && typeof data.canvas === 'object'
      ? data.canvas as Record<string, unknown>
      : {}
    const viewportRaw = canvas.viewport && typeof canvas.viewport === 'object'
      ? canvas.viewport as Record<string, unknown>
      : null
    return {
      ok: true,
      graph: validated.graph,
      origin: asOrigin(data.origin),
      fromBackup: false,
      canvasName: typeof canvas.name === 'string' && canvas.name ? canvas.name : '导入的流程',
      viewport: viewportRaw
        ? {
            x: typeof viewportRaw.x === 'number' && Number.isFinite(viewportRaw.x) ? viewportRaw.x : 0,
            y: typeof viewportRaw.y === 'number' && Number.isFinite(viewportRaw.y) ? viewportRaw.y : 0,
            zoom: typeof viewportRaw.zoom === 'number' && Number.isFinite(viewportRaw.zoom) ? viewportRaw.zoom : 1,
          }
        : null,
      assetIds: collectAssetIds(validated.graph),
    }
  }

  return {
    ok: false,
    issues: issue('schema', `不支持的文件版本：${String(data.schema ?? '（缺失）')}`),
  }
}

export interface AssetTrustResult {
  graph: GraphDraft
  /** 被清掉的素材引用条数 */
  cleared: number
  /** 素材来自别的服务器/别的账号 */
  foreign: boolean
  /** 同源但无法确认归属（素材库查询失败） */
  unverified: boolean
}

/**
 * 素材引用归属清洗（用户的明确规则）：
 * - 不同 server/user 的引用一律置空，**不**发请求去查别人的账号；
 * - 同身份也必须用权威素材库确认存在归属，不能盲信文件里的 asset_id；
 * - 确认不了（查询失败）时按"不可信"处理并说明，而不是默默保留。
 */
export function applyAssetTrust(graph: GraphDraft, options: {
  origin: FlowOrigin | null
  current: FlowOrigin | null
  ownedIds: Set<string> | null
}): AssetTrustResult {
  const { origin, current, ownedIds } = options
  const sameOrigin = Boolean(
    origin && current && origin.server === current.server && origin.userId === current.userId,
  )
  const foreign = Boolean(origin && current && !sameOrigin)
  const unverified = !foreign && ownedIds === null

  const keep = (id: string): boolean => {
    if (foreign || unverified) return false
    return ownedIds?.has(id) ?? false
  }

  let cleared = 0
  const nodes = graph.nodes.map((node) => {
    const result = resultDataFromDto(node)
    const versions = result.resultVersions ?? []
    const keptVersions = versions.filter((version) => keep(version.assetId))
    cleared += versions.length - keptVersions.length
    let assetId = result.assetId ?? null
    if (assetId && !keep(assetId)) {
      if (!versions.some((version) => version.assetId === assetId)) cleared++
      assetId = null
    }
    if (!assetId || !keptVersions.some((version) => version.assetId === assetId)) {
      assetId = keptVersions[keptVersions.length - 1]?.assetId ?? null
    }
    const rawRefs = node.params?.ref_asset_ids
    let refs: string[] | undefined
    if (Array.isArray(rawRefs)) {
      const kept: string[] = []
      for (const ref of rawRefs) {
        if (typeof ref !== 'string') continue
        if (keep(ref)) kept.push(ref)
        else cleared++
      }
      refs = kept
    }
    const params = { ...(node.params ?? {}) }
    if (refs === undefined) delete params.ref_asset_ids
    else params.ref_asset_ids = refs
    params.result_versions = resultVersionsToDto(keptVersions)
    params.selected_asset_id = assetId
    return {
      ...node,
      asset_id: assetId,
      status: assetId ? 'succeeded' : 'idle',
      params,
    }
  })

  return { graph: { ...graph, nodes }, cleared, foreign, unverified }
}

export interface ImportPlan {
  ok: true
  graph: GraphDraft
  fromBackup: boolean
  canvasName: string
  cleared: number
  foreign: boolean
  unverified: boolean
}
export type ImportPlanResult = ImportPlan | { ok: false; issues: GraphIssue[] }

/**
 * 解析 + 归属清洗一步到位。素材库只在"同源"时才查，跨账号一律不碰。
 */
export async function prepareImport(
  text: string,
  deps: {
    current: () => FlowOrigin | null
    /**
     * 用后端权威接口确认"这些引用确实属于当前账号"。
     * 入参是从文件里实际出现的 id（按需分批）；返回 null 表示无法确认。
     * 注意：不要拿"最近 N 条素材"当全集 —— 那会把更早的合法引用误清。
     */
    confirmOwned: (candidateIds: string[]) => Promise<string[] | null>
  },
): Promise<ImportPlanResult> {
  const parsed = parseFlowText(text)
  if (!parsed.ok) return parsed

  const current = deps.current()
  const sameOrigin = Boolean(
    parsed.origin && current
    && parsed.origin.server === current.server && parsed.origin.userId === current.userId,
  )

  let ownedIds: Set<string> | null = null
  if (sameOrigin) {
    try {
      const confirmed = await deps.confirmOwned(parsed.assetIds)
      ownedIds = confirmed === null ? null : new Set(confirmed)
    } catch {
      ownedIds = null
    }
  }

  const trust = applyAssetTrust(parsed.graph, { origin: parsed.origin, current, ownedIds })
  return {
    ok: true,
    graph: trust.graph,
    fromBackup: parsed.fromBackup,
    canvasName: parsed.canvasName,
    cleared: trust.cleared,
    foreign: trust.foreign,
    unverified: trust.unverified,
  }
}

/** 给界面用的一句话提示（不吹成功） */
export function describeTrust(plan: ImportPlan): string {
  if (plan.foreign) return '这份流程来自别的服务器或别的账号，素材引用已清空；图片/音频需要重新上传。'
  if (plan.unverified) return '暂时无法确认素材归属，素材引用已清空，请重新上传素材后再运行。'
  if (plan.cleared > 0) return `有 ${plan.cleared} 处素材引用不在你的素材库里，已清空。`
  return ''
}
