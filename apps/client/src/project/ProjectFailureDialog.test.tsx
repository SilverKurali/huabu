import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { useProjectStore } from './store'
import ProjectFailureDialog from './ProjectFailureDialog'

afterEach(() => {
  cleanup()
  useProjectStore.setState({ failure: null })
  document.body.innerHTML = ''
})

describe('项目动作失败出口', () => {
  it('没有失败记录时不渲染弹窗', () => {
    render(<ProjectFailureDialog />)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('显示标题与服务端原文，点「知道了」后清空并把焦点还给触发元素', async () => {
    const trigger = document.createElement('button')
    trigger.textContent = '复制项目'
    document.body.appendChild(trigger)
    trigger.focus()
    useProjectStore.setState({ failure: { title: '复制项目失败', message: '复制接口原文' } })

    render(<ProjectFailureDialog />)

    const dialog = await screen.findByRole('alertdialog', { name: '复制项目失败' })
    expect(dialog).toHaveAccessibleDescription('复制接口原文')
    expect(screen.getByRole('button', { name: '知道了' })).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(useProjectStore.getState().failure).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('Esc 也能关闭，不会让用户被困在弹窗里', async () => {
    useProjectStore.setState({ failure: { title: '删除画布失败', message: '删除画布原文' } })
    render(<ProjectFailureDialog />)

    const dialog = await screen.findByRole('alertdialog', { name: '删除画布失败' })
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(useProjectStore.getState().failure).toBeNull()
  })
})
