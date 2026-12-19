/**
 * R60 视频剪辑（FilmCraft 快捷剪辑）：源闸门、上下文冻结、服务端 FFmpeg 截取与
 * 「保存为新视频节点」的纯逻辑层。
 *
 * 这一层不渲染 UI，也不操作 `<video>`：调用方（剪辑弹窗）负责播放器与选区；这里只做
 * 判定、上下文校验与保存编排。裁剪是**服务端 FFmpeg 无损截取**（前端 `<video>` 无法
 * 精确截流），所以没有本地解码/编码步骤，比音频提取简单得多。
 */
import { identitySignature, isLiveBinding } from '@/canvas/media-library/useLibraryPreview'
import { isSameSourceSnapshot, readSourceSnapshot, type FrameSourceSnapshot } from '@/canvas/frame-capture/frameCapture'
import { clipVideoAsset, isUnknownOutcomeError, listModels, validateAssets, type ModelDto, type OwnedAssetMeta } from '@/api/client'
import { canvasBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'
import { useProjectStore } from '@/project/store'

export type ClipCheck = { ok: true } | { ok: false; reason: string }

// ---------- 入口权限 ----------

/**
 * 这个节点现在能不能剪辑。
 *
 * 与音频提取同一套闸门：video + 有产物 + 没有在跑的任务（idle / succeeded）。
 */
export function canClipVideo(data: {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}): ClipCheck {
  if (data.kind !== 'video') return { ok: false, reason: '只有视频节点能剪辑' }
  if (!data.assetId) return { ok: false, reason: '这个视频节点还没有视频，先拿到一段视频再剪辑' }
  if (data.taskId) return { ok: false, reason: '这个节点还有任务在跑，等它结束后再剪辑' }
  if (data.status === 'queued' || data.status === 'running') {
    return { ok: false, reason: '视频正在生成中，等这段视频出来再剪辑' }
  }
  if (data.status === 'failed') return { ok: false, reason: '这次生成失败了，先重新生成视频再剪辑' }
  if (data.status === 'idle' || data.status === 'succeeded') return { ok: true }
  return { ok: false, reason: '这个节点的状态不支持剪辑' }
}

// ---------- 打开时的上下文与每步复核（复用 R12 的快照/身份/绑定判定） ----------

export interface ClipContext {
  binding: CanvasBinding
  navCanvasId: string
  identity: string
  source: FrameSourceSnapshot
}

export function readClipContext(nodeId: string): ClipContext | null {
  const state = useCanvasStore.getState()
  const node = state.nodes.find((item) => item.id === nodeId)
  if (!node) return null
  if (!canClipVideo(node.data).ok) return null
  const source = readSourceSnapshot(state.nodes, nodeId)
  if (!source) return null
  const binding = canvasBinding()
  if (!binding) return null
  const navCanvasId = useProjectStore.getState().canvasId
  if (!navCanvasId || navCanvasId !== binding.canvasId) return null
  return { binding, navCanvasId, identity: identitySignature(), source }
}

export function isClipContextLive(context: ClipContext): boolean {
  if (identitySignature() !== context.identity) return false
  if (useProjectStore.getState().canvasId !== context.navCanvasId) return false
  if (!isLiveBinding(context.binding)) return false
  const live = readSourceSnapshot(useCanvasStore.getState().nodes, context.source.nodeId)
  return isSameSourceSnapshot(live, context.source)
}

// ---------- 保存 ----------

/**
 * 单段剪辑的时长上限（秒）。与服务端 `clip_plan_srt.MAX_CLIP_SECONDS` 是同一个数字：
 * 客户端在发出请求前先按它预检，不让一段注定被拒的剪辑进入批量流程。
 */
export const MAX_CLIP_SECONDS = 300

/**
 * `unknown`：请求已发出但没收到回应，**这段剪辑可能已经进了素材中心**。
 * 与 `rejected`（服务端明确拒绝）严格区分：前者不许直接重试，要先对账。
 */
export type ClipSaveStatus = 'saved' | 'busy' | 'aborted' | 'rejected' | 'not-inserted' | 'unknown'

export interface ClipSaveResult {
  status: ClipSaveStatus
  message: string
  assetId?: string
  nodeId?: string
  /** 结果未知时：请求发出的时刻（ISO），对账据此找此后新建的素材 */
  attemptedAt?: string
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const LOST_MESSAGE = '画布或账号已变化，这段剪辑没有保存，请重新打开剪辑窗口'
const CLIPPED_ONLY = '剪辑已完成并进了素材中心，但没能加入画布；可在素材中心手动取用'
const UNKNOWN_MESSAGE = '这段剪辑请求已发出，但没收到服务器的回应：结果未知，素材中心里可能已经有这段剪辑。不要直接重复采用'

/**
 * 把 ``[start, end]`` 的剪辑结果保存成**一个新的 video 节点**。
 *
 * 顺序：单段上限预检 → 身份/绑定复核 → 服务端 FFmpeg 截取 → 结果分类 → 复核新素材归属
 * → 现事务插入。截取请求没有幂等键：网络/超时意味着**结果未知**而不是失败。
 */
export async function saveVideoClip(
  context: ClipContext,
  start: number,
  end: number,
): Promise<ClipSaveResult> {
  if (!isClipContextLive(context)) {
    return { status: 'aborted', message: LOST_MESSAGE }
  }
  // 单段上限预检：底层截取接口本来就拒收超长片段，这里先拦下，不发注定失败的请求
  if (end - start > MAX_CLIP_SECONDS) {
    return {
      status: 'rejected',
      message: `这段剪辑长 ${(end - start).toFixed(1)} 秒，超过单段上限 ${MAX_CLIP_SECONDS} 秒`,
    }
  }

  const attemptedAt = new Date().toISOString()
  let clipped: { asset_id: string }
  try {
    clipped = await clipVideoAsset(context.source.assetId, start, end)
  } catch (error) {
    // 未知的优先级高于"绑定失效"：素材可能已经剪出来了，不能说成"没有保存"
    if (isUnknownOutcomeError(error)) {
      return { status: 'unknown', message: UNKNOWN_MESSAGE, attemptedAt }
    }
    if (!isClipContextLive(context)) return { status: 'aborted', message: LOST_MESSAGE }
    return { status: 'rejected', message: messageOf(error, '剪辑失败') }
  }
  return insertClipAsset(context, clipped.asset_id)
}

/**
 * 把一段**已经在素材中心里**的剪辑加入画布：刚截出来的，或对账时认领的。
 * 调用方负责确认这个素材确实是那段剪辑（`assetId` 的来历说得清）。
 */
export async function insertClipAsset(context: ClipContext, assetId: string): Promise<ClipSaveResult> {
  if (!isClipContextLive(context)) {
    return { status: 'aborted', assetId, message: `${CLIPPED_ONLY}（画布或账号已变化）` }
  }

  let proof: OwnedAssetMeta[]
  try {
    proof = await validateAssets([assetId])
  } catch (error) {
    return { status: 'not-inserted', assetId, message: `${CLIPPED_ONLY}（没能确认新素材归属：${messageOf(error, '请求失败')}）` }
  }
  const clipIsVideo = proof.some((asset) => asset?.id === assetId && asset.kind === 'video')
  if (!clipIsVideo) {
    return { status: 'not-inserted', assetId, message: `${CLIPPED_ONLY}（服务端没有把它认成视频素材）` }
  }

  let models: ModelDto[]
  try {
    models = await listModels()
  } catch (error) {
    return { status: 'not-inserted', assetId, message: `${CLIPPED_ONLY}（没能读取模型目录：${messageOf(error, '请求失败')}）` }
  }
  if (!isClipContextLive(context)) {
    return { status: 'aborted', assetId, message: `${CLIPPED_ONLY}（画布或账号已变化）` }
  }

  const label = `${(context.source.title ?? '视频').trim() || '视频'} · 剪辑`
  const result = useCanvasStore.getState().insertLibraryAssets(
    [{ assetId, kind: 'video', label }],
    context.binding,
    proof,
    models,
  )
  if (!result.ok) {
    return {
      status: 'not-inserted',
      assetId,
      message: `${result.message ?? '没能把这段剪辑加入画布'}。${CLIPPED_ONLY}`,
    }
  }
  const added = useCanvasStore.getState().nodes.find(
    (node) => node.data.kind === 'video' && node.data.assetId === assetId,
  )
  return {
    status: 'saved',
    assetId,
    nodeId: added?.id,
    message: `已保存为视频节点「${label}」（未生成、未扣模型积分）`,
  }
}

/**
 * 整体平移选区（保持长度不变），clamp 到 ``[0, duration]``。
 * 供剪辑条的「移动选区」按钮用：入点/出点同时偏移，选段长度不动。
 */
export function shiftClipSelection(
  start: number,
  end: number,
  duration: number,
  delta: number,
): { start: number; end: number } {
  const length = end - start
  const newStart = Math.max(0, Math.min(start + delta, duration - length))
  return { start: newStart, end: newStart + length }
}
