import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchSkillCatalog,
  fetchSkillDetail,
  type SkillCatalogPage,
  type SkillDetail,
} from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import { SkillLibraryDialog } from './SkillLibraryDialog'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchSkillCatalog: vi.fn(),
  fetchSkillDetail: vi.fn(),
}))

/**
 * 与服务端 `GET /api/skills` 与 `GET /api/skills/{id}` 响应结构对齐的合成合约夹具。
 *
 * 为什么值得单独留一个用例：其余窗口用例只覆盖精简字段，这份夹具把服务端返回的
 * 全量字段形状（含 `category=script` + `node_kind=image`、Markdown 原文与无正文态）
 * 钉住，字段层面的契约漂移会在这里第一时间暴露。
 */
const LIVE_PAGE: SkillCatalogPage = {
  items: [
    {
      id: 'huabu-skill-script-review',
      name: '短剧剧本逻辑诊断与修订',
      description: '面向 AI 短剧前期开发的逐场解析、连续性诊断与定向改稿方法',
      category: 'script',
      category_label: '剧本创作',
      node_kind: 'image',
      scenario: '适用于短剧、漫剧及微电影前期，用于梳理场次事实、排查人物动机与时空连续性问题，并输出修订后的剧本母版。',
      cover_url: 'https://cdn.example/skills/script-review-cover.png',
      author: '画布方法论组',
      like_count: 86,
      use_pv: 420,
      has_doc: true,
    },
    {
      id: 'huabu-skill-shot-trailer',
      name: '三段式分镜预告片编排',
      description: '从角色定妆图、分镜草图到 15 秒节奏预告片的分步编排模板',
      category: 'shot',
      category_label: '分镜与镜头',
      node_kind: 'video',
      scenario: '围绕产品概念或原创短片制作 15–30 秒节奏预告片，统一景别推进、运镜方向与转场落点。',
      cover_url: 'https://cdn.example/skills/shot-trailer-cover.png',
      author: '画布分镜组',
      like_count: 64,
      use_pv: 310,
      has_doc: false,
    },
  ],
  total: 47,
  page: 1,
  page_size: 24,
  categories: [
    { key: 'audio', label: '音频与配音', total: 0 },
    { key: 'prompt', label: '提示词工程', total: 3 },
    { key: 'shot', label: '分镜与镜头', total: 11 },
    { key: 'script', label: '剧本创作', total: 6 },
    { key: 'character', label: '角色与人物', total: 1 },
    { key: 'commerce', label: '电商与广告', total: 0 },
    { key: 'video', label: '视频与成片', total: 2 },
    { key: 'image', label: '图像与风格', total: 2 },
    { key: 'director', label: '导演与统筹', total: 1 },
    { key: 'lighting', label: '光影与色彩', total: 1 },
    { key: 'narrative', label: '叙事与结构', total: 4 },
    { key: 'asset', label: '资产与素材', total: 7 },
    { key: 'pipeline', label: '流程与交付', total: 9 },
    { key: 'other', label: '其他', total: 0 },
  ],
}

const LIVE_DOC_DETAIL: SkillDetail = {
  id: 'huabu-skill-script-review',
  name: '短剧剧本逻辑诊断与修订',
  description: '面向 AI 短剧前期开发的逐场解析、连续性诊断与定向改稿方法',
  category: 'script',
  category_label: '剧本创作',
  node_kind: 'image',
  scenario: '适用于短剧、漫剧及微电影前期，用于梳理场次事实、排查人物动机与时空连续性问题，并输出修订后的剧本母版。',
  cover_url: 'https://cdn.example/skills/script-review-cover.png',
  author: '画布方法论组',
  like_count: 86,
  use_pv: 420,
  has_doc: true,
  version: '1.0.0',
  result_type: 2,
  input_spec: '支持完整分集剧本或单场对白片段，注明目标时长与核心冲突',
  output_spec: '输出内容包括：\n\n场次事实表：逐场人物、地点、道具、动作与情绪转折。\n连续性诊断：标记时间线冲突、人物动机断层与可优化节拍。\n定向修订稿：仅按确认清单修改对白与舞台提示，保留原稿对照。',
  eval_result: '示例校验通过',
  doc: '## 技能用途\n\n本技能用于 AI 短剧和漫剧项目的前期剧本梳理，在进入出图与分镜之前先排查叙事断层、人物动机偏差和时空穿帮，形成稳定的定稿母版。\n\n## 适用输入\n\n- **文本格式**：支持纯文本或 Markdown 格式的完整剧本与单场选段。\n- **补充信息**：可附带单集目标时长、角色设定摘要与重点修改范围。\n\n## 操作步骤\n\n1. **步骤 1：逐场拆解**：提取每场人物、地点、关键道具与情绪变化，建立事实基线。\n2. **步骤 2：问题诊断**：按客观矛盾、节奏拖沓与人物弧光不足三类输出诊断清单。\n3. **步骤 3：确认修订**：仅依据创作者确认的条目输出修订正文与变更说明。\n\n## 输出要求\n\n- 场次使用 `SC-01` 顺序编号，问题条目使用 `CR-01` 编号便于回溯。\n- 严格区分原文事实与优化建议，不在未确认前擅自改动核心设定。',
  doc_truncated: false,
}

const LIVE_PLAIN_DETAIL: SkillDetail = {
  id: 'huabu-skill-shot-trailer',
  name: '三段式分镜预告片编排',
  description: '从角色定妆图、分镜草图到 15 秒节奏预告片的分步编排模板',
  category: 'shot',
  category_label: '分镜与镜头',
  node_kind: 'video',
  scenario: '围绕产品概念或原创短片制作 15–30 秒节奏预告片，统一景别推进、运镜方向与转场落点。',
  cover_url: 'https://cdn.example/skills/shot-trailer-cover.png',
  author: '画布分镜组',
  like_count: 64,
  use_pv: 310,
  has_doc: false,
  version: '1.0.0',
  result_type: 3,
  input_spec: '主题简介、主角特征、画幅比例（16:9 或 9:16）与目标时长（15–30 秒）',
  output_spec: '输出三段式分镜提示词与对应首帧视频运动描述',
  eval_result: '示例校验通过',
  doc: '',
  doc_truncated: false,
}

function seed() {
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 2,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    canUndo: false,
    canRedo: false,
    clipboard: null,
    models: [],
    modelsLoaded: false,
  })
  useCanvasStore.getState().beginSession()
}

let onClose: ReturnType<typeof vi.fn>
const button = (testId: string) => screen.getByTestId(testId)

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'live-payload-token')
  onClose = vi.fn()
  seed()
  vi.mocked(fetchSkillCatalog).mockReset().mockResolvedValue(LIVE_PAGE)
  vi.mocked(fetchSkillDetail).mockReset().mockImplementation(async (id: string) =>
    id === LIVE_DOC_DETAIL.id ? LIVE_DOC_DETAIL : LIVE_PLAIN_DETAIL)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('技能库：用真实服务端响应回放', () => {
  it('真实列表项按原样渲染：名称、分类中文名、节点类型、用量都在', async () => {
    render(<SkillLibraryDialog onClose={onClose} />)
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    const card = button(`sk-card-${LIVE_DOC_DETAIL.id}`)
    expect(card.textContent).toContain(LIVE_DOC_DETAIL.name)
    expect(card.textContent).toContain(LIVE_DOC_DETAIL.category_label)
    // 这条技能是 category=script、node_kind=image：契约 §4 规定剧本类统一落成
    // script 节点，卡片上的类型标签也随之写「剧本」。两个方向都要断言 ——
    // 只写"有剧本"的话，将来有人把标签改回按 node_kind 显示，这条用例还是绿的。
    expect(LIVE_DOC_DETAIL.category).toBe('script')
    expect(LIVE_DOC_DETAIL.node_kind).toBe('image')
    expect(card.textContent).toContain('剧本')
    expect(card.textContent).not.toContain('图片')
    expect(card.querySelector('img')?.getAttribute('src')).toBe(LIVE_DOC_DETAIL.cover_url)

    // 分类栏直接用服务端给的 14 个分类，一个不少
    for (const category of LIVE_PAGE.categories) {
      expect(screen.getByTestId(`sk-cat-${category.key}`).textContent).toContain(category.label)
    }
  })

  it('真实详情：Markdown 正文原样进 <pre>，不渲染成 HTML', async () => {
    render(<SkillLibraryDialog onClose={onClose} />)
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button(`sk-card-${LIVE_DOC_DETAIL.id}`)) })

    await waitFor(() => expect(button('sk-doc')).toBeTruthy())
    const pre = button('sk-doc')
    // 正文逐字一致：多一个换行、少一个井号都算契约漂移
    expect(pre.textContent).toBe(LIVE_DOC_DETAIL.doc)
    expect(pre.textContent).toContain('## 技能用途')
    // "纯文本展示"的证据：正文节点自己没有任何子元素（Markdown 没被解析成标签），
    // 面板里那些 <h3> 是窗口自己的字段标题，不是正文
    expect(pre.children).toHaveLength(0)
    expect(pre.querySelector('h1, h2, h3, strong, li')).toBeNull()
  })

  it('真实无正文技能：明确说明没有正文，而不是留空', async () => {
    render(<SkillLibraryDialog onClose={onClose} />)
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button(`sk-card-${LIVE_PLAIN_DETAIL.id}`)) })

    await waitFor(() => expect(button('sk-doc-empty')).toBeTruthy())
    expect(button('sk-doc-empty').textContent).toBe('这条技能没有附带正文')
    expect(screen.queryByTestId('sk-doc')).toBeNull()
  })

  it('真实技能的 output_spec 会被写进画布节点提示词（不是空壳）', async () => {
    render(<SkillLibraryDialog onClose={onClose} />)
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button(`sk-card-${LIVE_DOC_DETAIL.id}`)) })
    await waitFor(() => expect(button('sk-insert')).toBeTruthy())

    await act(async () => { fireEvent.click(button('sk-insert')) })

    const nodes = useCanvasStore.getState().nodes
    expect(nodes).toHaveLength(1)
    const created = nodes[0]
    // 服务端字段是 node_kind=image、category=script：按契约 §4 以 category 为准，
    // 落成 script 节点（不是照 node_kind 建图片节点）。两个事实都摆在用例里，
    // 这样"服务端给了什么"和"客户端按什么规则落节点"都能被人一眼核对。
    expect(LIVE_DOC_DETAIL.node_kind).toBe('image')
    expect(LIVE_DOC_DETAIL.category).toBe('script')
    expect(created.type).toBe(
      LIVE_DOC_DETAIL.category === 'script' ? 'script' : LIVE_DOC_DETAIL.node_kind,
    )
    expect(created.data.kind).toBe('script')
    expect(created.data.title).toBe(LIVE_DOC_DETAIL.name)
    expect(created.data.prompt).toContain(LIVE_DOC_DETAIL.name)
    // 提示词把多行规格压成一行（这些元数据进的是单行段落），所以按空白归一后再比
    const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
    expect(flat(created.data.prompt ?? '')).toContain(flat(LIVE_DOC_DETAIL.output_spec))
    expect(created.data.prompt!.length).toBeGreaterThan(40)
    // 一次撤销整体拿走（内部只调一次 addFilledNode）
    act(() => { useCanvasStore.getState().undo() })
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('非剧本分类仍按 node_kind 插入（"改成 script 节点"的反证）', async () => {
    render(<SkillLibraryDialog onClose={onClose} />)
    await waitFor(() => expect(button('sk-grid')).toBeTruthy())

    const card = button(`sk-card-${LIVE_PLAIN_DETAIL.id}`)
    // 夹具里这条是 category=shot、node_kind=video：不是剧本类，就不该被改道
    expect(LIVE_PLAIN_DETAIL.category).not.toBe('script')
    expect(LIVE_PLAIN_DETAIL.node_kind).toBe('video')
    expect(card.textContent).toContain('视频')

    await act(async () => { fireEvent.click(card) })
    await waitFor(() => expect(button('sk-insert')).toBeTruthy())
    await act(async () => { fireEvent.click(button('sk-insert')) })

    const created = useCanvasStore.getState().nodes[0]
    expect(created.type).toBe(LIVE_PLAIN_DETAIL.node_kind)
    expect(created.data.kind).toBe('video')
    // 提示文案也要区分：剧本类才说"可直接拆镜"
    expect(button('sk-notice').textContent).toBe(`已插入「${LIVE_PLAIN_DETAIL.name}」到画布`)
  })
})
