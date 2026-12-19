import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { StudioExportArtifact, StudioKind } from '@/studios/types'

/**
 * 「一次导出 N 张」的宿主侧回归。
 *
 * 原来的缺陷（UX 走查 §1.10）：`export-captured` 一到就 `setCaptured(...)` 整体覆盖单值 state，
 * 导演台「全部回传 4 张」时只有最后一张活下来，前 3 张既不落库也没有任何提示。
 *
 * 现在钉住的四件事：
 * 1. N 张都在（列表里一行一张，谁也没被覆盖）；
 * 2. 顺序与命名按到达顺序原样保留；
 * 3. 单张的老路径逐字不变（标题、按钮文案、一次点击一次回存）；
 * 4. 中途失败的那张单独标出来，重试只重试它，已建成的节点不回收。
 */

const probeMock = vi.fn()
vi.mock('@/studios/resources/availability', () => ({
  probeStudioResource: (...args: unknown[]) => probeMock(...args),
  studioEntryUrl: () => 'http://localhost:5173/studios/director3d/studio.html',
  studioBaseUrl: () => 'http://localhost:5173/studios/director3d/',
  missingResourceMessage: () => '缺少 studios/director3d/studio.html',
}))

interface RpcStub {
  hello: ReturnType<typeof vi.fn>
  call: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  protocolVersion: number
  onEvent?: (event: { name: string; payload?: unknown }) => void
}

const pendingHellos: { resolve: (value: unknown) => void }[] = []
let lastRpc: RpcStub | null = null

vi.mock('@/studios/bridge/rpc', () => {
  class StudioRpc {
    hello = vi.fn(() => new Promise((resolve) => pendingHellos.push({ resolve })))
    call = vi.fn(async () => undefined)
    dispose = vi.fn()
    protocolVersion = 1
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

const { StudioHost } = await import('@/studios/host/StudioHost')

/** 模拟导演台一次「全部回传」：四个机位、四个文件名，逐个送到宿主。 */
const SHOT_NAMES = [
  '机位-S01-01-16x9-960x540.png',
  '机位-S01-02-16x9-960x540.png',
  '机位-S01-03-16x9-960x540.png',
  '机位-S01-04-16x9-960x540.png',
]

function deliverCapture(name: string) {
  lastRpc!.onEvent?.({
    name: 'export-captured',
    payload: { file: { blob: new Blob(['png'], { type: 'image/png' }), name, type: 'image/png' } },
  })
}

interface ExtraProps {
  onSendToStudio?: (
    artifact: StudioExportArtifact,
    target: StudioKind,
  ) => Promise<{ ok: boolean; message?: string }>
  onClose?: () => void
}

async function readyHost(
  onExported?: (artifact: StudioExportArtifact) => Promise<{ ok: boolean; assetId?: string; message?: string }>,
  extra: ExtraProps = {},
) {
  probeMock.mockResolvedValue({
    status: 'ready',
    baseUrl: 'http://localhost:5173/studios/director3d/',
    entryUrl: 'http://localhost:5173/studios/director3d/studio.html',
  })
  const utils = render(
    <StudioHost
      kind="director3d"
      title="3D 导演台"
      onClose={extra.onClose ?? (() => {})}
      {...(onExported ? { onExported } : {})}
      {...(extra.onSendToStudio ? { onSendToStudio: extra.onSendToStudio } : {})}
    />,
  )
  await waitFor(() => expect(utils.container.querySelector('iframe')).not.toBeNull())
  utils.container.querySelector('iframe')!.dispatchEvent(new Event('load'))
  await waitFor(() => expect(pendingHellos.length).toBeGreaterThan(0))
  for (const pending of pendingHellos.splice(0)) {
    pending.resolve({
      studio: 'director3d',
      version: '0.1.0',
      protocolVersion: 2,
      capabilities: ['import.files', 'export.capture'],
      methods: ['hello', 'import', 'language.get', 'language.set', 'scene.get', 'scene.apply'],
      limitations: [],
    })
  }
  // 握手完成后再往宿主里送导出，否则事件会打在还没挂上的桥接上
  await waitFor(() => expect(screen.getByTestId('studio-local-import')).toBeInTheDocument())
  return utils
}

beforeEach(() => {
  lastRpc = null
  pendingHellos.length = 0
  probeMock.mockReset()
})

describe('一次导出 N 张：一张都不许消失', () => {
  it('四张全在列表里，顺序与命名按到达顺序保留', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true, assetId: 'asset-x' }))
    await readyHost(onExported)
    for (const name of SHOT_NAMES) deliverCapture(name)

    await waitFor(() => expect(screen.getByTestId('studio-capture-list')).toBeInTheDocument())
    const list = screen.getByTestId('studio-capture-list')
    expect(list.textContent).toContain(SHOT_NAMES[0]!)
    expect(list.textContent).toContain(SHOT_NAMES[3]!)
    // 顺序就是到达顺序（S01-01 → S01-04），不是"只剩最后一张"
    const rows = Array.from(list.children).map((row) => row.textContent ?? '')
    expect(rows).toHaveLength(4)
    expect(rows.map((text) => SHOT_NAMES.findIndex((name) => text.includes(name)))).toEqual([0, 1, 2, 3])
    expect(screen.getByText(/编辑器导出了 4 个文件/)).toBeInTheDocument()
    expect(screen.getByText(/回存 4 张/)).toBeInTheDocument()
  })

  it('点一次回存，四张按顺序逐张回存（N 张 = N 次落库，不是覆盖）', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true, assetId: 'asset-x' }))
    await readyHost(onExported)
    for (const name of SHOT_NAMES) deliverCapture(name)
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(4))
    expect(onExported.mock.calls.map((call) => call[0].file.name)).toEqual(SHOT_NAMES)
    await waitFor(() => expect(screen.getByText(/已回存 4 \/ 4 张/)).toBeInTheDocument())
    expect(document.body.textContent).not.toContain('asset-x')
  })

  it('单张的老路径逐字不变：标题、按钮文案、一次点击只回存一次', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true, assetId: 'asset-1' }))
    await readyHost(onExported)
    deliverCapture(SHOT_NAMES[0]!)

    await waitFor(() => expect(screen.getByTestId('studio-capture')).toBeInTheDocument())
    expect(screen.getByText('编辑器导出了一个文件')).toBeInTheDocument()
    expect(screen.queryByTestId('studio-capture-list')).toBeNull()
    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText(/已回存为新素材/)).toBeInTheDocument())
    expect(screen.getByText('已回存')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('asset-1')
  })

  it('同一张重复导出会产生两次回存（画布上多一个节点，不覆盖前一个）', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true, assetId: 'asset-dup' }))
    await readyHost(onExported)
    deliverCapture(SHOT_NAMES[0]!)
    deliverCapture(SHOT_NAMES[0]!)

    await waitFor(() => expect(screen.getByTestId('studio-capture-list')).toBeInTheDocument())
    const rows = Array.from(screen.getByTestId('studio-capture-list').children)
    expect(rows).toHaveLength(2)
    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(2))
  })
})

describe('一次导出 N 张：中途失败的落点', () => {
  it('失败的那张单独标出，其余照常落库；重试只重试失败那张', async () => {
    let round = 0
    const onExported = vi.fn(async (artifact: StudioExportArtifact) => {
      round += 1
      if (artifact.file.name === SHOT_NAMES[2]! && round <= 4) {
        return { ok: false, message: '素材库写入失败' }
      }
      return { ok: true, assetId: 'asset-ok' }
    })
    await readyHost(onExported)
    for (const name of SHOT_NAMES) deliverCapture(name)
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('studio-save-export'))
    // 四张都要试过：失败一张不许连累后面的
    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(screen.getByText(/已回存 3 \/ 4 张/)).toBeInTheDocument())
    expect(screen.getByText(/失败 1 张/)).toBeInTheDocument()
    expect(screen.getByText(/回存失败：素材库写入失败/)).toBeInTheDocument()

    // 再点一次：只重试那张失败的
    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(5))
    expect(onExported.mock.calls[4]![0].file.name).toBe(SHOT_NAMES[2]!)
    await waitFor(() => expect(screen.getByText(/已回存 4 \/ 4 张/)).toBeInTheDocument())
  })

  it('点「忽略」只是收起卡片：已回存的不回收，未回存的张数要说清楚', async () => {
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true, assetId: 'asset-dup' }))
    await readyHost(onExported)
    deliverCapture(SHOT_NAMES[0]!)
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(1))

    deliverCapture(SHOT_NAMES[1]!)
    await waitFor(() => expect(screen.getByTestId('studio-capture-list')).toBeInTheDocument())
    fireEvent.click(screen.getByText('忽略'))

    await waitFor(() => expect(screen.queryByTestId('studio-capture')).toBeNull())
    expect(screen.getByText(/已保留回存完成的 1 张，另外 1 张没有保存/)).toBeInTheDocument()
  })
})

describe('一次导出 N 张：转送也不许只剩一张', () => {
  it('「全部送进」把四张各送一次（= 另一台里四个节点，顺序同到达顺序）', async () => {
    const onSendToStudio = vi.fn(async (_artifact: StudioExportArtifact, _target: StudioKind) => ({ ok: true }))
    await readyHost(undefined, { onSendToStudio })
    for (const name of SHOT_NAMES) deliverCapture(name)

    await waitFor(() => expect(screen.getByTestId('studio-send-to-other')).toBeInTheDocument())
    expect(screen.getByTestId('studio-send-to-other').textContent).toContain('全部送进图片台（4 张）')
    fireEvent.click(screen.getByTestId('studio-send-to-other'))

    await waitFor(() => expect(onSendToStudio).toHaveBeenCalledTimes(4))
    expect(onSendToStudio.mock.calls.map((call) => call[0].file.name)).toEqual(SHOT_NAMES)
    expect(onSendToStudio.mock.calls.every((call) => call[1] === 'photo')).toBe(true)
    expect(screen.getByText(/已把 4 张送进图片台/)).toBeInTheDocument()
    expect(screen.getAllByText(/已送进图片台/)).toHaveLength(4)
  })

  it('行上的「单独送」只送那一张', async () => {
    const onSendToStudio = vi.fn(async (_artifact: StudioExportArtifact, _target: StudioKind) => ({ ok: true }))
    await readyHost(undefined, { onSendToStudio })
    for (const name of SHOT_NAMES) deliverCapture(name)

    await waitFor(() => expect(screen.getAllByTestId('studio-send-one')).toHaveLength(4))
    // 第三张（S01-03）
    fireEvent.click(screen.getAllByTestId('studio-send-one')[2]!)
    await waitFor(() => expect(onSendToStudio).toHaveBeenCalledTimes(1))
    expect(onSendToStudio.mock.calls[0]![0].file.name).toBe(SHOT_NAMES[2]!)
    expect(screen.getAllByText(/已送进图片台/)).toHaveLength(1)
  })
})

describe('关窗确认问的是这一批，不是最后一张', () => {
  async function closeWith(expected: string | null) {
    await waitFor(() => expect(screen.getByTestId('studio-close')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-close'))
    if (expected === null) return
    await waitFor(() => expect(screen.getByTestId('studio-close-warning')).toBeInTheDocument())
    expect(screen.getByTestId('studio-close-warning').textContent).toContain(expected)
  }

  it('四张全存完：不弹通用提醒，直接关', async () => {
    const onClose = vi.fn()
    const onExported = vi.fn(async (_artifact: StudioExportArtifact) => ({ ok: true, assetId: 'asset-ok' }))
    await readyHost(onExported, { onClose })
    for (const name of SHOT_NAMES) deliverCapture(name)
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(onExported).toHaveBeenCalledTimes(4))

    fireEvent.click(screen.getByTestId('studio-close'))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('studio-confirm-close')).toBeNull()
  })

  it('一张没存：明确说这批 4 张都不会保存', async () => {
    const onClose = vi.fn()
    await readyHost(undefined, { onClose })
    for (const name of SHOT_NAMES) deliverCapture(name)
    await closeWith('这批 4 张导出还一张都没回存')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('只有最后一张存成功、前面三张没存：一样要拦（这条专钉"只看最后一张"的病根）', async () => {
    const onClose = vi.fn()
    const onExported = vi.fn(async (artifact: StudioExportArtifact) =>
      artifact.file.name === SHOT_NAMES[3]!
        ? { ok: true, assetId: 'asset-last' }
        : { ok: false, message: '素材库写入失败' },
    )
    await readyHost(onExported, { onClose })
    for (const name of SHOT_NAMES) deliverCapture(name)
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(screen.getByText(/已回存 1 \/ 4 张/)).toBeInTheDocument())

    // 最后一张是存好的 —— 只看最后一张的实现会在这里直接关窗，把前 3 张丢掉
    await closeWith('已回存 1 张，还有 3 张没回存')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('studio-close-warning').textContent).toContain('其中 3 张回存失败')
  })

  it('存了一半：说清已存几张、还有几张没存', async () => {
    const onExported = vi.fn(async (artifact: StudioExportArtifact) =>
      artifact.file.name === SHOT_NAMES[3]!
        ? { ok: false, message: '素材库写入失败' }
        : { ok: true, assetId: 'asset-ok' },
    )
    await readyHost(onExported)
    for (const name of SHOT_NAMES) deliverCapture(name)
    await waitFor(() => expect(screen.getByTestId('studio-save-export')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('studio-save-export'))
    await waitFor(() => expect(screen.getByText(/已回存 3 \/ 4 张/)).toBeInTheDocument())

    await closeWith('已回存 3 张，还有 1 张没回存')
    expect(screen.getByTestId('studio-close-warning').textContent).toContain('其中 1 张回存失败')
  })
})
