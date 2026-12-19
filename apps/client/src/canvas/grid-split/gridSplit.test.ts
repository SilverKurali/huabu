/**
 * R13 图片宫格切分：几何、源/格子校验、选择、标题、解码、预览草稿与 PNG 渲染（Task 1 的 RED）。
 *
 * 这里断言 spec「可见行为」与「保护和失败行为」里不能含糊的部分：
 * - 整数 floor 边界必须**完整覆盖**整张解码后的正常朝向图：无重叠、无丢边、不拉伸；
 * - 非整除尺寸（901×802、1000×1000）与极小尺寸都不许出现 0 宽/0 高格子；
 * - 源 MIME 只认服务端落库的 png/jpeg/webp，源 <=10MiB、单边 <=8192、总像素 <=16,777,216；
 * - 选择按格号排序、去重、越界丢弃；预览草稿同一份只允许保存一次；
 * - 格号标题按 128 码点截断，但「· 第 N 格」后缀必须完整保留（emoji 不劈半）；
 * - 格子 PNG：非空 / 魔数 / image-png / 单张 <=10MiB；canvas/toBlob 失败如实报错。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_GRID_SIZE,
  GRID_SIZES,
  GridSplitError,
  MAX_CELL_PNG_BYTES,
  MAX_SOURCE_IMAGE_BYTES,
  MAX_SOURCE_IMAGE_EDGE,
  MAX_SOURCE_IMAGE_PIXELS,
  canGridSplitNode,
  checkCellPng,
  checkSourceImageDimensions,
  checkSourceImageMetadata,
  claimPreview,
  clearSelection,
  createGridPreview,
  decodeGridSource,
  fitImageDisplay,
  gridCells,
  gridNodeTitle,
  stageHeightCap,
  isPreviewCurrent,
  normalizeSelection,
  releasePreview,
  renderGridCell,
  renderSelectedCells,
  selectAllCells,
  toggleCell,
  type GridSize,
} from './gridSplit'

/** 一张真实的 1×1 PNG（服务端会按下头 8 字节魔数校验） */
const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (ch) => ch.charCodeAt(0),
)
const pngBlob = () => new Blob([PNG_BYTES], { type: 'image/png' })

/** 几何的不变量：覆盖整张图、无重叠、无丢边、不外扩、全部落在 floor 边界上 */
function expectExactCover(width: number, height: number, size: GridSize) {
  const cells = gridCells(width, height, size)
  expect(cells).toHaveLength(size * size)
  expect(cells.reduce((sum, cell) => sum + cell.width * cell.height, 0)).toBe(width * height)

  cells.forEach((cell, index) => {
    const row = Math.floor(index / size)
    const col = index % size
    expect(cell.index).toBe(index)
    expect(cell.number).toBe(index + 1)
    expect(cell.row).toBe(row)
    expect(cell.col).toBe(col)
    expect(cell.width).toBeGreaterThan(0)
    expect(cell.height).toBeGreaterThan(0)
    // 整数 floor 边界：每一格都紧贴 floor(col*W/N) 起、floor((col+1)*W/N) 止
    expect(cell.x).toBe(Math.floor((col * width) / size))
    expect(cell.y).toBe(Math.floor((row * height) / size))
    expect(cell.x + cell.width).toBe(Math.floor(((col + 1) * width) / size))
    expect(cell.y + cell.height).toBe(Math.floor(((row + 1) * height) / size))
  })

  for (let row = 0; row < size; row += 1) {
    const first = cells[row * size]
    const last = cells[row * size + size - 1]
    expect(first.x).toBe(0)
    // 最后一格的右边界必须**恰好**是 W：不留边、不外扩
    expect(last.x + last.width).toBe(width)
    for (let col = 0; col < size - 1; col += 1) {
      const left = cells[row * size + col]
      const right = cells[row * size + col + 1]
      // 同一行相邻格子共用一条边界：像素既不重叠也不漏
      expect(left.x + left.width).toBe(right.x)
      expect(left.y).toBe(right.y)
      expect(left.height).toBe(right.height)
    }
  }
  for (let col = 0; col < size; col += 1) {
    const first = cells[col]
    const last = cells[(size - 1) * size + col]
    expect(first.y).toBe(0)
    expect(last.y + last.height).toBe(height)
    for (let row = 0; row < size - 1; row += 1) {
      const above = cells[row * size + col]
      const below = cells[(row + 1) * size + col]
      expect(above.y + above.height).toBe(below.y)
      expect(above.x).toBe(below.x)
      expect(above.width).toBe(below.width)
    }
  }
}

describe('几何：2×2 / 3×3 整数边界完整覆盖', () => {
  it('默认是 2×2，可选格型只有 2 与 3', () => {
    expect(DEFAULT_GRID_SIZE).toBe(2)
    expect(Array.from(GRID_SIZES)).toEqual([2, 3])
  })

  it('1000×1000 的 2×2：四格各 500×500，编号从上到下、每行从左到右', () => {
    const cells = gridCells(1000, 1000, 2)
    expect(cells.map((cell) => [cell.x, cell.y, cell.width, cell.height])).toEqual([
      [0, 0, 500, 500],
      [500, 0, 500, 500],
      [0, 500, 500, 500],
      [500, 500, 500, 500],
    ])
    expect(cells.map((cell) => cell.number)).toEqual([1, 2, 3, 4])
    expectExactCover(1000, 1000, 2)
  })

  it('901×802 的 3×3（非整除）：最后一格右/下边界恰为 901/802，余数由格子吸收', () => {
    const cells = gridCells(901, 802, 3)
    expect(cells.map((cell) => [cell.x, cell.y, cell.width, cell.height])).toEqual([
      [0, 0, 300, 267],
      [300, 0, 300, 267],
      [600, 0, 301, 267],
      [0, 267, 300, 267],
      [300, 267, 300, 267],
      [600, 267, 301, 267],
      [0, 534, 300, 268],
      [300, 534, 300, 268],
      [600, 534, 301, 268],
    ])
    expect(cells[8].x + cells[8].width).toBe(901)
    expect(cells[8].y + cells[8].height).toBe(802)
    expectExactCover(901, 802, 3)
  })

  it('穷尽一批非整除/极小尺寸：两种格型都不重叠、不丢边、无 0 尺寸', () => {
    // 必须同时满足两种格型（W/H >= 3），极小尺寸另有用例
    const shapes: Array<[number, number]> = [
      [3, 3], [4, 3], [3, 4], [5, 5], [7, 5], [5, 7], [1000, 999], [901, 802],
      [4097, 3071], [8192, 2048],
    ]
    for (const [width, height] of shapes) {
      for (const size of GRID_SIZES) {
        expectExactCover(width, height, size)
      }
    }
    // 2×2 还能覆盖 2×2 这种极小尺寸
    expectExactCover(2, 2, 2)
    expectExactCover(2, 3, 2)
  })

  it('W 或 H 小于 N：拒绝（否则会切出 0 宽/0 高的格子）', () => {
    expect(() => gridCells(1, 300, 2)).toThrow(GridSplitError)
    expect(() => gridCells(300, 2, 3)).toThrow(GridSplitError)
    // 恰好等于 N 是合法的：每格 1 像素
    expect(gridCells(2, 2, 2).map((cell) => [cell.width, cell.height])).toEqual([
      [1, 1], [1, 1], [1, 1], [1, 1],
    ])
    expect(gridCells(3, 3, 3).every((cell) => cell.width === 1 && cell.height === 1)).toBe(true)
  })
})

describe('显示矩形：overlay 必须精确跟随实际显示图像（不靠拉伸）', () => {
  it('横向 601×403 在 820×414 的舞台里：617×414，横向铺满、纵向到顶', () => {
    const fit = fitImageDisplay({
      containerWidth: 820, containerHeight: 414, imageWidth: 601, imageHeight: 403,
    })
    expect(fit).toEqual({ width: 617, height: 414 })
    // 比例误差 < 1px：格线均分的是图像本体，不是留白后的舞台
    expect(Math.abs(fit.width / fit.height - 601 / 403)).toBeLessThan(0.005)
  })

  it('纵向 403×601：宽 278、高 414（纵向到顶，横向留白由舞台居中吸收）', () => {
    expect(fitImageDisplay({
      containerWidth: 820, containerHeight: 414, imageWidth: 403, imageHeight: 601,
    })).toEqual({ width: 278, height: 414 })
  })

  it('方形 500×500：414×414', () => {
    expect(fitImageDisplay({
      containerWidth: 820, containerHeight: 414, imageWidth: 500, imageHeight: 500,
    })).toEqual({ width: 414, height: 414 })
  })

  it('舞台宽度成为约束时按宽度收（不是按高度）', () => {
    expect(fitImageDisplay({
      containerWidth: 200, containerHeight: 1000, imageWidth: 1000, imageHeight: 500,
    })).toEqual({ width: 200, height: 100 })
  })

  it('极端窄条也不越界、不产生 0 像素矩形', () => {
    const fit = fitImageDisplay({
      containerWidth: 100, containerHeight: 100, imageWidth: 1, imageHeight: 10000,
    })
    expect(fit.width).toBeGreaterThanOrEqual(1)
    expect(fit.height).toBeLessThanOrEqual(100)
    expect(fit).toEqual({ width: 1, height: 100 })
  })

  it('穷尽一批尺寸/容器：永远在容器内、比例误差 < 1px、宽高 >= 1', () => {
    const images: Array<[number, number]> = [
      [601, 403], [403, 601], [500, 500], [1, 1], [8, 8192], [8192, 8], [301, 268], [901, 802],
    ]
    const containers: Array<[number, number]> = [
      [820, 414], [300, 200], [40, 900], [1200, 353], [1920, 600], [200, 1000],
    ]
    for (const [imageWidth, imageHeight] of images) {
      for (const [containerWidth, containerHeight] of containers) {
        const fit = fitImageDisplay({ containerWidth, containerHeight, imageWidth, imageHeight })
        expect(fit.width).toBeGreaterThanOrEqual(1)
        expect(fit.height).toBeGreaterThanOrEqual(1)
        expect(fit.width).toBeLessThanOrEqual(containerWidth)
        expect(fit.height).toBeLessThanOrEqual(containerHeight)
        // 比例误差换算到像素 < 1；只有极端长条被压到 1px 最小边时允许退化
        const degenerate = fit.width <= 2 || fit.height <= 2
        if (!degenerate) {
          expect(Math.abs(fit.width - (fit.height * imageWidth) / imageHeight)).toBeLessThan(1)
        }
      }
    }
  })

  it('容器或图尺寸非法：返回 0×0（调用方据此不发布 overlay）', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(fitImageDisplay({ containerWidth: bad, containerHeight: 400, imageWidth: 600, imageHeight: 300 }))
        .toEqual({ width: 0, height: 0 })
      expect(fitImageDisplay({ containerWidth: 800, containerHeight: bad, imageWidth: 600, imageHeight: 300 }))
        .toEqual({ width: 0, height: 0 })
      expect(fitImageDisplay({ containerWidth: 800, containerHeight: 400, imageWidth: bad, imageHeight: 300 }))
        .toEqual({ width: 0, height: 0 })
    }
  })

  it('舞台高度上限：46vh，且有最小值，非法视口不报错', () => {
    expect(stageHeightCap(900)).toBe(414)
    expect(stageHeightCap(768)).toBe(353)
    expect(stageHeightCap(120)).toBe(160)
    expect(stageHeightCap(Number.NaN)).toBe(160)
  })
})

describe('源图片：MIME / 体积 / 尺寸', () => {
  it('服务端会落库的三种图片都接受', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/jpeg; charset=binary']) {
      expect(checkSourceImageMetadata({ mime, bytes: 1024 })).toEqual({ ok: true })
    }
  })

  it('不是这三类图片：拒绝并说明收到什么类型', () => {
    for (const mime of ['image/gif', 'image/avif', 'video/mp4', 'application/octet-stream', '']) {
      const result = checkSourceImageMetadata({ mime, bytes: 1024 })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toContain('png')
    }
  })

  it('空文件 / 负数 / 非有限体积：拒绝', () => {
    expect(checkSourceImageMetadata({ mime: 'image/png', bytes: 0 }).ok).toBe(false)
    expect(checkSourceImageMetadata({ mime: 'image/png', bytes: -1 }).ok).toBe(false)
    expect(checkSourceImageMetadata({ mime: 'image/png', bytes: Number.NaN }).ok).toBe(false)
  })

  it('10MiB 边界：等于上限接受，超出拒绝（不隐式缩放/压缩）', () => {
    expect(MAX_SOURCE_IMAGE_BYTES).toBe(10 * 1024 * 1024)
    expect(checkSourceImageMetadata({ mime: 'image/png', bytes: MAX_SOURCE_IMAGE_BYTES })).toEqual({ ok: true })
    const over = checkSourceImageMetadata({ mime: 'image/png', bytes: MAX_SOURCE_IMAGE_BYTES + 1 })
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.reason).toContain('10MiB')
  })

  it('单边 8192 / 总像素 16,777,216：边界内接受，超出拒绝', () => {
    expect(MAX_SOURCE_IMAGE_EDGE).toBe(8192)
    expect(MAX_SOURCE_IMAGE_PIXELS).toBe(16_777_216)
    expect(checkSourceImageDimensions({ width: 4096, height: 4096, size: 2 })).toEqual({ ok: true })
    expect(checkSourceImageDimensions({ width: 8192, height: 2048, size: 3 })).toEqual({ ok: true })
    expect(checkSourceImageDimensions({ width: 8193, height: 100, size: 2 }).ok).toBe(false)
    expect(checkSourceImageDimensions({ width: 100, height: 9000, size: 2 }).ok).toBe(false)
    expect(checkSourceImageDimensions({ width: 8192, height: 4096, size: 2 }).ok).toBe(false)
  })

  it('尺寸非法（0/负数/非整数/非有限）或小于格型：拒绝', () => {
    for (const [width, height] of [[0, 10], [10, 0], [-10, 10], [10.5, 10], [Number.NaN, 10], [Number.POSITIVE_INFINITY, 10]]) {
      expect(checkSourceImageDimensions({ width, height, size: 2 }).ok).toBe(false)
    }
    const small = checkSourceImageDimensions({ width: 2, height: 100, size: 3 })
    expect(small.ok).toBe(false)
    if (!small.ok) expect(small.reason).toContain('3')
  })
})

describe('入口：只有 image + 有产物 + idle/succeeded + 无 task', () => {
  it('idle / succeeded 且有 asset：可以宫格切分', () => {
    expect(canGridSplitNode({ kind: 'image', status: 'idle', assetId: 'a' })).toEqual({ ok: true })
    expect(canGridSplitNode({ kind: 'image', status: 'succeeded', assetId: 'a' })).toEqual({ ok: true })
  })

  it('其它节点类型一律不开放', () => {
    for (const kind of ['video', 'audio', 'text', 'transcribe', 'edit', 'script', 'director'] as const) {
      expect(canGridSplitNode({ kind, status: 'succeeded', assetId: 'a' }).ok).toBe(false)
    }
  })

  it('没有图片产物 / 忙 / 失败 / 未知状态：不开放', () => {
    expect(canGridSplitNode({ kind: 'image', status: 'idle' }).ok).toBe(false)
    expect(canGridSplitNode({ kind: 'image', status: 'running', assetId: 'a', taskId: 't' }).ok).toBe(false)
    expect(canGridSplitNode({ kind: 'image', status: 'queued', assetId: 'a' }).ok).toBe(false)
    // status 说 idle 但还挂着 taskId：仍然算忙
    expect(canGridSplitNode({ kind: 'image', status: 'idle', assetId: 'a', taskId: 't' }).ok).toBe(false)
    expect(canGridSplitNode({ kind: 'image', status: 'failed', assetId: 'a' }).ok).toBe(false)
    expect(canGridSplitNode({ kind: 'image', status: 'archived' as never, assetId: 'a' }).ok).toBe(false)
  })
})

describe('选择：排序 / 去重 / 越界 / 全选 / 清空', () => {
  it('点击切换选中与取消，结果始终按格号升序', () => {
    expect(toggleCell([], 1, 2)).toEqual([1])
    expect(toggleCell([1], 0, 2)).toEqual([0, 1])
    expect(toggleCell([0, 1], 0, 2)).toEqual([1])
    expect(toggleCell([2], 1, 2)).toEqual([1, 2])
  })

  it('重复与越界索引归一：越界丢弃、重复只留一份', () => {
    expect(normalizeSelection([2, 2, 0], 2)).toEqual([0, 2])
    expect(normalizeSelection([4, -1, 1.5, 3], 2)).toEqual([3])
    expect(normalizeSelection([0, 1, 2, 3, 4, 5, 6, 7, 8], 2)).toEqual([0, 1, 2, 3])
  })

  it('全选与清空', () => {
    expect(selectAllCells(2)).toEqual([0, 1, 2, 3])
    expect(selectAllCells(3)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(clearSelection()).toEqual([])
  })

  it('默认全选：2×2 与 3×3 打开时都已选中全部格子', () => {
    expect(selectAllCells(DEFAULT_GRID_SIZE)).toEqual([0, 1, 2, 3])
  })
})

describe('格号标题：128 码点内保留「第 N 格」后缀', () => {
  it('普通标题直接拼接', () => {
    expect(gridNodeTitle('镜头 A', 1)).toBe('镜头 A · 第 1 格')
    expect(gridNodeTitle('  分镜图  ', 9)).toBe('分镜图 · 第 9 格')
  })

  it('空标题回退成「图片」，不留空的基名', () => {
    expect(gridNodeTitle('', 2)).toBe('图片 · 第 2 格')
    expect(gridNodeTitle('   ', 3)).toBe('图片 · 第 3 格')
  })

  it('超长标题按 128 码点截断，后缀仍完整（emoji 不被劈成半个字符）', () => {
    const long = '🎬'.repeat(200)
    const title = gridNodeTitle(long, 7)
    expect(Array.from(title)).toHaveLength(128)
    expect(title.endsWith(' · 第 7 格')).toBe(true)
    // 截断只发生在基名上，后缀原样保留
    expect(title.slice(0, title.length - ' · 第 7 格'.length)).toBe('🎬'.repeat(128 - Array.from(' · 第 7 格').length))
  })

  it('超长纯 ASCII 标题同样保留后缀', () => {
    const title = gridNodeTitle('x'.repeat(500), 12)
    expect(Array.from(title)).toHaveLength(128)
    expect(title.endsWith(' · 第 12 格')).toBe(true)
  })
})

describe('格子 PNG：非空 / 魔数 / 类型 / 单张 <=10MiB', () => {
  it('真 PNG：接受', async () => {
    await expect(checkCellPng(pngBlob())).resolves.toEqual({ ok: true })
  })

  it('不是 image/png：拒绝', async () => {
    const result = await checkCellPng(new Blob([PNG_BYTES], { type: 'image/jpeg' }))
    expect(result.ok).toBe(false)
  })

  it('空 blob：拒绝', async () => {
    expect((await checkCellPng(new Blob([], { type: 'image/png' }))).ok).toBe(false)
  })

  it('声明 image/png 但内容不是 PNG：拒绝', async () => {
    expect((await checkCellPng(new Blob(['not-a-png'], { type: 'image/png' }))).ok).toBe(false)
  })

  it('超过 10MiB：拒绝（不隐式压缩）', async () => {
    expect(MAX_CELL_PNG_BYTES).toBe(10 * 1024 * 1024)
    const big = new Blob([new Uint8Array(MAX_CELL_PNG_BYTES + 1)], { type: 'image/png' })
    const result = await checkCellPng(big)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('10MiB')
  })
})

/** 记录 canvas 创建顺序、真实尺寸、drawImage 入参和 toBlob 类型的桩 */
interface CanvasRecord {
  sizes: Array<{ width: number; height: number }>
  draws: unknown[][]
  types: Array<string | undefined>
}

function fakeCanvasFactory(record: CanvasRecord, output: Blob | null = pngBlob()) {
  return (): HTMLCanvasElement => {
    let width = 0
    const canvas: Record<string, unknown> = {}
    Object.defineProperty(canvas, 'width', {
      get: () => width,
      set: (value: number) => { width = value },
    })
    Object.defineProperty(canvas, 'height', {
      get: () => 0,
      set: (value: number) => { record.sizes.push({ width, height: value }) },
    })
    canvas.getContext = () => ({ drawImage: (...args: unknown[]) => { record.draws.push(args) } })
    canvas.toBlob = (callback: BlobCallback, type?: string) => {
      record.types.push(type)
      callback(output)
    }
    return canvas as unknown as HTMLCanvasElement
  }
}

const fakeSource = { image: { tagName: 'IMG' } as unknown as CanvasImageSource, width: 901, height: 802 }

describe('渲染格子：真实源矩形、输出尺寸、toBlob(PNG)', () => {
  it('按整数边界从源图取矩形，画进同尺寸 canvas 并编码 PNG', async () => {
    const record: CanvasRecord = { sizes: [], draws: [], types: [] }
    const rect = gridCells(901, 802, 3)[8]
    const cell = await renderGridCell({
      source: fakeSource,
      rect,
      createCanvas: fakeCanvasFactory(record),
    })
    expect(cell).toMatchObject({ index: 8, number: 9, width: 301, height: 268 })
    expect(cell.blob.type).toBe('image/png')
    expect(record.sizes).toEqual([{ width: 301, height: 268 }])
    // 九参 drawImage：源矩形 = 整数边界，目标矩形从 (0,0) 铺满 = 不拉伸
    expect(record.draws).toEqual([[fakeSource.image, 600, 534, 301, 268, 0, 0, 301, 268]])
    expect(record.types).toEqual(['image/png'])
  })

  it('toBlob 返回 null：给真实编码错误，不伪造空图', async () => {
    const record: CanvasRecord = { sizes: [], draws: [], types: [] }
    await expect(
      renderGridCell({ source: fakeSource, rect: gridCells(4, 4, 2)[0], createCanvas: fakeCanvasFactory(record, null) }),
    ).rejects.toBeInstanceOf(GridSplitError)
  })

  it('拿不到 2D 上下文：报画布错误', async () => {
    const canvas = { width: 0, height: 0, getContext: () => null, toBlob: () => {} }
    await expect(
      renderGridCell({
        source: fakeSource,
        rect: gridCells(4, 4, 2)[0],
        createCanvas: () => canvas as unknown as HTMLCanvasElement,
      }),
    ).rejects.toMatchObject({ code: 'canvas' })
  })

  it('drawImage 抛错（源不可绘制）：报解码错误', async () => {
    const canvas = {
      width: 0, height: 0,
      getContext: () => ({ drawImage: () => { throw new Error('decode') } }),
      toBlob: () => {},
    }
    await expect(
      renderGridCell({
        source: fakeSource,
        rect: gridCells(4, 4, 2)[0],
        createCanvas: () => canvas as unknown as HTMLCanvasElement,
      }),
    ).rejects.toMatchObject({ code: 'decode' })
  })
})

describe('渲染所选格子：顺序、进度与取消', () => {
  it('只渲染所选格子，按格号升序返回，含真实尺寸', async () => {
    const record: CanvasRecord = { sizes: [], draws: [], types: [] }
    const result = await renderSelectedCells({
      source: fakeSource,
      size: 3,
      selection: [8, 0, 4],
      createCanvas: fakeCanvasFactory(record),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.cells.map((cell) => cell.number)).toEqual([1, 5, 9])
    expect(result.cells.map((cell) => [cell.width, cell.height])).toEqual([[300, 267], [300, 267], [301, 268]])
    expect(record.sizes).toHaveLength(3)
  })

  it('空选择：明确拒绝，不创建 canvas', async () => {
    const record: CanvasRecord = { sizes: [], draws: [], types: [] }
    const result = await renderSelectedCells({
      source: fakeSource, size: 2, selection: [], createCanvas: fakeCanvasFactory(record),
    })
    expect(result).toMatchObject({ ok: false, cancelled: false })
    expect(record.sizes).toEqual([])
  })

  it('取消后不再继续渲染后续格子（不是静默在后台跑完整批）', async () => {
    const record: CanvasRecord = { sizes: [], draws: [], types: [] }
    let calls = 0
    const result = await renderSelectedCells({
      source: fakeSource,
      size: 3,
      selection: [0, 1, 2, 3, 4, 5, 6, 7, 8],
      createCanvas: fakeCanvasFactory(record),
      isCancelled: () => {
        calls += 1
        return calls > 1
      },
    })
    expect(result).toMatchObject({ ok: false, cancelled: true })
    expect(record.sizes.length).toBeLessThan(9)
  })

  it('尺寸越界的源：直接拒绝，一个 canvas 都不建', async () => {
    const record: CanvasRecord = { sizes: [], draws: [], types: [] }
    const result = await renderSelectedCells({
      source: { image: fakeSource.image, width: 9000, height: 100 },
      size: 2,
      selection: [0],
      createCanvas: fakeCanvasFactory(record),
    })
    expect(result.ok).toBe(false)
    expect(record.sizes).toEqual([])
  })
})

describe('解码源图：按需、可释放、失败不泄漏 URL', () => {
  function fakeImage(width: number, height: number, fail = false) {
    return {
      src: '',
      decode: () => (fail ? Promise.reject(new Error('decode')) : Promise.resolve()),
      get naturalWidth() { return width },
      get naturalHeight() { return height },
    } as unknown as HTMLImageElement
  }
  const deps = (image: HTMLImageElement) => {
    const revoked: string[] = []
    return {
      revoked,
      deps: {
        createImage: () => image,
        createObjectUrl: () => 'blob:source-1',
        revokeObjectUrl: (url: string) => { revoked.push(url) },
      },
    }
  }

  it('返回解码后的正常朝向尺寸，release 释放 objectURL', async () => {
    const { deps: d, revoked } = deps(fakeImage(901, 802))
    const decoded = await decodeGridSource(pngBlob(), d)
    expect([decoded.width, decoded.height]).toEqual([901, 802])
    expect(revoked).toEqual([])
    decoded.release()
    expect(revoked).toEqual(['blob:source-1'])
    // 重复 release 只释放一次
    decoded.release()
    expect(revoked).toEqual(['blob:source-1'])
  })

  it('解码失败：抛错并立刻释放 URL，不留悬挂对象', async () => {
    const { deps: d, revoked } = deps(fakeImage(901, 802, true))
    await expect(decodeGridSource(pngBlob(), d)).rejects.toBeInstanceOf(GridSplitError)
    expect(revoked).toEqual(['blob:source-1'])
  })

  it('解码后尺寸无效（0×0）：按解码失败处理并释放', async () => {
    const { deps: d, revoked } = deps(fakeImage(0, 0))
    await expect(decodeGridSource(pngBlob(), d)).rejects.toBeInstanceOf(GridSplitError)
    expect(revoked).toEqual(['blob:source-1'])
  })
})

describe('预览草稿：同一份只允许保存一次', () => {
  const cellsOf = (selection: number[]) => selection.map((index) => ({
    index, number: index + 1, width: 10, height: 10, blob: pngBlob(),
  }))

  it('createGridPreview 归一并排序选择与格子', () => {
    const draft = createGridPreview({ size: 2, selection: [3, 1], cells: cellsOf([3, 1]), seq: 1 })
    expect(draft.selection).toEqual([1, 3])
    expect(draft.cells.map((cell) => cell.number)).toEqual([2, 4])
    expect(draft.state).toBe('fresh')
  })

  it('选择/格型变化后旧草稿立刻失效', () => {
    const draft = createGridPreview({ size: 2, selection: [0, 1], cells: cellsOf([0, 1]), seq: 1 })
    expect(isPreviewCurrent(draft, { size: 2, selection: [1, 0] })).toBe(true)
    expect(isPreviewCurrent(draft, { size: 3, selection: [0, 1] })).toBe(false)
    expect(isPreviewCurrent(draft, { size: 2, selection: [0] })).toBe(false)
  })

  it('第一个 claim 成功，连点第二次失败', () => {
    const draft = createGridPreview({ size: 2, selection: [0], cells: cellsOf([0]), seq: 1 })
    expect(claimPreview(draft)).toBe(true)
    expect(claimPreview(draft)).toBe(false)
  })

  it('只有释放回 fresh 才能重试；其它终态一律不可再存', () => {
    for (const terminal of ['saved', 'partial', 'upload-unknown', 'insert-failed', 'orphaned'] as const) {
      const draft = createGridPreview({ size: 2, selection: [0], cells: cellsOf([0]), seq: 1 })
      expect(claimPreview(draft)).toBe(true)
      releasePreview(draft, terminal)
      expect(draft.state).toBe(terminal)
      expect(claimPreview(draft)).toBe(false)
    }
    const retry = createGridPreview({ size: 2, selection: [0], cells: cellsOf([0]), seq: 2 })
    expect(claimPreview(retry)).toBe(true)
    releasePreview(retry, 'fresh')
    expect(claimPreview(retry)).toBe(true)
  })
})

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})
