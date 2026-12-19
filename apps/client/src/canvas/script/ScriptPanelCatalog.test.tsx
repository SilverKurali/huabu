import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listModels, type ModelDto } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { ScriptPanel } from './ScriptPanel'

/*
 * 目录三态必须互斥：
 *   ① 读失败（`modelsError` 非空）→ 说"读不到"，并指明出口在顶栏
 *   ② 正在读（`modelsLoaded` false 且没有错误）→ 说"正在读取"
 *   ③ 读到了但没有可用图片模型（`modelsLoaded` true、错误为空、目录里没有 image）→ 说"后台没有启用"
 *
 * 这三条最容易混的是 ① 和 ③：混了就把"没问到"说成"后台没上架"，用户会去找管理员；
 * ① 和 ② 混了就是"永久加载中"，用户等一个永远不会到的回执（`modelsLoaded` 失败时
 * 一直是 false，见 `store/canvas.ts` 的 `modelsError`）。
 *
 * 断言用**字面量**中文，不引用组件里的常量 —— 常量改了必须让测试红。
 */

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  validateAssets: vi.fn(async () => []),
}))

const NODE_ID = 'script-1'
const SCRIPT = '第一场：雨夜\n她把伞收了起来'

function scriptNode(prompt = SCRIPT): CanvasNode {
  return {
    id: NODE_ID,
    type: 'script',
    position: { x: 100, y: 50 },
    data: { kind: 'script', title: '剧本', status: 'idle', prompt },
  }
}

const model = (patch: Partial<ModelDto> & { id: string; kind: string }): ModelDto => ({
  provider: 'test',
  display_name: patch.id,
  credit_rate: 1,
  supports_reference: false,
  ...patch,
})

/**
 * 这几个用例只验"给定 store 状态时面板怎么说话"，所以把 `loadModels` 换成记账桩：
 * 真实现会在挂载时发一次请求，晚到的响应会把种好的状态覆盖掉（那是 `store`
 * 自己的行为，由 `store/canvasModelsError.test.ts` 与 `api/assetBlobTimeout.test.ts` 负责）。
 */
const loadModelsStub = vi.fn(async () => {})

function seed(patch: {
  models?: ModelDto[]
  modelsLoaded?: boolean
  modelsError?: string
}) {
  loadModelsStub.mockClear()
  useCanvasStore.setState({
    nodes: [scriptNode()],
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 2,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    canUndo: false,
    canRedo: false,
    models: patch.models ?? [],
    modelsLoaded: patch.modelsLoaded ?? false,
    modelsError: patch.modelsError ?? '',
    loadModels: loadModelsStub,
  })
  useCanvasStore.getState().beginSession()
}

const mount = () => render(<ScriptPanel nodeId={NODE_ID} data={scriptNode().data} />)
const reasonText = () => screen.getByTestId('sp-reason').textContent ?? ''
const splitButton = () => screen.getByTestId('sp-split') as HTMLButtonElement

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'header.eyJzdWIiOiJ1LTEifQ.sig')
  vi.mocked(listModels).mockReset()
  vi.mocked(listModels).mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('模型目录三态：读失败 / 正在读 / 读到了但没有', () => {
  it('读失败：说"读不到"并指明顶栏出口，不说"正在读取"、也不说"后台没有启用"', () => {
    seed({
      models: [],
      modelsLoaded: false,
      modelsError: '读不到模型目录：服务端返回 503（服务暂时不可用）',
    })
    mount()

    const text = reasonText()
    // ① 失败被说成失败，而且给出用户在屏幕上真能点到的那个动作
    expect(text).toContain('读不到模型目录')
    expect(text).toContain('顶栏')
    expect(text).toContain('重试')
    // ② 不再假装还在读 —— 这就是原来那句"永久加载中"
    expect(text).not.toContain('正在读取')
    // ③ 也不许说成"后台没有启用"（那是"问到了但没有"）
    expect(text).not.toContain('后台没有启用')
    // 按钮仍然禁用（没有 image 模型本来就拆不了），但理由说得清
    expect(splitButton().disabled).toBe(true)
    expect(splitButton().title).toContain('读不到模型目录')
    // 失败态不是"躺平"：节点挂载时仍然会再试一次目录（成败由 store 决定）
    expect(loadModelsStub).toHaveBeenCalledTimes(1)
  })

  it('读到了但没有图片模型：说"后台没有启用"，不说"读不到"、不说"正在读取"', () => {
    seed({
      models: [model({ id: 'video-a', kind: 'video', supports_reference: true })],
      modelsLoaded: true,
      modelsError: '',
    })
    mount()

    const text = reasonText()
    expect(text).toContain('后台没有启用的图片模型')
    expect(text).not.toContain('读不到')
    expect(text).not.toContain('正在读取')
    expect(splitButton().disabled).toBe(true)
  })

  it('还没有结论时才说"正在读取模型目录…"', () => {
    seed({ models: [], modelsLoaded: false, modelsError: '' })
    mount()

    const text = reasonText()
    expect(text).toBe('正在读取模型目录…')
    expect(text).not.toContain('读不到')
    expect(text).not.toContain('后台没有启用')
    expect(splitButton().disabled).toBe(true)
  })

  it('目录是旧的成功结果、这次刷新失败：按钮照常可用，不在旁边喊"读不到"', () => {
    seed({
      models: [model({ id: 'image-a', kind: 'image', credit_rate: 3 })],
      modelsLoaded: true,
      modelsError: '读不到模型目录：服务端返回 502（网关错误）',
    })
    mount()

    // 有可用 image 模型 → 拆得动，就没有理由块（失败文案只在"没有模型可拆"时才该出现）
    expect(screen.queryByTestId('sp-reason')).toBeNull()
    expect(splitButton().disabled).toBe(false)
  })

  it('读失败后点顶栏重试成功（store 清掉 modelsError）→ 理由回到"正在读/可拆"，不留失败文案', () => {
    seed({
      models: [],
      modelsLoaded: false,
      modelsError: '读不到模型目录：连不上服务器（检查网络或服务地址）',
    })
    mount()
    expect(reasonText()).toContain('读不到模型目录')

    // 顶栏「重试」成功后的 store 形态：目录到手、错误清空
    act(() => {
      useCanvasStore.setState({
        models: [model({ id: 'image-a', kind: 'image', credit_rate: 3 })],
        modelsLoaded: true,
        modelsError: '',
      })
    })

    // 有 image 模型且没有其他阻塞 → 理由整块不渲染（不留灰字）、按钮可点
    expect(screen.queryByTestId('sp-reason')).toBeNull()
    expect(splitButton().disabled).toBe(false)
  })
})
