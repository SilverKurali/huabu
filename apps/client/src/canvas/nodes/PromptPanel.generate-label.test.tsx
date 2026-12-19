import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { favoriteVoice, generate, getTask, listModels, refreshBalances, refreshCredits, type ModelDto } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { PromptPanel } from './PromptPanel'

/**
 * 核心生成动作的钮面文案：必须是「生成 · N 积分」这种带文字带价的说法，
 * 不能再是那枚圆形「↑」——动作叫什么、要花多少，点之前就该知道（计划书 C4）。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  favoriteVoice: vi.fn(), generate: vi.fn(), getTask: vi.fn(), listModels: vi.fn(),
  refreshBalances: vi.fn(), refreshCredits: vi.fn(),
}))

const paid: ModelDto = {
  id: 'paid', provider: 'mock', display_name: '付费模型', kind: 'image',
  credit_rate: 10, supports_reference: true, supports_image_input: true,
}
const free: ModelDto = {
  id: 'free', provider: 'mock', display_name: '免费模型', kind: 'image',
  credit_rate: 0, supports_reference: true, supports_image_input: true,
  is_free: true, free_credit_rate: 2,
}

function node(patch: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: 'image',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { kind: 'image', title: '图片', status: 'idle', prompt: '画一只猫', ...patch },
  }
}

function seed(models: ModelDto[], patch: Partial<CanvasNode['data']> = {}) {
  const current = node(patch)
  useCanvasStore.setState({
    nodes: [current], edges: [], canvasId: null, dirty: false,
    models, modelsLoaded: true, modelsFetchedAt: Date.now(),
    credits: 100, freeCredits: 40,
  })
  return current
}

beforeEach(() => {
  vi.mocked(favoriteVoice).mockReset().mockResolvedValue({ voice_id: 'voice-a' })
  vi.mocked(generate).mockReset().mockResolvedValue({ task_id: 'task', credit_cost: 0, credits_left: 100 })
  vi.mocked(listModels).mockReset().mockResolvedValue([])
  vi.mocked(getTask).mockReset().mockResolvedValue({
    id: 'task', status: 'succeeded', asset_id: null, error_code: null, error_message: null, credit_cost: 0,
  })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 100, freeCredits: 40, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(100)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('生成钮：带文字、带价格、动词统一', () => {
  it('付费模型标「生成 · N 积分」', async () => {
    const current = seed([paid], { modelId: 'paid' })
    render(<PromptPanel nodeId="image" data={current.data} />)

    const button = screen.getByTestId('gen-submit')
    expect(button).toHaveTextContent('生成 · 10 积分')
    // 无障碍名与快捷键提示保持原样（既有用法与测试都认这一条）
    expect(button).toHaveAttribute('aria-label', '生成')
    expect(button).toHaveAttribute('title', '生成（Ctrl/Cmd + Enter）')
  })

  it('免费模型标「生成 · N 免费积分」，不说成扣付费积分', async () => {
    const current = seed([free], { modelId: 'free' })
    render(<PromptPanel nodeId="image" data={current.data} />)
    await waitFor(() => expect(screen.getByTestId('gen-submit')).toHaveTextContent('生成 · 2 免费积分'))
  })

  it('没有可用模型时只写「生成」，不编一个价', async () => {
    const current = seed([], { modelId: undefined })
    render(<PromptPanel nodeId="image" data={current.data} />)
    await waitFor(() => expect(screen.getByTestId('gen-submit')).toBeDisabled())
    expect(screen.getByTestId('gen-submit')).toHaveTextContent(/^生成$/)
  })
})
