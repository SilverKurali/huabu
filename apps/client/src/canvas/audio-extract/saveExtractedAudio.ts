/**
 * R16 视频提取音频：把已提取的 WAV 保存成**一个新的 audio 节点**。
 *
 * 顺序与 R12 截帧完全一致，只是把 image 换成 audio：
 * claim 快照 → WAV 自检 → fresh 模型目录（只用于新节点的默认模型/音色）→
 * fresh 源视频归属 → uploadAudio → fresh 新资产归属 → 现 insertLibraryAssets 单事务。
 *
 * 不生成、不扣费、不加连线、不动原节点/边/分组/提示词/参考图；每个 `await` 之后
 * 都重读 guard（身份原文、完整画布绑定、导航目标、源节点快照）。
 */
import {
  ApiError,
  listModels,
  uploadAudio,
  validateAssets,
  type ModelDto,
  type OwnedAssetMeta,
  type UploadResult,
} from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import {
  audioNodeTitle,
  checkWavBlob,
  claimAudioDraft,
  isAudioExtractContextLive,
  releaseAudioDraft,
  wavFileName,
  type AudioExtractContext,
  type AudioExtractionDraft,
} from './audioExtract'

export type AudioSaveStatus = 'saved' | 'busy' | 'aborted' | 'rejected' | 'upload-unknown' | 'not-inserted'

export interface AudioSaveResult {
  status: AudioSaveStatus
  message: string
  /** 已经落进素材中心的音频资产（可能但未加入画布） */
  assetId?: string
  /** 成功时画布上新建的 audio 节点 id */
  nodeId?: string
}

export interface SaveAudioInput {
  context: AudioExtractContext
  draft: AudioExtractionDraft
  /** 窗口关闭/草稿被替换：立刻作废，不再发新请求 */
  isCancelled?: () => boolean
}

/**
 * 哪些 HTTP 状态算"服务端在落库之前就明确拒绝"。
 *
 * 只有这几种能把草稿放回 fresh 让用户重试：鉴权/格式/体积/内容校验挡下时，
 * 服务端一定没有写入任何资产。刻意**不含** 408 与所有 5xx（反向代理的 502/504
 * 完全可能发生在后端已经提交之后），也不含 429。
 */
const PRE_COMMIT_REJECTION_STATUS = new Set([400, 401, 403, 404, 413, 415, 422])

function isPreCommitRejection(status: number): boolean {
  return PRE_COMMIT_REJECTION_STATUS.has(status)
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const LOST_MESSAGE = '画布或账号已变化，这段音频没有保存，请重新打开提取窗口'
const UPLOADED_ONLY = '音频已上传到素材中心，但没能加入画布；这段音频不会再重复上传，可在素材中心手动取用'

/**
 * 把已提取的 WAV 保存成一个**新的 audio 节点**。
 *
 * 草稿状态由本函数推进（claim/release），调用方只读 `draft.state` 决定按钮状态。
 */
export async function saveExtractedAudioNode(input: SaveAudioInput): Promise<AudioSaveResult> {
  const { context, draft } = input
  const cancelled = input.isCancelled ?? (() => false)
  const lost = () => cancelled() || !isAudioExtractContextLive(context)

  if (!claimAudioDraft(draft)) {
    return { status: 'busy', message: '这段音频已经在保存，或已经保存过了，不会重复上传' }
  }
  if (lost()) {
    releaseAudioDraft(draft, 'fresh')
    return { status: 'aborted', message: LOST_MESSAGE }
  }

  const wav = await checkWavBlob(draft.wav)
  if (!wav.ok) {
    releaseAudioDraft(draft, 'fresh')
    return { status: 'rejected', message: wav.reason }
  }
  if (lost()) {
    releaseAudioDraft(draft, 'fresh')
    return { status: 'aborted', message: LOST_MESSAGE }
  }

  let models: ModelDto[]
  try {
    models = await listModels()
  } catch (error) {
    releaseAudioDraft(draft, 'fresh')
    if (lost()) return { status: 'aborted', message: LOST_MESSAGE }
    return {
      status: 'rejected',
      message: `没能读取模型目录：${messageOf(error, '请求失败')}。这段音频还没有上传`,
    }
  }
  if (lost()) {
    releaseAudioDraft(draft, 'fresh')
    return { status: 'aborted', message: LOST_MESSAGE }
  }

  let sourceProof: OwnedAssetMeta[]
  try {
    sourceProof = await validateAssets([context.source.assetId])
  } catch (error) {
    releaseAudioDraft(draft, 'fresh')
    if (lost()) return { status: 'aborted', message: LOST_MESSAGE }
    return {
      status: 'rejected',
      message: `没能确认原视频还在你的素材库里：${messageOf(error, '请求失败')}。这段音频还没有上传`,
    }
  }
  if (lost()) {
    releaseAudioDraft(draft, 'fresh')
    return { status: 'aborted', message: LOST_MESSAGE }
  }
  const sourceStillMine = sourceProof.some(
    (asset) => asset?.id === context.source.assetId && asset.kind === 'video',
  )
  if (!sourceStillMine) {
    releaseAudioDraft(draft, 'fresh')
    return {
      status: 'rejected',
      message: '原视频已不在你的素材库里或类型已变化，这段音频没有保存（也没有上传）',
    }
  }

  const label = audioNodeTitle(context.source.title)
  const file = new File([draft.wav], wavFileName(label), { type: 'audio/wav' })
  let uploaded: UploadResult
  try {
    uploaded = await uploadAudio(file)
  } catch (error) {
    if (error instanceof ApiError && isPreCommitRejection(error.status)) {
      // 服务端在落库之前就明确拒绝了（类型/体积/内容/鉴权）：允许重试同一份音频
      releaseAudioDraft(draft, 'fresh')
      return { status: 'rejected', message: messageOf(error, '服务器拒绝了这段音频') }
    }
    // 其它情况一律按"结果未知"处理：网络中断/超时没有可信回执，5xx 可能已经落库。
    // 不能放回 fresh，否则同一次点击会多出一份重复素材。
    releaseAudioDraft(draft, 'upload-unknown')
    const status = error instanceof ApiError ? `（服务器返回 ${error.status}）` : ''
    return {
      status: 'upload-unknown',
      message: `上传结果未知${status}：这段音频可能已经进了素材中心，为避免重复素材不会自动重传；`
        + '请到素材中心确认后手动取用',
    }
  }
  if (lost()) {
    releaseAudioDraft(draft, 'orphaned')
    return { status: 'aborted', assetId: uploaded.asset_id, message: `${UPLOADED_ONLY}（画布或账号已变化）` }
  }

  let audioProof: OwnedAssetMeta[]
  try {
    audioProof = await validateAssets([uploaded.asset_id])
  } catch (error) {
    releaseAudioDraft(draft, 'insert-failed')
    return {
      status: 'not-inserted',
      assetId: uploaded.asset_id,
      message: `${UPLOADED_ONLY}（没能确认新素材归属：${messageOf(error, '请求失败')}）`,
    }
  }
  if (lost()) {
    releaseAudioDraft(draft, 'insert-failed')
    return { status: 'aborted', assetId: uploaded.asset_id, message: `${UPLOADED_ONLY}（画布或账号已变化）` }
  }
  const audioIsAudio = audioProof.some(
    (asset) => asset?.id === uploaded.asset_id && asset.kind === 'audio',
  )
  if (!audioIsAudio) {
    releaseAudioDraft(draft, 'insert-failed')
    return {
      status: 'not-inserted',
      assetId: uploaded.asset_id,
      message: `${UPLOADED_ONLY}（服务端没有把它认成音频素材）`,
    }
  }

  // 现事务插入：绑定/预算/旧节点默认模型保护全由 store 现读现判，这里不绕过、不弱化
  const result = useCanvasStore.getState().insertLibraryAssets(
    [{ assetId: uploaded.asset_id, kind: 'audio', label }],
    context.binding,
    audioProof,
    models,
  )
  if (!result.ok) {
    releaseAudioDraft(draft, 'insert-failed')
    return {
      status: 'not-inserted',
      assetId: uploaded.asset_id,
      message: `${result.message ?? '没能把这段音频加入画布'}。${UPLOADED_ONLY}`,
    }
  }
  releaseAudioDraft(draft, 'saved')
  const added = useCanvasStore.getState().nodes.find(
    (node) => node.data.kind === 'audio' && node.data.assetId === uploaded.asset_id,
  )
  return {
    status: 'saved',
    assetId: uploaded.asset_id,
    nodeId: added?.id,
    message: `已保存为音频节点「${label}」（未生成、未扣模型积分）`,
  }
}
