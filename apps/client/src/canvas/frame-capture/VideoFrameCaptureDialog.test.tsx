import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchAssetBlobData,
  listModels,
  uploadImage,
  validateAssets,
  type ModelDto,
} from '@/api/client'
import { FrameCaptureAction } from '@/canvas/frame-capture/FrameCaptureAction'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

/**
 * R12 视频截帧窗口（Task 2 的 RED）：真实组件 + 真实 store，只 mock 网络层。
 *
 * 断言的是 spec 里几条不能含糊的行为：
 * - 入口只对"video + 有产物 + idle/succeeded + 无 task"开放；
 * - 只按需拉这一个资产（先归属校验，再带 auth 取 Blob），URL 全释放；
 * - 未解码 / seek 未完成 / 画布被拖走时不能截旧帧；
 * - toBlob 迟到不许覆盖新快照；
 * - 双击保存只 1 次 upload / 1 次 insert；
 * - 画布/身份一变就关窗，零写入。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchAssetBlobData: vi.fn(),
  fetchAssetBlob: vi.fn(),
  validateAssets: vi.fn(),
  uploadImage: vi.fn(),
  listModels: vi.fn(),
  generate: vi.fn(),
  operate: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

const PNG_BYTES = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  ),
  (ch) => ch.charCodeAt(0),
)
const pngBlob = () => new Blob([PNG_BYTES], { type: 'image/png' })

const IMAGE_MODEL: ModelDto = {
  id: 'img-cheap', provider: 'mock', display_name: '图片', kind: 'image',
  credit_rate: 1, supports_reference: true,
}
const VIDEO_MODEL: ModelDto = {
  id: 'vid-1', provider: 'mock', display_name: '视频', kind: 'video',
  credit_rate: 2, supports_reference: false,
}

const videoNode: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 0, y: 0 },
  data: {
    kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1',
  },
}

function seedCanvas(nodes: CanvasNode[] = [videoNode]) {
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
    models: [IMAGE_MODEL, VIDEO_MODEL],
    modelsLoaded: true,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

/* ---------- 浏览器能力桩 ---------- */
let createdUrls: string[] = []
let revokedUrls: string[] = []
let drawCalls: unknown[][] = []
let toBlobType: string | undefined
/** 当前 toBlob 的落地策略：默认立刻给一张真 PNG */
let deliverBlob: (callback: BlobCallback) => void

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  createdUrls = []
  revokedUrls = []
  drawCalls = []
  toBlobType = undefined
  deliverBlob = (callback) => callback(pngBlob())

  // jsdom 不实现 createObjectURL/revokeObjectURL：装一个可断言的桩
  let seq = 0
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: () => {
      const url = `blob:mock-${++seq}`
      createdUrls.push(url)
      return url
    },
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: (url: string) => { revokedUrls.push(url) },
  })

  // jsdom 的媒体/画布 API 只提供桩：先给全局一个安静实现，个别用例再覆盖实例方法做断言
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: () => {} })
  Object.defineProperty(HTMLMediaElement.prototype, 'load', { configurable: true, value: () => {} })
  Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: async () => {} })

  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({ drawImage: (...args: unknown[]) => { drawCalls.push(args) } }),
  })
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    value: (callback: BlobCallback, type?: string) => {
      toBlobType = type
      deliverBlob(callback)
    },
  })

  vi.mocked(validateAssets).mockReset().mockImplementation(async (ids: string[]) => (
    ids.map((id) => ({ id, kind: id === 'asset-video' ? 'video' : 'image' }))
  ))
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob([new Uint8Array(2048)], { type: 'video/mp4' }),
    mime: 'video/mp4',
    name: 'asset-video',
  })
  vi.mocked(uploadImage).mockReset().mockResolvedValue({
    asset_id: 'asset-frame', kind: 'image', mime: 'image/png', bytes: PNG_BYTES.length, filename: 'frame.png',
  })
  vi.mocked(listModels).mockReset().mockResolvedValue([IMAGE_MODEL, VIDEO_MODEL])
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

/* ---------- 组件测试脚手架 ---------- */

function mountAction(data: CanvasNode['data'] = videoNode.data, nodeId = 'vid-node') {
  return render(<FrameCaptureAction nodeId={nodeId} data={data} />)
}

/** 打开窗口并等"按需加载"完成（validateAssets → fetchAssetBlobData → 设置 src） */
async function openDialog() {
  mountAction()
  fireEvent.click(screen.getByTestId('frame-capture-action'))
  const dialog = await screen.findByRole('dialog', { name: '视频截帧' })
  await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalledWith('asset-video'))
  return dialog
}

interface MediaState {
  video: HTMLVideoElement
  setSeeking: (value: boolean) => void
  setTime: (value: number) => void
  time: () => number
}

/** 给 jsdom 的 <video> 装可读的状态，并触发 loadeddata 让窗口进入"可截取" */
function primeLoadedVideo(overrides: {
  readyState?: number
  width?: number
  height?: number
  duration?: number
  time?: number
  seeking?: boolean
} = {}): MediaState {
  const video = screen.getByTestId('frame-video') as HTMLVideoElement
  let currentTime = overrides.time ?? 2.75
  let seeking = overrides.seeking ?? false
  Object.defineProperty(video, 'readyState', { configurable: true, value: overrides.readyState ?? 2 })
  Object.defineProperty(video, 'videoWidth', { configurable: true, value: overrides.width ?? 3840 })
  Object.defineProperty(video, 'videoHeight', { configurable: true, value: overrides.height ?? 2160 })
  Object.defineProperty(video, 'duration', { configurable: true, value: overrides.duration ?? 12.5 })
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => { currentTime = value },
  })
  Object.defineProperty(video, 'seeking', { configurable: true, get: () => seeking })
  video.pause = vi.fn()
  video.play = vi.fn(async () => {})
  video.load = vi.fn()
  fireEvent(video, new Event('loadeddata'))
  return {
    video,
    setSeeking: (value) => { seeking = value },
    setTime: (value) => { currentTime = value },
    time: () => currentTime,
  }
}

const captureButton = () => screen.getByRole('button', { name: '截取当前画面' }) as HTMLButtonElement
const saveButton = () => screen.getByRole('button', { name: '保存为图片节点' }) as HTMLButtonElement

describe('入口：只有 video + 有产物 + idle/succeeded + 无 task 才出现', () => {
  it('可用的视频节点出现「截取画面」，点开是标题为「视频截帧」的弹窗', async () => {
    await openDialog()
    expect(validateAssets).toHaveBeenCalledWith(['asset-video'])
    expect(screen.getByText(/镜头 A/)).toBeInTheDocument()
    expect(screen.getByText(/不生成、不扣模型积分/)).toBeInTheDocument()
  })

  it('其它节点类型 / 没有产物 / 忙 / 失败 / 未知状态：根本不渲染入口', () => {
    const cases: CanvasNode['data'][] = [
      { kind: 'image', title: '图', status: 'succeeded', assetId: 'a' },
      { kind: 'video', title: '空', status: 'idle' },
      { kind: 'video', title: '忙', status: 'running', assetId: 'a', taskId: 't' },
      { kind: 'video', title: '排队', status: 'queued', assetId: 'a' },
      { kind: 'video', title: '失败', status: 'failed', assetId: 'a' },
      { kind: 'video', title: '未知', status: 'archived' as CanvasNode['data']['status'], assetId: 'a' },
    ]
    for (const data of cases) {
      const view = mountAction(data)
      expect(screen.queryByTestId('frame-capture-action')).toBeNull()
      view.unmount()
    }
  })
})

describe('按需加载源视频并管理 objectURL', () => {
  it('先归属校验再取 Blob；未解码前不能截取', async () => {
    await openDialog()
    expect(validateAssets).toHaveBeenCalledWith(['asset-video'])
    expect(fetchAssetBlobData).toHaveBeenCalledTimes(1)
    expect(captureButton()).toBeDisabled()
    expect(screen.getByText(/正在加载视频/)).toBeInTheDocument()
  })

  it('源归属失效：给出真实原因，不发取字节请求', async () => {
    vi.mocked(validateAssets).mockResolvedValue([])
    mountAction()
    fireEvent.click(screen.getByTestId('frame-capture-action'))

    expect(await screen.findByRole('alert')).toHaveTextContent(/原视频/)
    expect(fetchAssetBlobData).not.toHaveBeenCalled()
  })

  it('关窗释放源 URL 并暂停媒体', async () => {
    await openDialog()
    const media = primeLoadedVideo()
    const sourceUrl = createdUrls[createdUrls.length - 1]
    fireEvent.click(screen.getByRole('button', { name: '关闭截帧窗口' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(media.video.pause).toHaveBeenCalled()
    // 释放是延后一个任务判定"是否真的卸载"（StrictMode 重放不会误释放）
    await waitFor(() => expect(revokedUrls).toContain(sourceUrl))
  })
})

describe('截取当前可解码画面', () => {
  it('暂停后按原尺寸 drawImage，生成 PNG 预览并标注时间/尺寸与"不扣积分"', async () => {
    await openDialog()
    const media = primeLoadedVideo()
    fireEvent.click(captureButton())

    const preview = await screen.findByTestId('frame-draft-preview')
    expect(media.video.pause).toHaveBeenCalled()
    // drawImage(video, 0, 0, 3840, 2160)：按视频本身尺寸，不用页面缩放
    expect(drawCalls).toHaveLength(1)
    expect(drawCalls[0].slice(1)).toEqual([0, 0, 3840, 2160])
    expect(toBlobType).toBe('image/png')
    expect(preview).toHaveAttribute('src', createdUrls[createdUrls.length - 1])
    const draft = screen.getByTestId('frame-draft')
    expect(draft).toHaveTextContent('0:02.75')
    expect(draft).toHaveTextContent('3840×2160')
    expect(draft).toHaveTextContent(/不生成、不扣模型积分/)
    expect(saveButton()).toBeEnabled()
  })

  it('seek 还没完成时不能截取，也绝不画旧帧', async () => {
    await openDialog()
    const media = primeLoadedVideo()
    media.setSeeking(true)
    fireEvent(media.video, new Event('seeking'))

    await waitFor(() => expect(captureButton()).toBeDisabled())
    fireEvent.click(captureButton())
    expect(drawCalls).toHaveLength(0)

    media.setSeeking(false)
    fireEvent(media.video, new Event('seeked'))
    await waitFor(() => expect(captureButton()).toBeEnabled())
  })

  it('toBlob 迟到且画面已被拖走：丢弃这一帧，不生成草稿', async () => {
    await openDialog()
    const media = primeLoadedVideo()
    let pending: BlobCallback | null = null
    deliverBlob = (callback) => { pending = callback }

    fireEvent.click(captureButton())
    await waitFor(() => expect(pending).not.toBeNull())

    // 截图还没落地时用户把画面拖到别处（seek 未完成）
    media.setSeeking(true)
    media.setTime(7.5)
    fireEvent(media.video, new Event('seeking'))
    media.setSeeking(false)
    fireEvent(media.video, new Event('seeked'))
    await act(async () => { pending!(pngBlob()) })

    // PNG 魔数校验是异步的（FileReader），等它落地后再断言
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/丢弃/))
    expect(screen.queryByTestId('frame-draft-preview')).toBeNull()
  })

  it('toBlob 返回 null：给真实编码错误，不伪造空图', async () => {
    await openDialog()
    primeLoadedVideo()
    deliverBlob = (callback) => callback(null)
    fireEvent.click(captureButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(/PNG/)
    expect(screen.queryByTestId('frame-draft-preview')).toBeNull()
  })

  it('重新截取替换未保存快照，并释放上一份预览 URL', async () => {
    await openDialog()
    const media = primeLoadedVideo()
    fireEvent.click(captureButton())
    const firstUrl = (await screen.findByTestId('frame-draft-preview')).getAttribute('src')

    media.setTime(5.5)
    deliverBlob = (callback) => callback(pngBlob())
    fireEvent.click(captureButton())
    await waitFor(() => {
      const src = screen.getByTestId('frame-draft-preview').getAttribute('src')
      expect(src).not.toBe(firstUrl)
    })
    expect(revokedUrls).toContain(firstUrl)
    expect(screen.getByTestId('frame-draft')).toHaveTextContent('0:05.50')
  })
})

describe('保存为新图片节点', () => {
  it('成功：只 1 次上传、1 个新 image 节点，保存按钮随即禁用', async () => {
    await openDialog()
    primeLoadedVideo()
    fireEvent.click(captureButton())
    await screen.findByTestId('frame-draft-preview')

    fireEvent.click(saveButton())
    await waitFor(() => expect(screen.getByText(/已保存为图片节点/)).toBeInTheDocument())

    expect(uploadImage).toHaveBeenCalledTimes(1)
    const nodes = useCanvasStore.getState().nodes
    expect(nodes).toHaveLength(2)
    expect(nodes[1].data.kind).toBe('image')
    expect(nodes[1].data.assetId).toBe('asset-frame')
    expect(nodes[1].data.title).toBe('镜头 A · 0:02.75')
    // 原视频节点一个字段都没动，也没有新连线
    expect(nodes[0].data).toEqual(videoNode.data)
    expect(useCanvasStore.getState().edges).toHaveLength(0)

    await waitFor(() => expect(saveButton()).toBeDisabled())
    fireEvent.click(saveButton())
    expect(uploadImage).toHaveBeenCalledTimes(1)
  })

  it('连点两次保存：上传还在飞时也只会发一次请求', async () => {
    await openDialog()
    primeLoadedVideo()
    fireEvent.click(captureButton())
    await screen.findByTestId('frame-draft-preview')

    let releaseUpload: (() => void) | null = null
    vi.mocked(uploadImage).mockImplementationOnce(() => new Promise((resolve) => {
      releaseUpload = () => resolve({
        asset_id: 'asset-frame', kind: 'image', mime: 'image/png', bytes: PNG_BYTES.length, filename: 'f.png',
      })
    }))

    fireEvent.click(saveButton())
    fireEvent.click(saveButton())
    await waitFor(() => expect(releaseUpload).not.toBeNull())
    await act(async () => { releaseUpload!() })

    await waitFor(() => expect(screen.getByText(/已保存为图片节点/)).toBeInTheDocument())
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
  })
})

describe('媒体停机（不是只 revoke URL）', () => {
  it('父层卸载（Action 被移除）时对真实元素 pause + 清 src + load', async () => {
    const view = mountAction()
    fireEvent.click(screen.getByTestId('frame-capture-action'))
    await screen.findByRole('dialog', { name: '视频截帧' })
    const media = primeLoadedVideo()
    await waitFor(() => expect(captureButton()).toBeEnabled())
    expect(media.video.getAttribute('src')).toMatch(/^blob:/)

    // 父层直接卸载（不是点关闭按钮：close 里的 pause 掩盖不了 ref 已 null 的问题）
    view.unmount()

    await waitFor(() => expect(media.video.pause).toHaveBeenCalled())
    await waitFor(() => expect(media.video.load).toHaveBeenCalled())
    expect(media.video.hasAttribute('src')).toBe(false)
  })

  it('源节点被替换导致窗口关闭时，同样停掉真实媒体', async () => {
    await openDialog()
    const media = primeLoadedVideo()
    await waitFor(() => expect(captureButton()).toBeEnabled())

    act(() => {
      useCanvasStore.setState({
        nodes: [{ ...videoNode, data: { ...videoNode.data, assetId: 'asset-video-2' } }],
      })
    })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(media.video.pause).toHaveBeenCalled()
    await waitFor(() => expect(media.video.load).toHaveBeenCalled())
    expect(media.video.hasAttribute('src')).toBe(false)
  })
})

describe('每 await 之后都要复核上下文（不只是观察 state）', () => {
  it('加载失败后身份被外部换掉，再点「重试加载」不会用新身份请求旧 source', async () => {
    vi.mocked(fetchAssetBlobData).mockRejectedValueOnce(new Error('网络中断'))
    mountAction()
    fireEvent.click(screen.getByTestId('frame-capture-action'))
    expect(await screen.findByRole('alert')).toHaveTextContent(/视频加载失败/)
    expect(vi.mocked(validateAssets).mock.calls).toHaveLength(1)

    // token 被外部换掉：没有 store 更新、不会触发重渲染，只能靠动作前的现读复核
    localStorage.setItem('huabu_token', 'token-b')
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(vi.mocked(validateAssets).mock.calls).toHaveLength(1)
    expect(fetchAssetBlobData).toHaveBeenCalledTimes(1)
  })

  it('toBlob 期间换了身份：旧快照不发布、窗口关闭', async () => {
    await openDialog()
    const media = primeLoadedVideo()
    let pending: BlobCallback | null = null
    deliverBlob = (callback) => { pending = callback }

    fireEvent.click(captureButton())
    await waitFor(() => expect(pending).not.toBeNull())

    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => { pending!(pngBlob()) })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByTestId('frame-draft-preview')).toBeNull()
    expect(uploadImage).not.toHaveBeenCalled()
  })

  it('父层在 uploadImage 未落地时卸载：返回后 0 次 validate/0 次 insert', async () => {
    const view = mountAction()
    fireEvent.click(screen.getByTestId('frame-capture-action'))
    await screen.findByRole('dialog', { name: '视频截帧' })
    primeLoadedVideo()
    fireEvent.click(await waitFor(() => {
      const button = captureButton()
      expect(button).toBeEnabled()
      return button
    }))
    await screen.findByTestId('frame-draft-preview')

    let releaseUpload: (() => void) | null = null
    vi.mocked(uploadImage).mockImplementationOnce(() => new Promise((resolve) => {
      releaseUpload = () => resolve({
        asset_id: 'asset-frame', kind: 'image', mime: 'image/png', bytes: PNG_BYTES.length, filename: 'f.png',
      })
    }))
    fireEvent.click(saveButton())
    await waitFor(() => expect(releaseUpload).not.toBeNull())

    // 父层卸载：closedRef 不会变，取消必须靠生命周期 token
    view.unmount()
    const validateCallsBefore = vi.mocked(validateAssets).mock.calls.length
    await act(async () => { releaseUpload!() })

    await waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(1))
    expect(vi.mocked(validateAssets).mock.calls).toHaveLength(validateCallsBefore)
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})

describe('StrictMode（main.tsx 的真实运行环境）', () => {
  it('effect 重放之后仍然能加载源、进入可截取、并正常关闭', async () => {
    // 开发/生产构建都用 StrictMode：挂载时 effect 会 setup → cleanup → setup。
    // cleanup 里任何"把实例标记成已关闭"的写法都会让窗口永久卡在加载中、关闭无效。
    render(
      <StrictMode>
        <FrameCaptureAction nodeId="vid-node" data={videoNode.data} />
      </StrictMode>,
    )
    fireEvent.click(screen.getByTestId('frame-capture-action'))
    await screen.findByRole('dialog', { name: '视频截帧' })

    // 源视频真的加载出来了（src 指向本次 objectURL）
    const video = await screen.findByTestId('frame-video') as HTMLVideoElement
    await waitFor(() => expect(video.getAttribute('src')).toMatch(/^blob:/))
    expect(validateAssets).toHaveBeenCalledWith(['asset-video'])

    // 未解码前不能截取；解码后可以
    expect(captureButton()).toBeDisabled()
    primeLoadedVideo()
    await waitFor(() => expect(captureButton()).toBeEnabled())

    // 关闭按钮真的关得掉（不是直接 return）
    fireEvent.click(screen.getByRole('button', { name: '关闭截帧窗口' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('入口失去资格后不自动重弹', () => {
  it('valid → running 时关掉窗口；恢复 succeeded 后要用户重新点，不自己弹回来', async () => {
    const view = mountAction()
    fireEvent.click(screen.getByTestId('frame-capture-action'))
    await screen.findByRole('dialog', { name: '视频截帧' })

    // 节点开始新任务：入口必须失格，窗口同步关掉
    view.rerender(
      <FrameCaptureAction
        nodeId="vid-node"
        data={{ ...videoNode.data, status: 'running', taskId: 'task-9' }}
      />,
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByTestId('frame-capture-action')).toBeNull()

    // 任务结束回到 succeeded：入口回来了，但窗口**不会**自动弹开去抓新 source
    view.rerender(<FrameCaptureAction nodeId="vid-node" data={videoNode.data} />)
    expect(screen.getByTestId('frame-capture-action')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('关闭与上下文失效', () => {
  it('Esc 关窗并把焦点还给入口按钮', async () => {
    mountAction()
    const entry = screen.getByTestId('frame-capture-action')
    entry.focus()
    fireEvent.click(entry)
    const dialog = await screen.findByRole('dialog', { name: '视频截帧' })

    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(entry))
  })

  it('切画布（导航目标变了）：窗口立刻关闭，画布零写入', async () => {
    await openDialog()
    primeLoadedVideo()
    fireEvent.click(captureButton())
    await screen.findByTestId('frame-draft-preview')

    act(() => { useProjectStore.setState({ canvasId: 'canvas-2' }) })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(uploadImage).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().connectionNotice).toContain('已关闭')
  })

  it('源节点被替换成新产物（同窗口打开期间）：窗口关闭且不写图', async () => {
    await openDialog()
    primeLoadedVideo()
    fireEvent.click(captureButton())
    await screen.findByTestId('frame-draft-preview')

    act(() => {
      useCanvasStore.setState({
        nodes: [{ ...videoNode, data: { ...videoNode.data, assetId: 'asset-video-2' } }],
      })
    })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useCanvasStore.getState().nodes).toHaveLength(1)
    expect(uploadImage).not.toHaveBeenCalled()
  })
})
