import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { LibraryItem } from '@/api/client'

import { MediaLightbox } from './MediaLightbox'

vi.mock('./useLibraryPreview', () => ({
  useLibraryPreview: (assetId?: string) => ({ status: 'ready', url: `blob:${assetId}`, retry: vi.fn() }),
}))

const item = (id: string, patch: Partial<LibraryItem> = {}): LibraryItem => ({
  id,
  kind: 'image',
  mime: 'image/png',
  bytes: 2048,
  created_at: '2026-11-01T08:30:00Z',
  label: `${id}.png`,
  tags: [],
  rating: 0,
  rating_count: 0,
  ...patch,
})

const three = [
  item('a1', { label: '海边日落分镜 01.png' }),
  item('a2', { label: '9f2b6c1e-4d8a-4c3b-b0e1-d7a5f6c8b9a0-镜头封面.jpg', mime: 'image/jpeg' }),
  item('v1', { kind: 'video', mime: 'video/mp4', label: '第三集 片头.mp4' }),
]

const onClose = vi.fn()

function mount(items = three, startId = 'a1') {
  return render(<MediaLightbox items={items} startId={startId} onClose={onClose} />)
}

/** jsdom 不做真实解码：手工给 img 装一份 naturalWidth/Height 再触发 load */
function fakeImageSize(width: number, height: number) {
  const img = screen.getByTestId('ml-lightbox-img') as HTMLImageElement
  Object.defineProperty(img, 'naturalWidth', { value: width, configurable: true })
  Object.defineProperty(img, 'naturalHeight', { value: height, configurable: true })
  fireEvent.load(img)
  return img
}

beforeEach(() => {
  onClose.mockReset()
})

afterEach(() => {
  cleanup()
})

describe('素材灯箱', () => {
  it('打开就给出文件名、类型体积时间，并在图片解码后补上尺寸', async () => {
    mount()
    expect(screen.getByTestId('ml-lightbox')).toBeInTheDocument()
    expect(screen.getByTestId('ml-lightbox-name').textContent).toBe('海边日落分镜 01.png')
    expect(screen.getByTestId('ml-lightbox-meta').textContent).toContain('图片')
    expect(screen.getByTestId('ml-lightbox-meta').textContent).toContain('2.0 KB')
    expect(screen.getByTestId('ml-lightbox-meta').textContent).toContain('尺寸读取中…')

    act(() => { fakeImageSize(640, 800) })
    await waitFor(() => expect(screen.getByTestId('ml-lightbox-meta').textContent).toContain('640×800'))
  })

  it('带 UUID 的原名在标题处显示可读名，不把一串 UUID 丢给用户', () => {
    mount(three, 'a2')
    const name = screen.getByTestId('ml-lightbox-name')
    expect(name.textContent).not.toContain('9f2b6c1e')
  })

  it('Esc 关闭', () => {
    mount()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('「关闭」按钮关闭', () => {
    mount()
    fireEvent.click(screen.getByTestId('ml-lightbox-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('→/← 切换上一张下一张，首尾按钮禁用且不越界', async () => {
    mount()
    expect(screen.getByTestId('ml-lightbox-count').textContent).toContain('第 1 / 3 张')
    expect(screen.getByTestId('ml-lightbox-prev')).toBeDisabled()

    fireEvent.keyDown(window, { key: 'ArrowRight' })
    await waitFor(() => expect(screen.getByTestId('ml-lightbox-name').textContent).toBe('镜头封面.jpg'))

    await act(async () => { fireEvent.click(screen.getByTestId('ml-lightbox-next')) })
    await waitFor(() => expect(screen.getByTestId('ml-lightbox-name').textContent).toBe('第三集 片头.mp4'))
    expect(screen.getByTestId('ml-lightbox-next')).toBeDisabled()

    // 已是最后一张，再按 → 不动
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByTestId('ml-lightbox-name').textContent).toBe('第三集 片头.mp4')

    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    await waitFor(() => expect(screen.getByTestId('ml-lightbox-name').textContent).toBe('镜头封面.jpg'))
  })

  it('视频用原生控件并在元数据到达后显示真实分辨率', async () => {
    mount(three, 'v1')
    const video = screen.getByTestId('ml-lightbox-video') as HTMLVideoElement
    expect(video.getAttribute('preload')).toBe('metadata')
    expect(video.hasAttribute('controls')).toBe(true)

    Object.defineProperty(video, 'videoWidth', { value: 1280, configurable: true })
    Object.defineProperty(video, 'videoHeight', { value: 720, configurable: true })
    fireEvent.loadedMetadata(video)
    await waitFor(() => expect(screen.getByTestId('ml-lightbox-meta').textContent).toContain('1280×720'))
  })

  it('把提示写在底部：左右切换与 Esc 都有说明', () => {
    mount()
    expect(screen.getByTestId('ml-lightbox-hint').textContent).toContain('Esc')
    expect(screen.getByTestId('ml-lightbox-hint').textContent).toContain('←')
  })
})
