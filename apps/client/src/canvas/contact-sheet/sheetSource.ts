import { fetchAssetBlobData } from '@/api/client'

import type { SheetSource } from './sheetLayout'

/**
 * 拼合的源图加载层：按节点顺序取字节、解码、拿到真实像素尺寸。
 *
 * 为什么单独一层：
 * - 解码在浏览器里有两条路（`createImageBitmap` 与 `<img>`），把分支收在一处，
 *   弹窗只关心"拿到图或拿到原因"；
 * - 每一步都要能作废（切画布、关窗、换版式重来），所以统一发一个 `release`，
 *   让调用方在清理时把 objectURL 与 ImageBitmap 都放掉 —— 拼 9 张图漏 9 个 blob
 *   是肉眼看不见、但连开几次窗口就能吃掉几百兆的那种问题。
 */

export interface LoadedSheet {
  sources: SheetSource[]
  images: CanvasImageSource[]
  /** 释放本次加载占用的所有资源；可重复调用 */
  release: () => void
}

export interface LoadSheetNode {
  id: string
  title: string
  assetId: string
}

export class SheetLoadError extends Error {
  /** 出错的节点标题，用来给用户指认是哪一张 */
  readonly nodeTitle: string
  constructor(nodeTitle: string, message: string) {
    super(message)
    this.name = 'SheetLoadError'
    this.nodeTitle = nodeTitle
  }
}

interface DecodedImage {
  image: CanvasImageSource
  width: number
  height: number
  release: () => void
}

/**
 * 解码一张图片。
 *
 * 优先 `createImageBitmap`：它不进 DOM、不用等 layout，9 张图并发解码也不会卡主线程。
 * 环境**没有**这个 API 时退回 `<img>` + objectURL；有 API 但解码抛错时不回退 ——
 * 同一个 Blob 用 `<img>` 再解一次基本只会再失败一次，多试一路只会让报错更晚出现。
 */
async function decodeImage(blob: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob)
    return {
      image: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      release: () => bitmap.close?.(),
    }
  }

  const url = URL.createObjectURL(blob)
  const image = new Image()
  image.src = url
  try {
    if (typeof image.decode === 'function') await image.decode()
    else {
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve()
        image.onerror = () => reject(new Error('图片解码失败'))
      })
    }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
  return {
    image,
    width: image.naturalWidth,
    height: image.naturalHeight,
    release: () => URL.revokeObjectURL(url),
  }
}

/**
 * 按给定顺序把节点读成可渲染的源图。
 *
 * 任何一张失败就整批失败：拼一张缺格的图看起来像"排版错了"，
 * 用户根本不会想到是其中一张素材丢了。
 */
export async function loadSheet(
  nodes: readonly LoadSheetNode[],
  isCancelled: () => boolean = () => false,
): Promise<LoadedSheet> {
  const sources: SheetSource[] = []
  const images: CanvasImageSource[] = []
  const releases: (() => void)[] = []

  const releaseAll = () => {
    while (releases.length > 0) {
      const release = releases.pop()
      try {
        release?.()
      } catch {
        // 释放失败不该让整个流程炸掉：资源已经拿到过，下一句清理照样要跑
      }
    }
  }

  try {
    for (const node of nodes) {
      if (isCancelled()) throw new SheetLoadError('', '已取消')
      let blob: Blob
      try {
        const data = await fetchAssetBlobData(node.assetId)
        blob = data.blob
      } catch {
        throw new SheetLoadError(node.title, `「${node.title}」的图片读不出来，请确认它还在素材库里`)
      }
      let decoded: DecodedImage
      try {
        decoded = await decodeImage(blob)
      } catch {
        // 解码失败也要指名道姓：用户手上有 9 张图时，"第几张读不出来"是他唯一能动手的信息。
        // createImageBitmap 抛的是 DOMException，不是 SheetLoadError，不包一层就会落到
        // 弹窗的通用文案上，与"整批失败"的设计承诺对不上。
        throw new SheetLoadError(node.title, `「${node.title}」的图片无法解码，请确认格式是 PNG/JPG/WebP`)
      }
      if (!(decoded.width > 0) || !(decoded.height > 0)) {
        decoded.release()
        throw new SheetLoadError(node.title, `「${node.title}」没有可用的像素尺寸，无法拼合`)
      }
      releases.push(decoded.release)
      images.push(decoded.image)
      sources.push({
        id: node.id,
        title: node.title,
        width: decoded.width,
        height: decoded.height,
      })
    }
  } catch (error) {
    releaseAll()
    throw error
  }

  return { sources, images, release: releaseAll }
}
