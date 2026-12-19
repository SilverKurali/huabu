import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { StudioCapturePreview } from '@/studios/host/StudioCapturePreview'
import type { StudioFile } from '@/studios/types'

const createObjectURL = vi.fn(() => 'blob:studio-export')
const revokeObjectURL = vi.fn()

function file(name: string, type: string): StudioFile {
  return { name, type, blob: new Blob(['local bytes'], { type }) }
}

beforeEach(() => {
  createObjectURL.mockClear()
  revokeObjectURL.mockClear()
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('StudioCapturePreview', () => {
  it('图片直接使用本地 Blob 预览，卸载释放 URL', () => {
    const view = render(<StudioCapturePreview file={file('成片.png', 'image/png')} />)

    expect(screen.getByRole('img', { name: '成片.png 预览' })).toHaveAttribute('src', 'blob:studio-export')
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:studio-export')
  })

  it('视频、音频都有原生播放控件，不自动播放', () => {
    render(<StudioCapturePreview file={file('剪辑.mp4', 'video/mp4')} />)
    const video = screen.getByLabelText('剪辑.mp4 视频预览')
    expect(video).toHaveAttribute('controls')
    expect(video).toHaveAttribute('preload', 'metadata')
    expect(video).not.toHaveAttribute('autoplay')

    render(<StudioCapturePreview file={file('旁白.wav', 'audio/wav')} />)
    expect(screen.getByLabelText('旁白.wav 音频预览')).toHaveAttribute('controls')
    expect(createObjectURL).toHaveBeenCalledTimes(2)
  })

  it('图片加载失败仍说明可以回存，不创建新 URL', () => {
    render(<StudioCapturePreview file={file('坏图.png', 'image/png')} />)
    fireEvent.error(screen.getByRole('img', { name: '坏图.png 预览' }))

    expect(screen.getByText('暂不能预览，文件仍可回存')).toBeInTheDocument()
    expect(createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('文本和未知文件显示名称与格式，不伪造媒体预览', () => {
    const { container } = render(<StudioCapturePreview file={file('脚本.txt', 'text/plain')} />)

    expect(screen.getByText('TXT · 不可预览')).toBeInTheDocument()
    expect(container.querySelector('img, video, audio')).toBeNull()
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('更换文件时释放上一份预览 URL', () => {
    const view = render(<StudioCapturePreview file={file('旧.png', 'image/png')} />)
    view.rerender(<StudioCapturePreview file={file('新.mp4', 'video/mp4')} />)

    expect(revokeObjectURL).toHaveBeenCalledWith('blob:studio-export')
    expect(screen.getByLabelText('新.mp4 视频预览')).toBeInTheDocument()
    expect(createObjectURL).toHaveBeenCalledTimes(2)
  })
})
