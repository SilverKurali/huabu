import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import Settings from '../pages/Settings'

const api = vi.hoisted(() => ({ getSettings: vi.fn(), saveSettings: vi.fn() }))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

const SERVER = {
  feature_video: false,
  feature_recharge: true,
  client_notice: '旧公告',
  desktop_update_url: 'https://updates.example.com/old',
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getSettings.mockResolvedValue(SERVER)
})

describe('公告与开关：改完能立刻回读', () => {
  it('首屏展示服务器当前值', async () => {
    render(<Settings />)
    expect(await screen.findByDisplayValue('旧公告')).toBeInTheDocument()
    expect(screen.getByDisplayValue('https://updates.example.com/old')).toBeInTheDocument()
    expect(screen.getByText(/当前服务器值/)).toBeInTheDocument()
  })

  it('保存后再读一次服务器，用回读值确认已生效', async () => {
    api.saveSettings.mockResolvedValue({ ...SERVER, client_notice: '新公告' })
    // 第二次 GET 才是"回读"：服务器现在真的返回新公告
    api.getSettings.mockResolvedValueOnce(SERVER)
    api.getSettings.mockResolvedValue({ ...SERVER, client_notice: '新公告' })
    render(<Settings />)
    const box = await screen.findByDisplayValue('旧公告')
    fireEvent.change(box, { target: { value: '新公告' } })
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }))

    await waitFor(() => expect(api.getSettings).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/已回读/)).toBeInTheDocument()
    // 回读区直接显示服务器返回的公告原文，运营可以肉眼核对 Agent 改的内容
    expect(screen.getAllByText(/新公告/).length).toBeGreaterThan(0)
  })

  it('支持加载、编辑、撤销与保存企业桌面端增量更新源', async () => {
    const updated = { ...SERVER, desktop_update_url: 'https://updates.corp.example.com/huabu' }
    api.saveSettings.mockResolvedValue(updated)
    api.getSettings.mockResolvedValueOnce(SERVER)
    api.getSettings.mockResolvedValue(updated)

    render(<Settings />)
    const input = (await screen.findByLabelText('桌面端增量更新源')) as HTMLInputElement
    expect(input.value).toBe('https://updates.example.com/old')
    expect(screen.queryByText(/有未保存修改/)).toBeNull()

    // 编辑触发未保存状态，撤销恢复服务器值
    fireEvent.change(input, { target: { value: 'https://temp.example.com/huabu' } })
    expect(screen.getByText(/有未保存修改/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '撤销修改' }))
    expect(screen.queryByText(/有未保存修改/)).toBeNull()
    expect(input.value).toBe('https://updates.example.com/old')

    // 编辑并保存（带前后空格时自动 trim）
    fireEvent.change(input, { target: { value: '  https://updates.corp.example.com/huabu  ' } })
    expect(screen.getByText(/有未保存修改/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }))

    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith({
        feature_video: false,
        feature_recharge: true,
        client_notice: '旧公告',
        desktop_update_url: 'https://updates.corp.example.com/huabu',
      }),
    )
    await waitFor(() => expect(api.getSettings).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/已回读/)).toBeInTheDocument()
    expect(screen.queryByText(/有未保存修改/)).toBeNull()
    expect(screen.getAllByText(/updates\.corp\.example\.com\/huabu/).length).toBeGreaterThan(0)
  })

  it('保存失败时明确报错，不假装成功', async () => {
    api.saveSettings.mockRejectedValue(new Error('保存被拒绝'))
    render(<Settings />)
    await screen.findByDisplayValue('旧公告')
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }))
    expect(await screen.findByText('保存被拒绝')).toBeInTheDocument()
    expect(screen.queryByText(/已回读/)).not.toBeInTheDocument()
  })

  it('修改任意配置后显示未保存提示，点「撤销修改」恢复服务器当前值', async () => {
    render(<Settings />)
    const box = await screen.findByDisplayValue('旧公告')
    expect(screen.queryByText(/有未保存修改/)).toBeNull()

    fireEvent.change(box, { target: { value: '草稿公告' } })
    expect(screen.getByText(/有未保存修改/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '撤销修改' }))
    expect(screen.queryByText(/有未保存修改/)).toBeNull()
    expect((screen.getByLabelText('客户端公告') as HTMLTextAreaElement).value).toBe('旧公告')
  })
})
