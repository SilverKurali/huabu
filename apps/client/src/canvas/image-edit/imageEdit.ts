/**
 * R82 图片编辑能力（依赖模型能力 · 第一批）的纯逻辑层。
 *
 * 这一层不渲染 UI：调用方（编辑弹窗）负责选操作与参数；这里只做
 * 入口判定、上下文冻结/复核与「保存为新图片节点」的编排。
 *
 * 图片编辑是**服务端同步能力**（LiblibAI 去背景/抠图/擦除/重绘/扩图/补光/高清放大），
 * 服务端同步返回新 asset_id，没有本地上传步骤——所以失败语义比宫格切分简单：
 * 要么成功插入，要么「结果进了素材中心但没进画布」。
 */
import type { CanvasNodeData } from '@huabu/shared'

import {
  listModels,
  mediaEditImage,
  validateAssets,
  type ModelDto,
  type OwnedAssetMeta,
} from '@/api/client'
import { identitySignature, isLiveBinding } from '@/canvas/media-library/useLibraryPreview'
import {
  isGridSplitContextLive,
  readGridSplitContext,
  type GridSplitContext,
} from '@/canvas/grid-split/saveGridSplit'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

export type ImageEditCheck = { ok: true } | { ok: false; reason: string }

export const IMAGE_EDIT_OPERATIONS = [
  { key: 'remove_background', label: '去背景', description: '去掉杂乱背景，只留透明主体' },
  { key: 'matting', label: '抠图', description: '精细抠出人物或物体边缘' },
  { key: 'erase', label: '擦除', description: '擦掉画面里多余的物体或水印' },
  { key: 'redraw', label: '重绘', description: '保留构图，重新绘制细节质感' },
  { key: 'outpaint', label: '扩图', description: '向四周延展画面，补全边角' },
  { key: 'relight', label: '补光', description: '调整光线方向与画面氛围' },
  { key: 'upscale', label: '高清放大', description: '提升分辨率，补清模糊细节' },
] as const

export type ImageEditOperation = (typeof IMAGE_EDIT_OPERATIONS)[number]['key']

export function operationLabel(key: string): string {
  return IMAGE_EDIT_OPERATIONS.find((op) => op.key === key)?.label ?? '编辑'
}

/**
 * 这个节点现在能不能做图片编辑。
 * 与服务端素材编辑同一套闸门：image + 有产物 + 没有在跑的任务（idle / succeeded）。
 */
export function canImageEdit(data: {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}): ImageEditCheck {
  if (data.kind !== 'image') return { ok: false, reason: '只有图片节点能做编辑' }
  if (!data.assetId) return { ok: false, reason: '这个图片节点还没有图片，先拿到一张图再编辑' }
  if (data.taskId) return { ok: false, reason: '这个节点还有任务在跑，等它结束后再编辑' }
  if (data.status === 'queued' || data.status === 'running') {
    return { ok: false, reason: '图片正在生成中，等这张图出来再编辑' }
  }
  if (data.status === 'failed') return { ok: false, reason: '这次生成失败了，先重新生成图片再编辑' }
  if (data.status === 'idle' || data.status === 'succeeded') return { ok: true }
  return { ok: false, reason: '这个节点的状态不支持编辑' }
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const RETAINED = '编辑结果仍保留在素材中心，可直接取用'

export type ImageEditSaveResult =
  | { ok: true; nodeId: string; message: string }
  | { ok: false; message: string }

/**
 * 对 ``nodeId`` 对应的图片执行一次编辑并保存成新图片节点。
 *
 * 顺序：冻结上下文（复用宫格切分的 image 节点上下文）→ 服务端编辑 → 复核新素材归属
 * → 现事务插入。每次 await 后都重读上下文，变了就不写图、不发新请求。
 */
export async function saveImageEdit(
  nodeId: string,
  operation: ImageEditOperation,
  params: Record<string, number | string | undefined> = {},
): Promise<ImageEditSaveResult> {
  const context = readGridSplitContext(nodeId)
  if (!context) {
    return { ok: false, message: '画布或这个图片的状态已经变了，请重新打开编辑窗口' }
  }

  let edited: { asset_id: string }
  try {
    edited = await mediaEditImage(context.source.assetId, operation, params)
  } catch (error) {
    if (!isGridSplitContextLive(context)) {
      return { ok: false, message: '画布或账号已变化，这次编辑没有保存' }
    }
    return { ok: false, message: messageOf(error, '图片编辑失败，请稍后重试') }
  }
  if (!isGridSplitContextLive(context)) {
    return { ok: false, message: `编辑已完成，但画布或账号已变化，没有加入画布。${RETAINED}` }
  }

  let proof: OwnedAssetMeta[]
  try {
    proof = await validateAssets([edited.asset_id])
  } catch (error) {
    return { ok: false, message: `没能确认新素材归属：${messageOf(error, '请求失败')}。${RETAINED}` }
  }
  const isImage = proof.some((asset) => asset?.id === edited.asset_id && asset.kind === 'image')
  if (!isImage) {
    return { ok: false, message: `服务端没有把它认成图片素材。${RETAINED}` }
  }

  let models: ModelDto[]
  try {
    models = await listModels()
  } catch (error) {
    return { ok: false, message: `没能读取模型目录：${messageOf(error, '请求失败')}。${RETAINED}` }
  }
  if (!isGridSplitContextLive(context)) {
    return { ok: false, message: `编辑已完成，但画布或账号已变化，没有加入画布。${RETAINED}` }
  }

  const label = `${(context.source.title ?? '图片').trim() || '图片'} · ${operationLabel(operation)}`
  const result = useCanvasStore.getState().insertLibraryAssets(
    [{ assetId: edited.asset_id, kind: 'image', label }],
    context.binding,
    proof,
    models,
  )
  if (!result.ok) {
    return { ok: false, message: `${result.message ?? '没能把编辑结果加入画布'}。${RETAINED}` }
  }

  const added = useCanvasStore.getState().nodes.find(
    (node) => node.data.kind === 'image' && node.data.assetId === edited.asset_id,
  )
  return {
    ok: true,
    nodeId: added?.id ?? '',
    message: `已保存为图片节点「${label}」（未生成、未扣模型积分）`,
  }
}
