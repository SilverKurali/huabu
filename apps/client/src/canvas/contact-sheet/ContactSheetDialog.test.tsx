import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { ContactSheetDialog } from './ContactSheetDialog'
import {
  isSheetSaveContextLive,
  readSheetSaveContext,
  saveSheetAsNode,
  type SheetSaveContext,
} from './saveSheet'
import { renderSheet, sheetToPngBlob } from './sheetRender'
import { loadSheet, SheetLoadError, type LoadedSheet } from './sheetSource'

/**
 * R20 拼合弹窗：真实组件 + 真实 store + 真实版式层，只把三条边界换掉。
 *
 * **canvas 的处理**：整块 mock `./sheetRender`（`renderSheet` / `sheetToPngBlob`），
 * 而不是 stub `HTMLCanvasElement.prototype.getContext/toBlob`。理由：
 * 1. 弹窗只消费这两个函数，它们内部怎么画格子是 `sheetRender.test.ts` 的题目
 *    （那边已经用假 canvas + `createCanvas` 注入把每格落位钉住了）；
 * 2. 弹窗这一层的正确性在"用哪份 layout、哪个底色、画好的 canvas 有没有进预览、
 *    编码出来的 blob 有没有交给保存层"，用 spy 断言这些比"数 drawImage 参数"直接；
 * 3. jsdom 没有 canvas 实现，stub 出来的 2D 上下文只能记账，多写一层桩不会多证明什么。
 *
 * **保存层同样 mock**（`saveSheet.test.ts` 已逐条测过三次绑定复核与体积/标题规则），
 * 这里只需要"失败就给中文原因、成功就关窗"这两条界面契约。
 */
vi.mock('./sheetSource', async (original) => ({
  ...await original<typeof import('./sheetSource')>(),
  loadSheet: vi.fn(),
}))

vi.mock('./sheetRender', () => ({
  renderSheet: vi.fn(),
  sheetToPngBlob: vi.fn(),
}))

vi.mock('./saveSheet', () => ({
  readSheetSaveContext: vi.fn(),
  isSheetSaveContextLive: vi.fn(),
  saveSheetAsNode: vi.fn(),
}))

const SAVE_CONTEXT: SheetSaveContext = {
  binding: { session: 'session-a', canvasId: 'canvas-1', epoch: 0, canvasEpoch: 0 },
  sources: ['n-a', 'n-b', 'n-c'],
  canvasId: 'canvas-1',
}

function imageNode(id: string, title: string, x: number, y: number): CanvasNode {
  return {
    id,
    type: 'image',
    position: { x, y },
    data: { kind: 'image', title, status: 'succeeded', assetId: `asset-${id}` },
  }
}

/**
 * 三张图故意按"点击/传参顺序 != 画布顺序"摆放：
 * 传入 [n-c, n-a, n-b]，画布上从上到下、从左到右是 n-a → n-b → n-c。
 * 只有真的走 `orderSources` 才会得到后者，靠数组顺序蒙不过去。
 */
const CANVAS_NODES: CanvasNode[] = [
  imageNode('n-c', '第三张', 0, 600),
  imageNode('n-a', '第一张', 0, 100),
  imageNode('n-b', '第二张', 400, 100),
]
const NODE_IDS = ['n-c', 'n-a', 'n-b']
const ORDERED_IDS = ['n-a', 'n-b', 'n-c']
const ORDERED_TITLES = ['第一张', '第二张', '第三张']

let sourceWidth = 1000
let sourceHeight = 500

interface LoadedEntry {
  id: string
  title: string
  width: number
  height: number
}

/** 造一份"已解码"的源图：图本身是占位对象，因为渲染层被 mock 掉了 */
function loadedOf(entries: LoadedEntry[]): LoadedSheet {
  return {
    sources: entries.map((entry) => ({ ...entry })),
    images: entries.map((entry) => ({ label: entry.id }) as unknown as CanvasImageSource),
    release: vi.fn(),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function mount(nodeIds: string[] = NODE_IDS) {
  const onClose = vi.fn()
  const onSaved = vi.fn()
  const view = render(
    <ContactSheetDialog nodeIds={nodeIds} onClose={onClose} onSaved={onSaved} />,
  )
  return { view, onClose, onSaved }
}

/** 等到预览与 `cs-meta` 都出来（= 加载完成且版式成立） */
async function ready(nodeIds: string[] = NODE_IDS) {
  const mounted = mount(nodeIds)
  await screen.findByTestId('cs-meta')
  return mounted
}

const meta = () => screen.getByTestId('cs-meta')

function orderTitles(): (string | null)[] {
  return within(screen.getByTestId('cs-order'))
    .getAllByRole('listitem')
    .map((item) => item.getAttribute('title'))
}

beforeEach(() => {
  sourceWidth = 1000
  sourceHeight = 500
  useCanvasStore.setState({ nodes: CANVAS_NODES, edges: [], canvasId: 'canvas-1' })

  vi.mocked(loadSheet).mockReset()
  vi.mocked(loadSheet).mockImplementation(async (nodes) => loadedOf(nodes.map((node) => ({
    id: node.id,
    title: node.title,
    width: sourceWidth,
    height: sourceHeight,
  }))))

  vi.mocked(renderSheet).mockReset()
  // 返回真实 DOM 元素：弹窗会把 canvas 塞进预览容器，假对象没有 replaceChildren 资格
  vi.mocked(renderSheet).mockImplementation((layout) => ({
    canvas: document.createElement('canvas'),
    width: layout.width,
    height: layout.height,
  }))
  vi.mocked(sheetToPngBlob).mockReset()
  vi.mocked(sheetToPngBlob).mockResolvedValue(new Blob([new Uint8Array(8)], { type: 'image/png' }))

  vi.mocked(readSheetSaveContext).mockReset().mockReturnValue(SAVE_CONTEXT)
  vi.mocked(isSheetSaveContextLive).mockReset().mockReturnValue(true)
  vi.mocked(saveSheetAsNode).mockReset()
  vi.mocked(saveSheetAsNode).mockResolvedValue({ ok: true, nodeId: 'node-sheet' })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('首屏：loading → 预览 + 拼合顺序', () => {
  it('先显示读取中；加载完成后出真预览画布与按画布顺序排的清单', async () => {
    const pending = deferred<LoadedSheet>()
    vi.mocked(loadSheet).mockReturnValueOnce(pending.promise)
    mount()

    expect(screen.getByText('正在读取图片…')).toBeInTheDocument()
    expect(screen.queryByTestId('cs-meta')).toBeNull()

    await act(async () => {
      pending.resolve(loadedOf(ORDERED_IDS.map((id, index) => ({
        id,
        title: ORDERED_TITLES[index] ?? id,
        width: 1000,
        height: 500,
      }))))
    })

    const canvas = screen.getByTestId('cs-preview').querySelector('canvas')
    expect(canvas).not.toBeNull()
    expect(canvas?.getAttribute('aria-label')).toBe('拼合预览')
    // 默认 2 列、间距 8、3 张 → 2 行：2*512 + 3*8 = 1048；2*512 + 3*8 = 1048
    expect(meta()).toHaveTextContent('输出 1048 × 1048px')
    expect(orderTitles()).toEqual(ORDERED_TITLES)
  })

  it('加载顺序 = 画布顺序（y → x），不是传入顺序', async () => {
    await ready()
    expect(loadSheet).toHaveBeenCalledTimes(1)
    const requested = vi.mocked(loadSheet).mock.calls[0][0].map((node) => node.id)
    expect(requested).toEqual(ORDERED_IDS)
    expect(orderTitles()).toEqual(ORDERED_TITLES)
  })
})

describe('加载失败与重试', () => {
  it('失败时给中文原因与重试按钮，保存禁用；点重试真的重新加载', async () => {
    vi.mocked(loadSheet).mockRejectedValueOnce(
      new SheetLoadError('第一张', '「第一张」的图片读不出来，请确认它还在素材库里'),
    )
    mount()

    const error = await screen.findByTestId('cs-load-error')
    expect(error).toHaveTextContent('「第一张」的图片读不出来，请确认它还在素材库里')
    expect(screen.getByTestId('cs-save')).toBeDisabled()
    expect(screen.queryByTestId('cs-meta')).toBeNull()

    fireEvent.click(screen.getByTestId('cs-retry'))
    await screen.findByTestId('cs-meta')
    expect(loadSheet).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('cs-load-error')).toBeNull()
    expect(screen.getByTestId('cs-save')).toBeEnabled()
  })

  it('非 SheetLoadError 的异常给通用中文原因，不漏出英文堆栈', async () => {
    vi.mocked(loadSheet).mockRejectedValueOnce(new Error('boom: undefined is not a function'))
    mount()
    const error = await screen.findByTestId('cs-load-error')
    expect(error).toHaveTextContent('图片加载失败，请重试')
    expect(error).not.toHaveTextContent('boom')
  })
})

describe('版式按钮：输出尺寸按 columns*512 + (columns+1)*gap 变', () => {
  it('2 列 → 3 列 → 间距 16 → 无间距，每一步都给出确切数字', async () => {
    await ready()
    // 默认 2 列、间距 8、3 张排 2 行：2*512 + 3*8 = 1048；2*512 + 3*8 = 1048
    expect(meta()).toHaveTextContent('输出 1048 × 1048px')

    fireEvent.click(screen.getByTestId('cs-columns-3'))
    // 3 列、间距 8、3 张排 1 行：3*512 + 4*8 = 1568；512 + 2*8 = 528
    expect(meta()).toHaveTextContent('输出 1568 × 528px')

    fireEvent.click(screen.getByTestId('cs-gap-16'))
    // 3 列、间距 16：1536 + 4*16 = 1600；512 + 2*16 = 544
    expect(meta()).toHaveTextContent('输出 1600 × 544px')

    fireEvent.click(screen.getByTestId('cs-gap-0'))
    expect(meta()).toHaveTextContent('输出 1536 × 512px')

    fireEvent.click(screen.getByTestId('cs-columns-2'))
    expect(meta()).toHaveTextContent('输出 1024 × 1024px')
  })

  it('改底色只换像素，不改尺寸；重画时把新底色传进渲染层', async () => {
    await ready()
    const before = meta().textContent

    fireEvent.click(screen.getByLabelText('底色 #ffffff'))
    // 尺寸只由列数与间距决定：换底色不该让画布变大变小
    expect(meta().textContent).toBe(before)
    const lastCall = vi.mocked(renderSheet).mock.calls.at(-1)
    expect(lastCall?.[2]).toBe('#ffffff')
  })

  it('改填充方式只改每格落位，不改输出尺寸，且重画用的是新 fill', async () => {
    await ready()
    const before = meta().textContent
    const coverCell = vi.mocked(renderSheet).mock.calls.at(-1)?.[0].cells[0]
    // 1000×500 的图铺满 512 格子：cover 允许放大，格子被填满
    expect([coverCell?.width, coverCell?.height]).toEqual([512, 512])

    fireEvent.click(screen.getByTestId('cs-fit-contain'))
    expect(meta().textContent).toBe(before)
    const containCell = vi.mocked(renderSheet).mock.calls.at(-1)?.[0].cells[0]
    // contain 不放大：1000×500 缩到 512×256，纵向居中留 128，再加外边距 8 → 落位 y = 136
    expect([containCell?.width, containCell?.height, containCell?.y]).toEqual([512, 256, 136])
  })
})

describe('版式不成立：保存禁用并说明原因', () => {
  it('第二张没有像素尺寸时给出具体是第几张，且不出元信息', async () => {
    vi.mocked(loadSheet).mockImplementationOnce(async (nodes) => loadedOf(
      nodes.map((node, index) => ({
        id: node.id,
        title: node.title,
        width: index === 1 ? 0 : 1000,
        height: 500,
      })),
    ))
    mount()

    const reason = await screen.findByTestId('cs-reason')
    expect(reason).toHaveTextContent('第 2 张图没有可用的像素尺寸')
    expect(screen.getByTestId('cs-save')).toBeDisabled()
    expect(screen.getByTestId('cs-plan-error')).toHaveTextContent('第 2 张图')
    expect(screen.queryByTestId('cs-meta')).toBeNull()
  })
})

describe('保存', () => {
  it('成功：保存层被调一次、把新节点交给 onSaved、然后关窗', async () => {
    const { onClose, onSaved } = await ready()
    fireEvent.change(screen.getByTestId('cs-title'), { target: { value: '第一集联系表' } })
    fireEvent.click(screen.getByTestId('cs-save'))

    await waitFor(() => expect(saveSheetAsNode).toHaveBeenCalledTimes(1))
    const payload = vi.mocked(saveSheetAsNode).mock.calls[0][0]
    // 尺寸取自 planSheet（2 列 8 间距 1 行），不是写入时的常量猜测
    expect([payload.width, payload.height]).toEqual([1048, 1048])
    expect(payload.title).toBe('第一集联系表')
    expect(sheetToPngBlob).toHaveBeenCalledTimes(1)

    // 结果反馈由画布层承担（窗口一关，里面的提示就没人看得见），
    // 所以这里断言的是 onSaved 先拿到新节点 id，再关窗。
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('node-sheet'))
    expect(onClose).toHaveBeenCalledTimes(1)
    // 关窗后不再留下一条看不见的 notice：那才是之前"用户完全没反馈"的根因
    expect(screen.queryByTestId('cs-notice')).toBeNull()
  })

  it('失败：显示保存层返回的原因，不关窗，按钮恢复可点', async () => {
    vi.mocked(saveSheetAsNode).mockResolvedValueOnce({
      ok: false,
      reason: '上传失败，请检查网络后重试',
    })
    const { onClose } = await ready()
    fireEvent.click(screen.getByTestId('cs-save'))

    const notice = await screen.findByTestId('cs-notice')
    expect(notice).toHaveTextContent('上传失败，请检查网络后重试')
    expect(screen.getByTestId('contact-sheet-dialog')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('cs-save')).toBeEnabled()
  })

  it('编码失败：中文原因显示在窗口里，不是静默失败', async () => {
    vi.mocked(sheetToPngBlob).mockRejectedValueOnce(new Error('图片编码失败，这张拼合结果没能生成，请重试'))
    const { onClose } = await ready()
    fireEvent.click(screen.getByTestId('cs-save'))

    const notice = await screen.findByTestId('cs-notice')
    expect(notice).toHaveTextContent('图片编码失败')
    expect(saveSheetAsNode).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('关闭方式', () => {
  it('Esc 关闭', async () => {
    const { onClose } = await ready()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('点遮罩关闭；点弹窗内部不关闭', async () => {
    const { onClose } = await ready()
    fireEvent.mouseDown(screen.getByTestId('contact-sheet-dialog'))
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(screen.getByTestId('cs-backdrop'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('卸载后的迟到结果', () => {
  it('卸载后才 resolve：不报错，并把这一批已解码的资源释放掉', async () => {
    const pending = deferred<LoadedSheet>()
    vi.mocked(loadSheet).mockReturnValueOnce(pending.promise)
    const { view, onClose } = mount()
    view.unmount()

    const late = loadedOf(ORDERED_IDS.map((id, index) => ({
      id,
      title: ORDERED_TITLES[index] ?? id,
      width: 1000,
      height: 500,
    })))
    await act(async () => { pending.resolve(late) })

    // 没人接这批图了：必须 release，否则 9 张图的 bitmap 就漏在内存里
    expect(late.release).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByTestId('contact-sheet-dialog')).toBeNull()
  })

  it('卸载后才 reject：异常不外泄，窗口不再出现', async () => {
    const pending = deferred<LoadedSheet>()
    vi.mocked(loadSheet).mockReturnValueOnce(pending.promise)
    const { view } = mount()
    view.unmount()

    await act(async () => {
      pending.reject(new SheetLoadError('第一张', '「第一张」的图片读不出来'))
    })

    expect(screen.queryByTestId('cs-load-error')).toBeNull()
  })
})

describe('分享覆盖下的保存结果', () => {
  it('deferred 成功在分享中补发一次反馈并恢复 ready，onClose 仍等栈顶', async () => {
    const pending = deferred<Awaited<ReturnType<typeof saveSheetAsNode>>>()
    vi.mocked(saveSheetAsNode).mockReturnValueOnce(pending.promise)
    const { onClose, onSaved } = await ready()
    fireEvent.click(screen.getByTestId('cs-save'))

    const share = document.createElement('dialog')
    share.setAttribute('data-dialog-inert-exempt', 'true')
    document.body.appendChild(share)
    share.showModal()
    await act(async () => { pending.resolve({ ok: true, nodeId: 'node-sheet' }) })

    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(onSaved).toHaveBeenCalledWith('node-sheet')
    expect(screen.getByTestId('cs-save')).toBeEnabled()
    expect(onClose).not.toHaveBeenCalled()

    share.close()
    expect(screen.getByTestId('contact-sheet-dialog')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onSaved).toHaveBeenCalledTimes(1)
    share.remove()
  })
})
