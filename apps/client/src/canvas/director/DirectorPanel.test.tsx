import type { CanvasNodeData } from '@huabu/shared'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ModelDto } from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import { DirectorPanel } from './DirectorPanel'
import { planFixes, type FixChange, type FixResult } from './fixes'
import { inspectCanvas, type DirectorReport } from './inspect'
import { optionLabels } from '@/test/selectHelpers'

/*
 * `./inspect` 与 `./fixes` 由并行子代理产出（签名冻结在契约 §2 / §4）。
 * 面板只认 `inspectCanvas` 与 `planFixes` 两个出口，所以这里给固定报告 / 固定计划，
 * 断言的是"面板怎么用结果"，不是体检与修复规则本身（那由各自的 test.ts 钉住）。
 */
/*
 * 只桩 `inspectCanvas`，其余导出（`isContinuityFinding` / `CONTINUITY_CODES`）保持真实现：
 * 面板现在要按"这条发现是不是连续性提醒"分流，那条判定必须考真代码 ——
 * 在测试里另写一份等价判断，等于让两处口径可以各走各的。
 */
vi.mock('./inspect', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./inspect')>()
  return { ...actual, inspectCanvas: vi.fn() }
})
vi.mock('./fixes', () => ({ planFixes: vi.fn() }))

/** 每次选图给一个新 id：才能测到"最多 3 张"这一层 */
const picker = vi.hoisted(() => ({ seq: 0 }))

/** 素材库选择器有网络与 portal：换成两个按钮，测"选图 → 进列表 → 可移除"这一层 */
vi.mock('@/components/LibraryPicker', () => ({
  LibraryPicker: ({ onPick, onClose }: {
    onPick: (assetId: string, label: string) => void
    onClose: () => void
  }) => (
    <div data-testid="dp-picker">
      <button
        data-testid="dp-picker-pick"
        onClick={() => {
          picker.seq += 1
          onPick(`asset-${picker.seq}`, `统一图 ${picker.seq}.png`)
        }}
      >
        选这张
      </button>
      <button data-testid="dp-picker-close" onClick={onClose}>关闭</button>
    </div>
  ),
}))

const NODE_ID = 'director-1'
const DIRECTOR_DATA: CanvasNodeData = { kind: 'director', title: '导演台', status: 'idle' }

/** 概览只读 `report.summary`：默认全 0，单测里按需覆盖 */
function report(patch: Partial<DirectorReport> = {}): DirectorReport {
  return {
    findings: [],
    summary: { shots: 0, skipped: 0, blockers: 0, warnings: 0, images: 0 },
    ...patch,
  }
}

function change(patch: Partial<FixChange> & { nodeId: string }): FixChange {
  return {
    nodeId: patch.nodeId,
    title: patch.title ?? `节点 ${patch.nodeId}`,
    patch: patch.patch ?? { prompt: '' },
    note: patch.note ?? '补上默认运动描述',
  }
}

const model = (patch: Partial<ModelDto> & { id: string; kind: string }): ModelDto => ({
  provider: 'test',
  display_name: patch.id,
  credit_rate: 1,
  supports_reference: false,
  ...patch,
})

const TTS_A = model({
  id: 'tts-a',
  kind: 'audio',
  voices: [{ id: '冰糖', label: '冰糖 · 甜美女声' }, { id: '苏打', label: '苏打 · 清爽男声' }],
})
/** 第二个 audio 模型带一个重复音色和一个新音色：下拉必须去重，否则同名音色出现两次 */
const TTS_B = model({
  id: 'tts-b',
  kind: 'audio',
  voices: [{ id: '冰糖', label: '冰糖（重复项）' }, { id: 'alloy', label: 'Alloy · 中性' }],
})

const selectNodes = vi.fn((ids: string[]) => { void ids })
const applyFixes = vi.fn((changes: readonly FixChange[]) => ({ applied: changes.length }))
const loadModels = vi.fn(() => Promise.resolve())

/** store 状态类型没导出：从 `getState` 反推，种子就不用宽化到 any */
type StoreState = ReturnType<typeof useCanvasStore.getState>

/** 定位与批量写入都换成桩：面板只该"调用"它们，不该在测试里真改画布 */
function seed(patch: Partial<StoreState> = {}) {
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    groups: [],
    models: [],
    modelsLoaded: true,
    loadModels,
    selectNodes,
    applyFixes,
    ...patch,
  })
}

function renderPanel() {
  return render(<DirectorPanel nodeId={NODE_ID} data={DIRECTOR_DATA} />)
}

beforeEach(() => {
  picker.seq = 0
  vi.mocked(inspectCanvas).mockReset()
  vi.mocked(inspectCanvas).mockReturnValue(report())
  vi.mocked(planFixes).mockReset()
  selectNodes.mockClear()
  applyFixes.mockClear()
  loadModels.mockClear()
  seed()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('导演台面板 · 概览与发现', () => {
  it('概览数字逐个取自 report.summary', () => {
    vi.mocked(inspectCanvas).mockReturnValue(
      report({ summary: { shots: 5, skipped: 2, blockers: 3, warnings: 2, images: 7 } }),
    )
    renderPanel()

    expect(screen.getByTestId('dp-overview').textContent).toBe('5 个镜头 · 3 个必须先修 · 2 个提醒')
    expect(screen.getByTestId('dp-images').textContent).toContain('7')
    expect(screen.getByTestId('dp-skipped-groups').textContent).toContain('2')
  })

  it('blocker 排在 warn 前面，「定位」点了走 selectNodes', () => {
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        // 故意把 warn 放在前面：面板必须自己按严重度分组，不能照抄上游顺序
        findings: [
          {
            code: 'missing_audio_text',
            severity: 'warn',
            message: '镜头 2 有配音节点但台词为空',
            nodeIds: ['audio-2'],
            groupId: 'g-2',
          },
          {
            code: 'missing_video_motion',
            severity: 'blocker',
            message: '镜头 1 的视频没有运动描述',
            nodeIds: ['video-1'],
            groupId: 'g-1',
          },
        ],
        summary: { shots: 2, skipped: 0, blockers: 1, warnings: 1, images: 2 },
      }),
    )
    renderPanel()

    const items = screen.getAllByTestId(/^dp-finding-\d+$/)
    expect(items.map((item) => item.getAttribute('data-severity'))).toEqual(['blocker', 'warn'])
    expect(items[0].textContent).toContain('视频没有运动描述')

    const locate = screen.getByTestId('dp-locate-0')
    // 面板只会"选中"，不承诺把视口移过去（那要 CanvasPage 的 revealNode）
    expect(locate.getAttribute('title')).toContain('选中')
    fireEvent.click(locate)
    expect(selectNodes).toHaveBeenCalledWith(['video-1'])
  })
})

describe('导演台面板 · 两步确认', () => {
  const planned: FixChange[] = [
    change({ nodeId: 'video-1', title: '镜头 1 视频', note: '补上默认运动描述' }),
    change({ nodeId: 'video-2', title: '镜头 2 视频', note: '补上默认运动描述' }),
  ]

  it('点「补运动描述」只算计划：画布零写入，并列出预览清单', () => {
    vi.mocked(planFixes).mockReturnValue({ ok: true, changes: planned, skipped: [] })
    renderPanel()

    fireEvent.click(screen.getByTestId('dp-action-motion'))

    expect(planFixes).toHaveBeenCalledTimes(1)
    expect(vi.mocked(planFixes).mock.calls[0][1]).toEqual({ kind: 'fill_motion' })
    // 关键：这一击不许写画布
    expect(applyFixes).not.toHaveBeenCalled()
    expect(screen.getByTestId('dp-preview')).toBeInTheDocument()
    expect(screen.getByTestId('dp-change-video-1').textContent).toContain('镜头 1 视频')
    expect(screen.getByTestId('dp-change-video-1').textContent).toContain('补上默认运动描述')
  })

  it('点「应用」才写画布，并提示已修改 N 个节点（可撤销）', () => {
    vi.mocked(planFixes).mockReturnValue({ ok: true, changes: planned, skipped: [] })
    renderPanel()

    fireEvent.click(screen.getByTestId('dp-action-motion'))
    fireEvent.click(screen.getByTestId('dp-apply'))

    expect(applyFixes).toHaveBeenCalledTimes(1)
    expect(applyFixes).toHaveBeenCalledWith(planned)
    expect(screen.getByTestId('dp-notice').textContent).toBe('已修改 2 个节点（可撤销）')
    // 应用完预览就该收掉，否则会让人以为还能再点一次
    expect(screen.queryByTestId('dp-preview')).toBeNull()
  })

  it('planFixes 整体失败时只显示 reason，不出现「应用」', () => {
    vi.mocked(planFixes).mockReturnValue({ ok: false, reason: '统一设定是空的，先写一句再统一' })
    renderPanel()

    fireEvent.change(screen.getByTestId('dp-context'), { target: { value: '统一的赛博色调' } })
    fireEvent.click(screen.getByTestId('dp-action-context'))

    expect(screen.getByTestId('dp-notice').textContent).toBe('统一设定是空的，先写一句再统一')
    expect(screen.queryByTestId('dp-apply')).toBeNull()
    expect(applyFixes).not.toHaveBeenCalled()
  })

  it('跳过项逐条显示标题与原因', () => {
    vi.mocked(planFixes).mockReturnValue({
      ok: true,
      changes: [planned[0]],
      skipped: [
        { nodeId: 'video-9', title: '镜头 9 视频', reason: '已有运动描述，未覆盖' },
        { nodeId: 'video-10', title: '镜头 10 视频', reason: '已有运动描述，未覆盖' },
      ],
    } satisfies FixResult)
    renderPanel()

    fireEvent.click(screen.getByTestId('dp-action-motion'))

    expect(screen.getAllByTestId(/^dp-skip-/)).toHaveLength(2)
    expect(screen.getByTestId('dp-skip-video-9').textContent)
      .toBe('镜头 9 视频：已有运动描述，未覆盖')
    expect(screen.getByTestId('dp-skip-video-10').textContent).toContain('镜头 10 视频')
  })
})

describe('导演台面板 · 四个动作各自的输入', () => {
  it('统一音色下拉把两个音频模型的同名音色合并成一条', () => {
    seed({ models: [TTS_A, TTS_B] })
    renderPanel()

    const labels = optionLabels('dp-voice')
    expect(labels).toEqual(['选一个音色', '冰糖 · 甜美女声', '苏打 · 清爽男声', 'Alloy · 中性'])
    expect(labels.filter((label) => label?.includes('冰糖'))).toHaveLength(1)
  })

  it('统一设定超过 4000 字时给提示并挡住动作', () => {
    renderPanel()

    fireEvent.change(screen.getByTestId('dp-context'), { target: { value: 'x'.repeat(4001) } })

    expect(screen.getByTestId('dp-context-over').textContent).toContain('4000')
    expect(screen.getByTestId('dp-context-count').textContent).toBe('已用 4001 / 4000')
    expect((screen.getByTestId('dp-action-context') as HTMLButtonElement).disabled).toBe(true)
  })

  it('统一参考图最多选 3 张，可移除，选完交给 planFixes', () => {
    vi.mocked(planFixes).mockReturnValue({ ok: true, changes: [], skipped: [] })
    renderPanel()

    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(screen.getByTestId('dp-add-ref'))
      fireEvent.click(screen.getByTestId('dp-picker-pick'))
    }
    expect(screen.getAllByTestId(/^dp-ref-remove-/)).toHaveLength(3)
    // 满 3 张后入口必须锁住，不能让用户以为还能加
    expect((screen.getByTestId('dp-add-ref') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId('dp-action-refs'))
    expect(vi.mocked(planFixes).mock.calls.at(-1)?.[1]).toEqual({
      kind: 'unify_refs',
      refAssetIds: ['asset-1', 'asset-2', 'asset-3'],
    })

    fireEvent.click(screen.getByTestId('dp-ref-remove-asset-1'))
    expect(screen.getAllByTestId(/^dp-ref-remove-/)).toHaveLength(2)
    expect(screen.queryByTestId('dp-ref-remove-asset-1')).toBeNull()
  })
})

describe('导演台面板 · 与真实模块对得上', () => {
  it('空画布：概览全 0、无发现；真实 planFixes 给出 0 条变更也照常显示', async () => {
    const actualInspect = await vi.importActual<typeof import('./inspect')>('./inspect')
    const actualFixes = await vi.importActual<typeof import('./fixes')>('./fixes')
    // 不 mock 返回值，直接换成真实现：字段名/口径漂了这里就会露出来
    vi.mocked(inspectCanvas).mockImplementation(actualInspect.inspectCanvas)
    vi.mocked(planFixes).mockImplementation(actualFixes.planFixes)
    renderPanel()

    expect(screen.getByTestId('dp-overview').textContent).toBe('0 个镜头 · 0 个必须先修 · 0 个提醒')
    expect(screen.getByTestId('dp-findings-empty')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('dp-action-motion'))
    expect(screen.getByTestId('dp-preview').textContent).toContain('修改 0 个节点')
    // 没有变更就没有可应用的东西：按钮在，但点不动，画布也不会被写
    expect((screen.getByTestId('dp-apply') as HTMLButtonElement).disabled).toBe(true)
    expect(applyFixes).not.toHaveBeenCalled()
  })
})

describe('导演台面板 · 卸载安全', () => {
  it('StrictMode 双挂载后仍能算计划；卸载后迟到的目录回调不 setState', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let release: (() => void) | null = null
    const deferred = new Promise<void>((resolve) => { release = resolve })
    seed({ modelsLoaded: false, loadModels: vi.fn(() => deferred) })
    vi.mocked(planFixes).mockReturnValue({
      ok: true,
      changes: [change({ nodeId: 'video-1' })],
      skipped: [],
    })

    const view = render(
      <StrictMode>
        <DirectorPanel nodeId={NODE_ID} data={DIRECTOR_DATA} />
      </StrictMode>,
    )

    // StrictMode 会 setup → cleanup → setup：aliveRef 没重新挂上的话，这一击会被守卫吞掉
    fireEvent.click(screen.getByTestId('dp-action-motion'))
    expect(screen.getByTestId('dp-preview')).toBeInTheDocument()

    view.unmount()
    await act(async () => {
      release?.()
      await Promise.resolve()
    })

    expect(screen.queryByTestId('dp-overview')).toBeNull()
    expect(applyFixes).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })
})

describe('导演台面板 · 发现过多时的截断', () => {
  it('超过 12 条只列前 12 条，并如实写出还剩多少条（不静默丢）', () => {
    // 45 条 = 15 个空镜 × 3 类问题，正是体检层对"剧本批量导入后提示词全空"的真实产出规模
    const many = Array.from({ length: 45 }, (_, index) => ({
      code: 'missing_image_prompt' as const,
      severity: 'warn' as const,
      message: `第 ${index + 1} 条问题`,
      nodeIds: [`img-${index}`],
      groupId: `g-${index}`,
    }))
    vi.mocked(inspectCanvas).mockReturnValue(
      report({ findings: many, summary: { shots: 15, skipped: 0, blockers: 0, warnings: 45, images: 15 } }),
    )
    renderPanel()

    expect(screen.getByTestId('dp-finding-11')).toBeTruthy()
    expect(screen.queryByTestId('dp-finding-12')).toBeNull()
    expect(screen.getByTestId('dp-findings-hidden').textContent).toContain('还有 33 条')
    // 概览仍是全量真实数字，不因为显示截断而缩水
    expect(screen.getByTestId('dp-overview').textContent).toContain('45 个提醒')
  })

  it('不超过 12 条时不出现"还有 N 条"', () => {
    renderPanel()
    expect(screen.queryByTestId('dp-findings-hidden')).toBeNull()
  })
})

/*
 * 走查 §1.4：定位必须真的把视口挪过去，成对发现要能同时看到两个节点。
 * 视口算式由 `locate.test.ts` 钉住字面量，这里只钉"面板把哪些 id 交给它、有没有真的写视口"。
 */
describe('导演台面板 · 定位（走查 §1.4）', () => {
  type StoreNode = StoreState['nodes'][number]

  /* 面板定位要量画布区域：挂一个真的 `.react-flow__pane`（jsdom 固定 1200×800） */
  let pane: HTMLDivElement

  beforeEach(() => {
    pane = document.createElement('div')
    pane.className = 'react-flow__pane'
    document.body.append(pane)
  })

  afterEach(() => {
    pane.remove()
  })

  const imageNode = (id: string, x: number, y: number): StoreNode => ({
    id,
    type: 'image',
    position: { x, y },
    measured: { width: 320, height: 180 },
    data: { kind: 'image', title: id, status: 'succeeded', assetId: `asset-${id}` },
  })

  it('成对发现：两个节点一起框进视野，且两个都交给 selectNodes', () => {
    seed({
      nodes: [imageNode('img-prev', 0, 0), imageNode('img-next', 0, 400)],
      viewport: { x: 0, y: 0, zoom: 1 },
    })
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: [{
          code: 'continuity_action_unmarked',
          severity: 'warn',
          message: '镜头甲 与 镜头乙 之间没有说明就换了持物手',
          nodeIds: ['img-prev', 'img-next'],
          groupId: 'g-2',
        }],
        summary: { shots: 2, skipped: 0, blockers: 0, warnings: 1, images: 2 },
      }),
    )
    renderPanel()

    const locate = screen.getByTestId('dp-reminder-locate-0')
    // 文案要如实说清"两人一起框"：只写"选中"会让人以为还是只跳前一镜
    expect(locate.getAttribute('title')).toContain('这两个')
    fireEvent.click(locate)

    expect(selectNodes).toHaveBeenCalledWith(['img-prev', 'img-next'])
    // 关键：视口真的动了（缩放 0.8552 是把 320×580 的并集装进 62% 安全框的结果）
    expect(useCanvasStore.getState().viewport).toEqual({ x: 463.18, y: 152.02, zoom: 0.8551 })
  })

  it('单节点发现：只框这一个，缩放保持用户当前值（不替他把 1 缩成 0.85）', () => {
    seed({
      nodes: [imageNode('img-one', 1000, 200), imageNode('img-far', 9000, 9000)],
      viewport: { x: 0, y: 0, zoom: 1 },
    })
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: [{
          code: 'missing_image_prompt',
          severity: 'blocker',
          message: '「镜头 1」的图片节点还没有提示词',
          nodeIds: ['img-one'],
          groupId: 'g-1',
        }],
        summary: { shots: 1, skipped: 0, blockers: 1, warnings: 0, images: 2 },
      }),
    )
    renderPanel()

    const locate = screen.getByTestId('dp-locate-0')
    expect(locate.getAttribute('title')).toContain('这个节点')
    fireEvent.click(locate)

    expect(selectNodes).toHaveBeenCalledWith(['img-one'])
    // 画布另一头那个节点不许把缩放带偏
    expect(useCanvasStore.getState().viewport).toEqual({ x: -560, y: 110, zoom: 1 })
  })

  it('节点已不在画布上：只发选中，不动视口', () => {
    seed({ viewport: { x: 30, y: 40, zoom: 2 } })
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: [{
          code: 'missing_image_prompt',
          severity: 'blocker',
          message: '「镜头 1」的图片节点还没有提示词',
          nodeIds: ['img-gone'],
          groupId: 'g-1',
        }],
        summary: { shots: 1, skipped: 0, blockers: 1, warnings: 0, images: 1 },
      }),
    )
    renderPanel()

    fireEvent.click(screen.getByTestId('dp-locate-0'))

    expect(selectNodes).toHaveBeenCalledWith(['img-gone'])
    expect(useCanvasStore.getState().viewport).toEqual({ x: 30, y: 40, zoom: 2 })
  })
})

/*
 * 走查 §1.5：连续性提醒和 blocker 不是一类东西，共用 12 条上限就会被挤没。
 * 这里同时测两个方向：该出现的必须出现；不该出现的（混进结构列表里）不许出现。
 */
describe('导演台面板 · 连续性提醒单独成块（走查 §1.5）', () => {
  const blocker = (index: number) => ({
    code: 'missing_image_prompt' as const,
    severity: 'blocker' as const,
    message: `第 ${index + 1} 个空镜缺提示词`,
    nodeIds: [`img-${index}`],
    groupId: `g-${index}`,
  })
  const reminder = (index: number) => ({
    code: 'continuity_state_unmarked' as const,
    severity: 'warn' as const,
    message: `第 ${index + 1} 条连续性提醒：伤势凭空出现`,
    nodeIds: [`img-${index}`, `img-${index + 1}`],
    groupId: `g-${index + 1}`,
  })

  it('30 条 blocker 也挤不掉连续性提醒：两个列表各有各的上限与「还有 N 条」', () => {
    const blockers = Array.from({ length: 30 }, (_, index) => blocker(index))
    const reminders = [reminder(0), reminder(1)]
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: [...blockers, ...reminders],
        summary: { shots: 30, skipped: 0, blockers: 30, warnings: 2, images: 30 },
      }),
    )
    renderPanel()

    // 结构列表：仍然只列 12 条，剩下的如实说
    expect(screen.getByTestId('dp-finding-11')).toBeTruthy()
    expect(screen.queryByTestId('dp-finding-12')).toBeNull()
    expect(screen.getByTestId('dp-findings-hidden').textContent).toContain('还有 18 条')

    // 连续性提醒：一条不少地出现在自己的块里
    expect(screen.getByTestId('dp-reminders')).toBeInTheDocument()
    expect(screen.getByTestId('dp-reminder-0').textContent).toContain('第 1 条连续性提醒')
    expect(screen.getByTestId('dp-reminder-1').textContent).toContain('第 2 条连续性提醒')
    expect(screen.getByTestId('dp-reminders-head').textContent).toContain('2 条')

    // 方向二：提醒不许混进结构列表充数（否则就是"只是把上限抬高"那种假修）
    const structureList = screen.getByTestId('dp-findings')
    expect(structureList.textContent).not.toContain('连续性提醒')
    expect(screen.getAllByTestId(/^dp-finding-\d+$/)).toHaveLength(12)
  })

  it('连续性提醒超过 6 条时只列 6 条，并写清还剩多少（不静默丢）', () => {
    const reminders = Array.from({ length: 8 }, (_, index) => reminder(index))
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: reminders,
        summary: { shots: 9, skipped: 0, blockers: 0, warnings: 8, images: 9 },
      }),
    )
    renderPanel()

    expect(screen.getByTestId('dp-reminder-5')).toBeTruthy()
    expect(screen.queryByTestId('dp-reminder-6')).toBeNull()
    expect(screen.getByTestId('dp-reminders-hidden').textContent).toContain('还有 2 条')
  })

  it('只有连续性提醒时不能借"没有发现问题"糊过去：结构列表不出现，改说清结构没问题', () => {
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: [reminder(0)],
        summary: { shots: 2, skipped: 0, blockers: 0, warnings: 1, images: 2 },
      }),
    )
    renderPanel()

    expect(screen.queryByTestId('dp-findings')).toBeNull()
    expect(screen.getByTestId('dp-findings-empty').textContent)
      .toBe('结构上没发现问题，下面 1 条连续性提醒值得生成前看一眼')
    expect(screen.getByTestId('dp-reminders')).toBeInTheDocument()
  })

  it('没有连续性提醒时那一块整块不出现（也不占位、不写"0 条"）', () => {
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: [blocker(0)],
        summary: { shots: 1, skipped: 0, blockers: 1, warnings: 0, images: 1 },
      }),
    )
    renderPanel()

    expect(screen.queryByTestId('dp-reminders')).toBeNull()
    expect(screen.queryByTestId('dp-reminders-head')).toBeNull()
    expect(screen.getByTestId('dp-finding-0').textContent).toContain('缺提示词')
  })
})

/*
 * 走查 §1.5 的后续：提醒块要按画布从上往下读。
 *
 * `sortFindings` 里"groupId 升序"是体检契约明文的确定性规则（一个字都不能动），
 * 但那是**字符串**序 —— `g-10` 会排在 `g-2` 前面，用户读到的提醒就成了"第一镜 / 第三镜 / 第二镜"。
 * 所以面板这一层单独对提醒重排：有分组的看组的纵向位置，没分组的看节点位置。
 */
describe('导演台面板 · 提醒按画布纵向位置读（走查 §1.5 后续）', () => {
  type StoreNode = StoreState['nodes'][number]
  type StoreGroup = StoreState['groups'][number]

  const group = (id: string, y: number): StoreGroup => ({
    id,
    name: id,
    x: 0,
    y,
    w: 400,
    h: 300,
    memberIds: [],
  })

  const imageNode = (id: string, y: number): StoreNode => ({
    id,
    type: 'image',
    position: { x: 0, y },
    measured: { width: 320, height: 180 },
    data: { kind: 'image', title: id, status: 'succeeded', assetId: `asset-${id}` },
  })

  const reminderFor = (groupId: string | null, nodeIds: string[], message: string) => ({
    code: 'continuity_space_unmarked' as const,
    severity: 'warn' as const,
    message,
    nodeIds,
    groupId,
  })

  it('按组的纵向位置排，而不是按节点位置或字符串序', () => {
    // 故意让"组的位置"和"节点位置"相反：组是镜头边界，用户把节点拖开了也还是同一镜；
    // 这样一旦实现改成看节点 y 或看 groupId 字符串序，这个用例就会红。
    seed({
      groups: [group('g-2', 0), group('g-10', 800)],
      nodes: [imageNode('img-2', 800), imageNode('img-10', 0)],
    })
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        // 体检给的顺序：blocker→groupId 字符串序，故意让 "g-10" 排在 "g-2" 前面
        findings: [
          reminderFor('g-10', ['img-10'], '下面那一镜：入画方向说不清'),
          reminderFor('g-2', ['img-2'], '上面那一镜：主光方向反了'),
        ],
        summary: { shots: 2, skipped: 0, blockers: 0, warnings: 2, images: 2 },
      }),
    )
    renderPanel()

    expect(screen.getByTestId('dp-reminder-0').textContent).toContain('上面那一镜')
    expect(screen.getByTestId('dp-reminder-1').textContent).toContain('下面那一镜')
  })

  it('没有分组的提醒按节点纵向位置排（不因为没分组就掉到最后）', () => {
    seed({ nodes: [imageNode('img-low', 900), imageNode('img-high', 100)] })
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: [
          reminderFor(null, ['img-low'], '排在下面那个节点'),
          reminderFor(null, ['img-high'], '排在上面那个节点'),
        ],
        summary: { shots: 2, skipped: 0, blockers: 0, warnings: 2, images: 2 },
      }),
    )
    renderPanel()

    expect(screen.getByTestId('dp-reminder-0').textContent).toContain('排在上面那个节点')
    expect(screen.getByTestId('dp-reminder-1').textContent).toContain('排在下面那个节点')
  })

  it('组和节点都不在画布上了：排到最后，彼此保持体检给的顺序', () => {
    seed({ groups: [group('g-2', 500)], nodes: [imageNode('img-2', 500)] })
    vi.mocked(inspectCanvas).mockReturnValue(
      report({
        findings: [
          reminderFor('g-gone', ['img-gone'], '找不到位置的提醒甲'),
          reminderFor(null, ['img-gone-too'], '找不到位置的提醒乙'),
          reminderFor('g-2', ['img-2'], '位置查得到的提醒'),
        ],
        summary: { shots: 1, skipped: 0, blockers: 0, warnings: 3, images: 1 },
      }),
    )
    renderPanel()

    expect(screen.getByTestId('dp-reminder-0').textContent).toContain('位置查得到的提醒')
    expect(screen.getByTestId('dp-reminder-1').textContent).toContain('找不到位置的提醒甲')
    expect(screen.getByTestId('dp-reminder-2').textContent).toContain('找不到位置的提醒乙')
  })
})
