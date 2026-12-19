import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { favoriteVoice, generate, getTask, listModels, refreshBalances, refreshCredits, type ModelDto } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { PromptPanel } from './PromptPanel'

/**
 * 模型目录没回来时，下拉里**不许出现任何看起来真能跑的模型名**（审计 4-7）。
 *
 * 以前 `PromptPanel` 里躺着一张 `FALLBACK_MODELS` 常量，写着 gemini-2.5-flash-image /
 * gpt-image-1 / flux-2-pro 之类——这些名字和真实目录毫无关系，一旦被拿去填选项，
 * 用户选了之后点生成只会拿到 400。现在常量已删，空目录必须显示"无可用模型"。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  favoriteVoice: vi.fn(), generate: vi.fn(), getTask: vi.fn(), listModels: vi.fn(),
  refreshBalances: vi.fn(), refreshCredits: vi.fn(),
}))

const imageModel: ModelDto = {
  id: 'real-image', provider: 'mock', display_name: '真图片模型', kind: 'image',
  credit_rate: 10, supports_reference: true, supports_image_input: true,
}

function node(patch: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: 'image',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { kind: 'image', title: '图片', status: 'idle', prompt: '画一只猫', ...patch },
  }
}

function seed(models: ModelDto[]) {
  const current = node()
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

describe('模型目录为空时不许摆假模型', () => {
  it('目录为空：下拉写「无可用模型」且禁用', () => {
    const current = seed([])
    render(<PromptPanel nodeId="image" data={current.data} />)

    const select = screen.getByRole('combobox', { name: '生成模型' })
    expect(select).toHaveTextContent('无可用模型')
    expect(select).toBeDisabled()
  })

  it('目录为空：任何硬编码的兜底模型名都不该出现在页面上', () => {
    const current = seed([])
    render(<PromptPanel nodeId="image" data={current.data} />)

    for (const fake of ['gemini-2.5-flash-image', 'gpt-image-1', 'flux-2-pro', 'Claude Sonnet 5', 'MiMo ASR']) {
      expect(screen.queryByText(new RegExp(fake.replace('.', '\\.')))).toBeNull()
    }
  })

  it('只有别的品类的模型时：仍然说「无可用模型」并禁用，不拿视频模型凑数', () => {
    const videoOnly: ModelDto = { ...imageModel, id: 'v', display_name: '视频模型', kind: 'video' }
    const current = seed([videoOnly])
    render(<PromptPanel nodeId="image" data={current.data} />)

    const select = screen.getByRole('combobox', { name: '生成模型' })
    // store 里的 models 已按品类过滤，图片节点拿不到视频模型 → 走"无可用模型"这条
    expect(select).toHaveTextContent('无可用模型')
    expect(select).toBeDisabled()
    expect(screen.queryByText(/视频模型/)).toBeNull()
  })
})
