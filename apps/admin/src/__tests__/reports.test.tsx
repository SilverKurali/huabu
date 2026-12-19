import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Reports from '../pages/Reports'
import type { ReportContent, ReportRow } from '../api'

const api = vi.hoisted(() => ({
  listReports: vi.fn(),
  resolveReport: vi.fn(),
  getReportContent: vi.fn(),
}))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

function report(patch: Partial<ReportRow> = {}): ReportRow {
  return {
    id: 'report-1',
    target_type: 'project',
    target_id: 'project-1',
    project_name: '待审核作品',
    reporter: 'reporter-1',
    reason: '内容不当',
    status: 'pending',
    created_at: '2026-11-01T09:00:00+08:00',
    share_token: 'public-token-1',
    ...patch,
  }
}

function content(canvasName = '第 1 集'): ReportContent {
  return {
    project_id: 'project-1',
    project_name: '待审核作品',
    canvases: [
      {
        canvas_id: 'canvas-1',
        name: canvasName,
        items: [
          { node_id: 'image-node', kind: 'image', title: '违规封面', asset_id: 'image-1' },
          { node_id: 'video-node', kind: 'video', title: '违规片段', asset_id: 'video-1' },
          { node_id: 'audio-node', kind: 'audio', title: '违规音频', asset_id: 'audio-1' },
        ],
      },
    ],
  }
}

function contentWithItems(items: ReportContent['canvases'][number]['items']): ReportContent {
  const value = content()
  return { ...value, canvases: [{ ...value.canvases[0], items }] }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function renderLoadedPreview() {
  render(<Reports />)
  const trigger = await screen.findByRole('button', { name: '查看被举报作品' })
  trigger.focus()
  fireEvent.click(trigger)
  await screen.findByText('第 1 集')
  return trigger
}

beforeEach(() => {
  vi.clearAllMocks()
  api.listReports.mockResolvedValue({ items: [report()], total: 1 })
  api.resolveReport.mockResolvedValue({ id: 'report-1', status: 'resolved' })
  api.getReportContent.mockResolvedValue(content())
})

describe('举报内容审核', () => {
  it('在后台直接预览真实图片、视频和音频，不依赖客户端页面地址', async () => {
    render(<Reports />)
    await screen.findByText('待审核作品')
    fireEvent.click(screen.getByRole('button', { name: '查看被举报作品' }))

    expect(await screen.findByText('第 1 集')).toBeInTheDocument()
    expect(api.getReportContent).toHaveBeenCalledWith('public-token-1')
    expect(screen.getByRole('img', { name: '违规封面' }).getAttribute('src')).toContain(
      '/api/share/public-token-1/assets/image-1',
    )
    const video = document.querySelector('video')
    expect(video).not.toBeNull()
    expect(video).toHaveAttribute('controls')
    expect(video?.getAttribute('src')).toContain('/api/share/public-token-1/assets/video-1')
    const audio = document.querySelector('audio')
    expect(audio).not.toBeNull()
    expect(audio).toHaveAttribute('controls')
    expect(audio?.getAttribute('src')).toContain('/api/share/public-token-1/assets/audio-1')
    expect(screen.queryByRole('link', { name: '查看被举报作品' })).toBeNull()
    expect(document.querySelector('a[href*="#/share/"]')).toBeNull()
  })

  it('分享在列表加载后失效时展示真实错误而不是空白预览', async () => {
    api.getReportContent.mockRejectedValueOnce(new Error('分享不存在或已失效'))
    render(<Reports />)
    await screen.findByText('待审核作品')
    fireEvent.click(screen.getByRole('button', { name: '查看被举报作品' }))

    expect(await screen.findByText('分享不存在或已失效')).toBeInTheDocument()
  })

  it('分享失效时不提供假入口，也不指引去不存在的项目页', async () => {
    api.listReports.mockResolvedValue({ items: [report({ share_token: null })], total: 1 })
    render(<Reports />)
    await screen.findByText('待审核作品')

    expect(screen.getByText('公开分享不可用')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看被举报作品' })).toBeNull()
    expect(screen.queryByText(/项目页/)).toBeNull()
  })

  it('保留待处理举报的标记处理动作', async () => {
    render(<Reports />)
    fireEvent.click(await screen.findByRole('button', { name: '标记已处理' }))

    await waitFor(() => expect(api.resolveReport).toHaveBeenCalledWith('report-1'))
    await waitFor(() => expect(api.listReports).toHaveBeenCalledTimes(2))
  })
})

describe('媒体加载失败后的分享复核', () => {
  it.each([
    ['图片', 'img'],
    ['视频', 'video'],
    ['音频', 'audio'],
  ])('详情成功后%s加载失败会复核分享，失效时清空并说明原因', async (_kind, selector) => {
    await renderLoadedPreview()
    api.getReportContent.mockRejectedValueOnce(new Error('分享不存在或已失效'))
    const media = document.querySelector(selector)
    expect(media).not.toBeNull()

    fireEvent.error(media!)

    expect(
      await screen.findByText('媒体加载失败；分享复核失败：分享不存在或已失效'),
    ).toBeInTheDocument()
    expect(api.getReportContent).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('第 1 集')).toBeNull()
  })

  it('媒体失败但分享仍有效时标记失败媒体，不清空详情或循环复核', async () => {
    await renderLoadedPreview()
    const image = screen.getByRole('img', { name: '违规封面' })

    fireEvent.error(image)

    expect(await screen.findByText('媒体无法加载，分享仍有效')).toBeInTheDocument()
    expect(api.getReportContent).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('img', { name: '违规封面' })).toBeNull()
    expect(document.querySelector('video')).not.toBeNull()
    expect(screen.getByText('第 1 集')).toBeInTheDocument()
  })

  it('deferred A 的迟到复核失败不会清空或覆盖 B 的预览', async () => {
    const revalidateA = deferred<ReportContent>()
    api.listReports.mockResolvedValue({
      items: [
        report({ id: 'report-a', project_name: 'A 作品', share_token: 'token-a' }),
        report({ id: 'report-b', project_name: 'B 作品', share_token: 'token-b' }),
      ],
      total: 2,
    })
    api.getReportContent
      .mockResolvedValueOnce(content('A 集'))
      .mockReturnValueOnce(revalidateA.promise)
      .mockResolvedValue(content('B 集'))
    render(<Reports />)
    await screen.findByText('A 作品')
    const triggers = screen.getAllByRole('button', { name: '查看被举报作品' })
    fireEvent.click(triggers[0])
    await screen.findByText('A 集')
    fireEvent.error(document.querySelector('img')!)
    await waitFor(() => expect(api.getReportContent).toHaveBeenCalledTimes(2))

    fireEvent.click(document.querySelector('.ant-modal-close') as HTMLElement)
    fireEvent.click(triggers[1])
    expect(await screen.findByText('B 集')).toBeInTheDocument()

    await act(async () => {
      revalidateA.reject(new Error('A 的分享已失效'))
    })
    expect(screen.getByText('B 集')).toBeInTheDocument()
    expect(screen.queryByText('A 集')).toBeNull()
    expect(screen.queryByText(/A 的分享已失效/)).toBeNull()
    expect(api.getReportContent).toHaveBeenCalledTimes(3)
  })
})

describe('预览关闭生命周期', () => {
  it('Esc 关闭会卸载媒体、清理预览并把焦点还给触发按钮', async () => {
    const trigger = await renderLoadedPreview()
    const video = document.querySelector('video')
    const audio = document.querySelector('audio')
    expect(video).not.toHaveAttribute('autoplay')
    expect(audio).not.toHaveAttribute('autoplay')
    expect(video).toHaveAttribute('preload', 'metadata')
    expect(audio).toHaveAttribute('preload', 'metadata')

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape', code: 'Escape', keyCode: 27 })

    await waitFor(() => {
      expect(document.querySelector('img')).toBeNull()
      expect(document.querySelector('video')).toBeNull()
      expect(document.querySelector('audio')).toBeNull()
    })
    await waitFor(() => expect(trigger).toHaveFocus())

    fireEvent.click(trigger)
    expect(await screen.findByText('第 1 集')).toBeInTheDocument()
    expect(api.getReportContent).toHaveBeenCalledTimes(2)
  })
})


describe('非标准媒体类型的预览归一化', () => {
  it('character 产物按图片显示并复用公开素材地址', async () => {
    api.getReportContent.mockResolvedValue(
      contentWithItems([
        { node_id: 'character-1', kind: 'character', title: '角色定妆照', asset_id: 'character-asset-1' },
      ]),
    )
    await renderLoadedPreview()

    const image = await screen.findByRole('img', { name: '角色定妆照' })
    expect(image.getAttribute('src')).toContain(
      '/api/share/public-token-1/assets/character-asset-1',
    )
  })

  it('混合类型分别显示图片、文本下载和无地址说明，不误报全部不可预览', async () => {
    api.getReportContent.mockResolvedValue(
      contentWithItems([
        { node_id: 'image-1', kind: 'image', title: '正常封面', asset_id: 'image-asset-1' },
        { node_id: 'text-1', kind: 'text', title: '剧本正文', asset_id: 'text-asset-1' },
        { node_id: 'data-1', kind: 'data', title: '结构数据', asset_id: '' },
      ]),
    )
    await renderLoadedPreview()

    expect(screen.getByRole('img', { name: '正常封面' })).toBeInTheDocument()
    expect(screen.getByText('文本素材不支持内嵌预览')).toBeInTheDocument()
    const download = screen.getByRole('link', { name: '下载原文件：剧本正文' })
    expect(download.getAttribute('href')).toContain('/api/share/public-token-1/assets/text-asset-1')
    expect(download).toHaveAttribute('download', '剧本正文')
    expect(screen.getByText('没有可用文件地址，无法预览或下载')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '下载原文件：结构数据' })).toBeNull()
    expect(screen.queryByText('没有可内嵌预览的素材；可查看下方说明或下载原文件')).toBeNull()
  })

  it('仅不支持类型时显示真实空态，同时保留下载和无地址说明', async () => {
    api.getReportContent.mockResolvedValue(
      contentWithItems([
        { node_id: 'text-1', kind: 'text', title: '剧本正文', asset_id: 'text-asset-1' },
        { node_id: 'data-1', kind: 'data', title: '结构数据', asset_id: '' },
      ]),
    )
    await renderLoadedPreview()

    expect(
      screen.getByText('没有可内嵌预览的素材；可查看下方说明或下载原文件'),
    ).toBeInTheDocument()
    expect(screen.getByText('文本素材不支持内嵌预览')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '下载原文件：剧本正文' })).toBeInTheDocument()
    expect(screen.getByText('没有可用文件地址，无法预览或下载')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '下载原文件：结构数据' })).toBeNull()
  })
})
