import type { EdgeProps } from '@xyflow/react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasStore } from '@/store/canvas'
import { FlowEdge } from './FlowEdge'

// React Flow 的 EdgeLabelRenderer 在 jsdom 里没有 portal 宿主，这里只测 FlowEdge 自己的逻辑：
// 标签显隐门控、删除按钮尺寸、删除时提示与 undo 链路。真实渲染由 Canvas 的集成测试覆盖。
const { deleteElementsMock } = vi.hoisted(() => ({ deleteElementsMock: vi.fn(async () => ({})) }))
vi.mock('@xyflow/react', async (original) => {
  const actual = await original<typeof import('@xyflow/react')>()
  return {
    ...actual,
    useReactFlow: () => ({ deleteElements: deleteElementsMock }),
    EdgeLabelRenderer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    BaseEdge: (props: Record<string, unknown>) => (
      <path
        data-testid="flow-edge-path"
        data-stroke-width={String((props.style as { strokeWidth?: number } | undefined)?.strokeWidth)}
        onMouseEnter={props.onMouseEnter as (() => void) | undefined}
        onMouseLeave={props.onMouseLeave as (() => void) | undefined}
      />
    ),
    getBezierPath: () => ['M0 0 L10 10', 10, 20, 0, 0],
  }
})

function edgeProps(overrides: Partial<EdgeProps> = {}): EdgeProps {
  return {
    id: 'e1',
    source: 'a',
    target: 'b',
    sourceX: 0,
    sourceY: 0,
    targetX: 100,
    targetY: 100,
    sourcePosition: 'bottom',
    targetPosition: 'top',
    label: '图片 · 待上游生成',
    ...overrides,
  } as EdgeProps
}

// 连线的真实宿主是 <svg>；jsdom 里裸渲染 <g>/<path> 会打「unrecognized tag」告警，
// 这里统一套一层 <svg>，既不刷日志也更接近真实结构
function renderEdge(element: React.ReactElement) {
  return render(<svg>{element}</svg>)
}

function label(): HTMLElement | null {
  return screen.queryByTestId('flow-edge-label')
}

beforeEach(() => {
  deleteElementsMock.mockClear()
  useCanvasStore.setState({ connectionNotice: '' })
})

describe('FlowEdge 标签不再常显', () => {
  it('默认隐藏，且不挡住画布（pointer-events: none）', () => {
    renderEdge(<FlowEdge {...edgeProps()} />)
    const node = label()
    expect(node).not.toBeNull()
    expect(node).toHaveAttribute('data-visible', 'false')
    expect(node!.style.pointerEvents).toBe('none')
  })

  it('悬停连线本身才显形，移开又藏回去', () => {
    renderEdge(<FlowEdge {...edgeProps()} />)
    // 悬停监听挂在边容器上（用会冒泡的 mouseover/mouseout 接住宽热区与 updater 圆点），
    // 不是挂在我们自己那条细 <path> 上 —— 那样在真实浏览器里收不到事件
    const path = screen.getByTestId('flow-edge-path')
    const group = screen.getByTestId('flow-edge-group')
    expect(group).toContainElement(path)
    expect(path).toHaveAttribute('data-stroke-width', '2')

    act(() => { fireEvent.mouseOver(group) })
    expect(label()).toHaveAttribute('data-visible', 'true')
    expect(label()!.style.pointerEvents).toBe('all')
    expect(path).toHaveAttribute('data-stroke-width', '3')

    act(() => { fireEvent.mouseOut(group) })
    expect(label()).toHaveAttribute('data-visible', 'false')
  })

  it('悬停标签本体也保持显形（从线上移到标签不闪回）', () => {
    renderEdge(<FlowEdge {...edgeProps()} />)
    const group = screen.getByTestId('flow-edge-group')
    act(() => { fireEvent.mouseOver(group) })
    act(() => { fireEvent.mouseEnter(label()!) })
    act(() => { fireEvent.mouseOut(group) })
    expect(label()).toHaveAttribute('data-visible', 'true')
    act(() => { fireEvent.mouseLeave(label()!) })
    expect(label()).toHaveAttribute('data-visible', 'false')
  })

  it('选中与上游生成中（animated）属于该显的状态', () => {
    const { unmount } = renderEdge(<FlowEdge {...edgeProps({ selected: true })} />)
    expect(label()).toHaveAttribute('data-visible', 'true')
    unmount()

    renderEdge(<FlowEdge {...edgeProps({ animated: true })} />)
    const node = label()!
    expect(node).toHaveAttribute('data-visible', 'true')
    expect(node).toHaveAttribute('data-running', 'true')
    expect(node.querySelector('.flow-edge-running-dot')).not.toBeNull()
    expect(node).toHaveTextContent('图片 · 待上游生成')
  })

  it('没有 label 时退回「输入」，不会渲染空胶囊', () => {
    renderEdge(<FlowEdge {...edgeProps({ label: undefined, animated: true })} />)
    expect(label()).toHaveTextContent('输入')
  })
})

describe('FlowEdge 删除按钮', () => {
  it('按钮是 22px 级别的可点尺寸（class 承载，不再 16px 内联）', () => {
    renderEdge(<FlowEdge {...edgeProps({ selected: true })} />)
    const button = screen.getByRole('button', { name: '断开这条连线' })
    expect(button).toHaveClass('flow-edge-delete')
    expect(button.style.width).toBe('')
    expect(button).toHaveAttribute('title', '断开这条连线（Ctrl+Z 可撤销）')
  })

  it('点删除会断开这条边并给出可撤销的提示，标签里不再写死颜色', () => {
    renderEdge(<FlowEdge {...edgeProps({ selected: true })} />)
    const node = label()!
    // 颜色/尺寸全部走 CSS 类与令牌：内联样式只剩定位与指针
    expect(node.getAttribute('style')).not.toContain('#')
    expect(node.getAttribute('style')).not.toContain('rgb')

    fireEvent.click(screen.getByRole('button', { name: '断开这条连线' }))
    expect(deleteElementsMock).toHaveBeenCalledWith({ edges: [{ id: 'e1' }] })
    expect(useCanvasStore.getState().connectionNotice).toBe('已断开这条连线')
  })
})
