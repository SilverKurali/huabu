import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchVoiceFavorites, unfavoriteVoice } from '@/api/client'

import VoiceLibraryView from './VoiceLibraryView'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchVoiceFavorites: vi.fn(),
  unfavoriteVoice: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(fetchVoiceFavorites).mockReset().mockResolvedValue([
    { voice_id: 'voice-1', voice_label: '旁白音色', created_at: '2026-11-01T00:00:00Z' },
  ])
  vi.mocked(unfavoriteVoice).mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('音色库操作错误', () => {
  it('取消收藏失败时用 portal alert 保留真实错误并恢复操作', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(unfavoriteVoice).mockRejectedValue(new Error('取消收藏真实错误'))
    render(<VoiceLibraryView />)
    const button = await screen.findByRole('button', { name: '取消收藏' })

    fireEvent.click(button)

    const dialog = await screen.findByRole('alertdialog', { name: '取消收藏失败' })
    expect(dialog).toHaveAccessibleDescription('取消收藏真实错误')
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    expect(alert).not.toHaveBeenCalled()
    expect(button).toBeEnabled()
    expect(unfavoriteVoice).toHaveBeenCalledWith('voice-1')
  })
})
