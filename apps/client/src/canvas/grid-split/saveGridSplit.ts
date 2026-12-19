/**
 * R13 宫格切分的「保存为图片节点」编排。
 *
 * 顺序是刻意的（spec「保护和失败行为」）：
 * claim 预览批（双击也只走一次）→ 本地批复核（结构 + 每张 PNG）→ fresh 模型目录 →
 * fresh 源图归属 → **按格号顺序**逐张 uploadImage → fresh 新资产归属（完整覆盖 + kind=image + id 不重复）→
 * 一次 `insertLibraryAssets`（原事务的预算/默认模型保护不绕过）。
 *
 * 每 `await` 之后都重读 guard：身份（服务地址 + 用户 + token 原文）、完整画布绑定
 * （会话 + 画布 + 保存世代 + 画布世代）、导航目标、源节点（asset/status/task/标题）。
 * 任何一项变了都不发新请求、不写图；已经上传的资产一律保留、绝不自动重传。
 *
 * 失败语义：
 * - 0 成功 + 服务端在落库前明确拒绝 → 整批回到 `fresh`，允许重试同一批；
 * - 0 成功 + 结果未知（网络/5xx/408/429）→ 终态 `upload-unknown`，锁住整批；
 * - 已有成功上传后任一失败/取消 → 终态 `partial`，整批零插入，已上传资产留在素材中心；
 * - 全部上传成功但归属复核/插入失败 → 终态 `insert-failed`，同样零插入、不重传。
 */
import type { CanvasNodeData } from '@huabu/shared'

import {
  ApiError,
  listModels,
  uploadImage,
  validateAssets,
  type ModelDto,
  type OwnedAssetMeta,
  type UploadResult,
} from '@/api/client'
import { identitySignature, isLiveBinding } from '@/canvas/media-library/useLibraryPreview'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasBinding, type CanvasNode } from '@/store/canvas'

import {
  checkCellPng,
  claimPreview,
  gridCells,
  gridFileName,
  gridNodeTitle,
  isGridSize,
  releasePreview,
  type GridCheck,
  type GridPreviewDraft,
} from './gridSplit'

// ---------- 源快照 ----------

export interface GridSourceSnapshot {
  nodeId: string
  kind: 'image'
  /** 打开窗口时的标题：新节点标题由它 + 格号组成 */
  title: string
  assetId: string
  status: CanvasNodeData['status']
  /** 归一成 null：缺省与空串都表示"没有任务" */
  taskId: string | null
}

/** 打开窗口时冻结的源节点快照；缺节点/不是 image/没有产物时返回 null */
export function readSourceSnapshot(
  nodes: readonly CanvasNode[],
  nodeId: string,
): GridSourceSnapshot | null {
  const node = nodes.find((item) => item.id === nodeId)
  if (!node) return null
  const data = node.data
  if (data.kind !== 'image') return null
  if (!data.assetId) return null
  return {
    nodeId: node.id,
    kind: 'image',
    title: data.title,
    assetId: data.assetId,
    status: data.status,
    taskId: data.taskId ? data.taskId : null,
  }
}

const SOURCE_FIELDS = ['nodeId', 'kind', 'title', 'assetId', 'status', 'taskId'] as const

/** 逐字段比对源快照：asset ABA、status 变化、新任务、改名都算漂移 */
export function isSameSourceSnapshot(
  live: GridSourceSnapshot | null,
  frozen: GridSourceSnapshot,
): boolean {
  if (!live) return false
  return SOURCE_FIELDS.every((field) => live[field] === frozen[field])
}

// ---------- 打开时的上下文与每步复核 ----------

export interface GridSplitContext {
  binding: CanvasBinding
  /** 打开窗口时的导航目标（`project/store.canvasId`） */
  navCanvasId: string
  /** 服务地址 + 用户 + token 原文 */
  identity: string
  source: GridSourceSnapshot
}

/**
 * 打开切分窗口时冻结一次上下文。
 *
 * 没有可用绑定（没有身份/没有画布）、导航目标已经不是这张图、源节点不满足入口条件时
 * 一律返回 null：宁可不打开，也不要开在一个不可信上下文里。
 */
export function readGridSplitContext(nodeId: string): GridSplitContext | null {
  const state = useCanvasStore.getState()
  const source = readSourceSnapshot(state.nodes, nodeId)
  if (!source) return null
  const node = state.nodes.find((item) => item.id === nodeId)
  if (!node) return null
  const data = node.data
  if (data.status !== 'idle' && data.status !== 'succeeded') return null
  if (data.taskId) return null
  const binding = canvasBinding()
  if (!binding) return null
  const navCanvasId = useProjectStore.getState().canvasId
  if (!navCanvasId || navCanvasId !== binding.canvasId) return null
  return { binding, navCanvasId, identity: identitySignature(), source }
}

/**
 * 现在还站在同一个上下文里吗？每 `await` 之后、每次发请求或写图之前都要问一次。
 * 现读现比：身份原文（含 token 换新）、绑定（含世代）、导航目标、源节点快照。
 */
export function isGridSplitContextLive(context: GridSplitContext): boolean {
  if (identitySignature() !== context.identity) return false
  if (useProjectStore.getState().canvasId !== context.navCanvasId) return false
  if (!isLiveBinding(context.binding)) return false
  const live = readSourceSnapshot(useCanvasStore.getState().nodes, context.source.nodeId)
  return isSameSourceSnapshot(live, context.source)
}

// ---------- 保存为图片节点 ----------

export type GridSaveStatus =
  | 'saved'
  | 'busy'
  | 'aborted'
  | 'rejected'
  | 'partial'
  | 'upload-unknown'
  | 'not-inserted'

export interface GridSaveResult {
  status: GridSaveStatus
  message: string
  /** 已经落进素材中心、但**没有**加入画布的格子数（明确告知，便于手动取用） */
  uploadedCount: number
  /** 已上传的资产 id（按格号顺序） */
  assetIds: string[]
  /** 成功时新建的 image 节点 id（按格号顺序） */
  nodeIds: string[]
}

export interface SaveGridInput {
  context: GridSplitContext
  /** 预览批次：同时携带格型、选择快照与每格 PNG */
  preview: GridPreviewDraft
  /** 生成预览时解码出的源图尺寸：用来复算真几何，确认草稿确实属于这张图 */
  dimensions: { width: number; height: number }
  /** 窗口关闭/批被替换：立刻作废，不再发新请求 */
  isCancelled?: () => boolean
}

/**
 * 哪些 HTTP 状态算"服务端在落库之前就明确拒绝"。
 *
 * 只有这几种能把整批放回 fresh 让用户重试：请求被鉴权/格式/体积校验挡下时，
 * 服务端一定没有写入任何资产。刻意**不含** 408 与所有 5xx（网关报错可能发生在
 * 后端已提交之后），也不含 429（重试会放大请求）。
 */
const PRE_COMMIT_REJECTION_STATUS = new Set([400, 401, 403, 404, 413, 415, 422])

function isPreCommitRejection(status: number): boolean {
  return PRE_COMMIT_REJECTION_STATUS.has(status)
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const LOST_MESSAGE = '画布或账号已变化，这批格子没有保存（没有向画布写入任何内容）'
const RETAINED = '已上传的格子仍保留在素材中心，可直接取用'

function batchShapeCheck(
  preview: GridPreviewDraft,
  dimensions: { width: number; height: number },
): GridCheck {
  if (!isGridSize(preview.size)) {
    return { ok: false, reason: '格型不支持（只提供 2×2 与 3×3），请重新选择' }
  }
  if (preview.selection.length === 0) {
    return { ok: false, reason: '至少选择一格再保存' }
  }
  if (preview.cells.length !== preview.selection.length) {
    return { ok: false, reason: '预览格子数与所选格数不一致，请重新预览切分' }
  }
  let rects
  try {
    rects = gridCells(dimensions.width, dimensions.height, preview.size)
  } catch (error) {
    return { ok: false, reason: messageOf(error, '这张图的尺寸无法切分') }
  }
  for (const [position, cell] of preview.cells.entries()) {
    const index = preview.selection[position]
    if (cell.index !== index || cell.number !== index + 1) {
      return { ok: false, reason: '预览格号与选择不一致，请重新预览切分' }
    }
    const rect = rects[index]
    if (cell.width !== rect.width || cell.height !== rect.height) {
      return { ok: false, reason: '预览尺寸与这张图的切分网格不一致，请重新预览切分' }
    }
  }
  return { ok: true }
}

/**
 * 把预览批里的所选格子保存成**一组新的 image 节点**（一次事务）。
 *
 * 不生成、不扣费、不加连线、不动原节点/边/分组/提示词/参考图；
 * 全部通过才调用 `insertLibraryAssets`，它自己会再复核绑定/预算/旧节点默认模型。
 */
export async function saveGridCellsAsNodes(input: SaveGridInput): Promise<GridSaveResult> {
  const { context, preview, dimensions } = input
  const cancelled = input.isCancelled ?? (() => false)
  const lost = () => cancelled() || !isGridSplitContextLive(context)
  const done = (
    status: GridSaveStatus,
    message: string,
    uploaded: readonly UploadResult[] = [],
    nodeIds: string[] = [],
  ): GridSaveResult => ({
    status,
    message,
    uploadedCount: uploaded.length,
    assetIds: uploaded.map((item) => item.asset_id),
    nodeIds,
  })

  if (!claimPreview(preview)) {
    return done('busy', '这批格子已经在保存，或已经保存过了，不会重复上传')
  }
  if (lost()) {
    releasePreview(preview, 'fresh')
    return done('aborted', LOST_MESSAGE)
  }

  // 本地批复核：结构 + 每张 PNG（类型/非空/魔数/10MiB），一个请求都不发
  const shape = batchShapeCheck(preview, dimensions)
  if (!shape.ok) {
    releasePreview(preview, 'fresh')
    return done('rejected', shape.reason)
  }
  for (const cell of preview.cells) {
    const png = await checkCellPng(cell.blob)
    if (!png.ok) {
      releasePreview(preview, 'fresh')
      return done('rejected', `第 ${cell.number} 格：${png.reason}`)
    }
  }
  if (lost()) {
    releasePreview(preview, 'fresh')
    return done('aborted', LOST_MESSAGE)
  }

  let models: ModelDto[]
  try {
    models = await listModels()
  } catch (error) {
    releasePreview(preview, 'fresh')
    if (lost()) return done('aborted', LOST_MESSAGE)
    return done(
      'rejected',
      `没能读取模型目录：${messageOf(error, '请求失败')}。这批格子还没有上传`,
    )
  }
  if (lost()) {
    releasePreview(preview, 'fresh')
    return done('aborted', LOST_MESSAGE)
  }

  let sourceProof: OwnedAssetMeta[]
  try {
    sourceProof = await validateAssets([context.source.assetId])
  } catch (error) {
    releasePreview(preview, 'fresh')
    if (lost()) return done('aborted', LOST_MESSAGE)
    return done(
      'rejected',
      `没能确认原图还在你的素材库里：${messageOf(error, '请求失败')}。这批格子还没有上传`,
    )
  }
  if (lost()) {
    releasePreview(preview, 'fresh')
    return done('aborted', LOST_MESSAGE)
  }
  const sourceStillMine = sourceProof.some(
    (asset) => asset?.id === context.source.assetId && asset.kind === 'image',
  )
  if (!sourceStillMine) {
    releasePreview(preview, 'fresh')
    return done(
      'rejected',
      '原图已不在你的素材库里或类型已变化，这批格子没有保存（也没有上传）',
    )
  }

  // 按格号顺序逐张上传
  const uploaded: UploadResult[] = []
  const seen = new Set<string>()
  for (const cell of preview.cells) {
    if (lost()) {
      if (uploaded.length === 0) {
        releasePreview(preview, 'fresh')
        return done('aborted', LOST_MESSAGE)
      }
      releasePreview(preview, 'partial')
      return done(
        'aborted',
        `${LOST_MESSAGE}；已上传 ${uploaded.length} 个格子，${RETAINED}`,
        uploaded,
      )
    }
    const label = gridNodeTitle(context.source.title, cell.number)
    const file = new File([cell.blob], gridFileName(label), { type: 'image/png' })
    let result: UploadResult
    try {
      result = await uploadImage(file)
    } catch (error) {
      if (uploaded.length === 0 && error instanceof ApiError && isPreCommitRejection(error.status)) {
        // 服务端在落库之前就明确拒绝了：允许重试同一批（零成功）
        releasePreview(preview, 'fresh')
        return done('rejected', messageOf(error, '服务器拒绝了这张格子'))
      }
      if (uploaded.length === 0) {
        releasePreview(preview, 'upload-unknown')
        const status = error instanceof ApiError ? `（服务器返回 ${error.status}）` : ''
        return done(
          'upload-unknown',
          `上传结果未知${status}：这批格子可能已经有部分进了素材中心，为避免重复素材不会自动重传；`
            + '请到素材中心确认后手动取用',
        )
      }
      releasePreview(preview, 'partial')
      const status = error instanceof ApiError ? `（服务器返回 ${error.status}）` : ''
      return done(
        'partial',
        `第 ${cell.number} 格上传失败${status}：${messageOf(error, '请求失败')}。`
          + `整批没有加入画布；已上传 ${uploaded.length} 个格子，${RETAINED}，为避免重复素材不会自动重传`,
        uploaded,
      )
    }
    uploaded.push(result)
    if (lost()) {
      releasePreview(preview, 'partial')
      return done(
        'aborted',
        `${LOST_MESSAGE}；已上传 ${uploaded.length} 个格子，${RETAINED}`,
        uploaded,
      )
    }
    // 上传返回的 id 不许重复：否则同一份资产会被插成两个节点
    if (seen.has(result.asset_id)) {
      releasePreview(preview, 'insert-failed')
      return done(
        'not-inserted',
        `服务端对两格返回了重复的素材 id：整批没有加入画布；已上传 ${uploaded.length} 个格子，${RETAINED}`,
        uploaded,
      )
    }
    seen.add(result.asset_id)
  }

  const uploadedIds = uploaded.map((item) => item.asset_id)
  let proofs: OwnedAssetMeta[]
  try {
    proofs = await validateAssets(uploadedIds)
  } catch (error) {
    releasePreview(preview, 'insert-failed')
    return done(
      'not-inserted',
      `没能确认新素材归属：${messageOf(error, '请求失败')}。整批没有加入画布；`
        + `已上传 ${uploaded.length} 个格子，${RETAINED}`,
      uploaded,
    )
  }
  if (lost()) {
    releasePreview(preview, 'insert-failed')
    return done(
      'not-inserted',
      `${LOST_MESSAGE}；已上传 ${uploaded.length} 个格子，${RETAINED}`,
      uploaded,
    )
  }

  // 完整覆盖 + kind=image：缺一张、类型变了都整批拒绝
  const proofKinds = new Map<string, string>()
  for (const asset of proofs) {
    if (asset?.id) proofKinds.set(asset.id, asset.kind)
  }
  const missing = uploadedIds.filter((id) => !proofKinds.has(id))
  const wrongKind = uploadedIds.filter((id) => proofKinds.get(id) !== undefined && proofKinds.get(id) !== 'image')
  if (missing.length > 0 || wrongKind.length > 0) {
    releasePreview(preview, 'insert-failed')
    return done(
      'not-inserted',
      `${wrongKind.length > 0 ? '有格子被服务端认成非图片素材' : '有格子的归属复核没通过'}：`
        + `整批没有加入画布；已上传 ${uploaded.length} 个格子，${RETAINED}`,
      uploaded,
    )
  }

  // 写图前最后一次完整复核：绑定/世代/导航/身份/源节点
  if (lost()) {
    releasePreview(preview, 'insert-failed')
    return done(
      'not-inserted',
      `${LOST_MESSAGE}；已上传 ${uploaded.length} 个格子，${RETAINED}`,
      uploaded,
    )
  }

  // 现事务插入：绑定/预算/旧节点默认模型保护全由 store 现读现判，这里不绕过、不弱化
  const items = preview.cells.map((cell, position) => ({
    assetId: uploaded[position].asset_id,
    kind: 'image' as const,
    label: gridNodeTitle(context.source.title, cell.number),
  }))
  const result = useCanvasStore.getState().insertLibraryAssets(
    items,
    context.binding,
    proofs,
    models,
  )
  if (!result.ok) {
    releasePreview(preview, 'insert-failed')
    return done(
      'not-inserted',
      `${result.message ?? '没能把这几格加入画布'}。已上传 ${uploaded.length} 个格子，${RETAINED}`,
      uploaded,
    )
  }
  releasePreview(preview, 'saved')

  const live = useCanvasStore.getState().nodes
  const nodeIds = uploadedIds.map(
    (assetId) => live.find((node) => node.data.kind === 'image' && node.data.assetId === assetId)?.id ?? '',
  )
  return done(
    'saved',
    `已保存 ${items.length} 个图片节点（按格号顺序，一次撤销即可整批移除）；未生成、未扣模型积分`,
    uploaded,
    nodeIds.filter(Boolean),
  )
}
