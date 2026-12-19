import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchAssetBlob, type ModelDto } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { CharacterPanel } from './CharacterPanel'
import { MAX_TARGET_PROMPT, MAX_TARGET_REFS } from './applyCharacter'
import { optionValues, selectOption, selectValue } from '@/test/selectHelpers'

/**
 * 面板只认契约 §4：名字写 `title`、设定写 `prompt`、参考图写 `refAssetIds`、音色写 `voice`。
 * 生成入口是既有的 `PromptPanel`，这里换成占位桩——面板不该自己再写一套生成逻辑。
 */
vi.mock('../nodes/PromptPanel', () => ({
  PromptPanel: ({ nodeId }: { nodeId: string }) => <div data-testid="cp-prompt-panel">{nodeId}</div>,
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchAssetBlob: vi.fn(),
}))

vi.mock('@/components/LibraryPicker', () => ({
  LibraryPicker: ({ onPick, onClose }: { onPick: (id: string, label: string) => void; onClose: () => void }) => (
    <div data-testid="cp-picker">
      <button data-testid="cp-picker-pick" onClick={() => onPick('asset-new', '新图.png')}>选这张</button>
      <button data-testid="cp-picker-close" onClick={onClose}>关闭选择器</button>
    </div>
  ),
}))

const NODE_ID = 'character-1'
const OTHER_ID = 'image-1'

const model = (patch: Partial<ModelDto> & { id: string; kind: string }): ModelDto => ({
  provider: 'test',
  display_name: patch.id,
  credit_rate: 1,
  supports_reference: false,
  ...patch,
})

const IMAGE = model({ id: 'image-a', kind: 'image' })
const TTS_A = model({
  id: 'tts-a',
  kind: 'audio',
  voices: [{ id: '冰糖', label: '冰糖 · 甜美女声' }, { id: '苏打', label: '苏打 · 清爽男声' }],
})
/** 第二个 audio 模型带一个重复音色和一个新音色：合并必须去重 */
const TTS_B = model({
  id: 'tts-b',
  kind: 'audio',
  voices: [{ id: '冰糖', label: '冰糖（重复项）' }, { id: 'alloy', label: 'Alloy · 中性' }],
})

function characterNode(patch: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: NODE_ID,
    type: 'character',
    position: { x: 0, y: 0 },
    data: { kind: 'character', title: '小满', status: 'idle', prompt: '', ...patch },
  }
}

function otherNode(selected: boolean, patch: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: OTHER_ID,
    type: 'image',
    position: { x: 400, y: 0 },
    selected,
    data: { kind: 'image', title: '图片节点', status: 'idle', ...patch },
  }
}

function seed(patch: {
  character?: Partial<CanvasNode['data']>
  others?: CanvasNode[]
  models?: ModelDto[]
} = {}) {
  useCanvasStore.setState({
    nodes: [characterNode(patch.character), ...(patch.others ?? [otherNode(true)])],
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 2,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    canUndo: false,
    canRedo: false,
    models: patch.models ?? [IMAGE, TTS_A, TTS_B],
    modelsLoaded: true,
  })
  useCanvasStore.getState().beginSession()
}

const dataOf = (id = NODE_ID) => useCanvasStore.getState().nodes.find((n) => n.id === id)?.data
const box = (testId: string) => screen.getByTestId(testId)

function mount() {
  const data = dataOf()!
  return render(<CharacterPanel nodeId={NODE_ID} data={data} />)
}

/**
 * jsdom 没有实现 `URL.revokeObjectURL`，面板里的回收调用会直接抛错。
 * 在这里装一个假实现并统计调用次数，用来证明"换图/移除/卸载确实回收了 blob"。
 */
let revokeSpy: ReturnType<typeof vi.fn>
const originalRevoke = (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL

beforeEach(() => {
  localStorage.clear()
  revokeSpy = vi.fn()
  ;(URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revokeSpy
  vi.mocked(fetchAssetBlob).mockReset().mockResolvedValue('blob:fake-url')
  seed()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
  if (originalRevoke) {
    ;(URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = originalRevoke
  } else {
    delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
  }
})

describe('角色卡面板：名字与设定', () => {
  it('角色名写进节点 title，不新建字段', () => {
    mount()
    fireEvent.change(box('cp-name'), { target: { value: '小满（雨夜）' } })
    expect(dataOf()?.title).toBe('小满（雨夜）')
    // 契约 §0：角色卡不引入新字段，data 的键集合不能变
    expect(Object.keys(dataOf()!).sort()).toEqual(['kind', 'prompt', 'status', 'title'])
  })

  it('设定正文写进节点 prompt', () => {
    mount()
    fireEvent.change(box('cp-setting'), { target: { value: '黑长发，白衬衫，说话很轻' } })
    expect(dataOf()?.prompt).toBe('黑长发，白衬衫，说话很轻')
  })

  it('字数用的是 MAX_TARGET_PROMPT 而不是写死的数字', () => {
    seed({ character: { prompt: '一二三' } })
    mount()
    expect(box('cp-count').textContent).toContain(`已用 3 / ${MAX_TARGET_PROMPT}`)
  })

  it('超上限时给出警示（按码点计，emoji 算 1）', () => {
    seed({ character: { prompt: '🎬'.repeat(MAX_TARGET_PROMPT) } })
    mount()
    // 码点正好等于上限：不算超
    expect(screen.queryByTestId('cp-over-limit')).toBeNull()
    fireEvent.change(box('cp-setting'), { target: { value: '🎬'.repeat(MAX_TARGET_PROMPT + 1) } })
    expect(box('cp-count').textContent).toContain(`已用 ${MAX_TARGET_PROMPT + 1}`)
    expect(box('cp-over-limit')).toBeTruthy()
  })
})

describe('角色卡面板：参考图', () => {
  it('从素材库选图写进 refAssetIds，并渲染缩略图', async () => {
    mount()
    fireEvent.click(box('cp-add-ref'))
    await act(async () => { fireEvent.click(box('cp-picker-pick')) })

    expect(dataOf()?.refAssetIds).toEqual(['asset-new'])
    await waitFor(() => expect(screen.getByAltText('角色参考图').getAttribute('src')).toBe('blob:fake-url'))
    // 选完就收起选择器，不让它一直盖在面板上
    expect(screen.queryByTestId('cp-picker')).toBeNull()
  })

  it('重复选同一张图不会加两次，并给出说明', async () => {
    seed({ character: { refAssetIds: ['asset-new'] } })
    mount()
    fireEvent.click(box('cp-add-ref'))
    await act(async () => { fireEvent.click(box('cp-picker-pick')) })

    expect(dataOf()?.refAssetIds).toEqual(['asset-new'])
    expect(box('cp-notice').textContent).toContain('已经在这个角色上了')
  })

  it('移除一张参考图后数组里不再有它，且 blob URL 被释放', async () => {
    seed({ character: { refAssetIds: ['asset-a', 'asset-b'] } })
    mount()
    await waitFor(() => expect(box('cp-refs').querySelectorAll('img')).toHaveLength(2))

    await act(async () => { fireEvent.click(box('cp-ref-remove-asset-a')) })
    expect(dataOf()?.refAssetIds).toEqual(['asset-b'])
    // 换图/移除必须回收，否则每换一次就漏一个 blob
    await waitFor(() => expect(revokeSpy).toHaveBeenCalled())
  })

  it(`满 ${MAX_TARGET_REFS} 张后按钮禁用并说明`, () => {
    seed({ character: { refAssetIds: ['a', 'b', 'c'] } })
    mount()
    const button = box('cp-add-ref') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.textContent).toContain(`${MAX_TARGET_REFS}`)
  })

  it('取不到缩略图时留占位，不炸整块面板', async () => {
    vi.mocked(fetchAssetBlob).mockRejectedValue(new Error('404'))
    seed({ character: { refAssetIds: ['asset-bad'] } })
    mount()
    await waitFor(() => expect(box('cp-refs').textContent).toContain('加载失败'))
  })
})

describe('角色卡面板：音色', () => {
  it('候选是所有 audio 模型音色的合并去重', () => {
    mount()
    const values = optionValues('cp-voice')
    // 冰糖在 TTS_A 与 TTS_B 都有，只能出现一次
    expect(values.filter((value) => value === '冰糖')).toHaveLength(1)
    expect(values).toContain('苏打')
    expect(values).toContain('alloy')
    // 「不设音色」永远是第一项
    expect(values[0]).toBe('')
  })

  it('选中音色写进 voice，选「不设音色」清空', () => {
    mount()
    selectOption('cp-voice', '冰糖')
    expect(dataOf()?.voice).toBe('冰糖')
    selectOption('cp-voice', '')
    expect(dataOf()?.voice).toBeUndefined()
  })

  it('已存着但当前目录里没有的音色不静默清掉，如实列出', () => {
    seed({ character: { voice: '下架音色' } })
    mount()
    expect(selectValue('cp-voice')).toBe('下架音色')
    expect(box('cp-voice').textContent).toContain('当前目录里没有')
  })

  it('目录里没有任何带音色的模型时给说明', () => {
    seed({ models: [IMAGE] })
    mount()
    expect(box('cp-voice').parentElement?.textContent).toContain('还没有启用带音色的音频模型')
  })
})

describe('角色卡面板：应用到所选节点', () => {
  it('没有选中其它节点时按钮禁用并说明原因', () => {
    seed({ others: [otherNode(false)] })
    mount()
    expect((box('cp-apply') as HTMLButtonElement).disabled).toBe(true)
    expect(box('cp-apply-reason').textContent).toContain('先在图选')
  })

  it('角色名为空时按钮禁用，说明要用名字标记设定段落', () => {
    seed({ character: { title: '   ' } })
    mount()
    expect((box('cp-apply') as HTMLButtonElement).disabled).toBe(true)
    expect(box('cp-apply-reason').textContent).toContain('名字')
  })

  it('点击后调用 store 的 applyCharacter，并显示应用结果与跳过原因', async () => {
    const spy = vi.fn(() => ({
      applied: 1,
      skipped: [{ id: 'img-2', title: '第二个镜头', reason: '参考图会超过 3 张上限' }],
    }))
    useCanvasStore.setState({ applyCharacter: spy })
    mount()

    await act(async () => { fireEvent.click(box('cp-apply')) })

    expect(spy).toHaveBeenCalledWith(NODE_ID)
    const text = box('cp-notice').textContent ?? ''
    expect(text).toContain('已应用到 1 个节点')
    expect(text).toContain('第二个镜头')
    expect(text).toContain('参考图会超过 3 张上限')
    expect(box('cp-notice').getAttribute('role')).toBe('status')
  })

  it('store 返回 message 时优先显示它', async () => {
    useCanvasStore.setState({
      applyCharacter: vi.fn(() => ({ applied: 0, skipped: [], message: '先选中要应用角色的节点' })),
    })
    mount()
    await act(async () => { fireEvent.click(box('cp-apply')) })

    expect(box('cp-notice').textContent).toBe('先选中要应用角色的节点')
    expect(box('cp-notice').getAttribute('role')).toBe('alert')
  })

  it('一个都没应用成功时给失败提示，不谎称成功', async () => {
    useCanvasStore.setState({
      applyCharacter: vi.fn(() => ({
        applied: 0,
        skipped: [{ id: 'a', title: '图片节点', reason: '这个角色还没有选音色' }],
      })),
    })
    mount()
    await act(async () => { fireEvent.click(box('cp-apply')) })

    const text = box('cp-notice').textContent ?? ''
    expect(text).toContain('没有应用任何节点')
    expect(text).toContain('这个角色还没有选音色')
  })
})

describe('角色卡面板：边界', () => {
  it('把既有 PromptPanel 放在面板里，不自造生成入口', () => {
    mount()
    expect(box('cp-prompt-panel').textContent).toBe(NODE_ID)
  })

  it('说明里点明"有助于一致但效果取决于模型"与分镜分组的限制', () => {
    mount()
    // 「有助于」被 <strong> 包着，getByText 匹配不到整段，直接取容器
    const foot = document.querySelector('.cp-foot')
    expect(foot?.textContent).toContain('有助于')
    expect(foot?.textContent).toContain('取决于模型')
    expect(foot?.textContent).toContain('分镜表跳过')
  })

  it('data 的键集合始终不变（不引入第二套角色存储）', () => {
    mount()
    fireEvent.change(box('cp-name'), { target: { value: '改名' } })
    fireEvent.change(box('cp-setting'), { target: { value: '设定' } })
    selectOption('cp-voice', '冰糖')
    expect(Object.keys(dataOf()!).sort()).toEqual(['kind', 'prompt', 'status', 'title', 'voice'])
  })
})
