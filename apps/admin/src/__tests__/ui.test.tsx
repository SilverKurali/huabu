import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { copyText } from '../format'
import { CopyButton } from '../components/ui'

vi.mock('../format', async () => {
  const actual = await vi.importActual<typeof import('../format')>('../format')
  return { ...actual, copyText: vi.fn() }
})

const copied = vi.mocked(copyText)

beforeEach(() => {
  copied.mockReset().mockResolvedValue(true)
})

describe('CopyButton：按真实返回值反馈', () => {
  it('copyText 返回 true 才提示已复制，并传原始值', async () => {
    render(<CopyButton value="上游 30s 超时" label="复制任务 t1 的失败原因" />)
    fireEvent.click(screen.getByRole('button', { name: '复制任务 t1 的失败原因' }))

    await waitFor(() => expect(copied).toHaveBeenCalledWith('上游 30s 超时'))
    expect(await screen.findByText('已复制')).toBeInTheDocument()
  })

  it('copyText 返回 false 时给失败说明，不谎称已复制', async () => {
    copied.mockResolvedValue(false)
    render(<CopyButton value="prop-1" label="复制提案" />)
    fireEvent.click(screen.getByRole('button', { name: '复制提案' }))

    expect(await screen.findByText('复制失败，请手动选中文本后按 Ctrl/Cmd+C')).toBeInTheDocument()
    expect(copied).toHaveBeenCalledWith('prop-1')
    expect(screen.queryByText('已复制')).toBeNull()
  })

  it('按钮文案、可访问名与尺寸保持不变', () => {
    render(<CopyButton value="x" label="复制任务 x 的错误码" />)
    const button = screen.getByRole('button', { name: '复制任务 x 的错误码' })
    expect(button).toHaveTextContent('复制')
    // size 默认 small 仍由 antd 原样接收（本步没有改尺寸传参）
    expect(button).toHaveClass('ant-btn-sm')
    expect(button).toHaveClass('ant-btn-link')
  })

  it('没有值时仍然不渲染按钮', () => {
    const { container } = render(
      <>
        <CopyButton value="" label="复制空值" />
        <CopyButton value={null} label="复制空值 2" />
      </>,
    )
    expect(container.querySelector('button')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })
})
