import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openStudio } from '@/studios/session'

import { StudioMenu } from './StudioMenu'

vi.mock('@/studios/session', () => ({ openStudio: vi.fn() }))

beforeEach(() => {
  vi.mocked(openStudio).mockReset()
})

afterEach(cleanup)

describe('工作台菜单键盘可达性', () => {
  it('关联触发按钮与菜单，支持方向键循环和首末项焦点', () => {
    render(<StudioMenu />)
    const trigger = screen.getByRole('button', { name: '工作台' })

    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveAttribute('aria-controls', 'studio-menu')

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const menu = screen.getByRole('menu', { name: '工作台' })
    expect(menu).toHaveAttribute('aria-labelledby', 'studio-menu-trigger')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('menuitem', { name: /图像编辑台/ })).toHaveFocus()

    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(screen.getByRole('menuitem', { name: /3D 导演台/ })).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: /图像编辑台/ })).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'End' })
    expect(screen.getByRole('menuitem', { name: /3D 导演台/ })).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(screen.getByRole('menuitem', { name: /图像编辑台/ })).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: /视频剪辑台/ })).toHaveFocus()
  })

  it('ArrowUp 打开到末项，Escape 与 Tab 关闭并归还焦点', () => {
    render(<StudioMenu />)
    const trigger = screen.getByRole('button', { name: '工作台' })

    fireEvent.keyDown(trigger, { key: 'ArrowUp' })
    expect(screen.getByRole('menuitem', { name: /3D 导演台/ })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('选择工作台后关闭菜单并恢复触发按钮焦点', () => {
    render(<StudioMenu />)
    const trigger = screen.getByRole('button', { name: '工作台' })
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('menuitem', { name: /视频剪辑台/ }))

    expect(openStudio).toHaveBeenCalledWith('film')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()
  })
})
