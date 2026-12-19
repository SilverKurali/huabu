import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'

/**
 * 入口可发现性回归：没有素材时不给空按钮；有素材时打开正确的**
 * 工作台并带上 asset id（这就是"画布选中素材 → 进对应工作台"的那一跳）。
 */
const { StudioNodeAction } = await import('@/studios/NodeStudioAction')
const { StudioMenu } = await import('@/studios/StudioMenu')
const { useStudioSession } = await import('@/studios/session')

beforeEach(() => {
  useStudioSession.setState({ session: null })
})

describe('节点上的工作台入口', () => {
  it('没有产物的节点不渲染按钮', () => {
    const { container } = render(<StudioNodeAction nodeKind="image" assetId={null} />)
    expect(container.firstChild).toBeNull()
  })

  it('图片节点打开图像编辑台并带上 asset id', () => {
    render(<StudioNodeAction nodeKind="image" assetId="asset-1" title="海报" />)
    fireEvent.click(screen.getByTestId('studio-node-action'))
    expect(useStudioSession.getState().session).toEqual({
      kind: 'photo',
      assetId: 'asset-1',
      label: '海报',
    })
  })

  it('视频节点打开视频剪辑台', () => {
    render(<StudioNodeAction nodeKind="video" assetId="asset-2" />)
    fireEvent.click(screen.getByTestId('studio-node-action'))
    expect(useStudioSession.getState().session?.kind).toBe('film')
  })

  it('其它类型节点（音频/文本）不给工作台入口', () => {
    const { container } = render(<StudioNodeAction nodeKind="audio" assetId="asset-3" />)
    expect(container.firstChild).toBeNull()
  })
})

describe('顶栏工作台菜单', () => {
  it('两个工作台都能从空状态打开', () => {
    render(<StudioMenu />)
    fireEvent.click(screen.getByTestId('studio-menu-trigger'))
    fireEvent.click(screen.getByText('图像编辑台'))
    expect(useStudioSession.getState().session).toEqual({
      kind: 'photo',
      assetId: undefined,
      label: undefined,
    })

    fireEvent.click(screen.getByTestId('studio-menu-trigger'))
    fireEvent.click(screen.getByText('视频剪辑台'))
    expect(useStudioSession.getState().session?.kind).toBe('film')
  })
})
