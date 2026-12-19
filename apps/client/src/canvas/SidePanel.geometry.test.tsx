import { readFileSync } from 'node:fs'

import { ReactFlowProvider } from '@xyflow/react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { SidePanel } from './SidePanel'

const sidePanelCss = readFileSync('src/canvas/SidePanel.css', 'utf8')

vi.mock('./AgentPanel', () => ({ AgentPanel: () => <div>对话内容</div> }))
vi.mock('@/studios/session', () => ({ openStudio: vi.fn() }))

afterEach(cleanup)

it('收起时外层让出布局，内层右锚定保持同一视觉起点后位移', () => {
  const style = document.createElement('style')
  style.textContent = sidePanelCss
  document.head.appendChild(style)
  const { container } = render(<ReactFlowProvider><SidePanel /></ReactFlowProvider>)
  const shell = container.querySelector('aside')!
  const inner = container.querySelector('.sp-inner') as HTMLElement

  expect(getComputedStyle(shell).width).toBe('320px')
  expect(getComputedStyle(inner).position).toBe('absolute')
  expect(getComputedStyle(inner).right).toBe('0px')
  expect(getComputedStyle(inner).width).toBe('320px')

  fireEvent.click(screen.getByTitle('收起侧栏'))

  expect(getComputedStyle(shell).width).toBe('0px')
  expect(getComputedStyle(shell).marginRight).toBe('0px')
  expect(getComputedStyle(inner).width).toBe('320px')
  expect(getComputedStyle(inner).right).toBe('0px')
  expect(getComputedStyle(inner).transform).toBe('translateX(100%)')
  expect(getComputedStyle(shell).transform).not.toBe('translateX(100%)')
  style.remove()
})
