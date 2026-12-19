import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'

import { NodeGuide } from './NodeGuide'
import { useNodeGuide } from './nodeGuideStore'

beforeEach(() => {
  useNodeGuide.getState().close()
})

function openGuide() {
  act(() => {
    useNodeGuide.getState().show()
  })
}

function pickKind(kind: string) {
  fireEvent.click(screen.getByTestId(`ng-chip-${kind}`))
}

describe('NodeGuide 节点图解', () => {
  it('默认关闭；打开后显示两个视图页签，默认是流水线动画', () => {
    const { container } = render(<NodeGuide />)
    expect(container.querySelector('[data-testid="node-guide"]')).toBeNull()

    openGuide()
    expect(screen.getByTestId('node-guide')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '看它怎么流' }).getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('svg[role="img"]')).not.toBeNull()
  })

  it('点「谁连谁」切到规则视图：默认选中音频，目标与连线标签来自真实矩阵', () => {
    render(<NodeGuide />)
    openGuide()
    fireEvent.click(screen.getByRole('tab', { name: '谁连谁（可点击）' }))

    // 音频只能连转文字（真实 ALLOWED 矩阵）
    const transcribe = screen.getByTestId('ng-target-transcribe')
    expect(transcribe).not.toHaveClass('ng-dim')
    expect(transcribe.textContent).toContain('待转写音频')
    // 音频不能连图片/视频/文本：全部变暗且标「不能直接连」
    for (const kind of ['image', 'video', 'text', 'character'] as const) {
      const el = screen.getByTestId(`ng-target-${kind}`)
      expect(el).toHaveClass('ng-dim')
      expect(el.textContent).toContain('不能直接连')
    }
    // 音频专属提示：配音不连视频，走分镜成片
    expect(screen.getByText(/配音不连视频/)).toBeInTheDocument()
  })

  it('点文本类型：能连图片/视频/音频/文本/角色卡，标签含「配音正文」「文本内容」', () => {
    render(<NodeGuide />)
    openGuide()
    fireEvent.click(screen.getByRole('tab', { name: '谁连谁（可点击）' }))
    pickKind('text')

    for (const kind of ['image', 'video', 'audio', 'text', 'character'] as const) {
      expect(screen.getByTestId(`ng-target-${kind}`)).not.toHaveClass('ng-dim')
    }
    expect(screen.getByTestId('ng-target-audio').textContent).toContain('配音正文')
    expect(screen.getByTestId('ng-target-image').textContent).toContain('文本内容')
    // 文本不能连转文字
    expect(screen.getByTestId('ng-target-transcribe')).toHaveClass('ng-dim')
  })

  it('点视频类型：没有可连目标，给出「终点产物」说明', () => {
    render(<NodeGuide />)
    openGuide()
    fireEvent.click(screen.getByRole('tab', { name: '谁连谁（可点击）' }))
    pickKind('video')
    expect(screen.getByText(/视频是终点产物/)).toBeInTheDocument()
  })

  it('关闭按钮与点遮罩都能关掉弹窗', () => {
    render(<NodeGuide />)
    openGuide()
    fireEvent.click(screen.getByRole('button', { name: '关闭图解' }))
    expect(screen.queryByTestId('node-guide')).toBeNull()

    openGuide()
    fireEvent.click(screen.getByTestId('node-guide').parentElement!)
    expect(screen.queryByTestId('node-guide')).toBeNull()
  })
})
