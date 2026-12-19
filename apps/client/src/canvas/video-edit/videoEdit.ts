/**
 * R83 视频编辑能力（依赖模型能力 · 第二批）的纯逻辑层。
 *
 * 视频编辑是**服务端同步能力**（LiblibAI volcano 系列：增强/去字幕/抠图），
 * 服务端同步返回新 asset_id，没有本地上传步骤。上下文冻结/复核复用
 * ``canvas/media-edit/nodeContext``（kind=video）。
 */
import {
  listModels,
  mediaEditVideo,
  validateAssets,
  type ModelDto,
  type OwnedAssetMeta,
} from '@/api/client'
import {
  isMediaNodeContextLive,
  readMediaNodeContext,
} from '@/canvas/media-edit/nodeContext'
import { useCanvasStore } from '@/store/canvas'

export type VideoEditCheck = { ok: true } | { ok: false; reason: string }

export const VIDEO_EDIT_OPERATIONS = [
  { key: 'video_enhance', label: '增强', description: '提升清晰度与画质，减少噪点' },
  { key: 'subtitle_erase', label: '去字幕', description: '擦除画面硬字幕，还原背景' },
  { key: 'video_matting', label: '抠图', description: '分离视频前景主体，便于合成' },
] as const

export type VideoEditOperation = (typeof VIDEO_EDIT_OPERATIONS)[number]['key']

export function videoOperationLabel(key: string): string {
  return VIDEO_EDIT_OPERATIONS.find((op) => op.key === key)?.label ?? '编辑'
}

export function canEditVideo(data: {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}): VideoEditCheck {
  if (data.kind !== 'video') return { ok: false, reason: '只有视频节点能做编辑' }
  if (!data.assetId) return { ok: false, reason: '这个视频节点还没有视频，先拿到一段视频再编辑' }
  if (data.taskId) return { ok: false, reason: '这个节点还有任务在跑，等它结束后再编辑' }
  if (data.status === 'queued' || data.status === 'running') {
    return { ok: false, reason: '视频正在生成中，等这段视频出来再编辑' }
  }
  if (data.status === 'failed') return { ok: false, reason: '这次生成失败了，先重新生成视频再编辑' }
  if (data.status === 'idle' || data.status === 'succeeded') return { ok: true }
  return { ok: false, reason: '这个节点的状态不支持编辑' }
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const RETAINED = '编辑结果仍保留在素材中心，可直接取用'

export type VideoEditSaveResult =
  | { ok: true; nodeId: string; message: string }
  | { ok: false; message: string }

export async function saveVideoEdit(
  nodeId: string,
  operation: VideoEditOperation,
  params: Record<string, number | string | undefined> = {},
): Promise<VideoEditSaveResult> {
  const context = readMediaNodeContext(nodeId, 'video')
  if (!context) {
    return { ok: false, message: '画布或这个视频的状态已经变了，请重新打开编辑窗口' }
  }

  let edited: { asset_id: string }
  try {
    edited = await mediaEditVideo(context.source.assetId, operation, params)
  } catch (error) {
    if (!isMediaNodeContextLive(context)) {
      return { ok: false, message: '画布或账号已变化，这次编辑没有保存' }
    }
    return { ok: false, message: messageOf(error, '视频编辑失败，请稍后重试') }
  }
  if (!isMediaNodeContextLive(context)) {
    return { ok: false, message: `编辑已完成，但画布或账号已变化，没有加入画布。${RETAINED}` }
  }

  let proof: OwnedAssetMeta[]
  try {
    proof = await validateAssets([edited.asset_id])
  } catch (error) {
    return { ok: false, message: `没能确认新素材归属：${messageOf(error, '请求失败')}。${RETAINED}` }
  }
  const isVideo = proof.some((asset) => asset?.id === edited.asset_id && asset.kind === 'video')
  if (!isVideo) {
    return { ok: false, message: `服务端没有把它认成视频素材。${RETAINED}` }
  }

  let models: ModelDto[]
  try {
    models = await listModels()
  } catch (error) {
    return { ok: false, message: `没能读取模型目录：${messageOf(error, '请求失败')}。${RETAINED}` }
  }
  if (!isMediaNodeContextLive(context)) {
    return { ok: false, message: `编辑已完成，但画布或账号已变化，没有加入画布。${RETAINED}` }
  }

  const label = `${(context.source.title ?? '视频').trim() || '视频'} · ${videoOperationLabel(operation)}`
  const result = useCanvasStore.getState().insertLibraryAssets(
    [{ assetId: edited.asset_id, kind: 'video', label }],
    context.binding,
    proof,
    models,
  )
  if (!result.ok) {
    return { ok: false, message: `${result.message ?? '没能把编辑结果加入画布'}。${RETAINED}` }
  }

  const added = useCanvasStore.getState().nodes.find(
    (node) => node.data.kind === 'video' && node.data.assetId === edited.asset_id,
  )
  return {
    ok: true,
    nodeId: added?.id ?? '',
    message: `已保存为视频节点「${label}」（未生成、未扣模型积分）`,
  }
}
