import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listModels, validateAssets, type ModelDto, type OwnedAssetMeta } from '@/api/client'
import {
  useCanvasStore,
  type CanvasBinding,
  type CanvasNode,
} from '@/store/canvas'

import type { StoryboardForm } from '../storyboard/planner'
import { ScriptPanel } from './ScriptPanel'

/*
 * `./scriptDoc` 由解析层子代理产出（签名已冻结在契约 §2）。
 * 面板只认 `parseScriptDoc / toStoryboardShots / MAX_SCRIPT_TOTAL` 三个出口，
 * 这里给一份**最小自造实现**：按空行分场、冒号提台词 —— 与契约规则一致，
 * 但断言的是"面板怎么用结果"，不是解析规则本身（那由 scriptDoc.test.ts 钉住）。
 */
vi.mock('./scriptDoc', () => {
  const parse = (text: string) => {
    const blocks = text.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean)
    if (blocks.length === 0) {
      return { ok: false, code: 'empty', message: '正文还没有内容：先写下第一场' }
    }
    return {
      ok: true,
      doc: {
        source: 'blank-line',
        scenes: blocks.map((body, index) => {
          const dialogue: { speaker: string; text: string }[] = []
          for (const line of body.split('\n')) {
            const hit = /^([^\s:：]{1,20})[:：]\s*(.+)$/.exec(line)
            if (hit) dialogue.push({ speaker: hit[1], text: hit[2] })
          }
          return { index: index + 1, title: `第 ${index + 1} 段`, body, dialogue }
        }),
      },
    }
  }
  return {
    MAX_SCENES: 12,
    MAX_SCENE_BODY: 600,
    MAX_SCENE_TITLE: 40,
    MAX_SCRIPT_TOTAL: 4000,
    parseScriptDoc: (text: string) => parse(text),
    toStoryboardShots: (doc: { scenes: { title: string; body: string }[] }) =>
      doc.scenes.map((scene) => ({
        title: scene.title,
        prompt: scene.body,
        motion: '镜头缓慢推进',
      })),
  }
})

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  validateAssets: vi.fn(async () => []),
}))

const BODY_ONE = '第一场：雨夜\n她把伞收了起来\n小满：我们走吧'
const BODY_TWO = '第二场：天台\n他抬头看她'
const SCRIPT = `${BODY_ONE}\n\n${BODY_TWO}`

const model = (patch: Partial<ModelDto> & { id: string; kind: string }): ModelDto => ({
  provider: 'test',
  display_name: patch.id,
  credit_rate: 1,
  supports_reference: false,
  ...patch,
})

const IMAGE = model({ id: 'image-a', kind: 'image', credit_rate: 3 })
/** 更便宜的一条：默认模型必须按 `defaultModelFor` 的"积分升序"规则落在它身上 */
const IMAGE_CHEAP = model({ id: 'image-b', kind: 'image', credit_rate: 1 })
const VIDEO_REF = model({ id: 'video-a', kind: 'video', supports_reference: true })
const VIDEO_PLAIN = model({ id: 'video-b', kind: 'video', supports_reference: false })

const NODE_ID = 'script-1'
const NODE_POSITION = { x: 100, y: 50 }

function scriptNode(prompt = ''): CanvasNode {
  return {
    id: NODE_ID,
    type: 'script',
    position: { ...NODE_POSITION },
    data: { kind: 'script', title: '剧本', status: 'idle', prompt },
  }
}

/** 只有带 `sub` 的 token 才算"有身份"：`canvasBinding()` 才有值，拆镜才能落点 */
function fakeToken(sub: string): string {
  const payload = btoa(JSON.stringify({ sub })).replace(/=+$/, '')
  return `header.${payload}.sig`
}

function seed(prompt = SCRIPT) {
  useCanvasStore.setState({
    nodes: [scriptNode(prompt)],
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 2,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    canUndo: false,
    canRedo: false,
    models: [],
    modelsLoaded: false,
  })
  useCanvasStore.getState().beginSession()
}

const realInsert = useCanvasStore.getState().insertStoryboard
let forms: StoryboardForm[] = []
let origins: { x: number; y: number }[] = []
let proofsSeen: (OwnedAssetMeta[] | undefined)[] = []

/** 把 store 的插入动作换成"记账 + 照常真插"，用来断言面板到底交了什么 */
function trackInsert() {
  const spy = vi.fn(
    (
      form: StoryboardForm,
      origin: { x: number; y: number },
      models: ModelDto[],
      binding: CanvasBinding,
      validatedAssets?: OwnedAssetMeta[],
    ) => {
      forms.push(form)
      origins.push(origin)
      proofsSeen.push(validatedAssets)
      // 归属证明必须原样转交：store 会逐张核对，漏传就等于"这一批没校验过"
      return realInsert(form, origin, models, binding, validatedAssets)
    },
  )
  useCanvasStore.setState({ insertStoryboard: spy })
  return spy
}

const scriptBox = () => screen.getByTestId('sp-script') as HTMLTextAreaElement
const splitButton = () => screen.getByTestId('sp-split') as HTMLButtonElement
const nodesNow = () => useCanvasStore.getState().nodes

function mount() {
  return render(<ScriptPanel nodeId={NODE_ID} data={scriptNode().data} />)
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', fakeToken('user-1'))
  forms = []
  origins = []
  proofsSeen = []
  seed()
  vi.mocked(listModels).mockReset().mockResolvedValue([IMAGE, IMAGE_CHEAP, VIDEO_REF])
})

afterEach(() => {
  cleanup()
  useCanvasStore.setState({ insertStoryboard: realInsert })
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('剧本面板：正文即节点的 prompt', () => {
  it('输入直接写回 store 的 prompt，不新增任何节点字段', async () => {
    mount()
    fireEvent.change(scriptBox(), { target: { value: '第一场：雨夜' } })

    const node = nodesNow()[0]
    expect(node.data.prompt).toBe('第一场：雨夜')
    // 还是同一个 script 节点：没多出 params.script 之类的第二套存储
    expect(node.data.kind).toBe('script')
    expect(node.type).toBe('script')
    expect(Object.keys(node.data).sort()).toEqual(['kind', 'prompt', 'status', 'title'])
    // 输入框反映的是 store 里的值
    expect(scriptBox().value).toBe('第一场：雨夜')
    // 挂载时的目录请求在这个用例里不关心，收尾等它落地，免得留下 act 警告
    await act(async () => {})
  })
})

describe('剧本面板：场次预览', () => {
  it('解析成功时逐场列出序号/标题/字数/台词条数', async () => {
    mount()
    await waitFor(() => expect(screen.getByTestId('sp-preview')).toBeInTheDocument())

    expect(screen.getByTestId('sp-count').textContent).toContain('2 场')
    const first = screen.getByTestId('sp-scene-1')
    expect(first.textContent).toContain('第 1 段')
    expect(first.textContent).toContain(`${Array.from(BODY_ONE).length} 字`)
    expect(first.textContent).toContain('台词 2 条')
    const second = screen.getByTestId('sp-scene-2')
    expect(second.textContent).toContain(`${Array.from(BODY_TWO).length} 字`)
    expect(second.textContent).toContain('台词 1 条')
    expect(screen.queryByTestId('sp-error')).toBeNull()
  })

  it('解析失败只显示中文错误，一点预览都不给', async () => {
    seed('')
    mount()
    await waitFor(() => expect(screen.getByTestId('sp-error')).toBeInTheDocument())

    expect(screen.getByTestId('sp-error').textContent).toBe('正文还没有内容：先写下第一场')
    expect(screen.queryByTestId('sp-preview')).toBeNull()
    expect(screen.queryByTestId('sp-count')).toBeNull()
    expect(screen.queryByTestId('sp-scene-1')).toBeNull()
    // 没有场次就没有可拆的镜头
    expect(splitButton()).toBeDisabled()
  })
})

describe('剧本面板：拆镜入口的可用性', () => {
  it('后台没有图片模型时按钮禁用，并给出中文原因', async () => {
    vi.mocked(listModels).mockResolvedValue([VIDEO_REF])
    mount()
    await waitFor(() => expect(screen.getByTestId('sp-reason').textContent).toContain('图片模型'))

    expect(splitButton()).toBeDisabled()
    expect(screen.getByTestId('sp-reason').textContent).toContain('暂时不能拆镜')
    // 禁用时点不动：不弹窗、不发目录请求、不插任何节点
    const before = vi.mocked(listModels).mock.calls.length
    fireEvent.click(splitButton())
    await act(async () => {})
    expect(vi.mocked(listModels).mock.calls.length).toBe(before)
    expect(nodesNow()).toHaveLength(1)
  })

  it('有场次且目录可用时按钮可用，文案带上场次数', async () => {
    mount()
    await waitFor(() => expect(splitButton()).toBeEnabled())
    expect(splitButton().textContent).toBe('拆成 2 个镜头')
    expect(screen.queryByTestId('sp-reason')).toBeNull()
  })
})

describe('剧本面板：拆镜动作', () => {
  it('按场次插入：form.shots 条数 = 场次数，默认模型走 defaultModelFor 口径', async () => {
    const spy = trackInsert()
    mount()
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    expect(spy).toHaveBeenCalledTimes(1)
    const form = forms[0]
    expect(form.shots).toHaveLength(2)
    expect(form.shots.map((shot) => shot.title)).toEqual(['第 1 段', '第 2 段'])
    expect(form.shots[0].prompt).toBe(BODY_ONE)
    expect(form.context).toBe('')
    expect(form.script).toBe(SCRIPT)
    // 积分最低的那条图片模型才是默认
    expect(form.imageModelId).toBe('image-b')
    // 只有支持参考图的视频模型才会被选进来
    expect(form.videoModelId).toBe('video-a')
    expect(form.mode).toBe('image-video')
    // 真的落了节点：1 个剧本节点 + 2 个镜头 × 2（图片 + 视频）
    expect(nodesNow()).toHaveLength(5)
    expect(screen.getByTestId('sp-notice').textContent).toBe('已拆成 2 个镜头（可撤销）')
  })

  it('没有 video 模型时退回纯图片模式', async () => {
    vi.mocked(listModels).mockResolvedValue([IMAGE])
    const spy = trackInsert()
    mount()
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(forms[0].mode).toBe('image')
    expect(forms[0].videoModelId).toBe('')
    expect(forms[0].shots).toHaveLength(2)
    expect(nodesNow()).toHaveLength(3)
  })

  it('只有不支持参考图的 video 模型时同样退回纯图片模式', async () => {
    vi.mocked(listModels).mockResolvedValue([IMAGE, VIDEO_PLAIN])
    trackInsert()
    mount()
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    // 硬塞不支持的模型会被 planStoryboard 整批拦下，用户一个镜头都拿不到
    expect(forms[0].mode).toBe('image')
    expect(forms[0].videoModelId).toBe('')
    expect(nodesNow()).toHaveLength(3)
  })

  it('落点在本节点右下方，不会压住自己', async () => {
    trackInsert()
    mount()
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    // 卡片默认宽 350、最小高 220，再各留 80 的间距
    expect(origins[0]).toEqual({ x: 100 + 350 + 80, y: 50 + 220 + 80 })
  })

  it('await 之后绑定变了就整批不插，并说明原因', async () => {
    const spy = trackInsert()
    let release: (() => void) | null = null
    let call = 0
    vi.mocked(listModels).mockImplementation(() => {
      call += 1
      // 第 1 次是挂载时的目录提示，第 2 次才是拆镜；后者故意悬着，好在中途切画布
      if (call === 1) return Promise.resolve([IMAGE])
      return new Promise<ModelDto[]>((resolve) => {
        release = () => resolve([IMAGE])
      })
    })

    mount()
    await waitFor(() => expect(splitButton()).toBeEnabled())
    fireEvent.click(splitButton())
    await waitFor(() => expect(release).not.toBeNull())

    // 目录还在飞的时候用户切走了画布
    act(() => { useCanvasStore.setState({ canvasId: 'canvas-2' }) })
    await act(async () => { release?.() })

    await waitFor(() => expect(screen.getByTestId('sp-notice').textContent)
      .toContain('画布或账号已变化'))
    expect(spy).not.toHaveBeenCalled()
    expect(forms).toHaveLength(0)
    expect(nodesNow()).toHaveLength(1)
  })

  it('插入失败时显示 store 返回的原话', async () => {
    useCanvasStore.setState({
      insertStoryboard: () => ({ ok: false, added: 0, message: '画布节点数已达上限' }),
    })
    mount()
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    expect(screen.getByTestId('sp-notice').textContent).toBe('画布节点数已达上限')
    expect(nodesNow()).toHaveLength(1)
  })

  it('目录读取失败时不插节点，并给中文原因', async () => {
    let call = 0
    vi.mocked(listModels).mockImplementation(() => {
      call += 1
      if (call === 1) return Promise.resolve([IMAGE])
      return Promise.reject(new Error('boom'))
    })
    const spy = trackInsert()
    mount()
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    expect(spy).not.toHaveBeenCalled()
    expect(screen.getByTestId('sp-notice').textContent).toContain('读不到模型目录')
    expect(nodesNow()).toHaveLength(1)
  })
})

/* ------------------------------------------------------------------ 带角色拆镜（R34 多选） */

/** 真实素材库的 id 是 UUID：规划层会按形态校验，测试里不能再用 `ref-1` 这种假 id */
const REF_A = '11111111-1111-4111-8111-111111111111'
const REF_B = '22222222-2222-4222-8222-222222222222'
const REF_C = '33333333-3333-4333-8333-333333333333'
const REF_D = '44444444-4444-4444-8444-444444444444'

/**
 * 带参考图时图片模型必须自己声明支持参考图（规划层的既有规则）。
 * 默认那张最便宜的图片模型不支持 —— 用它拆带图的分镜会被整批拦下。
 */
const IMAGE_REF = model({
  id: 'image-ref', kind: 'image', credit_rate: 1, supports_reference: true,
})

/** 一份"能真的拆出带参考图镜头"的目录：图片支持参考图 + 视频也支持 */
function useReferenceCatalog() {
  vi.mocked(listModels).mockResolvedValue([IMAGE_REF, VIDEO_REF])
}

function characterNode(
  id: string,
  title: string,
  patch: { prompt?: string; refs?: string[] } = {},
): CanvasNode {
  return {
    id,
    type: 'character',
    position: { x: 300, y: 0 },
    data: {
      kind: 'character',
      title,
      status: 'idle',
      prompt: patch.prompt ?? '',
      ...(patch.refs ? { refAssetIds: patch.refs } : {}),
    },
  }
}

function addCharacters(...nodes: CanvasNode[]) {
  useCanvasStore.setState({ nodes: [...useCanvasStore.getState().nodes, ...nodes] })
}

/** 勾一个角色：列表是复选框，勾选顺序不参与，界面按画布顺序展开 */
async function pick(id: string) {
  fireEvent.click(await screen.findByTestId(`sp-char-${id}`))
}

const summaryText = () => screen.getByTestId('sp-character-summary').textContent

describe('带角色拆镜：不选角色 = R28 之前的行为', () => {
  it('context 空串，referenceAssetId 与 referenceAssetIds 都不传', async () => {
    trackInsert()
    addCharacters(characterNode('char-1', '小满', { prompt: '黑长发，白衬衫', refs: [REF_A] }))

    mount()
    // 新界面确实在：多选列表已经渲染出来了，只是没勾
    await waitFor(() => expect(screen.getByTestId('sp-characters')).toBeInTheDocument())
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    await waitFor(() => expect(forms.length).toBeGreaterThan(0))
    expect(forms[0].context).toBe('')
    expect(forms[0].referenceAssetId).toBeUndefined()
    expect(forms[0].referenceAssetIds).toBeUndefined()
    // 没勾角色就不该去打归属校验
    expect(vi.mocked(validateAssets)).not.toHaveBeenCalled()
  })
})

describe('带角色拆镜：选 1 个角色（与 R28 完全一致）', () => {
  it('context 不带【角色：X】标记，参考图走 referenceAssetIds', async () => {
    trackInsert()
    addCharacters(characterNode('char-1', '小满', { prompt: '黑长发，白衬衫', refs: [REF_A] }))
    useReferenceCatalog()
    vi.mocked(validateAssets).mockResolvedValue([{ id: REF_A, kind: 'image' }])

    mount()
    await pick('char-1')
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    await waitFor(() => expect(forms.length).toBeGreaterThan(0))
    expect(forms[0].context).toBe('黑长发，白衬衫')
    expect(forms[0].referenceAssetIds).toEqual([REF_A])
    // 契约 §4：不再传单张字段
    expect(forms[0].referenceAssetId).toBeUndefined()
    expect(vi.mocked(validateAssets)).toHaveBeenCalledWith([REF_A])
    // 真插进去了：剧本节点 + 角色卡 + 2 个镜头 × 2（图片 + 视频）
    expect(nodesNow()).toHaveLength(6)
  })
})

describe('带角色拆镜：选 2 个角色', () => {
  it('两个标记 + 参考图按画布顺序合并去重', async () => {
    trackInsert()
    addCharacters(
      characterNode('char-1', '小满', { prompt: '黑长发，白衬衫', refs: [REF_A] }),
      // 同一个角色卡上挂两张，其中 REF_A 与上一位重复
      characterNode('char-2', '阿岚', { prompt: '短发，红色外套', refs: [REF_A, REF_B] }),
    )
    useReferenceCatalog()
    vi.mocked(validateAssets).mockResolvedValue([
      { id: REF_A, kind: 'image' },
      { id: REF_B, kind: 'image' },
    ])

    mount()
    await pick('char-1')
    await pick('char-2')

    await waitFor(() => expect(summaryText()).toBe('已选 2 个角色 · 参考图 2 张'))
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    await waitFor(() => expect(forms.length).toBeGreaterThan(0))
    expect(forms[0].context)
      .toBe('【角色：小满】\n黑长发，白衬衫\n\n【角色：阿岚】\n短发，红色外套')
    expect(forms[0].referenceAssetIds).toEqual([REF_A, REF_B])
    expect(vi.mocked(validateAssets)).toHaveBeenCalledWith([REF_A, REF_B])
    expect(nodesNow()).toHaveLength(7)
  })

  it('勾选顺序不参与：先勾第二个，摘要与 context 仍按画布顺序', async () => {
    trackInsert()
    addCharacters(
      characterNode('char-1', '小满', { prompt: '黑长发' }),
      characterNode('char-2', '阿岚', { prompt: '短发' }),
    )

    mount()
    await pick('char-2')
    await pick('char-1')
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    await waitFor(() => expect(forms.length).toBeGreaterThan(0))
    expect(forms[0].context).toBe('【角色：小满】\n黑长发\n\n【角色：阿岚】\n短发')
  })
})

describe('带角色拆镜：参考图超过 3 张', () => {
  it('摘要说明被略过几张，但拆镜仍然可用', async () => {
    const spy = trackInsert()
    addCharacters(
      characterNode('char-1', '小满', { prompt: '黑长发', refs: [REF_A, REF_B] }),
      characterNode('char-2', '阿岚', { prompt: '短发', refs: [REF_C, REF_D] }),
    )
    useReferenceCatalog()
    vi.mocked(validateAssets).mockResolvedValue([
      { id: REF_A, kind: 'image' },
      { id: REF_B, kind: 'image' },
      { id: REF_C, kind: 'image' },
    ])

    mount()
    await pick('char-1')
    await pick('char-2')

    await waitFor(() => expect(summaryText()).toContain('参考图 3 张'))
    // 截断不报错：只把丢掉的张数说清楚
    expect(summaryText()).toContain('另有 1 张因超出 3 张上限被略过')
    expect(screen.queryByTestId('sp-character-blocker')).toBeNull()
    await waitFor(() => expect(splitButton()).toBeEnabled())

    await act(async () => { fireEvent.click(splitButton()) })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(forms[0].referenceAssetIds).toEqual([REF_A, REF_B, REF_C])
    // 只校验真正会被写入的那 3 张，第 4 张不再占用校验配额
    expect(vi.mocked(validateAssets)).toHaveBeenCalledWith([REF_A, REF_B, REF_C])
    // 校验证明原样交给 store 复核：三张都在
    expect(proofsSeen[0]?.map((asset) => asset.id)).toEqual([REF_A, REF_B, REF_C])
    expect(nodesNow()).toHaveLength(7)
  })
})

describe('带角色拆镜：合并设定超过 800 码点', () => {
  it('红字给原因，并且禁用拆镜按钮', async () => {
    const spy = trackInsert()
    // 801 个码点（UTF-16 长度 1602）：按码点算才会被拦下
    addCharacters(characterNode('char-1', '小满', { prompt: '🎬'.repeat(801) }))

    mount()
    await pick('char-1')

    await waitFor(() => expect(screen.getByTestId('sp-character-blocker')).toBeInTheDocument())
    expect(screen.getByTestId('sp-character-blocker').textContent)
      .toBe('合并后的角色设定超过 800 字，请精简角色卡或减少角色')
    expect(splitButton()).toBeDisabled()
    expect(screen.getByTestId('sp-reason').textContent).toContain('精简角色卡')

    // 禁用时点不动：不发目录请求、不插节点
    const before = vi.mocked(listModels).mock.calls.length
    fireEvent.click(splitButton())
    await act(async () => {})
    expect(vi.mocked(listModels).mock.calls.length).toBe(before)
    expect(spy).not.toHaveBeenCalled()
    expect(nodesNow()).toHaveLength(2)
  })
})

describe('带角色拆镜：参考图归属校验（多张）', () => {
  it('唯一一张没有证明时一个镜头都不插', async () => {
    const spy = trackInsert()
    addCharacters(characterNode('char-1', '小满', { prompt: '设定', refs: [REF_A] }))
    vi.mocked(validateAssets).mockResolvedValue([])

    mount()
    await pick('char-1')
    await waitFor(() => expect(splitButton()).toBeEnabled())
    const before = nodesNow().length
    await act(async () => { fireEvent.click(splitButton()) })

    await waitFor(() => expect(screen.getByTestId('sp-notice').textContent).toContain('参考图'))
    expect(spy).not.toHaveBeenCalled()
    expect(nodesNow()).toHaveLength(before)
  })

  it('三张里错一张也整批拒绝，并指出是第几张', async () => {
    const spy = trackInsert()
    addCharacters(
      characterNode('char-1', '小满', { prompt: '黑长发', refs: [REF_A, REF_B] }),
      characterNode('char-2', '阿岚', { prompt: '短发', refs: [REF_C] }),
    )
    // 第二张（REF_B）没有证明：等价于"不属于当前账号 / 文件已丢失"
    vi.mocked(validateAssets).mockResolvedValue([
      { id: REF_A, kind: 'image' },
      { id: REF_C, kind: 'image' },
    ])

    mount()
    await pick('char-1')
    await pick('char-2')
    await waitFor(() => expect(splitButton()).toBeEnabled())
    await act(async () => { fireEvent.click(splitButton()) })

    await waitFor(() => expect(screen.getByTestId('sp-notice').textContent)
      .toContain('第 2 张角色参考图'))
    expect(spy).not.toHaveBeenCalled()
    expect(nodesNow()).toHaveLength(3)
  })
})
