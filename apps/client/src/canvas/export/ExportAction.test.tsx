import type { CanvasNodeData } from '@huabu/shared'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ExportAction } from './ExportAction'
import { downloadBlob, requestExport, type ExportOutcome } from './exportZip'

/**
 * R22 顶栏导出入口：真实组件 + 真实的"哪些节点能导出"判断，只换掉网络与落盘
 * （`requestExport` / `downloadBlob` 各自在自己那份测试里逐条钉过）。
 */
vi.mock('./exportZip', async (original) => ({
  ...await original<typeof import('./exportZip')>(),
  requestExport: vi.fn(),
  downloadBlob: vi.fn(),
}))

function node(
  id: string,
  kind: CanvasNodeData['kind'],
  title: string,
  extra: Partial<CanvasNodeData> = {},
): { id: string; data: CanvasNodeData } {
  return { id, data: { kind, title, status: 'succeeded', ...extra } }
}

const IMAGE = node('n-img', 'image', '镜头 01', { assetId: 'asset-1' })
const VIDEO = node('n-vid', 'video', '镜头 02', { assetId: 'asset-2' })
const TEXT = node('n-txt', 'text', '旁白')

const requestExportMock = vi.mocked(requestExport)
const downloadBlobMock = vi.mocked(downloadBlob)

/** 挂起中的请求：用来观察"导出中…"与卸载后行为 */
function deferExport(): (outcome: ExportOutcome) => void {
  let release!: (outcome: ExportOutcome) => void
  requestExportMock.mockImplementation(
    () => new Promise<ExportOutcome>((resolve) => {
      release = resolve
    }),
  )
  return (outcome) => release(outcome)
}

function actionButton(): HTMLElement {
  return screen.getByTestId('export-zip-action')
}

describe('ExportAction', () => {
  beforeEach(() => {
    requestExportMock.mockReset()
    downloadBlobMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('一个可导出节点都没有时不渲染（不摆禁用按钮）', () => {
    const { container } = render(<ExportAction selected={[]} />)

    expect(container).toBeEmptyDOMElement()
  })

  it('只选了文本/角色卡这类没有文件的节点，同样不渲染', () => {
    const { container } = render(
      <ExportAction
        selected={[TEXT, node('n-char', 'character', '角色卡', { assetId: 'asset-c' })]}
      />,
    )

    expect(container).toBeEmptyDOMElement()
  })

  it('按可导出条数写按钮，点击后禁用并显示「导出中…」', async () => {
    const release = deferExport()
    render(<ExportAction selected={[IMAGE, TEXT, VIDEO]} />)

    expect(actionButton()).toHaveTextContent('导出 2 项')
    fireEvent.click(actionButton())

    await waitFor(() => expect(actionButton()).toBeDisabled())
    expect(actionButton()).toHaveTextContent('导出中…')
    // 送出去的是 snake_case 且已滤掉文本节点
    expect(requestExportMock).toHaveBeenCalledWith([
      { asset_id: 'asset-1', name: '镜头 01' },
      { asset_id: 'asset-2', name: '镜头 02' },
    ])

    await act(async () => {
      release({ ok: true, blob: new Blob(['zip']), exported: 2, skipped: 0 })
    })
  })

  it('成功：落盘文件名带头像化的时间戳，并提示已导出条数', async () => {
    const blob = new Blob(['zip'], { type: 'application/zip' })
    requestExportMock.mockResolvedValue({ ok: true, blob, exported: 2, skipped: 0 })
    render(<ExportAction selected={[IMAGE, VIDEO]} />)

    fireEvent.click(actionButton())

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('已导出 2 项'))
    expect(downloadBlobMock).toHaveBeenCalledWith(
      blob,
      expect.stringMatching(/^华埠导出-\d{8}-\d{4}\.zip$/),
    )
    expect(actionButton()).not.toBeDisabled()
  })

  it('有跳过时追加条数与「_导出说明.txt」的指引', async () => {
    requestExportMock.mockResolvedValue({
      ok: true,
      blob: new Blob(['zip']),
      exported: 2,
      skipped: 1,
    })
    render(<ExportAction selected={[IMAGE, VIDEO]} />)

    fireEvent.click(actionButton())

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        '已导出 2 项，跳过 1 项（详见压缩包里的「_导出说明.txt」）',
      ),
    )
  })

  it('失败：显示服务端 message，且不下载任何东西', async () => {
    requestExportMock.mockResolvedValue({
      ok: false,
      message: '这些素材合计 600MB，超过 512MB 上限，请分批导出',
    })
    render(<ExportAction selected={[IMAGE]} />)

    fireEvent.click(actionButton())

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('超过 512MB 上限'),
    )
    expect(downloadBlobMock).not.toHaveBeenCalled()
    expect(actionButton()).not.toBeDisabled()
  })

  it('连点只发一次请求（防重复打包）', async () => {
    let release!: (outcome: ExportOutcome) => void
    requestExportMock.mockImplementation(
      () => new Promise<ExportOutcome>((resolve) => {
        release = resolve
      }),
    )
    render(<ExportAction selected={[IMAGE]} />)

    fireEvent.click(actionButton())
    fireEvent.click(actionButton())
    fireEvent.click(actionButton())

    expect(requestExportMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      release({ ok: true, blob: new Blob(['zip']), exported: 1, skipped: 0 })
    })
  })

  it('请求还没回来就被卸载：不写状态、不触发下载、不报错', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const release = deferExport()
    const view = render(<ExportAction selected={[IMAGE]} />)

    fireEvent.click(actionButton())
    await waitFor(() => expect(actionButton()).toBeDisabled())

    view.unmount()
    // 卸载后结果才到：静默丢弃，别往已卸载的组件里 setState，也别偷偷下载
    await act(async () => {
      release({ ok: true, blob: new Blob(['zip']), exported: 1, skipped: 0 })
    })

    expect(downloadBlobMock).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
    expect(screen.queryByTestId('export-zip-action')).toBeNull()
  })
})
