import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasStore } from '@/store/canvas'

import { PlacementLayer } from './PlacementLayer'

const { setViewportMock, domNode } = vi.hoisted(() => ({
  setViewportMock: vi.fn(),
  domNode: {
    getBoundingClientRect: () => ({
      left: 0, right: 500, top: 0, bottom: 500, width: 500, height: 500,
    }),
  },
}))

vi.mock('@xyflow/react', () => ({
  useStore: <T,>(selector: (state: {
    transform: [number, number, number]
    domNode: typeof domNode
  }) => T): T => selector({ transform: [0, 0, 1], domNode }),
  useReactFlow: () => ({
    screenToFlowPosition: (point: { x: number; y: number }) => point,
    getViewport: () => useCanvasStore.getState().viewport,
    setViewport: (viewport: { x: number; y: number; zoom: number }) => {
      setViewportMock(viewport)
      useCanvasStore.getState().setViewport(viewport)
    },
  }),
}))

let nextFrame = 0
let frames = new Map<number, FrameRequestCallback>()

function flushFrames() {
  const pending = [...frames.values()]
  frames.clear()
  for (const callback of pending) callback(performance.now())
}

beforeEach(() => {
  nextFrame = 0
  frames = new Map()
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
    const id = ++nextFrame
    frames.set(id, callback)
    return id
  }))
  vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
    frames.delete(id)
  }))
  setViewportMock.mockReset()
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], placement: 'text',
    viewport: { x: 0, y: 0, zoom: 1 }, dirty: false,
    setPlacement: vi.fn(useCanvasStore.getState().setPlacement),
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('分享覆盖时的放置模式', () => {
  it('禁用后 mousemove 与 rAF 不改 viewport、dirty 或保存，placement 保留', () => {
    const { rerender } = render(<PlacementLayer interactionEnabled />)
    fireEvent.mouseMove(window, { clientX: 1, clientY: 250 })
    act(() => flushFrames())
    expect(setViewportMock).toHaveBeenCalled()
    expect(useCanvasStore.getState().dirty).toBe(true)

    const baseline = { x: 20, y: 30, zoom: 1 }
    const save = vi.fn()
    useCanvasStore.setState({ viewport: baseline, dirty: false, save })
    setViewportMock.mockClear()
    rerender(<PlacementLayer interactionEnabled={false} />)

    fireEvent.mouseMove(window, { clientX: 2, clientY: 250 })
    act(() => flushFrames())

    expect(useCanvasStore.getState().placement).toBe('text')
    expect(useCanvasStore.getState().viewport).toEqual(baseline)
    expect(useCanvasStore.getState().dirty).toBe(false)
    expect(setViewportMock).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it('禁用后 Escape 不取消放置，恢复后监听重新生效', () => {
    const setPlacement = useCanvasStore.getState().setPlacement
    const { rerender } = render(<PlacementLayer interactionEnabled={false} />)

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(useCanvasStore.getState().placement).toBe('text')
    expect(setPlacement).not.toHaveBeenCalled()

    rerender(<PlacementLayer interactionEnabled />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useCanvasStore.getState().placement).toBeNull()
  })

  it('禁用后右键不取消放置，恢复后监听重新生效', () => {
    const setPlacement = useCanvasStore.getState().setPlacement
    const { rerender } = render(<PlacementLayer interactionEnabled={false} />)

    fireEvent.mouseDown(window, { button: 2 })

    expect(useCanvasStore.getState().placement).toBe('text')
    expect(setPlacement).not.toHaveBeenCalled()

    rerender(<PlacementLayer interactionEnabled />)
    fireEvent.mouseDown(window, { button: 2 })
    expect(useCanvasStore.getState().placement).toBeNull()
  })
})
