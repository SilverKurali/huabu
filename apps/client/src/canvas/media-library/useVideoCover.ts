import { useEffect, useState } from 'react'

import { fetchAssetBlobData } from '@/api/client'

/**
 * 视频首帧封面。
 *
 * 服务端**没有**缩略图端点（`apps/server/app` 里没有任何 thumb/poster 路由），
 * 所以封面只能在客户端做：取原始 Blob → `<video preload="auto">` 解码出画面 →
 * `drawImage` 到 480px 宽的 canvas → `toBlob('image/jpeg')` → objectURL。
 *
 * 三条纪律：
 * 1. **不大于 `MAX_COVER_BYTES` 才取**：超过就退回类型图标，宁可没有封面，也不在
 *    打开素材中心时把几百兆视频拉进内存。
 * 2. **每个素材只解一次**：结果进模块级 LRU（`CACHE_LIMIT` 条），换页/重新筛回来
 *    不再重复下载；同一素材并发只发一个请求（`inFlight`）。
 * 3. 任何一步失败都只是「没有封面」，不抛错、不阻塞卡片，图标照旧可用。
 */

/** 超过这个体积就不做首帧封面（浏览器解码整段视频的代价太高） */
export const MAX_COVER_BYTES = 40 * 1024 * 1024

/** 封面按这个宽度等比缩放（4:5 缩略图在 2x 屏下够用，且远离原始 4K 帧） */
export const COVER_WIDTH = 480

/** 缓存条数上限：一屏 24 张，4 屏足够，超出淘汰最旧的并回收 objectURL */
export const CACHE_LIMIT = 60

const cache = new Map<string, string>()
const inFlight = new Map<string, Promise<string | null>>()

/** 测试用：清空缓存并回收所有 objectURL */
export function resetVideoCoverCache(): void {
  for (const url of cache.values()) revoke(url)
  cache.clear()
  inFlight.clear()
}

function revoke(url: string): void {
  try {
    URL.revokeObjectURL(url)
  } catch {
    // 环境不支持（jsdom）就当没这回事
  }
}

function remember(assetId: string, url: string): void {
  cache.set(assetId, url)
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    const stale = cache.get(oldest.value)
    cache.delete(oldest.value)
    if (stale) revoke(stale)
  }
}

/** 抽帧：把视频第一帧画进 canvas 并编码成 jpeg；任一环节不可用就返回 null */
export async function extractFirstFrame(blob: Blob): Promise<Blob | null> {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return null
  let objectUrl: string
  try {
    objectUrl = URL.createObjectURL(blob)
  } catch {
    return null
  }
  const video = document.createElement('video')
  video.preload = 'auto'
  video.muted = true
  video.playsInline = true
  try {
    await new Promise<void>((resolve, reject) => {
      video.addEventListener('loadeddata', () => resolve(), { once: true })
      video.addEventListener('error', () => reject(new Error('cover_decode')), { once: true })
      video.src = objectUrl
    })
    const width = video.videoWidth
    const height = video.videoHeight
    if (!width || !height) return null
    const scale = Math.min(1, COVER_WIDTH / width)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((next) => resolve(next), 'image/jpeg', 0.72)
      } catch {
        resolve(null)
      }
    })
  } catch {
    return null
  } finally {
    video.removeAttribute('src')
    video.load()
    revoke(objectUrl)
  }
}

export type VideoCoverStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface VideoCoverState {
  status: VideoCoverStatus
  url: string | null
}

export interface VideoCoverInput {
  id: string
  kind: string
  bytes: number
}

export interface VideoCoverOptions {
  /** 测试注入口：默认走 fetchAssetBlobData + extractFirstFrame */
  load?: (assetId: string) => Promise<string | null>
}

const IDLE: VideoCoverState = { status: 'idle', url: null }

async function defaultLoad(assetId: string): Promise<string | null> {
  const { blob } = await fetchAssetBlobData(assetId)
  const frame = await extractFirstFrame(blob)
  if (!frame) return null
  try {
    const url = URL.createObjectURL(frame)
    remember(assetId, url)
    return url
  } catch {
    return null
  }
}

/**
 * 卡片用的首帧封面。`enabled` 由调用方控制（卡片进入视口才开），
 * 非视频、超体积、或环境不支持解码时老老实实返回 idle。
 */
export function useVideoCover(
  asset: VideoCoverInput | null,
  enabled: boolean,
  options?: VideoCoverOptions,
): VideoCoverState {
  const assetId = asset?.id ?? null
  const usable = Boolean(
    asset && enabled && asset.kind === 'video' && Number.isFinite(asset.bytes) && asset.bytes <= MAX_COVER_BYTES,
  )
  const cached = usable && assetId ? cache.get(assetId) ?? null : null
  const [state, setState] = useState<VideoCoverState>(() => (cached ? { status: 'ready', url: cached } : IDLE))

  useEffect(() => {
    if (!usable || !assetId) {
      setState(IDLE)
      return
    }
    const ready = cache.get(assetId)
    if (ready) {
      setState({ status: 'ready', url: ready })
      return
    }
    let alive = true
    setState({ status: 'loading', url: null })
    const load = options?.load ?? defaultLoad
    let pending = inFlight.get(assetId)
    if (!pending) {
      pending = load(assetId).catch(() => null)
      inFlight.set(assetId, pending)
      void pending.finally(() => {
        inFlight.delete(assetId)
      })
    }
    pending
      .then((url) => {
        if (!alive) return
        setState(url ? { status: 'ready', url } : { status: 'error', url: null })
      })
      .catch(() => {
        if (alive) setState({ status: 'error', url: null })
      })
    return () => {
      alive = false
    }
    // options 里的 load 只在测试注入，变化时重新走一遍是期望行为
  }, [assetId, usable, options?.load])

  return state
}
