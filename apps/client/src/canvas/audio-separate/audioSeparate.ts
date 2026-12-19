/**
 * R83 人声分离（依赖模型能力 · 第二批）的纯逻辑层。
 *
 * 服务端同步返回多轨新素材（人声/伴奏等），一次插入多个音频节点。
 * 上下文冻结/复核复用 ``canvas/media-edit/nodeContext``（kind=audio）。
 */
import {
  listModels,
  mediaSeparateAudio,
  validateAssets,
  type ModelDto,
  type OwnedAssetMeta,
} from '@/api/client'
import {
  isMediaNodeContextLive,
  readMediaNodeContext,
} from '@/canvas/media-edit/nodeContext'
import { useCanvasStore } from '@/store/canvas'

export type AudioSeparateCheck = { ok: true } | { ok: false; reason: string }

export function canSeparateAudio(data: {
  kind: string
  status: string
  assetId?: string | null
  taskId?: string | null
}): AudioSeparateCheck {
  if (data.kind !== 'audio') return { ok: false, reason: '只有音频节点能做人声分离' }
  if (!data.assetId) return { ok: false, reason: '这个音频节点还没有音频，先拿到一段音频再分离' }
  if (data.taskId) return { ok: false, reason: '这个节点还有任务在跑，等它结束后再分离' }
  if (data.status === 'queued' || data.status === 'running') {
    return { ok: false, reason: '音频正在生成中，等这段音频出来再分离' }
  }
  if (data.status === 'failed') return { ok: false, reason: '这次生成失败了，先重新生成音频再分离' }
  if (data.status === 'idle' || data.status === 'succeeded') return { ok: true }
  return { ok: false, reason: '这个节点的状态不支持人声分离' }
}

function stemLabel(name: string): string {
  if (name === 'vocals') return '人声'
  if (name === 'background') return '伴奏'
  if (name === 'sfx') return '音效'
  return name || '轨'
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const RETAINED = '分离结果仍保留在素材中心，可直接取用'

export type AudioSeparateSaveResult =
  | { ok: true; count: number; message: string }
  | { ok: false; message: string }

export async function saveAudioSeparate(nodeId: string): Promise<AudioSeparateSaveResult> {
  const context = readMediaNodeContext(nodeId, 'audio')
  if (!context) {
    return { ok: false, message: '画布或这个音频的状态已经变了，请重新打开' }
  }

  let separated: { stems: { name: string; asset_id: string }[] }
  try {
    separated = await mediaSeparateAudio(context.source.assetId)
  } catch (error) {
    if (!isMediaNodeContextLive(context)) {
      return { ok: false, message: '画布或账号已变化，这次分离没有保存' }
    }
    return { ok: false, message: messageOf(error, '人声分离失败，请稍后重试') }
  }
  const stems = separated.stems ?? []
  if (stems.length === 0) {
    return { ok: false, message: '服务端没有返回任何分离结果' }
  }
  if (!isMediaNodeContextLive(context)) {
    return { ok: false, message: `分离已完成，但画布或账号已变化，没有加入画布。${RETAINED}` }
  }

  const ids = stems.map((stem) => stem.asset_id)
  let proof: OwnedAssetMeta[]
  try {
    proof = await validateAssets(ids)
  } catch (error) {
    return { ok: false, message: `没能确认新素材归属：${messageOf(error, '请求失败')}。${RETAINED}` }
  }
  const kinds = new Map(proof.map((asset) => [asset?.id, asset?.kind]))
  if (ids.some((id) => kinds.get(id) !== 'audio')) {
    return { ok: false, message: `有分离结果被服务端认成非音频素材。${RETAINED}` }
  }

  let models: ModelDto[]
  try {
    models = await listModels()
  } catch (error) {
    return { ok: false, message: `没能读取模型目录：${messageOf(error, '请求失败')}。${RETAINED}` }
  }
  if (!isMediaNodeContextLive(context)) {
    return { ok: false, message: `分离已完成，但画布或账号已变化，没有加入画布。${RETAINED}` }
  }

  const base = (context.source.title ?? '音频').trim() || '音频'
  const items = stems.map((stem) => ({
    assetId: stem.asset_id,
    kind: 'audio' as const,
    label: `${base} · ${stemLabel(stem.name)}`,
  }))
  const result = useCanvasStore.getState().insertLibraryAssets(
    items,
    context.binding,
    proof,
    models,
  )
  if (!result.ok) {
    return { ok: false, message: `${result.message ?? '没能把分离结果加入画布'}。${RETAINED}` }
  }
  return {
    ok: true,
    count: items.length,
    message: `已保存 ${items.length} 个音频节点（未生成、未扣模型积分）`,
  }
}
