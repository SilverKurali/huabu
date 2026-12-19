import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchRecycle, restoreCanvas, restoreProject } from '@/api/client'

import RecycleView from './RecycleView'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchRecycle: vi.fn(),
  restoreCanvas: vi.fn(),
  restoreProject: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(fetchRecycle).mockReset().mockResolvedValue({
    projects: [{ id: 'project-1', name: '已删项目', deleted_at: '2026-11-01T00:00:00Z' }],
    canvases: [{ id: 'canvas-1', project_id: 'project-1', name: '已删画布', deleted_at: '2026-11-01T00:00:00Z' }],
  })
  vi.mocked(restoreProject).mockReset()
  vi.mocked(restoreCanvas).mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function mount() {
  render(<RecycleView />)
  await screen.findByText('已删项目')
}

describe('回收站恢复错误', () => {
  it('项目恢复失败时用 portal alert 保留真实错误', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(restoreProject).mockRejectedValue(new Error('项目恢复真实错误'))
    await mount()

    fireEvent.click(screen.getAllByRole('button', { name: '恢复' })[0])

    const dialog = await screen.findByRole('alertdialog', { name: '恢复失败' })
    expect(dialog).toHaveAccessibleDescription('项目恢复真实错误')
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    expect(alert).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('画布恢复失败时用 portal alert 保留真实错误', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(restoreCanvas).mockRejectedValue(new Error('画布恢复真实错误'))
    await mount()

    fireEvent.click(screen.getAllByRole('button', { name: '恢复' })[1])

    const dialog = await screen.findByRole('alertdialog', { name: '恢复失败' })
    expect(dialog).toHaveAccessibleDescription('画布恢复真实错误')
    expect(alert).not.toHaveBeenCalled()
  })

  it('恢复成功后展示成功横幅并释放忙碌状态，空回收站提供返回入口', async () => {
    vi.mocked(restoreProject).mockResolvedValue(undefined)
    vi.mocked(fetchRecycle)
      .mockResolvedValueOnce({
        projects: [{ id: 'project-1', name: '已删项目', deleted_at: '2026-11-01T00:00:00Z' }],
        canvases: [],
      })
      .mockResolvedValueOnce({ projects: [], canvases: [] })

    render(<RecycleView />)
    await screen.findByText('已删项目')
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))

    expect(await screen.findByText(/已恢复项目「已删项目」/)).toBeInTheDocument()
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '返回全部项目' }).length).toBeGreaterThanOrEqual(1)
  })
})
