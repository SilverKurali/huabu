import { ReactFlowProvider } from '@xyflow/react'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import { NodeCard } from './NodeCard'

function wrap(ui: ReactNode) {
  return render(<ReactFlowProvider>{ui}</ReactFlowProvider>)
}

describe('NodeCard', () => {
  it('宽度固定 350，背景色来自 CSS 变量', () => {
    wrap(<NodeCard data={{ kind: 'image', title: '图片节点 1', status: 'idle' }} />)
    const card = screen.getByTestId('node-card')
    expect(card).toHaveStyle({ width: '350px' })
    expect(card.style.background).toContain('var(--canvas-node-bg, #171b1f)')
  })

  it('渲染标题', () => {
    wrap(<NodeCard data={{ kind: 'image', title: '图片节点 7', status: 'idle' }} />)
    expect(screen.getByText('图片节点 7')).toBeInTheDocument()
  })

  it('选中时描边使用选中色变量', () => {
    wrap(<NodeCard data={{ kind: 'video', title: '视频节点 2', status: 'running' }} selected />)
    expect(screen.getByTestId('node-card').style.border).toContain(
      'var(--canvas-node-border-selected, #04caf6)',
    )
  })

  it('连线引导锚点直接挂在右侧输出圆点 Handle 上，不再套零高 span', () => {
    const { container } = wrap(<NodeCard data={{ kind: 'text', title: '文本节点 1', status: 'idle' }} />)
    const anchor = container.querySelector('[data-tour="node-connect"]') as HTMLElement | null
    expect(anchor).not.toBeNull()
    expect(anchor?.tagName).toBe('DIV')
    expect(anchor?.classList.contains('react-flow__handle')).toBe(true)
    expect(anchor?.classList.contains('react-flow__handle-right')).toBe(true)
    expect(anchor?.classList.contains('source')).toBe(true)
    expect(anchor?.getAttribute('aria-label')).toBe('输出连接点')
  })
})

describe('节点标题就地改名', () => {
  it('双击标题进入编辑，Enter 提交并写回 store', async () => {
    const { useCanvasStore } = await import('@/store/canvas')
    useCanvasStore.setState({
      nodes: [{
        id: 'n1', type: 'image', position: { x: 0, y: 0 },
        data: { kind: 'image', title: '图片节点 1', status: 'idle' },
      }],
      canUndo: false, canRedo: false,
    })
    wrap(<NodeCard id="n1" data={{ kind: 'image', title: '图片节点 1', status: 'idle' }} />)

    fireEvent.doubleClick(screen.getByText('图片节点 1'))
    const input = screen.getByLabelText('节点标题') as HTMLInputElement
    expect(input.value).toBe('图片节点 1')

    fireEvent.change(input, { target: { value: '主角图' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(useCanvasStore.getState().nodes[0].data.title).toBe('主角图')
    // 退出编辑态（真实场景里 React Flow 会用新 data 重渲染）
    expect(screen.queryByLabelText('节点标题')).toBeNull()
  })

  it('标题可聚焦，按 Enter 也能进入改名', async () => {
    const { useCanvasStore } = await import('@/store/canvas')
    useCanvasStore.setState({
      nodes: [{
        id: 'n-keyboard', type: 'image', position: { x: 0, y: 0 },
        data: { kind: 'image', title: '键盘改名', status: 'idle' },
      }],
      canUndo: false, canRedo: false,
    })
    wrap(<NodeCard id="n-keyboard" data={{ kind: 'image', title: '键盘改名', status: 'idle' }} />)

    const title = screen.getByRole('button', { name: '重命名节点：键盘改名' })
    title.focus()
    fireEvent.keyDown(title, { key: 'Enter' })

    expect(screen.getByLabelText('节点标题')).toHaveFocus()
    expect(screen.getByLabelText('节点标题')).toHaveValue('键盘改名')
  })

  it('Esc 放弃修改，标题保持原样', async () => {
    const { useCanvasStore } = await import('@/store/canvas')
    useCanvasStore.setState({
      nodes: [{
        id: 'n2', type: 'text', position: { x: 0, y: 0 },
        data: { kind: 'text', title: '原名字', status: 'idle' },
      }],
    })
    wrap(<NodeCard id="n2" data={{ kind: 'text', title: '原名字', status: 'idle' }} />)
    fireEvent.doubleClick(screen.getByText('原名字'))
    const input = screen.getByLabelText('节点标题')
    fireEvent.change(input, { target: { value: '不要了' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(useCanvasStore.getState().nodes[0].data.title).toBe('原名字')
  })
})
