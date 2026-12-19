/**
 * 分镜视频顺序成片：候选梳理、选择排序、整批取素材。
 *
 * 这个模块只做纯逻辑与「带守卫的取素材」，不碰 React、不建节点、不扣费：
 *   1. 候选：当前画布上所有 **video** 节点，按画布从上到下 / 同排从左到右 / id 兜底稳定排序；
 *      只有 status==='succeeded' 且 assetId 非空的镜头才可用。
 *   2. 选择：1..12 段的**有序** nodeId 列表；两个不同节点指向同一个 assetId 视为重复镜头，
 *      顺序与重复次数都保留，绝不按 assetId 去重。
 *   3. 取素材：先整批 validateAssets 精确核对「每个 id 都属于自己且 kind=video」，
 *      再逐项 auth 取 Blob，并核实际 MIME、单文件 500MiB / 整批 1.5GiB 闸门。
 *      任一失败整批作废：不交出部分种子、不打开剪辑台。
 *   4. 每次 await 之后都回调调用方的 checkAlive（alive/op/绑定/raw token/源节点），
 *      失效就立刻停 —— 迟到的结果绝不允许打开工作台。
 */
import type { NodeStatus } from '@huabu/shared'

import type { CanvasNode } from '@/store/canvas'
import { formatOf, mediaKindOf, normalizeMime, sanitizeFileName } from '@/studios/media/files'
import type { StudioSeed } from '@/studios/types'

/** 一次成片最多 12 段（产品约束，不是性能上限）。 */
export const MAX_ASSEMBLY_SEGMENTS = 12
/** 打开弹窗时默认预选的段数：前 12 个可用视频。 */
export const ASSEMBLY_PRESELECT = MAX_ASSEMBLY_SEGMENTS
/** 单文件上限：与工作台注入闸门一致（500 MiB）。 */
export const MAX_ASSEMBLY_FILE_BYTES = 500 * 1024 * 1024
/** 整批上限：与工作台注入闸门一致（1.5 GiB）。 */
export const MAX_ASSEMBLY_BATCH_BYTES = 1536 * 1024 * 1024

export type CandidateReadiness = 'ready' | 'running' | 'failed' | 'idle'

export interface VideoCandidate {
  nodeId: string
  /** 已就绪时一定非空；其余情况为 null */
  assetId: string | null
  title: string
  status: NodeStatus
  readiness: CandidateReadiness
  /** 判据：assetId 非空且状态不在 queued/running/failed（见 isAssemblyUsable） */
  usable: boolean
  /** 直接展示给用户的状态文案（中文、不含糊） */
  statusLabel: string
}

const READINESS_LABEL: Record<CandidateReadiness, string> = {
  ready: '已就绪',
  running: '生成中',
  failed: '生成失败',
  idle: '未生成',
}
const NO_ASSET_LABEL = '无产物'
const IMPORTED_LABEL = '已导入'

/**
 * 状态文案：**先看真实状态**，再看有没有产物。
 *
 * 真实画布上 queued/running/failed 的节点通常都还没有 assetId（产物没出来或已失败），
 * 如果一律按"没有 assetId"显示成「无产物」，用户就分不清「还在生成」和「生成失败」，
 * 也无从知道该等还是该重试。所以：
 *   - 生成中 / 生成失败：只按状态说，与有没有旧 assetId 无关；
 *   - succeeded 但缺 assetId：这才是真的「无产物」；
 *   - idle：未生成。
 */
function statusLabelOf(
  readiness: CandidateReadiness,
  assetId: string | null,
  usable: boolean,
): string {
  if (readiness === 'running' || readiness === 'failed') return READINESS_LABEL[readiness]
  if (readiness === 'ready') return assetId ? READINESS_LABEL.ready : NO_ASSET_LABEL
  // idle：有产物 = 保存重进/上传/导出的既有素材（已导入，可用）；没产物才是未生成
  if (usable && assetId) return IMPORTED_LABEL
  return READINESS_LABEL.idle
}

function readinessOf(node: CanvasNode): CandidateReadiness {
  const status = node.data.status ?? 'idle'
  // 节点上还挂着任务 id = 这一镜的任务没结束（哪怕状态已经写成 succeeded、旧产物还在）
  if (node.data.taskId) return 'running'
  if (status === 'running' || status === 'queued') return 'running'
  if (status === 'failed') return 'failed'
  if (status === 'succeeded') return 'ready'
  return 'idle'
}

/**
 * 判断一段视频能不能进成片。
 *
 * **实测校准（浏览器验收暴露的真实链路）**：画布保存时服务端忽略客户端 `status`
 * （见 `apps/server/app/routers/canvas.py` 的节点落库逻辑），所以"用户刚上传/刚导出的视频"
 * 回读回来是 `status='idle'` + `asset_id` 在。旧规则只认 `succeeded` 会把这些**真实可用**
 * 的素材显示成"未生成"、连原有的上传/导出素材都选不中。
 *
 * 因此可用判据是：**有 assetId** 且状态属于「没有正在跑、也没失败」的两档：
 *   - `idle`（回读的既有/上传/导出素材）→ 已导入，可用；
 *   - `succeeded`（本次会话里刚生成完）→ 已就绪，可用；
 *   - `queued`/`running`/`failed` → **即使带着旧 assetId 也不可用**（产物不是当前证据）。
 * 纯函数导出，供 Dialog 的守卫复用：两边必须同一条规则，不能各写一份。
 */
export function isAssemblyUsable(
  status: NodeStatus | undefined,
  assetId: string | null | undefined,
  taskId?: string | null,
): boolean {
  const id = typeof assetId === 'string' ? assetId : ''
  if (!id) return false
  // 任务 id 非空 = 这一镜还在跑（或排队没登记状态）：保守拒绝，旧产物不是"当前证据"
  if (typeof taskId === 'string' && taskId) return false
  const normalized = status ?? 'idle'
  return normalized === 'idle' || normalized === 'succeeded'
}

function candidateOf(node: CanvasNode): VideoCandidate {
  const readiness = readinessOf(node)
  const assetId = typeof node.data.assetId === 'string' && node.data.assetId ? node.data.assetId : null
  const usable = isAssemblyUsable(node.data.status, assetId, node.data.taskId)
  return {
    nodeId: node.id,
    assetId,
    title: node.data.title || node.id,
    status: node.data.status ?? 'idle',
    readiness,
    usable,
    statusLabel: statusLabelOf(readiness, assetId, usable),
  }
}

/**
 * 候选清单：只收 video 节点，按 y → x → id 排序。
 *
 * 这个顺序只是**初始建议**（用户可手动上下移），但必须是确定的：
 * 依赖数组顺序会让同一张画布两次打开给出不同顺序。
 */
export function collectVideoCandidates(nodes: readonly CanvasNode[]): VideoCandidate[] {
  return nodes
    .filter((node) => node.data?.kind === 'video')
    .slice()
    .sort((a, b) => {
      const ay = a.position?.y ?? 0
      const by = b.position?.y ?? 0
      if (ay !== by) return ay - by
      const ax = a.position?.x ?? 0
      const bx = b.position?.x ?? 0
      if (ax !== bx) return ax - bx
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    .map(candidateOf)
}

/** 初始预选：候选顺序里前 N 个可用视频的 nodeId。 */
export function preselectCandidates(
  candidates: readonly VideoCandidate[],
  limit = ASSEMBLY_PRESELECT,
): string[] {
  return candidates
    .filter((candidate) => candidate.usable)
    .slice(0, Math.max(0, limit))
    .map((candidate) => candidate.nodeId)
}

/** 勾选/取消：新勾选的追加到顺序末尾；已达上限时不追加（由界面提示）。 */
export function toggleCandidate(selection: readonly string[], nodeId: string): string[] {
  if (selection.includes(nodeId)) return selection.filter((id) => id !== nodeId)
  if (selection.length >= MAX_ASSEMBLY_SEGMENTS) return selection.slice()
  return [...selection, nodeId]
}

/** 上移(-1)/下移(1)：只改顺序，越界不动。 */
export function moveCandidate(
  selection: readonly string[],
  nodeId: string,
  direction: -1 | 1,
): string[] {
  const next = selection.slice()
  const index = next.indexOf(nodeId)
  if (index < 0) return next
  const target = index + direction
  if (target < 0 || target >= next.length) return next
  const [moved] = next.splice(index, 1)
  next.splice(target, 0, moved!)
  return next
}

/** 从顺序里移除一段（画布节点本身不动）。 */
export function removeCandidate(selection: readonly string[], nodeId: string): string[] {
  return selection.filter((id) => id !== nodeId)
}

/** 点击「送入剪辑台」那一刻冻结下来的一段。 */
export interface AssemblyPick {
  nodeId: string
  assetId: string
  title: string
}

/**
 * 有序快照：只保留此刻仍可用（succeeded + assetId）的节点。
 *
 * 返回的是新对象数组，之后无论用户怎么改选择都不会影响已经在飞的这一批。
 */
export function snapshotPicks(
  candidates: readonly VideoCandidate[],
  selection: readonly string[],
): AssemblyPick[] {
  const byNodeId = new Map(candidates.map((candidate) => [candidate.nodeId, candidate]))
  const picks: AssemblyPick[] = []
  for (const nodeId of selection) {
    const candidate = byNodeId.get(nodeId)
    if (!candidate || !candidate.usable || !candidate.assetId) continue
    picks.push({ nodeId, assetId: candidate.assetId, title: candidate.title })
  }
  return picks
}

/**
 * 段文件名：`01_标题.mp4`。
 *
 * 扩展名跟**实际 MIME** 走（不跟用户标题走），否则 mp4 字节被叫成 .mov；
 * 标题先按既有 sanitizeFileName 契约清洗（只取最后一段、去非法字符），
 * 去掉自带的同名扩展名避免 `a.mp4.mp4`，空标题给 `镜头01` 兜底。
 */
export function segmentFileName(index: number, title: string, mime: string): string {
  const seq = String(index + 1).padStart(2, '0')
  const ext = formatOf({ type: normalizeMime(mime) })
  const cleaned = sanitizeFileName(title, '')
  const base = cleaned.replace(/\.[a-z0-9]{2,5}$/i, '').trim()
  const label = base || `镜头${seq}`
  return sanitizeFileName(`${seq}_${label}.${ext}`, `${seq}_镜头.${ext}`)
}

/** 取素材依赖：全部可注入，测试里不需要真实网络。 */
export interface AssemblyLoadDeps {
  /** 批量核对素材归属（后端只返回当前账号拥有且存在的 id） */
  validateAssets: (assetIds: string[]) => Promise<{ id: string; kind: string }[]>
  /** 带 auth 取回素材 Blob（宿主侧完成，URL/token 不进 iframe） */
  fetchAssetBlobData: (assetId: string) => Promise<{ blob: Blob; mime: string; name: string }>
  /**
   * 每次 await 之后的存活检查：返回 null 表示仍然有效；
   * 返回字符串表示已失效，字符串就是给用户看的原因。
   */
  checkAlive: () => string | null
}

export type AssemblyLoadResult =
  | { ok: true; seeds: StudioSeed[] }
  | { ok: false; message: string }

function fail(message: string): AssemblyLoadResult {
  return { ok: false, message }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function titlesOf(picks: readonly AssemblyPick[]): string {
  return picks.map((pick) => `「${pick.title}」`).join('、')
}

/**
 * 整批取素材：全成功才返回有序 StudioSeed[]。
 *
 * 顺序固定为：本地参数闸门 → 归属校验 → 逐项取 Blob；
 * 每次 await 之后都重验守卫，任一失败立刻整批作废（不返回部分结果）。
 */
export async function loadAssemblySeeds(
  picks: readonly AssemblyPick[],
  deps: AssemblyLoadDeps,
): Promise<AssemblyLoadResult> {
  if (picks.length === 0) return fail('先选中至少 1 段已就绪的视频镜头')
  if (picks.length > MAX_ASSEMBLY_SEGMENTS) {
    return fail(`一次最多 ${MAX_ASSEMBLY_SEGMENTS} 段，当前选了 ${picks.length} 段`)
  }

  const staleBeforeValidate = deps.checkAlive()
  if (staleBeforeValidate) return fail(staleBeforeValidate)

  const uniqueAssetIds = [...new Set(picks.map((pick) => pick.assetId))]
  let owned: { id: string; kind: string }[]
  try {
    owned = await deps.validateAssets(uniqueAssetIds)
  } catch (error) {
    return fail(`无法确认素材归属：${describeError(error)}`)
  }

  const staleAfterValidate = deps.checkAlive()
  if (staleAfterValidate) return fail(staleAfterValidate)

  const byAssetId = new Map((owned ?? []).map((asset) => [asset.id, asset]))
  const missing = picks.filter((pick) => !byAssetId.has(pick.assetId))
  if (missing.length > 0) {
    return fail(`这些镜头的素材已失效或不属于当前账号，未打开剪辑台：${titlesOf(missing)}`)
  }
  const wrongKind = picks.filter((pick) => byAssetId.get(pick.assetId)?.kind !== 'video')
  if (wrongKind.length > 0) {
    return fail(`这些镜头指向的不是视频素材，未打开剪辑台：${titlesOf(wrongKind)}`)
  }

  const seeds: StudioSeed[] = []
  let totalBytes = 0
  for (let index = 0; index < picks.length; index += 1) {
    const pick = picks[index]!
    const staleBeforeFetch = deps.checkAlive()
    if (staleBeforeFetch) return fail(staleBeforeFetch)

    let loaded: { blob: Blob; mime: string; name: string }
    try {
      loaded = await deps.fetchAssetBlobData(pick.assetId)
    } catch (error) {
      return fail(`取回「${pick.title}」失败：${describeError(error)}`)
    }

    const staleAfterFetch = deps.checkAlive()
    if (staleAfterFetch) return fail(staleAfterFetch)

    const mime = normalizeMime(loaded.mime || loaded.blob?.type)
    if (mediaKindOf(mime) !== 'video') {
      return fail(`「${pick.title}」取回来的不是视频（${mime || '未知类型'}），未打开剪辑台`)
    }
    const size = loaded.blob?.size ?? 0
    if (size === 0) return fail(`「${pick.title}」取回的是空文件，未打开剪辑台`)
    if (size > MAX_ASSEMBLY_FILE_BYTES) {
      return fail(
        `「${pick.title}」${Math.round(size / 1024 / 1024)}MiB 超过单文件上限 ${Math.round(
          MAX_ASSEMBLY_FILE_BYTES / 1024 / 1024,
        )}MiB，未打开剪辑台`,
      )
    }
    totalBytes += size
    if (totalBytes > MAX_ASSEMBLY_BATCH_BYTES) {
      return fail(`整批素材 ${Math.round(totalBytes / 1024 / 1024)}MiB 超过上限 1.5GiB，未打开剪辑台`)
    }

    seeds.push({
      file: { blob: loaded.blob, name: segmentFileName(index, pick.title, mime), type: mime },
      sourceAssetId: pick.assetId,
    })
  }

  return { ok: true, seeds }
}
