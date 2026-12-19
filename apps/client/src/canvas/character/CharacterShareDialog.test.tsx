import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { shareCharacter } from '@/api/client'

import CharacterShareDialog from './CharacterShareDialog'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  shareCharacter: vi.fn(),
}))

const source = { name: '小明', setting: '角色设定', refAssetIds: [], voice: '' }

beforeEach(() => {
  vi.mocked(shareCharacter).mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('分享角色的反馈出口', () => {
  it('成功用非阻塞状态提示，不用再点确认，弹窗随后自动关闭', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(shareCharacter).mockResolvedValue({ name: '小明' } as never)
    const onClose = vi.fn()
    render(<CharacterShareDialog source={source} onClose={onClose} />)

    fireEvent.click(screen.getByRole('button', { name: '分享' }))

    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('角色「小明」已分享到角色社区。')
    expect(screen.getByRole('button', { name: '已分享' })).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
    expect(alert).not.toHaveBeenCalled()

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 3000 })
  })

  it('失败保留服务端原文并留在弹窗里，不自动关闭', async () => {
    vi.mocked(shareCharacter).mockRejectedValue(new Error('分享接口原文'))
    const onClose = vi.fn()
    render(<CharacterShareDialog source={source} onClose={onClose} />)

    fireEvent.click(screen.getByRole('button', { name: '分享' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('分享接口原文')
    expect(screen.getByRole('button', { name: '分享' })).not.toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('三张定价卡片可切换，折叠区内的限量等可选输入框保持渲染且可提交', async () => {
    vi.mocked(shareCharacter).mockResolvedValue({ name: '小明' } as never)
    render(<CharacterShareDialog source={source} onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('radio', { name: /付费积分/ }))
    fireEvent.change(screen.getByLabelText('价格'), { target: { value: '12' } })
    fireEvent.change(screen.getByLabelText('限量数量'), { target: { value: '5' } })
    fireEvent.click(screen.getByRole('button', { name: '分享' }))

    await waitFor(() =>
      expect(shareCharacter).toHaveBeenCalledWith(
        expect.objectContaining({
          name: '小明',
          price: 12,
          currency: 'paid',
          total_quantity: 5,
        }),
      ),
    )
  })
})
