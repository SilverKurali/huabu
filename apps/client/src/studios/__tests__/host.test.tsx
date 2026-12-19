import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DirectorShotContext, StudioExportArtifact, StudioSeed } from '@/studios/types'

/**
 * 宿主壳的回归重点：
 * 1. 资源缺失时**不许**渲染编辑器 iframe（不能出现白板假界面）；
 * 2. 握手后只展示真实能力；
 * 3. 编辑器导出 → 回存回调只拿到新产物，原素材 id 只作为派生关系带上。
 */

const probeMock = vi.fn()
vi.mock('@/studios/resources/availability', () => ({
  probeStudioResource: (...args: unknown[]) => probeMock(...args),
  studioEntryUrl: (kind?: string) =>
    `http://localhost:5173/studios/${kind === 'film' ? 'filmcraft' : 'photocraft'}/studio.html`,
  studioBaseUrl: () => 'http://localhost:5173/studios/photocraft/',
  missingResourceMessage: () => '缺少 studios/photocraft/studio.html，请运行 fetch-vendor',
}))

interface RpcStub {
  hello: ReturnType<typeof vi.fn>
  call: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  onEvent?: (event: { name: string; payload?: unknown }) => void
}

interface PendingHello {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

const pendingHellos: PendingHello[] = []

let lastRpc: RpcStub | null = null

vi.mock('@/studios/bridge/rpc', () => {
  class StudioRpc {
    hello = vi.fn(
      () =>
        new Promise((resolve, reject) => {
          pendingHellos.push({ resolve, reject })
        }),
    )
    call = vi.fn(async () => undefined)
    dispose = vi.fn()
    originPolicy = { kind: 'same-origin', origin: 'http://localhost:5173' }
    onEvent?: (event: { name: string; payload?: unknown }) => void
    constructor(options: { onEvent?: (event: { name: string; payload?: unknown }) => void }) {
      this.onEvent = options.onEvent
      lastRpc = this as unknown as RpcStub
    }
  }
  class StudioRpcError extends Error {
    code = 'stub'
  }
  return { StudioRpc, StudioRpcError }
})

/** 模拟子页面握手成功：宿主在 iframe load 时发出的 hello 还挂着，这里把它兑现。 */
async function resolveHello(payload: unknown) {
  await waitFor(() => expect(pendingHellos.length).toBeGreaterThan(0))
  for (const pending of pendingHellos.splice(0)) pending.resolve(payload)
}

// StudioHost 里 import 的是值导出，这里给出同形状的类
const { StudioHost } = await import('@/studios/host/StudioHost')

/** 自绘下拉：点开触发按钮，再点某个选项（原生 select 的 fireEvent.change 已不适用）。 */
function chooseOption(testId: string, label: string) {
  fireEvent.click(screen.getByTestId(testId))
  fireEvent.click(screen.getByRole('option', { name: label }))
}

function seed(): StudioSeed {
  return {
    file: { name: '源图.png', type: 'image/png', blob: new Blob(['pixels'], { type: 'image/png' }) },
    sourceAssetId: 'asset-origin-1',
  }
}

// 素材库里的真实 id 是 UUID：导演台的参考身份校验只认这个形态
const SHOT_IMAGE_ASSET = '11111111-1111-4111-8111-111111111111'
const CHARACTER_ASSET = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function shotContext(): DirectorShotContext {
  return {
    shotId: 'g1',
    groupId: 'g1',
    title: '镜头 g1',
    intent: '小满在雨夜收伞',
    videoPrompt: '缓慢推进',
    imageAssetId: SHOT_IMAGE_ASSET,
    referenceAssetIds: [CHARACTER_ASSET],
  }
}

beforeEach(() => {
  lastRpc = null
  pendingHellos.length = 0
  probeMock.mockReset()
})

describe('StudioHost 资源缺失', () => {
  it('资源缺失时显示安装指引，且不渲染 iframe', async () => {
    probeMock.mockResolvedValue({
      status: 'missing',
      baseUrl: 'http://localhost:5173/studios/photocraft/',
      entryUrl: 'http://localhost:5173/studios/photocraft/studio.html',
      message: '缺少 studios/photocraft/studio.html，请运行 fetch-vendor',
    })
    const { container } = render(<StudioHost kind="photo" onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText(/资源未安装/)).toBeInTheDocument())
    expect(screen.getByText(/fetch-vendor/)).toBeInTheDocument()
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('预检失败时给出错误与重试，而不是空画布', async () => {
    probeMock.mockResolvedValue({
      status: 'error',
      baseUrl: 'http://localhost:5173/studios/photocraft/',
      entryUrl: 'http://localhost:5173/studios/photocraft/studio.html',
      message: '资源预检失败：HTTP 500',
    })
    render(<StudioHost kind="photo" onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText(/工作台启动失败/)).toBeInTheDocument())
    expect(screen.getAllByText('重新加载').length).toBeGreaterThan(0)
  })
})

describe('3D 导演台渲染后端标签', () => {
  it('选项与运行信息只承诺 WebGL2 / CPU 软件，不再声称 WebGPU', async () => {
    localStorage.removeItem('huabu.studio.director3d.renderer')
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/director3d/',
      entryUrl: 'http://localhost:5173/studios/director3d/studio.html',
    })
    render(<StudioHost kind="director3d" onClose={() => {}} autoImportSeeds={false} />)
    const trigger = await screen.findByTestId('studio-renderer')
    expect(trigger.textContent).toContain('WebGL2')
    expect(trigger.textContent).toContain('CPU')
    expect(trigger.textContent).not.toContain('WebGPU')

    fireEvent.click(trigger)
    const options = screen.getAllByRole('option').map((option) => option.textContent ?? '')
    expect(options.some((label) => label.includes('Canvas2D'))).toBe(true)
    expect(options.every((label) => !label.includes('WebGPU'))).toBe(true)

    fireEvent.click(screen.getByTestId('studio-info-toggle'))
    const info = await screen.findByTestId('studio-info')
    expect(info.textContent).toContain('渲染后端：自动（WebGL2 → CPU 软件）')
    expect(info.textContent).not.toContain('WebGPU')
  })
})

describe('StudioHost 就绪与能力', () => {
  it('握手后渲染真实 iframe，并按 hello 展示能力与上游限制', async () => {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/photocraft/',
      entryUrl: 'http://localhost:5173/studios/photocraft/studio.html',
    })
    const { container } = render(
      <StudioHost kind="photo" onClose={() => {}} seeds={[seed()]} autoImportSeeds={false} />,
    )
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    expect(iframe.getAttribute('src')).toContain('/studios/photocraft/studio.html')
    expect(iframe.getAttribute('sandbox')).toContain('allow-downloads')

    iframe.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    await resolveHello({
      studio: 'photo',
      version: '0.17.0',
      capabilities: ['import.files', 'export.capture'],
      methods: ['hello', 'import'],
      limitations: ['上游 Web 版没有控制/命令 API'],
    })
    await waitFor(() => expect(screen.getByText('PhotoCraft 0.17.0')).toBeInTheDocument())
    // 常驻页脚只留一句话，实现细节/许可/限制收进可折叠的「使用说明与许可」
    expect(screen.getByTestId('studio-footer').textContent).toContain('本地编辑，不扣模型积分；导出后回存到画布，关闭前保存')
    expect(screen.getByTestId('studio-footer').textContent).not.toContain('WebAssembly')
    expect(screen.getByTestId('studio-footer').textContent).not.toContain('虚拟文件表')
    fireEvent.click(screen.getByTestId('studio-info-toggle'))
    await waitFor(() => expect(screen.getByTestId('studio-info')).toBeInTheDocument())
    expect(screen.getByTestId('studio-info').textContent).toContain('素材注入')
    expect(screen.getByTestId('studio-info').textContent).toContain('上游 Web 版没有控制/命令 API')
    // 开源项目入口统一收在这里（内置编辑器启动页不再露出官网/Discord 等链接）
    const links = screen.getByTestId('studio-info-links')
    expect(links.textContent).toContain('项目官网')
    expect(links.textContent).toContain('源码仓库')
    expect(links.querySelector('a[href="https://getartcraft.com/apps/photocraft"]')).not.toBeNull()
    expect(links.querySelector('a[href="https://github.com/storytold/photocraft"]')).not.toBeNull()
    expect(links.querySelector('a[href="https://github.com/storytold/photocraft/issues"]')).not.toBeNull()
  })

  it('自动注入素材走 import 桥接，透传清洗后的文件', async () => {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/photocraft/',
      entryUrl: 'http://localhost:5173/studios/photocraft/studio.html',
    })
    const { container } = render(<StudioHost kind="photo" onClose={() => {}} seeds={[seed()]} />)
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    await resolveHello({
      studio: 'photo',
      version: '0.17.0',
      capabilities: ['import.files', 'export.capture'],
      methods: ['hello', 'import'],
      limitations: [],
    })
    lastRpc!.call.mockResolvedValue({ accepted: 1, method: 'synthetic-drop', warnings: [] })
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalled())
    const [method, params] = lastRpc!.call.mock.calls[0] as [string, { files: { name: string }[] }]
    expect(method).toBe('import')
    expect(params.files[0]!.name).toBe('源图.png')
  })
})

describe('StudioHost 导出回存', () => {
  async function readyHost(onExported?: (artifact: StudioExportArtifact) => Promise<{ ok: boolean; assetId?: string; message?: string }>) {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/photocraft/',
      entryUrl: 'http://localhost:5173/studios/photocraft/studio.html',
    })
    const utils = render(
      <StudioHost kind="photo" onClose={() => {}} seeds={[seed()]} autoImportSeeds={false} onExported={onExported} />,
    )
    await waitFor(() => expect(utils.container.querySelector('iframe')).not.toBeNull())
    utils.container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    await resolveHello({
      studio: 'photo',
      version: '0.17.0',
      capabilities: ['import.files', 'export.capture'],
      methods: ['hello', 'import'],
      limitations: [],
    })
    await waitFor(() => expect(screen.getByText('PhotoCraft 0.17.0')).toBeInTheDocument())
    return utils
  }

  it('捕获到的导出可以回存为新素材，并带上来源 asset id（不覆盖原件）', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true, assetId: 'asset-new-9' }))
    await readyHost(onExported)
    lastRpc!.onEvent?.({
      name: 'export-captured',
      payload: { file: { blob: new Blob(['png-bytes'], { type: 'image/png' }), name: '成品.png', type: 'image/png' } },
    })
    await waitFor(() => expect(screen.getByTestId('studio-capture')).toBeInTheDocument())
    expect(screen.getByText(/成品\.png/)).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(1))
    const artifact = onExported.mock.calls[0]![0]
    expect(artifact.studio).toBe('photo')
    expect(artifact.format).toBe('png')
    expect(artifact.sourceAssetIds).toEqual(['asset-origin-1'])
    expect(artifact.note).toBe('photo:export-captured')
    await waitFor(() => expect(screen.getByText(/已回存为新素材/)).toBeInTheDocument())
    expect(document.body.textContent).not.toContain('asset-new-9')
  })

  it('回存失败时明确报错，并说明原素材不受影响', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: false, message: '素材库写入失败' }))
    await readyHost(onExported)
    lastRpc!.onEvent?.({
      name: 'export-captured',
      payload: { file: { blob: new Blob(['x'], { type: 'image/png' }), name: '成品.png', type: 'image/png' } },
    })
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(screen.getByText(/回存失败：素材库写入失败/)).toBeInTheDocument())
    expect(screen.getByText(/原素材未受影响/)).toBeInTheDocument()
  })

  it('没有回存回调时不显示回存按钮（不给空按钮）', async () => {
    await readyHost(undefined)
    lastRpc!.onEvent?.({
      name: 'export-captured',
      payload: { file: { blob: new Blob(['x'], { type: 'image/png' }), name: '成品.png', type: 'image/png' } },
    })
    await waitFor(() => expect(screen.getByTestId('studio-capture')).toBeInTheDocument())
    expect(screen.queryByTestId('studio-save-export')).toBeNull()
    expect(screen.getByText(/外层没有提供回存回调/)).toBeInTheDocument()
  })

  it('无法识别的导出载荷被忽略，不会把假文件塞进回存', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true }))
    await readyHost(onExported)
    lastRpc!.onEvent?.({ name: 'export-captured', payload: { file: { name: 'x.png' } } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByTestId('studio-capture')).toBeNull()
    expect(onExported).not.toHaveBeenCalled()
  })
})

describe('导演台 shot context 与导出元数据', () => {
  async function readyDirector(
    onExported?: (artifact: StudioExportArtifact) => Promise<{ ok: boolean; assetId?: string; message?: string }>,
    methods = ['hello', 'language.set', 'scene.get', 'scene.apply', 'shot.apply', 'shot.get'],
  ) {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/director3d/',
      entryUrl: 'http://localhost:5173/studios/director3d/studio.html',
    })
    const utils = render(
      <StudioHost
        kind="director3d"
        onClose={() => {}}
        autoImportSeeds={false}
        shotContext={shotContext()}
        onExported={onExported}
      />,
    )
    await waitFor(() => expect(utils.container.querySelector('iframe')).not.toBeNull())
    utils.container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockImplementation(async (method: string) => (
      method === 'shot.get' ? { shot: shotContext() } : { ok: true }
    ))
    await resolveHello({
      studio: 'director3d',
      version: '0.1.0',
      protocolVersion: 2,
      capabilities: ['import.files', 'export.capture'],
      methods,
      limitations: [],
    })
    return utils
  }

  it('握手后把分镜上下文交给 shot.apply，并通过 shot.get 读回', async () => {
    await readyDirector()

    await waitFor(() => {
      expect(lastRpc!.call.mock.calls.some(([method]) => method === 'shot.apply')).toBe(true)
    })
    const apply = lastRpc!.call.mock.calls.find(([method]) => method === 'shot.apply')!
    expect(apply[1]).toEqual({ shot: shotContext() })
    expect(lastRpc!.call.mock.calls.some(([method]) => method === 'shot.get')).toBe(true)
  })

  it('页面没有 shot 通道时明确失败，不静默打开成无上下文导演台', async () => {
    await readyDirector(undefined, ['hello', 'language.set', 'scene.get', 'scene.apply'])
    expect(await screen.findByText(/镜头上下文没有载入/)).toBeInTheDocument()
    expect(lastRpc!.call.mock.calls.some(([method]) => method === 'shot.apply')).toBe(false)
  })

  it('导出事件把 shot 元数据与既有 image asset 来源交给独立回存', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true, assetId: 'asset-new' }))
    await readyDirector(onExported)
    const shot = {
      shotId: 'S01-01',
      sourceGroupId: 'g1',
      intent: '小满在雨夜收伞',
      motionPreset: 'orbit',
      timeSec: 2.5,
      referenceAssetIds: [CHARACTER_ASSET],
    }
    lastRpc!.onEvent?.({
      name: 'export-captured',
      payload: {
        file: { blob: new Blob(['png'], { type: 'image/png' }), name: 'shot.png', type: 'image/png' },
        shot,
      },
    })
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-save-export'))

    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(1))
    expect(onExported.mock.calls[0]![0].shot).toEqual(shot)
    expect(onExported.mock.calls[0]![0].sourceAssetIds).toContain(SHOT_IMAGE_ASSET)
  })

  it('超过画布参考身份上限的 shot 元数据被拒绝，不静默截断', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true }))
    await readyDirector(onExported)
    lastRpc!.onEvent?.({
      name: 'export-captured',
      payload: {
        file: { blob: new Blob(['png'], { type: 'image/png' }), name: 'shot.png', type: 'image/png' },
        shot: {
          shotId: 'S01-01',
          sourceGroupId: 'g1',
          intent: '小满在雨夜收伞',
          // 四个形态合法的 UUID：这条用例考的是数量上限，不是形态
          referenceAssetIds: [
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            '33333333-3333-4333-8333-333333333333',
            '44444444-4444-4444-8444-444444444444',
          ],
        },
      },
    })

    expect(await screen.findByText(/无法识别的导出文件/)).toBeInTheDocument()
    expect(screen.queryByTestId('studio-capture')).not.toBeInTheDocument()
    expect(onExported).not.toHaveBeenCalled()
  })

  it('坏 shot 元数据被明确拒绝，不进入待回存队列', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true }))
    await readyDirector(onExported)
    lastRpc!.onEvent?.({
      name: 'export-captured',
      payload: {
        file: { blob: new Blob(['png'], { type: 'image/png' }), name: 'shot.png', type: 'image/png' },
        shot: { shotId: 'S01-01', intent: '缺少来源分镜' },
      },
    })

    expect(await screen.findByText(/无法识别的导出文件/)).toBeInTheDocument()
    expect(screen.queryByTestId('studio-capture')).not.toBeInTheDocument()
    expect(onExported).not.toHaveBeenCalled()
  })
})

describe('加载超时 / 启动报错：不能无限 Loading（排查入口，不是已知 WebGPU 缺陷）', () => {
  it('加载超时会给兼容渲染切换与重载入口，点 WebGL2 会用 ?webgl 重新加载', async () => {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/photocraft/',
      entryUrl: 'http://localhost:5173/studios/photocraft/studio.html',
    })
    const { container } = render(
      <StudioHost kind="photo" onClose={() => {}} slowBootAfterMs={20} />,
    )
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    await waitFor(() => expect(screen.getByTestId('studio-slow-boot')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('studio-try-webgl'))
    await waitFor(() => {
      const frame = container.querySelector('iframe')
      expect(frame?.getAttribute('src')).toContain('webgl=')
    })
    expect(localStorage.getItem('huabu.studio.photo.renderer')).toBe('webgl')
  })

  it('桥接上报启动错误时直接进失败态并展示原因', async () => {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/photocraft/',
      entryUrl: 'http://localhost:5173/studios/photocraft/studio.html',
    })
    const { container } = render(<StudioHost kind="photo" onClose={() => {}} />)
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.onEvent?.({
      name: 'notice',
      payload: { level: 'error', message: 'PhotoCraft 启动出错：wasm 实例化失败' },
    })
    await waitFor(() => expect(screen.getByText(/工作台启动失败/)).toBeInTheDocument())
    expect(screen.getAllByText(/wasm 实例化失败/).length).toBeGreaterThan(0)
  })

  it('导演台先上报启动错误时，后续 hello 失败不会覆盖原始原因', async () => {
    const startupError = 'Director3D 启动出错：WebGL2 上下文创建失败'
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/director3d/',
      entryUrl: 'http://localhost:5173/studios/director3d/studio.html',
    })
    const { container } = render(
      <StudioHost kind="director3d" onClose={() => {}} autoImportSeeds={false} />,
    )
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    act(() => {
      container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    })
    await waitFor(() => expect(pendingHellos).toHaveLength(1))

    act(() => {
      lastRpc!.onEvent?.({
        name: 'notice',
        payload: { level: 'error', message: startupError },
      })
    })
    expect((await screen.findByText('工作台启动失败')).parentElement).toHaveTextContent(startupError)

    await act(async () => {
      pendingHellos.shift()?.reject(new Error('桥接已关闭'))
    })

    const failure = screen.getByText('工作台启动失败').parentElement
    expect(failure).toHaveTextContent(startupError)
    expect(failure).not.toHaveTextContent('工作台桥接没有就绪')
    expect(failure).not.toHaveTextContent('桥接已关闭')
  })
})

describe('视频剪辑台：宿主交互（真实按钮，不靠能力标签）', () => {
  async function openFilm(methods: string[], capabilities: string[]) {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const utils = render(<StudioHost kind="film" onClose={() => {}} seeds={[]} autoImportSeeds={false} onExported={async () => ({ ok: true, assetId: 'a-new' })} />)
    await waitFor(() => expect(utils.container.querySelector('iframe')).not.toBeNull())
    utils.container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    await resolveHello({ studio: 'film', version: '0.14.0', capabilities, methods, limitations: [] })
    await waitFor(() => expect(screen.getByText('FilmCraft 0.14.0')).toBeInTheDocument())
    return utils
  }

  it('hello.methods 用 RPC 名 → 导入本地文件按钮可见', async () => {
    await openFilm(['hello', 'import', 'export', 'files', 'readFile'], ['import.files', 'export.render', 'export.capture'])
    expect(screen.getByTestId('studio-local-import')).toBeInTheDocument()
  })

  it('手动本地导入超时（结果未知）保持 inert/禁导入导出，并显示结果未知警告', async () => {
    let rejectImport: ((error: unknown) => void) | null = null
    const view = await openFilm(
      ['hello', 'import', 'export', 'files', 'readFile'],
      ['import.files', 'export.render', 'export.capture'],
    )
    const frame = view.container.querySelector('iframe')!
    lastRpc!.call.mockImplementation((method: string) =>
      method === 'import'
        ? new Promise((_, reject) => {
            rejectImport = reject
          })
        : Promise.resolve(undefined),
    )

    fireEvent.change(screen.getByTestId('studio-local-import'), {
      target: { files: [new File(['video'], 'manual.mp4', { type: 'video/mp4' })] },
    })
    await waitFor(() => {
      expect(lastRpc!.call).toHaveBeenCalledWith(
        'import',
        { files: [expect.objectContaining({ name: 'manual.mp4' })] },
        { timeoutMs: 120000 },
      )
      expect(frame.hasAttribute('inert')).toBe(true)
    })

    await act(async () => {
      rejectImport?.({ code: 'timeout' })
    })
    await waitFor(() => expect(view.container.textContent).not.toContain('正在把文件送进工作台…'))

    expect(screen.getByTestId('studio-assembling-unknown')).toBeInTheDocument()
    expect(screen.getByTestId('studio-assembling-unknown').textContent).toContain('组装结果未知')
    expect(screen.getByTestId('studio-assembling-unknown').textContent).toContain('关闭这个工作台后重新打开')
    expect(frame.hasAttribute('inert')).toBe(true)
    expect(screen.getByTestId('studio-local-import')).toBeDisabled()
    expect(screen.getByTestId('studio-library-import')).toBeDisabled()
    expect(screen.getByTestId('studio-export-render')).toBeDisabled()
    expect(screen.getByTestId('studio-export-latest')).toBeDisabled()
    expect(screen.getByTestId('studio-close')).not.toBeDisabled()
    view.unmount()
  })

  it('能力里有 export 时出现「导出视频并回存」与「读取已导出文件」，点导出会真的调 RPC', async () => {
    await openFilm(['hello', 'import', 'export', 'files', 'readFile'], ['import.files', 'export.render', 'export.capture'])
    lastRpc!.call.mockResolvedValue({
      file: { blob: new Blob(['mp4-bytes'], { type: 'video/mp4' }), name: 'out.mp4', type: 'video/mp4' },
      note: 'execute(file.exportMedia)',
    })
    fireEvent.click(screen.getByTestId('studio-export-render'))
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalledWith('export', { format: 'h264' }, expect.anything()))
    await waitFor(() => expect(screen.getByTestId('studio-capture')).toBeInTheDocument())
    expect(screen.getAllByText(/out\.mp4/).length).toBeGreaterThan(0)
  })

  it('视频台渲染导出可选 MP4 / GIF，切换后按所选格式调 RPC（R85/R88）', async () => {
    await openFilm(['hello', 'import', 'export', 'files', 'readFile'], ['import.files', 'export.render', 'export.capture'])
    const trigger = screen.getByTestId('studio-export-format')
    expect(trigger).toHaveAttribute('data-value', 'h264')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('option', { name: 'GIF' }))
    expect(trigger).toHaveAttribute('data-value', 'gif')

    lastRpc!.call.mockResolvedValue({
      file: { blob: new Blob(['gif-bytes'], { type: 'image/gif' }), name: 'out.gif', type: 'image/gif' },
      note: 'execute(file.exportMedia)',
    })
    fireEvent.click(screen.getByTestId('studio-export-render'))
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalledWith('export', { format: 'gif' }, expect.anything()))
  })

  it('导出失败时给出错误与重试，重试会再次调用', async () => {
    await openFilm(['hello', 'import', 'export'], ['import.files', 'export.render'])
    lastRpc!.call.mockRejectedValueOnce(new Error('导出超时'))
    fireEvent.click(screen.getByTestId('studio-export-render'))
    await waitFor(() => expect(screen.getByTestId('studio-export-error')).toBeInTheDocument())
    expect(screen.getByText(/导出超时/)).toBeInTheDocument()
    lastRpc!.call.mockResolvedValueOnce({ file: { blob: new Blob(['x']), name: 'ok.mp4', type: 'video/mp4' } })
    fireEvent.click(screen.getByTestId('studio-export-retry'))
    await waitFor(() => expect(screen.getByTestId('studio-capture')).toBeInTheDocument())
  })

  it('上游没给 export 能力时不渲染任何导出按钮（不造假按钮）', async () => {
    await openFilm(['hello', 'import'], ['import.files'])
    expect(screen.queryByTestId('studio-export-render')).toBeNull()
    expect(screen.queryByTestId('studio-export-latest')).toBeNull()
  })

  it('视频会话带 empty 跳过 demo，但不丢弃自动保存（不含 norecover/fresh）', async () => {
    const { container } = await openFilm(['hello'], [])
    const src = container.querySelector('iframe')!.getAttribute('src')!
    expect(src).toContain('filmcraft/studio.html')
    expect(src).toContain('empty')
    expect(src).not.toContain('norecover')
    expect(src).not.toContain('fresh')
  })

  it('手动菜单导出（桥接 emit export-captured）也会出现回存卡片', async () => {
    await openFilm(['hello', 'export'], ['export.capture'])
    lastRpc!.onEvent?.({
      name: 'export-captured',
      payload: { file: { blob: new Blob(['cut'], { type: 'video/mp4' }), name: 'user-cut.mp4', type: 'video/mp4' } },
    })
    await waitFor(() => expect(screen.getByTestId('studio-capture')).toBeInTheDocument())
    expect(screen.getByText(/user-cut\.mp4/)).toBeInTheDocument()
  })
})

describe('工作台壳的展示层（不扩功能）', () => {
  async function readyFilm() {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const utils = render(
      <StudioHost kind="film" onClose={() => {}} seeds={[]} autoImportSeeds={false} onExported={async () => ({ ok: true })} />,
    )
    await waitFor(() => expect(utils.container.querySelector('iframe')).not.toBeNull())
    utils.container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render', 'export.capture'],
      methods: ['hello', 'import', 'export'],
      limitations: ['单线程 wasm：导出较慢'],
    })
    await waitFor(() => expect(screen.getByText('FilmCraft 0.14.0')).toBeInTheDocument())
    return utils
  }

  it('页脚常驻只有一句提示 + 说明入口；不再铺实现细节', async () => {
    await readyFilm()
    const footer = screen.getByTestId('studio-footer')
    expect(footer.textContent).toContain('本地编辑，不扣模型积分；导出后回存到画布，关闭前保存')
    expect(footer.textContent).toContain('使用说明与许可')
    expect(footer.textContent).not.toMatch(/WebAssembly|虚拟文件表|单线程/)
  })

  it('说明面板可开可合，内容包含能力、许可与限制', async () => {
    await readyFilm()
    expect(screen.queryByTestId('studio-info')).toBeNull()
    fireEvent.click(screen.getByTestId('studio-info-toggle'))
    const panel = await screen.findByTestId('studio-info')
    expect(panel.textContent).toContain('素材注入')
    expect(panel.textContent).toContain('MIT OR Apache-2.0')
    expect(panel.textContent).toContain('storytold/filmcraft')
    expect(panel.textContent).toContain('单线程 wasm')
    fireEvent.click(screen.getByTestId('studio-info-close'))
    await waitFor(() => expect(screen.queryByTestId('studio-info')).toBeNull())
  })

  it('顶部动作入口齐全（导出/读取/导入/渲染后端/重新加载/关闭）', async () => {
    await readyFilm()
    for (const id of [
      'studio-export-render',
      'studio-export-latest',
      'studio-local-import',
      'studio-renderer',
      'studio-close',
    ]) {
      expect(screen.queryByTestId(id)).not.toBeNull()
    }
    expect(screen.getByText('重新加载')).toBeInTheDocument()
  })

  it('头部控件按「导出 / 导入 / 诊断与环境」分组，关闭按钮独立置右', async () => {
    await readyFilm()
    const exportGroup = screen.getByTestId('studio-header-group-export')
    const importGroup = screen.getByTestId('studio-header-group-import')
    const diagGroup = screen.getByTestId('studio-header-group-diagnostics')
    expect(exportGroup).toHaveAttribute('role', 'group')
    expect(exportGroup).toHaveAttribute('aria-label', '导出')
    expect(importGroup).toHaveAttribute('role', 'group')
    expect(importGroup).toHaveAttribute('aria-label', '导入')
    expect(diagGroup).toHaveAttribute('role', 'group')
    expect(diagGroup).toHaveAttribute('aria-label', '诊断与环境')

    expect(within(exportGroup).getByTestId('studio-export-render')).toBeInTheDocument()
    expect(within(exportGroup).getByTestId('studio-export-latest')).toBeInTheDocument()
    expect(within(importGroup).getByTestId('studio-local-import')).toBeInTheDocument()
    expect(within(importGroup).getByTestId('studio-library-import')).toBeInTheDocument()
    expect(within(diagGroup).getByTestId('studio-language')).toBeInTheDocument()
    expect(within(diagGroup).getByTestId('studio-renderer')).toBeInTheDocument()
    expect(within(diagGroup).getByText('重新加载')).toBeInTheDocument()

    const closeBtn = screen.getByTestId('studio-close')
    expect(exportGroup.contains(closeBtn)).toBe(false)
    expect(importGroup.contains(closeBtn)).toBe(false)
    expect(diagGroup.contains(closeBtn)).toBe(false)
  })

  it('关闭确认弹窗的「仍然关闭」使用危险样式而非品牌实心青', async () => {
    await readyFilm()
    act(() => {
      lastRpc!.onEvent?.({
        name: 'export-captured',
        payload: { file: { blob: new Blob(['v'], { type: 'video/mp4' }), name: 'cut.mp4', type: 'video/mp4' } },
      })
    })
    await waitFor(() => expect(screen.getByTestId('studio-capture')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-close'))
    const confirmBtn = await screen.findByTestId('studio-confirm-close')
    expect(confirmBtn.style.borderColor).toBe('var(--danger, #ef4444)')
    expect(confirmBtn.style.color).toBe('var(--danger, #ef4444)')
    expect(confirmBtn.style.background).toBe('transparent')
  })

  it('能力摘要不是按钮：页面上没有能力徽章按钮', async () => {
    await readyFilm()
    const buttons = [...document.querySelectorAll('button')].map((b) => (b.textContent || '').trim())
    expect(buttons).not.toContain('素材注入')
    expect(buttons).not.toContain('导出捕获')
  })
})

describe('视频台：导入后明确「编辑目标」是否就绪', () => {
  it('已用真实 item 建好序列时，提示直接开始剪', async () => {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const { container } = render(
      <StudioHost kind="film" onClose={() => {}} seeds={[{ file: { blob: new Blob(['v'], { type: 'video/mp4' }), name: 'testsrc-1s.mp4', type: 'video/mp4' }, sourceAssetId: 'asset-v' }]} />,
    )
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockResolvedValue({ accepted: 1, method: 'importFiles', warnings: [], sequenceCreated: true })
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render'],
      methods: ['hello', 'import', 'export'],
      limitations: [],
    })
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalledWith('import', expect.anything(), expect.anything()))
    await waitFor(() => expect(screen.getByText(/已用刚导入的素材新建序列/)).toBeInTheDocument())
  })

  it('没建成序列时，提示必须自己拖到时间线（不含糊）', async () => {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const { container } = render(
      <StudioHost kind="film" onClose={() => {}} seeds={[{ file: { blob: new Blob(['v'], { type: 'video/mp4' }), name: 'testsrc-1s.mp4', type: 'video/mp4' }, sourceAssetId: 'asset-v' }]} />,
    )
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockResolvedValue({
      accepted: 1,
      method: 'importFiles',
      warnings: [],
      sequenceCreated: false,
      nextStep: '把素材从素材库拖到时间线，或用 New Sequence 新建',
    })
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render'],
      methods: ['hello', 'import', 'export'],
      limitations: [],
    })
    await waitFor(() => expect(screen.getByText(/把素材从素材库拖到时间线/)).toBeInTheDocument())
  })
})

/**
 * 界面语言：默认简体中文、只有手动选择才英文、切换不重载编辑器、内核自己改了语言也会被记住。
 */
describe('StudioHost 界面语言', () => {
  const readyProbe = () => ({
    status: 'ready' as const,
    baseUrl: 'http://localhost:5173/studios/photocraft/',
    entryUrl: 'http://localhost:5173/studios/photocraft/studio.html',
  })

  async function boot(
    options: { methods?: string[]; kind?: 'photo' | 'film' } = {},
  ): Promise<{ container: HTMLElement }> {
    probeMock.mockResolvedValue(readyProbe())
    const { container } = render(<StudioHost kind={options.kind ?? 'photo'} onClose={() => {}} />)
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    await resolveHello({
      studio: options.kind ?? 'photo',
      version: '0.17.0',
      capabilities: ['import.files'],
      methods: options.methods ?? ['hello', 'import', 'language.get', 'language.set'],
      limitations: [],
    })
    await waitFor(() => expect(lastRpc?.call).toHaveBeenCalled())
    return { container }
  }

  beforeEach(() => {
    localStorage.clear()
  })

  it('首次启动（浏览器英文、无手动偏好）也把内核切成简体中文', async () => {
    await boot()
    expect(lastRpc?.call).toHaveBeenCalledWith('language.set', { language: 'zh-CN' })
    expect(screen.getByTestId('studio-language')).toHaveAttribute('data-value', 'zh-CN')
  })

  it('手动选择 English：写入手动键并立刻同步内核，且不重载 iframe', async () => {
    const { container } = await boot()
    const iframe = container.querySelector('iframe')
    const probeCalls = probeMock.mock.calls.length
    chooseOption('studio-language', 'English')
    await waitFor(() =>
      expect(lastRpc?.call).toHaveBeenCalledWith('language.set', { language: 'en' }),
    )
    expect(localStorage.getItem('huabu.studio.language.photo')).toBe('en')
    // 切换语言不重载页面：iframe 还是同一个元素，资源预检也没有再来一次
    expect(container.querySelector('iframe')).toBe(iframe)
    expect(probeMock.mock.calls.length).toBe(probeCalls)
  })

  it('已有手动英文偏好时，重开仍是英文', async () => {
    localStorage.setItem('huabu.studio.language.photo', 'en')
    await boot()
    await waitFor(() => expect(lastRpc?.call).toHaveBeenCalledWith('language.set', { language: 'en' }))
    expect(screen.getByTestId('studio-language')).toHaveAttribute('data-value', 'en')
  })

  it('存储不可用（异常）时仍按简体中文，且不抛异常', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    try {
      await boot()
      expect(lastRpc?.call).toHaveBeenCalledWith('language.set', { language: 'zh-CN' })
      chooseOption('studio-language', 'English')
      await waitFor(() =>
        expect(lastRpc?.call).toHaveBeenCalledWith('language.set', { language: 'en' }),
      )
    } finally {
      getItem.mockRestore()
      setItem.mockRestore()
    }
  })

  it('内核拒绝切换时恢复选择器，且不留下假的英文偏好', async () => {
    await boot()
    lastRpc!.call.mockImplementation(async (method: string) => {
      if (method === 'language.set') throw new Error('unknown method `prefs.set`')
      return undefined
    })
    chooseOption('studio-language', 'English')
    await waitFor(() =>
      expect(screen.getByTestId('studio-language')).toHaveAttribute('data-value', 'zh-CN'),
    )
    expect(localStorage.getItem('huabu.studio.language.photo')).toBeNull()
    expect(screen.getByTestId('studio-host').textContent).toContain('切换界面语言失败')
  })

  it('内核里自己改了语言也会被记住（下次启动不再被默认中文覆盖）', async () => {
    await boot()
    lastRpc!.call.mockImplementation(async (method: string) =>
      method === 'language.get' ? { language: 'en', kernel: 'en' } : undefined,
    )
    await waitFor(() => expect(localStorage.getItem('huabu.studio.language.photo')).toBe('en'), {
      timeout: 4000,
    })
  })
})

describe('视频台批量成片：导入反馈必须按真实段数说话', () => {
  function filmSeeds(count: number): StudioSeed[] {
    return Array.from({ length: count }, (_, index) => ({
      file: {
        name: `${String(index + 1).padStart(2, '0')}_shot.mp4`,
        type: 'video/mp4',
        blob: new Blob([`v${index}`], { type: 'video/mp4' }),
      },
      sourceAssetId: `asset-${index}`,
    }))
  }

  async function bootWithImport(seedCount: number, importResult: unknown) {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const { container } = render(
      <StudioHost kind="film" onClose={() => {}} seeds={filmSeeds(seedCount)} />,
    )
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockResolvedValue(importResult)
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render'],
      methods: ['hello', 'import', 'export'],
      limitations: [],
    })
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalledWith('import', expect.anything(), expect.anything()))
  }

  it('完整成功时明确说"已按顺序建立 N 段时间线"', async () => {
    await bootWithImport(3, {
      accepted: 3,
      method: 'importFiles',
      warnings: [],
      sequenceCreated: true,
    })
    expect(await screen.findByText(/已按顺序建立 3 段时间线/)).toBeInTheDocument()
    // 不能再用单素材那句"新建序列"盖住批量事实
    expect(screen.queryByText(/已用刚导入的素材新建序列/)).toBeNull()
  })

  it('部分成功时如实说 N/M 段并给出手动下一步，绝不宣称完整时间线', async () => {
    await bootWithImport(3, {
      accepted: 2,
      method: 'importFiles',
      warnings: ['03_shot.mp4: 解码失败'],
      sequenceCreated: false,
      nextStep: '共 3 段素材只成功导入 2 段：请先修好失败的 1 段再重试',
    })
    expect(await screen.findByText(/已导入 2\/3 段/)).toBeInTheDocument()
    expect(screen.queryByText(/已按顺序建立/)).toBeNull()
    expect(screen.getByText(/共 3 段素材只成功导入 2 段/)).toBeInTheDocument()
  })

  it('一段都没进编辑器时不说成功', async () => {
    await bootWithImport(2, {
      accepted: 0,
      method: 'importFiles',
      warnings: ['全部解码失败'],
      sequenceCreated: false,
    })
    expect(await screen.findByText(/素材没被编辑器接收/)).toBeInTheDocument()
    expect(screen.queryByText(/已按顺序建立/)).toBeNull()
  })
})

describe('视频台批量成片：accepted 必须严格等于请求段数才算完整', () => {
  function filmSeeds(count: number): StudioSeed[] {
    return Array.from({ length: count }, (_, index) => ({
      file: {
        name: `${String(index + 1).padStart(2, '0')}_shot.mp4`,
        type: 'video/mp4',
        blob: new Blob([`v${index}`], { type: 'video/mp4' }),
      },
      sourceAssetId: `asset-${index}`,
    }))
  }

  async function bootWithImport(seedCount: number, importResult: unknown) {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const { container } = render(
      <StudioHost kind="film" onClose={() => {}} seeds={filmSeeds(seedCount)} />,
    )
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockResolvedValue(importResult)
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render'],
      methods: ['hello', 'import', 'export'],
      limitations: [],
    })
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalledWith('import', expect.anything(), expect.anything()))
  }

  it('全部导入但没建好时间线时，如实说"未建立完整时间线"并给下一步', async () => {
    await bootWithImport(2, {
      accepted: 2,
      method: 'importFiles',
      warnings: [],
      sequenceCreated: false,
      nextStep: '请在编辑器里用 New Sequence 新建，再按顺序拖入',
    })
    expect(await screen.findByText(/未建立完整时间线/)).toBeInTheDocument()
    expect(screen.getByText(/请在编辑器里用 New Sequence 新建/)).toBeInTheDocument()
    expect(screen.queryByText(/已按顺序建立/)).toBeNull()
  })

  it('accepted 比请求多（异常返回）时也不宣称完整顺序时间线', async () => {
    await bootWithImport(2, {
      accepted: 3,
      method: 'importFiles',
      warnings: [],
      sequenceCreated: true,
    })
    expect(await screen.findByText(/数量异常|未建立完整时间线/)).toBeInTheDocument()
    expect(screen.queryByText(/已按顺序建立/)).toBeNull()
  })
})

/**
 * R11：分镜成片「同时带入配音」在宿主侧的协议。
 * 宿主只做两件事：把（已冻结的）计划原样交给桥接，并把桥接回报的**真实数量**
 * 如实说给用户；没有计划时一个字节都不改（旧 video-only 路径）。
 */
describe('视频剪辑台：带配音整批的宿主协议', () => {
  function dubbedSeeds() {
    return [
      { file: { name: '01_镜头.mp4', type: 'video/mp4', blob: new Blob(['v1'], { type: 'video/mp4' }) }, sourceAssetId: 'asset-v1' },
      { file: { name: '02_镜头.mp4', type: 'video/mp4', blob: new Blob(['v2'], { type: 'video/mp4' }) }, sourceAssetId: 'asset-v2' },
      { file: { name: '01_台词.wav', type: 'audio/wav', blob: new Blob(['a1'], { type: 'audio/wav' }) }, sourceAssetId: 'asset-a1' },
      { file: { name: '02_台词.wav', type: 'audio/wav', blob: new Blob(['a2'], { type: 'audio/wav' }) }, sourceAssetId: 'asset-a2' },
    ]
  }

  const plan = {
    clips: [
      { video: 0, audio: 2, label: '镜头1' },
      { video: 1, audio: 3, label: '镜头2' },
    ],
  }

  async function openDubbedHost(
    dubbed: typeof plan | undefined,
    importResult: unknown,
    capabilities: string[] = ['import.files', 'export.render', 'export.capture', 'dubbed.assembly'],
  ) {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const utils = render(
      <StudioHost
        kind="film"
        onClose={() => {}}
        seeds={dubbedSeeds()}
        dubbed={dubbed}
        onExported={async () => ({ ok: true, assetId: 'a-new' })}
      />,
    )
    await waitFor(() => expect(utils.container.querySelector('iframe')).not.toBeNull())
    utils.container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    // 必须在握手兑现**之前**配好 import 的返回值：兑现后宿主立刻发起注入
    lastRpc!.call.mockResolvedValue(importResult)
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities,
      methods: ['hello', 'import', 'export', 'files', 'readFile'],
      limitations: [],
    })
    return utils
  }

  it('有计划时把 plan 与 files 一起发给桥接，并按真实数量报「N 镜 + M 段配音」', async () => {
    const utils = await openDubbedHost(plan, {
      accepted: 4,
      method: 'importFiles',
      warnings: [],
      sequenceCreated: true,
      dubbed: { clips: 2, audio: 2, audioExpected: 2, failures: [] },
    })
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalled())
    const [method, params] = lastRpc!.call.mock.calls[0] as [string, { files: unknown[]; plan?: unknown }]
    expect(method).toBe('import')
    expect(params.plan).toEqual(plan)
    expect(params.files).toHaveLength(4)
    await waitFor(() =>
      expect(utils.container.textContent).toContain('已建立 2 镜时间线并对齐 2 段配音'),
    )
    expect(utils.container.textContent).toContain('原声保留')
  })

  it('没有计划时仍旧只发 files（旧 video-only 协议不变）', async () => {
    await openDubbedHost(undefined, {
      accepted: 4,
      method: 'importFiles',
      warnings: [],
      sequenceCreated: true,
    })
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalled())
    const [, params] = lastRpc!.call.mock.calls[0] as [string, Record<string, unknown>]
    expect(Object.keys(params).sort()).toEqual(['files'])
  })

  it('内嵌桥接太旧（没有 dubbed.assembly）时一个素材都不送进去，并说清原因', async () => {
    const utils = await openDubbedHost(plan, undefined, ['import.files', 'export.render', 'export.capture'])
    await waitFor(() =>
      expect(utils.container.textContent).toContain('不支持「同时带入分镜配音」'),
    )
    // 关键：旧桥接会把音频接在片尾，所以宁可什么都不发
    expect(lastRpc!.call.mock.calls.some(([method]) => method === 'import')).toBe(false)
  })

  it('自动组装期间盖住 iframe 并禁用导出/本地导入（避免并发写入另一条序列）', async () => {
    let release: ((value: unknown) => void) | null = null
    const pending = new Promise((resolve) => {
      release = resolve
    })
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const view = render(
      <StudioHost kind="film" onClose={() => {}} seeds={dubbedSeeds()} dubbed={plan} onExported={async () => ({ ok: true })} />,
    )
    await waitFor(() => expect(view.container.querySelector('iframe')).not.toBeNull())
    view.container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockImplementation(() => pending as Promise<undefined>)
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render', 'export.capture', 'dubbed.assembly'],
      methods: ['hello', 'import', 'export', 'files', 'readFile'],
      limitations: [],
    })
    await waitFor(() => expect(view.container.querySelector('[data-testid="studio-assembling"]')).not.toBeNull())
    expect(screen.getByTestId('studio-export-render')).toBeDisabled()
    expect(screen.getByTestId('studio-export-latest')).toBeDisabled()
    expect(screen.getByTestId('studio-local-import')).toBeDisabled()

    await act(async () => {
      release?.({ accepted: 2, method: 'importFiles', warnings: [], sequenceCreated: true, dubbed: { clips: 1, audio: 1, audioExpected: 1, failures: [] } })
    })
    await waitFor(() => expect(view.container.querySelector('[data-testid="studio-assembling"]')).toBeNull())
    expect(screen.getByTestId('studio-export-render')).not.toBeDisabled()
  })

  it('自动组装期间 iframe 真正 inert（键盘/焦点也挡），结束后解除并保留关闭', async () => {
    let release: ((value: unknown) => void) | null = null
    const pending = new Promise((resolve) => {
      release = resolve
    })
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const view = render(
      <StudioHost kind="film" onClose={() => {}} seeds={dubbedSeeds()} dubbed={plan} onExported={async () => ({ ok: true })} />,
    )
    await waitFor(() => expect(view.container.querySelector('iframe')).not.toBeNull())
    const frame = view.container.querySelector('iframe')!
    frame.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockImplementation(() => pending as Promise<undefined>)
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render', 'export.capture', 'dubbed.assembly'],
      methods: ['hello', 'import', 'export', 'files', 'readFile'],
      limitations: [],
    })
    await waitFor(() => expect(frame.hasAttribute('inert')).toBe(true))
    // inert 是原生能力：不是 pointer-events / tabIndex 的替代品
    expect(frame.getAttribute('tabindex')).toBeNull()
    expect(screen.getByTestId('studio-local-import')).toBeDisabled()
    expect(screen.getByTestId('studio-export-render')).toBeDisabled()
    // 关闭按钮始终可用：结果未知时用户唯一的出路就是关掉重开
    expect(screen.getByTestId('studio-close')).not.toBeDisabled()

    await act(async () => {
      release?.({ accepted: 2, method: 'importFiles', warnings: [], sequenceCreated: true, dubbed: { clips: 1, audio: 1, audioExpected: 1, failures: [] } })
    })
    await waitFor(() => expect(frame.hasAttribute('inert')).toBe(false))
    expect(screen.getByTestId('studio-export-render')).not.toBeDisabled()
  })

  it('宿主等待超时（结果未知）不会解锁：保持 inert/禁导入导出，并提示关闭重开', async () => {
    let rejectImport: ((error: unknown) => void) | null = null
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const view = render(
      <StudioHost kind="film" onClose={() => {}} seeds={dubbedSeeds()} dubbed={plan} onExported={async () => ({ ok: true })} />,
    )
    await waitFor(() => expect(view.container.querySelector('iframe')).not.toBeNull())
    const frame = view.container.querySelector('iframe')!
    frame.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockImplementation(
      (method: string) =>
        method === 'import'
          ? new Promise((_, reject) => {
              rejectImport = reject
            })
          : Promise.resolve(undefined),
    )
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render', 'export.capture', 'dubbed.assembly'],
      methods: ['hello', 'import', 'export', 'files', 'readFile'],
      limitations: [],
    })
    await waitFor(() => expect(frame.hasAttribute('inert')).toBe(true))
    // StudioRpc 在 120s 到期时抛的就是这个（只 reject 宿主这一侧，iframe 里的组装还在跑）
    await act(async () => {
      rejectImport?.(Object.assign(new Error('工作台在 120s 内没有响应（import）'), { code: 'timeout', name: 'StudioRpcError' }))
    })
    await waitFor(() => expect(screen.getByTestId('studio-assembling-unknown')).toBeInTheDocument())
    // 仍然锁着：不是"失败即释放"
    expect(frame.hasAttribute('inert')).toBe(true)
    expect(screen.getByTestId('studio-local-import')).toBeDisabled()
    expect(screen.getByTestId('studio-export-render')).toBeDisabled()
    expect(screen.getByTestId('studio-close')).not.toBeDisabled()
    expect(view.container.textContent).toContain('关闭这个工作台后重新打开')

    // 关闭（卸载）后不残留任何异常
    view.unmount()
  })

  it('桥接明确终态（非超时错误）则正常解锁', async () => {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const view = render(
      <StudioHost kind="film" onClose={() => {}} seeds={dubbedSeeds()} dubbed={plan} onExported={async () => ({ ok: true })} />,
    )
    await waitFor(() => expect(view.container.querySelector('iframe')).not.toBeNull())
    const frame = view.container.querySelector('iframe')!
    frame.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockImplementation((method: string) =>
      method === 'import'
        ? Promise.reject(Object.assign(new Error('配音计划不合法：x'), { code: 'bridge-error', name: 'StudioRpcError' }))
        : Promise.resolve(undefined),
    )
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities: ['import.files', 'export.render', 'export.capture', 'dubbed.assembly'],
      methods: ['hello', 'import', 'export', 'files', 'readFile'],
      limitations: [],
    })
    await waitFor(() => expect(screen.queryByTestId('studio-assembling')).toBeNull())
    expect(frame.hasAttribute('inert')).toBe(false)
    expect(screen.queryByTestId('studio-assembling-unknown')).toBeNull()
    expect(screen.getByTestId('studio-export-render')).not.toBeDisabled()
  })

  it('引擎启动停滞后给可操作下一步（重新加载 / 切 WebGL2），不冒称成片成功', async () => {
    const utils = await openDubbedHost(plan, {
      accepted: 0,
      method: 'importFiles',
      warnings: [],
      sequenceCreated: false,
      dubbed: {
        clips: 0,
        audio: 0,
        audioExpected: 2,
        stage: 'engine',
        failures: ['编辑器内核还没有启动完成（FilmCraft is not running yet，已等待 60s）'],
      },
    })
    await waitFor(() => expect(utils.container.textContent).toContain('内核还没有启动完成'))
    expect(utils.container.textContent).toContain('重新加载')
    expect(utils.container.textContent).toContain('WebGL2')
    expect(utils.container.textContent).toContain('配音 0/2 段')
  })

  it('部分失败时如实说阶段与真实数量，不冒称成片成功', async () => {
    const utils = await openDubbedHost(plan, {
      accepted: 4,
      method: 'importFiles',
      warnings: [],
      sequenceCreated: true,
      dubbed: {
        clips: 2,
        audio: 1,
        audioExpected: 2,
        stage: 'place',
        failures: ['「镜头2」无法放置配音：不足一帧'],
      },
    })
    await waitFor(() =>
      expect(utils.container.textContent).toContain('配音 1/2 段'),
    )
    expect(utils.container.textContent).toContain('阶段：place')
    expect(utils.container.textContent).toContain('不足一帧')
  })
})

/**
 * R15：分镜成片「同时带入字幕」在宿主侧的协议。
 * 宿主把冻结好的字幕计划原样交给桥接；烧录开关只按 `export.captions` 能力出现，
 * 并且只在本次字幕真的带进去后才默认打开。
 */
describe('视频剪辑台：带字幕整批与烧录开关', () => {
  function captionSeeds() {
    return [
      { file: { name: '01_镜头.mp4', type: 'video/mp4', blob: new Blob(['v1'], { type: 'video/mp4' }) }, sourceAssetId: 'asset-v1' },
      { file: { name: '02_镜头.mp4', type: 'video/mp4', blob: new Blob(['v2'], { type: 'video/mp4' }) }, sourceAssetId: 'asset-v2' },
    ]
  }
  const captions = {
    clips: [
      { video: 0, segments: ['第一句。'] },
      { video: 1, segments: [] },
    ],
  }

  async function openCaptionsHost(options: {
    captions?: typeof captions
    importResult: unknown
    capabilities?: string[]
  }) {
    probeMock.mockResolvedValue({
      status: 'ready',
      baseUrl: 'http://localhost:5173/studios/filmcraft/',
      entryUrl: 'http://localhost:5173/studios/filmcraft/studio.html',
    })
    const utils = render(
      <StudioHost
        kind="film"
        onClose={() => {}}
        seeds={captionSeeds()}
        captions={options.captions}
        onExported={async () => ({ ok: true, assetId: 'a-new' })}
      />,
    )
    await waitFor(() => expect(utils.container.querySelector('iframe')).not.toBeNull())
    utils.container.querySelector('iframe')!.dispatchEvent(new Event('load'))
    await waitFor(() => expect(lastRpc).not.toBeNull())
    lastRpc!.call.mockResolvedValue(options.importResult)
    await resolveHello({
      studio: 'film',
      version: '0.14.0',
      capabilities:
        options.capabilities ?? [
          'import.files',
          'export.render',
          'export.capture',
          'captions.assembly',
          'export.captions',
        ],
      methods: ['hello', 'import', 'export', 'files', 'readFile'],
      limitations: [],
    })
    return utils
  }

  it('有字幕计划时把 captions 与 files 一起发出（不带 plan），并报真实段数', async () => {
    const utils = await openCaptionsHost({
      captions,
      importResult: {
        accepted: 2,
        method: 'importFiles',
        warnings: [],
        sequenceCreated: true,
        captions: { segments: 1, segmentsExpected: 1, trackId: 77, failures: [] },
      },
    })
    await waitFor(() => expect(lastRpc!.call).toHaveBeenCalled())
    const [method, params] = lastRpc!.call.mock.calls[0] as [string, { files: unknown[]; plan?: unknown; captions?: unknown }]
    expect(method).toBe('import')
    expect(params.captions).toEqual(captions)
    expect(params.plan).toBeUndefined()
    await waitFor(() => expect(utils.container.textContent).toContain('已带入 1 段字幕'))
  })

  it('旧桥接没有 captions.assembly：一个素材都不送，并明确说不支持', async () => {
    const utils = await openCaptionsHost({
      captions,
      capabilities: ['import.files', 'export.render', 'export.capture'],
      importResult: { accepted: 0, method: 'importFiles', warnings: [], sequenceCreated: false },
    })
    await waitFor(() => expect(utils.container.textContent).toContain('不支持「同时带入分镜字幕」'))
    expect(lastRpc!.call).not.toHaveBeenCalledWith('import', expect.anything(), expect.anything())
  })

  it('字幕成功后烧录开关默认打开；没有 export.captions 时不打开并给出警告', async () => {
    const withBurn = await openCaptionsHost({
      captions,
      importResult: {
        accepted: 2,
        method: 'importFiles',
        warnings: [],
        sequenceCreated: true,
        captions: { segments: 1, segmentsExpected: 1, trackId: 77, failures: [] },
      },
    })
    const checkbox = await screen.findByTestId('studio-burn-captions')
    expect((checkbox as HTMLInputElement).checked).toBe(true)
    withBurn.unmount()
    lastRpc = null
    pendingHellos.length = 0

    const withoutBurn = await openCaptionsHost({
      captions,
      capabilities: ['import.files', 'export.render', 'export.capture', 'captions.assembly'],
      importResult: {
        accepted: 2,
        method: 'importFiles',
        warnings: [],
        sequenceCreated: true,
        captions: { segments: 1, segmentsExpected: 1, trackId: 77, failures: [] },
      },
    })
    await waitFor(() =>
      expect(withoutBurn.container.textContent).toContain('不支持把字幕烧进导出'),
    )
    expect(screen.queryByTestId('studio-burn-captions')).toBeNull()
  })

  it('导出时把 burnCaptions 作为布尔传给桥接；读取已有文件不会假装重新烧录', async () => {
    await openCaptionsHost({
      captions,
      importResult: {
        accepted: 2,
        method: 'importFiles',
        warnings: [],
        sequenceCreated: true,
        captions: { segments: 1, segmentsExpected: 1, trackId: 77, failures: [] },
      },
    })
    const render = await screen.findByTestId('studio-export-render')
    fireEvent.click(render)
    await waitFor(() => {
      const call = lastRpc!.call.mock.calls.find(([method]) => method === 'export')
      expect(call).toBeTruthy()
      expect(call![1]).toMatchObject({ format: 'h264', burnCaptions: true })
    })

    fireEvent.click(screen.getByTestId('studio-export-latest'))
    await waitFor(() =>
      expect(lastRpc!.call.mock.calls.some(([method]) => method === 'export')).toBe(true),
    )
    // 读取已有文件：不承诺重新烧录
    expect(screen.getByText(/不会重新烧录字幕/)).toBeInTheDocument()
  })
})
