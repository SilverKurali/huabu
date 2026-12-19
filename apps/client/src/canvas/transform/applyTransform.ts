/**
 * 本地变换 → 上传新素材 → 落新节点。
 *
 * 流程对齐 frame-capture 的 saveFrameAsImageNode：canvasBinding 绑定 → 读源素材 →
 * 本地变换 → upload → validateAssets → insertLibraryAssets 单事务。本地变换是同步的，
 * 没有快照等待窗口，所以不需要 claim/release。
 */

import {
  fetchAssetBlobData,
  listModels,
  uploadAudio,
  uploadImage,
  validateAssets,
} from '@/api/client'
import { canvasBinding, useCanvasStore, type CanvasNode } from '@/store/canvas'

import { splitAudioBlob, transformAudioBlob, type AudioTransform } from './transformAudio'
import { cropImageBlob, transformImageBlob, type CropRect, type ImageTransform } from './transformImage'

export interface ApplyResult {
  ok: boolean
  message?: string
}

const LOST = '画布或账号已变化，变换结果没有保存'

export async function applyImageTransform(
  source: CanvasNode,
  transform: ImageTransform,
  label: string,
): Promise<ApplyResult> {
  const binding = canvasBinding()
  const assetId = source.data.assetId
  if (!binding || !assetId) return { ok: false, message: LOST }

  try {
    const { blob } = await fetchAssetBlobData(assetId)
    const out = await transformImageBlob(blob, transform)
    const file = new File([out], 'transform.png', { type: 'image/png' })
    const uploaded = await uploadImage(file)
    const models = await listModels()
    const proof = await validateAssets([uploaded.asset_id])
    const result = useCanvasStore.getState().insertLibraryAssets(
      [{ assetId: uploaded.asset_id, kind: 'image', label: `${label} · ${source.data.title}` }],
      binding,
      proof,
      models,
    )
    return result.ok ? { ok: true } : { ok: false, message: result.message ?? '没能把结果加入画布' }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '图片变换失败' }
  }
}

export async function applyAudioTransform(
  source: CanvasNode,
  transform: AudioTransform,
  label: string,
): Promise<ApplyResult> {
  const binding = canvasBinding()
  const assetId = source.data.assetId
  if (!binding || !assetId) return { ok: false, message: LOST }

  try {
    const { blob } = await fetchAssetBlobData(assetId)
    const out = await transformAudioBlob(blob, transform)
    const file = new File([out], 'transform.wav', { type: 'audio/wav' })
    const uploaded = await uploadAudio(file)
    const models = await listModels()
    const proof = await validateAssets([uploaded.asset_id])
    const result = useCanvasStore.getState().insertLibraryAssets(
      [{ assetId: uploaded.asset_id, kind: 'audio', label: `${label} · ${source.data.title}` }],
      binding,
      proof,
      models,
    )
    return result.ok ? { ok: true } : { ok: false, message: result.message ?? '没能把结果加入画布' }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '音频变换失败' }
  }
}

/** 图片裁剪：读源 → Canvas 裁 rect → 上传 → 落新 image 节点（复用 applyImageTransform 流程）。 */
export async function applyImageCrop(
  source: CanvasNode,
  rect: CropRect,
  label: string,
): Promise<ApplyResult> {
  const binding = canvasBinding()
  const assetId = source.data.assetId
  if (!binding || !assetId) return { ok: false, message: LOST }

  try {
    const { blob } = await fetchAssetBlobData(assetId)
    const out = await cropImageBlob(blob, rect)
    const file = new File([out], 'crop.png', { type: 'image/png' })
    const uploaded = await uploadImage(file)
    const models = await listModels()
    const proof = await validateAssets([uploaded.asset_id])
    const result = useCanvasStore.getState().insertLibraryAssets(
      [{ assetId: uploaded.asset_id, kind: 'image', label: `${label} · ${source.data.title}` }],
      binding,
      proof,
      models,
    )
    return result.ok ? { ok: true } : { ok: false, message: result.message ?? '没能把结果加入画布' }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '图片裁剪失败' }
  }
}

/** 音频分割：读源 → 按切点切多段 → 逐段上传 → 一次性落多个 audio 节点。 */
export async function applyAudioSplit(
  source: CanvasNode,
  cutPoints: number[],
  label: string,
): Promise<ApplyResult> {
  const binding = canvasBinding()
  const assetId = source.data.assetId
  if (!binding || !assetId) return { ok: false, message: LOST }

  try {
    const { blob } = await fetchAssetBlobData(assetId)
    const segments = await splitAudioBlob(blob, cutPoints)
    if (segments.length === 0) {
      return { ok: false, message: '没有可分割的片段（切点需在音频时长内且升序）' }
    }
    if (segments.length > 30) {
      return { ok: false, message: '分割段数超过 30 段上限' }
    }

    const items: { assetId: string; kind: 'audio'; label: string }[] = []
    for (let i = 0; i < segments.length; i += 1) {
      const file = new File([segments[i].wav], `split-${i + 1}.wav`, { type: 'audio/wav' })
      const uploaded = await uploadAudio(file)
      items.push({
        assetId: uploaded.asset_id,
        kind: 'audio',
        label: `${label} · ${source.data.title} ${i + 1}`,
      })
    }

    const models = await listModels()
    const proof = await validateAssets(items.map((it) => it.assetId))
    const result = useCanvasStore.getState().insertLibraryAssets(items, binding, proof, models)
    return result.ok ? { ok: true } : { ok: false, message: result.message ?? '没能把结果加入画布' }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '音频分割失败' }
  }
}

/** 图片标注：把已合成的标注 PNG 上传 → 落新 image 节点（复用 applyImageTransform 流程）。 */
export async function applyImageAnnotate(
  source: CanvasNode,
  blob: Blob,
  label: string,
): Promise<ApplyResult> {
  const binding = canvasBinding()
  if (!binding) return { ok: false, message: LOST }

  try {
    const file = new File([blob], 'annotate.png', { type: 'image/png' })
    const uploaded = await uploadImage(file)
    const models = await listModels()
    const proof = await validateAssets([uploaded.asset_id])
    const result = useCanvasStore.getState().insertLibraryAssets(
      [{ assetId: uploaded.asset_id, kind: 'image', label: `${label} · ${source.data.title}` }],
      binding,
      proof,
      models,
    )
    return result.ok ? { ok: true } : { ok: false, message: result.message ?? '没能把结果加入画布' }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : '图片标注失败' }
  }
}
