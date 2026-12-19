import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getNodeFailure, resetNodeFailures } from '@/canvas/nodeFailure'

import { fetchAssetBlobData } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { BrowserAsrFailureError } from './browserAsr'
import { BrowserAsrAction } from './BrowserAsrAction'

/**
 * 这里测"面板怎么表现"，不测识别本身（识别逻辑在 `browserAsr.test.ts`）。
 * 关键四条：能力不支持时**整块不渲染**、取消**真的把 signal 打断**、
 * 不可重试的失败**不留重试入口**、识别结果**一定落到节点上、存不上也绝不丢**。
 */

const hoisted = vi.hoisted(() => ({
  supported: true,
  transcribe: vi.fn(),
  save: vi.fn(),
  download: vi.fn(),
  flushSave: vi.fn(),
}))

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  fetchAssetBlobData: vi.fn(),
}))

vi.mock('./browserAsr', async (original) => {
  const actual = await original<typeof import('./browserAsr')>()
  return {
    ...actual,
    // 能力闸门由用例控制：真实判断依赖 window 上的全局对象，这里只关心"闸门关掉时不渲染"。
    isBrowserAudioAsrSupported: () => hoisted.supported,
    transcribeBrowserAudio: (...args: unknown[]) => hoisted.transcribe(...args),
  }
})

vi.mock('./saveTranscript', () => ({
  saveTranscript: (...args: unknown[]) => hoisted.save(...args),
  downloadTranscript: (...args: unknown[]) => hoisted.download(...args),
}))

const fetchBlob = vi.mocked(fetchAssetBlobData)

const TRANSCRIBE_NODE: CanvasNode = {
  id: 'node-transcribe',
  type: 'transcribe',
  position: { x: 0, y: 0 },
  data: { kind: 'transcribe', title: '转文字', status: 'idle' } as CanvasNode['data'],
}

function seedCanvas(nodes: CanvasNode[] = [TRANSCRIBE_NODE]) {
  useCanvasStore.setState({
    nodes,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    canUndo: false,
    canRedo: false,
    clipboard: null,
    models: [],
    modelsLoaded: true,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
}

function nodeData() {
  return useCanvasStore.getState().nodes.find((n) => n.id === 'node-transcribe')?.data
}

beforeEach(() => {
  resetNodeFailures()
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  hoisted.supported = true
  hoisted.flushSave.mockReset()
  hoisted.flushSave.mockResolvedValue(undefined)
  useCanvasStore.setState({ flushSave: hoisted.flushSave })
  hoisted.transcribe.mockReset()
  hoisted.save.mockReset()
  hoisted.download.mockReset()
  // 默认走"存成素材成功"——这是真实主路径，兜底路径由专门用例控制。
  hoisted.save.mockResolvedValue({ mode: 'asset', assetId: 'asset-text-1', bytes: 5 })
  hoisted.download.mockReturnValue('访谈-转写.txt')
  fetchBlob.mockReset()
  fetchBlob.mockResolvedValue({ blob: new Blob([new Uint8Array([1, 2, 3])]), mime: 'audio/mpeg', name: 'a' })
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => 'blob:audio-url'),
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderAction(props: { assetId?: string; assetName?: string; nodeId?: string } = {}) {
  return render(
    <BrowserAsrAction nodeId="node-transcribe" assetId="asset-audio" assetName="访谈" {...props} />,
  )
}

describe('能力闸门', () => {
  it('不支持时整块不渲染（不是灰按钮）', () => {
    hoisted.supported = false
    const { container } = renderAction()
    expect(container.firstChild).toBeNull()
    expect(screen.queryByTestId('browser-asr')).toBeNull()
    expect(screen.queryByText('本地识别')).toBeNull()
  })

  it('支持时渲染入口，并带上不花钱的说明', () => {
    renderAction()
    expect(screen.getByTestId('browser-asr')).toBeTruthy()
    expect(screen.getByTestId('browser-asr-start')).toBeTruthy()
    expect(screen.getByText('不花钱，在这台机器上做')).toBeTruthy()
  })
})

describe('未开始', () => {
  it('没选音频时开始按钮是死的，并说明原因', () => {
    renderAction({ assetId: undefined })
    const start = screen.getByTestId('browser-asr-start') as HTMLButtonElement
    expect(start.disabled).toBe(true)
    expect(screen.getByText('先在上面选一段音频')).toBeTruthy()
  })

  it('诚实文案必须在：说清结果去哪、要不要钱、下游能不能连', () => {
    renderAction()
    const line = screen.getByTestId('browser-asr-disclaimer').textContent ?? ''
    // 三条都必须是字面真话：识别在本机跑（不扣积分）、结果会存成素材、存不上会退回下载。
    expect(line).toContain('不扣积分')
    expect(line).toContain('下游可以直接连线')
  })
})

describe('识别中', () => {
  it('点开始先取音频、再按 object URL 识别，成功后自动落盘并把 assetId 写回节点', async () => {
    hoisted.transcribe.mockResolvedValue('  你好世界  ')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    await waitFor(() => expect(nodeData()?.assetId).toBe('asset-text-1'))
    expect(fetchBlob).toHaveBeenCalledWith('asset-audio', expect.anything())
    expect(hoisted.transcribe).toHaveBeenCalledWith('blob:audio-url', expect.anything())
    // 落盘拿到的是识别原文（trim 由落盘函数自己做，这里不替它裁剪）
    expect(hoisted.save).toHaveBeenCalledWith('  你好世界  ', { filename: '访谈-转写' })
    // 服务端识别那条路写什么字段，这里就写什么字段（同一条下游路径）
    expect(nodeData()?.status).toBe('succeeded')
    expect(nodeData()?.taskId).toBeUndefined()
    // 指针只落在内存里 = 防抖窗口内关标签页就丢 → 必须当场 flush 一次
    expect(hoisted.flushSave).toHaveBeenCalled()
    // 识别用完就回收 URL
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:audio-url')
  })

  it('取消会真的把底层 signal 打断，并回到未开始', async () => {
    hoisted.transcribe.mockImplementation(
      (_url: string, options: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () =>
            reject(new DOMException('已取消', 'AbortError')),
          )
        }),
    )
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    const cancel = await screen.findByTestId('browser-asr-cancel')
    const signal = (hoisted.transcribe.mock.calls[0][1] as { signal?: AbortSignal }).signal
    expect(signal?.aborted).toBe(false)
    fireEvent.click(cancel)
    // 取消不是失败：不弹错误、不留结果，回到可以再点开始的状态
    await waitFor(() => expect(screen.queryByTestId('browser-asr-progress')).toBeNull())
    expect(signal?.aborted).toBe(true)
    expect(screen.queryByTestId('browser-asr-error')).toBeNull()
    expect(screen.getByTestId('browser-asr-start')).toBeTruthy()
    // 取消没有结果，也不该往画布上写任何东西
    expect(hoisted.save).not.toHaveBeenCalled()
    expect(nodeData()?.assetId).toBeUndefined()
  })
})

describe('成功之后：存成素材', () => {
  it('节点拿到 assetId 后，面板不再重复显示同一段文字', async () => {
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    const saved = await screen.findByTestId('browser-asr-saved')
    expect(saved.textContent).toContain('已存为素材：节点正文可读、可连线给下游')
    // 下游能不能拿到内容，全看这一个字段（`inputs.ts` 只收 `assetId`）
    expect(nodeData()?.assetId).toBe('asset-text-1')
    // 节点正文（NodeBody）已经渲染同一段文字，面板再来一份 = DOM 里两份、用户分不清
    expect(screen.queryByTestId('browser-asr-text')).toBeNull()
    // 复制/下载仍然在（素材在手，但用户可能想立刻粘到别处）
    expect(screen.getByTestId('browser-asr-copy')).toBeTruthy()
    expect(screen.getByTestId('browser-asr-download')).toBeTruthy()
  })

  it('存成素材后的文䅁换成新故事，不再说接不到下游', async () => {
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    await screen.findByTestId('browser-asr-saved')
    const line = screen.getByTestId('browser-asr-disclaimer').textContent ?? ''
    expect(line).toContain('节点正文可读、可连线给下游')
    expect(line).toContain('不扣积分')
    expect(line).not.toContain('连线给下游是走不通的')
  })

  it('复制把文本写进剪贴板', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    fireEvent.click(await screen.findByTestId('browser-asr-copy'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('一段话'))
    expect(screen.getByTestId('browser-asr-notice').textContent).toContain('已复制到剪贴板')
  })

  it('复制失败时如实说，不假装成功', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('denied')
    })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    fireEvent.click(await screen.findByTestId('browser-asr-copy'))
    await waitFor(() =>
      expect(screen.getByTestId('browser-asr-notice').textContent).toContain('复制失败'),
    )
  })

  it('下载按钮走本机下载，不再上传一次', async () => {
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    fireEvent.click(await screen.findByTestId('browser-asr-download'))
    await waitFor(() => expect(hoisted.download).toHaveBeenCalled())
    expect(hoisted.download).toHaveBeenCalledWith('一段话', { filename: '访谈-转写' })
    // 素材已经存好了，按钮不该再打一次上传
    expect(hoisted.save).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('browser-asr-notice').textContent).toContain('访谈-转写.txt')
  })
})

describe('成功之后：没存成素材时，文字一个字都不许丢', () => {
  it('上传失败仍然把文字留在屏幕上，并显示原因', async () => {
    hoisted.save.mockResolvedValue({
      mode: 'local',
      path: '访谈-转写.txt',
      uploadError: '网络断了',
    })
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    const error = await screen.findByTestId('browser-asr-save-error')
    expect(error.textContent).toContain('网络断了')
    expect(error.textContent).toContain('不会丢')
    // 文字还在（这次没有素材可看，面板必须自己留着）
    expect((screen.getByTestId('browser-asr-text') as HTMLTextAreaElement).value).toBe('一段话')
    // 节点没有被写上 assetId —— 写上去就等于宣称"有素材"，而实际上没有
    expect(nodeData()?.assetId).toBeUndefined()
    expect(nodeData()?.status).toBe('idle')
  })

  it('上传失败时复制与下载都还能用', async () => {
    hoisted.save.mockResolvedValue({ mode: 'local', path: 'x.txt', uploadError: '500' })
    hoisted.transcribe.mockResolvedValue('一段话')
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    await screen.findByTestId('browser-asr-save-error')
    fireEvent.click(screen.getByTestId('browser-asr-copy'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('一段话'))
    fireEvent.click(screen.getByTestId('browser-asr-download'))
    await waitFor(() => expect(hoisted.download).toHaveBeenCalledWith('一段话', { filename: '访谈-转写' }))
  })

  it('失败分支的文案说实话：这时才真的连不到下游', async () => {
    hoisted.save.mockResolvedValue({ mode: 'local', uploadError: '网络断了' })
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    await screen.findByTestId('browser-asr-save-error')
    const line = screen.getByTestId('browser-asr-disclaimer').textContent ?? ''
    expect(line).toContain('没能存成素材')
    expect(line).toContain('连线给下游是走不通的')
  })

  it('落盘整个抛错（连下载都没成）也不许把文字清掉', async () => {
    hoisted.save.mockRejectedValue(new Error('浏览器拒绝了下载'))
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    const error = await screen.findByTestId('browser-asr-save-error')
    expect(error.textContent).toContain('浏览器拒绝了下载')
    expect((screen.getByTestId('browser-asr-text') as HTMLTextAreaElement).value).toBe('一段话')
  })
})

describe('落盘（指针别在内存里过夜）', () => {
  it('flushSave 失败：不回滚 assetId、不谎称存好，文字照旧在', async () => {
    hoisted.flushSave.mockRejectedValue(new Error('画布保存失败'))
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    const saved = await screen.findByTestId('browser-asr-saved')
    // 如实说：素材在，但画布没保存上
    expect(saved.textContent).toContain('画布还没保存上')
    expect(saved.textContent).not.toContain('节点正文可读')
    // 不回滚指针：抹掉它只会把素材变成孤儿
    expect(nodeData()?.assetId).toBe('asset-text-1')
    // 复制/下载还在，文字没丢
    expect(screen.getByTestId('browser-asr-copy')).toBeTruthy()
    expect(screen.getByTestId('browser-asr-download')).toBeTruthy()
  })

  it('上传失败时不去 flush：没有写下指针，就没有要落盘的东西', async () => {
    hoisted.save.mockResolvedValue({ mode: 'local', path: 'x.txt', uploadError: '500' })
    hoisted.transcribe.mockResolvedValue('一段话')
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    await screen.findByTestId('browser-asr-save-error')
    expect(hoisted.flushSave).not.toHaveBeenCalled()
  })

  it('没有 nodeId（不写指针）时不 flush', async () => {
    hoisted.transcribe.mockResolvedValue('一段话')
    render(<BrowserAsrAction assetId="asset-audio" assetName="访谈" />)
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    await screen.findByTestId('browser-asr-saved')
    expect(hoisted.flushSave).not.toHaveBeenCalled()
  })
})

describe('失败', () => {
  it('可重试的失败显示原因并保留重试入口', async () => {
    hoisted.transcribe.mockRejectedValue(new Error('这次识别提前结束了，可以重新试一次。'))
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    const error = await screen.findByTestId('browser-asr-error')
    expect(error.textContent).toContain('这次识别提前结束了')
    expect(screen.getByTestId('browser-asr-start')).toBeTruthy()
  })

  it('本构建没有语音服务（network）时不留任何重试入口', async () => {
    hoisted.transcribe.mockRejectedValue(
      new BrowserAsrFailureError({
        code: 'network',
        message: '这个浏览器/运行时里没有可用的语音识别服务。',
        retryable: false,
      }),
    )
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    const error = await screen.findByTestId('browser-asr-error')
    expect(error.textContent).toContain('没有可用的语音识别服务')
    expect(error.textContent).toContain('这条路在当前环境里不通')
    // 只能再失败一次的按钮比没有按钮更糟：整块开始/重试按钮都不渲染
    expect(screen.queryByTestId('browser-asr-start')).toBeNull()
    expect(screen.queryByTestId('browser-asr-cancel')).toBeNull()
  })

  it('取音频失败时不进入识别，错误照实显示', async () => {
    fetchBlob.mockRejectedValue(new Error('素材加载失败'))
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    const error = await screen.findByTestId('browser-asr-error')
    expect(error.textContent).toContain('素材加载失败')
    expect(hoisted.transcribe).not.toHaveBeenCalled()
  })
})

describe('识别失败：原因落到节点上', () => {
  it('识别报错时节点仍是 idle，但原因挂在节点上（面板一关就只剩它能看）', async () => {
    hoisted.transcribe.mockRejectedValue(new Error('麦克风权限被拒绝'))
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))

    await waitFor(() => expect(getNodeFailure('node-transcribe')?.reason).toBe('麦克风权限被拒绝'))
    // 识别失败不是任务失败：节点状态不许被改成 failed
    expect(nodeData()?.status).toBe('idle')
    expect(hoisted.save).not.toHaveBeenCalled()
  })

  it('重新开始识别时清掉上一次的失败原因', async () => {
    hoisted.transcribe.mockRejectedValue(new Error('麦克风权限被拒绝'))
    renderAction()
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    await waitFor(() => expect(getNodeFailure('node-transcribe')).toBeDefined())

    hoisted.transcribe.mockResolvedValue('再来一次')
    fireEvent.click(screen.getByTestId('browser-asr-start'))
    await waitFor(() => expect(getNodeFailure('node-transcribe')).toBeUndefined())
  })
})
