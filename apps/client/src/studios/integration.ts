/**
 * 工作台与画布/素材库之间的接线胶水。
 *
 * 三条硬规则（都在这里集中执行，避免各处重复实现出错）：
 *   1. 素材只以 Blob 进工作台：先用带 auth 的请求取回，再把 Blob 交给 iframe；
 *   2. 导出产物一律**新素材**：图片走 /api/upload/image，视频走 /api/upload/video；
 *   3. 落库成功后新建画布节点并指向新 asset：原节点/原素材一个字段都不改。
 */
import {
  fetchAssetBlobData,
  uploadImage,
  uploadVideo,
  type UploadResult,
} from '@/api/client'
import { captureVideoFrame } from '@/canvas/frame-capture/frameCapture'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { parseShotExportMetadata } from '@/studios/director3d/shotContext'
import type { StudioExportArtifact, StudioPersistOutcome, StudioSeed } from '@/studios/types'
import { formatOf, mediaKindOf, sanitizeFileName } from '@/studios/media/files'
import { emitStudioExportSaved } from '@/studios/sync'

/** 取素材并包装成工作台种子；失败时不构造假种子。 */
export async function loadSeedForStudio(
  assetId: string,
  kind: 'photo' | 'film',
  label?: string,
): Promise<StudioSeed> {
  const { blob, mime } = await fetchAssetBlobData(assetId)
  const name = sanitizeFileName(label ?? `${assetId}.${formatOf({ type: mime })}`)
  return {
    file: { blob, name, type: mime },
    sourceAssetId: assetId,
  }
}

/**
 * 把导出产物上传成**新素材**。
 * 返回 ok=false 时原素材不受影响，调用方把 message 原样展示。
 */
export async function persistStudioExport(
  artifact: StudioExportArtifact,
): Promise<StudioPersistOutcome & { upload?: UploadResult }> {
  const file = new File([artifact.file.blob], artifact.file.name, {
    type: artifact.file.type || 'application/octet-stream',
  })
  try {
    // 按真实 MIME 路由：图片（含 GIF，R85）走图片上传，视频走视频上传。
    // 不用硬编码扩展名集合，避免新增图片格式（如 gif）漏回图片这条路。
    const upload = mediaKindOf(artifact.file.type) === 'image'
      ? await uploadImage(file)
      : await uploadVideo(file)
    return { ok: true, assetId: upload.asset_id, upload }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : '素材回存失败（原素材未受影响，可先下载文件再手动上传）'
    return { ok: false, message }
  }
}

/** 新节点放在已有节点的右侧，避免叠在原来的节点上。 */
export function nextStudioNodePosition(nodes: CanvasNode[]): { x: number; y: number } {
  if (nodes.length === 0) return { x: 120, y: 120 }
  const rightmost = nodes.reduce(
    (acc, node) => (node.position.x > acc.x ? node.position : acc),
    nodes[0]!.position,
  )
  return { x: rightmost.x + 390, y: rightmost.y }
}

/**
 * 为导出产物新建一个画布节点（不修改任何既有节点）。
 * 返回新节点 id，方便调用方聚焦/选中。
 *
 * `artifact.shot` 在这里过最后一道闸：它是唯一把参考身份从工作台写进画布节点的地方，
 * 一个非法的 `ref_asset_ids` 会让整张画布通不过校验、存不进去。素材此时已经上传
 * （不回滚），所以节点照建，只是不带上来历不明的镜头信息。
 */
export function createNodeForStudioExport(
  artifact: StudioExportArtifact,
  assetId: string,
): string {
  const store = useCanvasStore.getState()
  const position = nextStudioNodePosition(store.nodes)
  // 按**实际产物类型**建节点，不按工作台种类：
  // 3D 导演台回传的是 PNG，必须建成 image 节点；photo 出 PNG 仍是 image，film 出 MP4 仍是 video。
  const nodeKind = mediaKindOf(artifact.file.type) === 'image' ? 'image' : 'video'
  const nodeId = store.addNode(nodeKind, position)
  const shot = artifact.shot === undefined ? undefined : parseShotExportMetadata(artifact.shot)
  const title = sanitizeFileName(artifact.file.name) + (shot
    ? ` · 镜头 ${shot.shotId} · 分镜 ${shot.sourceGroupId}`
      + (shot.motionPreset ? ` · 运镜 ${shot.motionPreset}` : '')
      + (shot.timeSec !== undefined ? ` · ${shot.timeSec}s` : '')
    : '')
  store.updateNodeData(nodeId, {
    assetId,
    title,
    status: 'succeeded',
    ...(shot ? {
      prompt: shot.intent,
      ...(shot.referenceAssetIds && shot.referenceAssetIds.length > 0
        ? { refAssetIds: [...shot.referenceAssetIds] }
        : {}),
    } : {}),
  })
  return nodeId
}

/**
 * 回存可用性 guard（可选）。
 *
 * 批量成片会话把「打开时的画布绑定 + raw token + 同一个 StudioSession 实例」包成
 * 一个 isCurrent 函数传进来：调用前与上传 await **之后**各复核一次。
 * 旧的单素材/空台调用不传，行为一字不变。
 */
export interface StudioExportGuard {
  isCurrent: () => boolean
}

/** 调用前就失效：一个字节都没上传。 */
export const STALE_BEFORE_UPLOAD_MESSAGE = '画布或工作台会话已变化，导出没有上传（原素材不受影响）'

/**
 * 上传成功之后才发现失效：新素材**留在素材库**，但不往（可能已经换掉的）画布加节点。
 * 不删除已上传素材、不做回滚——这里只把事实说清楚，让用户自己决定要不要用。
 */
export const STALE_AFTER_UPLOAD_MESSAGE =
  '导出已上传为新素材，但画布或工作台会话已变化，没有新增画布节点（素材已保留在素材库，可在素材库里手动取用）'

function guardAllows(guard: StudioExportGuard | undefined): boolean {
  if (!guard) return true
  try {
    return guard.isCurrent() === true
  } catch {
    // guard 自己出错时按「已失效」处理：宁可不写，也不要往错的画布上写
    return false
  }
}

/** 一次完整的回存：上传新素材 → 建新节点。 */
export async function saveStudioExportToCanvas(
  artifact: StudioExportArtifact,
  guard?: StudioExportGuard,
): Promise<StudioPersistOutcome> {
  if (!guardAllows(guard)) {
    return { ok: false, message: STALE_BEFORE_UPLOAD_MESSAGE }
  }
  const outcome = await persistStudioExport(artifact)
  if (!outcome.ok || !outcome.assetId) {
    return { ok: false, message: outcome.message ?? '素材回存失败' }
  }
  if (!guardAllows(guard)) {
    // 上传已经发生：素材在库里，节点不建，也不回滚删除
    return { ok: false, assetId: outcome.assetId, message: STALE_AFTER_UPLOAD_MESSAGE }
  }
  const nodeId = createNodeForStudioExport(artifact, outcome.assetId)
  // 回存成功的全局联动：画布聚焦新节点 + 提示 + 广播事件（素材库订阅刷新）
  const store = useCanvasStore.getState()
  store.selectNodes([nodeId])
  store.setConnectionNotice(
    `已回存「${sanitizeFileName(artifact.file.name)}」为新素材，并聚焦到画布新节点`,
  )
  emitStudioExportSaved({
    assetId: outcome.assetId,
    nodeId,
    format: artifact.format,
    studio: artifact.studio,
  })
  return { ok: true, assetId: outcome.assetId, nodeId }
}

/**
 * 把视频导出产物抽成第一帧，包装成图片台种子（跨工作台「视频台 → 图片台」用）。
 *
 * 只抽第 0 帧（`loadeddata` 后画面已可解码），遵循 `captureVideoFrame` 的
 * readyState / dimensions / encode 校验，不额外放宽。失败时抛错，由调用方提示。
 */
export async function extractFirstFrameSeed(artifact: StudioExportArtifact): Promise<StudioSeed> {
  const url = URL.createObjectURL(artifact.file.blob)
  const video = document.createElement('video')
  video.muted = true
  video.preload = 'auto'
  video.src = url
  try {
    await new Promise<void>((resolve, reject) => {
      video.addEventListener('loadeddata', () => resolve(), { once: true })
      video.addEventListener('error', () => reject(new Error('视频无法解码，抽不出帧')), { once: true })
    })
    video.pause()
    const frozenTime = Number(video.currentTime) || 0
    const frame = await captureVideoFrame({ video, frozenTime })
    return {
      file: { blob: frame.blob, name: `${sanitizeFileName(artifact.file.name)}.png`, type: 'image/png' },
      // 导出产物尚不是库内素材：不写 sourceAssetId，避免误导派生关系
    }
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}
