import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveCanvas, type ModelDto } from '@/api/client'
import { deriveRows } from '@/canvas/storyboard-table/rows'
import { useProjectStore } from '@/project/store'

import { canvasBinding, useCanvasStore, type CanvasNode } from '@/store/canvas'
import { parseScriptDoc, toStoryboardShots } from './scriptDoc'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
  uploadImage: vi.fn(),
  uploadAudio: vi.fn(),
  uploadVideo: vi.fn(),
  validateAssets: vi.fn(async () => []),
}))

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({ server: 'http://test:8000', userId: 'user-a' }),
}))

/**
 * 端到端：一段剧本 → 解析场次 → 拆镜 → 既有分镜表能不能认出这些镜头。
 *
 * 为什么这条必须单独存在：`scriptDoc` 的用例只证明"切分规则对"，`ScriptPanel` 的用例
 * 只证明"点了按钮会调 insertStoryboard"。两段都绿，仍然可能拆出来的分组被分镜表**整组跳过**
 * （分镜表的派生规则很窄：分组必须明确包含 1 个图片节点、可选 1 个视频节点、且两者之间真有
 * image → video 连线）。这条用例把"剧本 → 分镜表行"整条链一次跑通，断的是最终产物。
 */

const IMAGE_MODEL: ModelDto = {
  uid: 'model-image', id: 'img-1', provider: 'p', display_name: '图片模型',
  kind: 'image', credit_rate: 4, supports_reference: true,
}
const VIDEO_MODEL: ModelDto = {
  uid: 'model-video', id: 'vid-1', provider: 'p', display_name: '视频模型',
  kind: 'video', credit_rate: 20, supports_reference: true,
}

/** 三场：两种标题写法 + 一场带台词，贴真实剧本的常见形态 */
const SCRIPT = `## 第一场：雨夜巷口
她把伞收了起来，雨水顺着屋檐落在肩上。
小满：你终于来了。

第2场 出租屋
台灯亮着，桌上摊着一份没有署名的合同。
旁白：那天之后，她再没回过头。

外景 天台 清晨
风很大，她站在边缘，手里攥着那张照片。
`

function reset(models: ModelDto[] = [IMAGE_MODEL, VIDEO_MODEL]) {
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: 'canvas', version: 1,
    viewport: { x: 0, y: 0, zoom: 1 }, dirty: false, saveStatus: 'saved', saveError: '',
    saveAttempts: 0, conflict: null, conflictBackup: null, conflictResolution: null,
    draftStatus: 'idle', draftError: '', draftOffer: null, canUndo: false, canRedo: false,
    clipboard: null, models, modelsLoaded: true,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas', projectId: 'project' })
}

/** 与 ScriptPanel 真实的调用姿势一致：解析 → 适配 → 交给 store 的受控插入 */
function splitToStoryboard(script: string, models: ModelDto[] = [IMAGE_MODEL, VIDEO_MODEL]) {
  const parsed = parseScriptDoc(script)
  if (!parsed.ok) throw new Error(`解析失败：${parsed.message}`)
  // 解析层不认识镜头 id，`StoryboardForm.shots` 要 id 做窗口内稳定排序（与 ScriptPanel 同口径）
  const shots = toStoryboardShots(parsed.doc)
    .map((shot, index) => ({ ...shot, id: `scene-${index + 1}` }))
  const binding = canvasBinding()
  if (!binding) throw new Error('缺少画布绑定')
  const withVideo = models.some((model) => model.kind === 'video' && model.supports_reference)
  return useCanvasStore.getState().insertStoryboard({
    script,
    context: '',
    mode: withVideo ? 'image-video' : 'image',
    imageModelId: 'model-image',
    videoModelId: withVideo ? 'model-video' : '',
    shots,
  }, { x: 200, y: 400 }, models, binding)
}

const kinds = (nodes: CanvasNode[]) => nodes.map((node) => node.data.kind)

beforeEach(() => {
  localStorage.clear()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas', name: '画布', viewport: {}, nodes: [], edges: [], version: 2,
  })
})

describe('剧本 → 拆镜 → 分镜表（端到端）', () => {
  it('三场剧本拆成三个镜头组，分镜表按顺序认出 3 行而不是整组跳过', () => {
    reset()
    const result = splitToStoryboard(SCRIPT)
    expect(result.ok).toBe(true)
    expect(result.added).toBeGreaterThan(0)

    const state = useCanvasStore.getState()
    expect(kinds(state.nodes)).toEqual([
      'image', 'video', 'image', 'video', 'image', 'video',
    ])
    expect(state.groups).toHaveLength(3)
    // 每个分组恰好 1 图 1 视频，且两者之间真有连线 —— 分镜表就靠这三条判定
    expect(state.edges).toHaveLength(3)

    const table = deriveRows(state)
    expect(table.skipped).toEqual([])
    expect(table.rows).toHaveLength(3)
    expect(table.rows.map((row) => row.order)).toEqual([1, 2, 3])
    // 镜头名来自剧本场次标题：两种标题写法都被保留下来
    expect(table.rows[0].name).toContain('雨夜巷口')
    expect(table.rows[1].name).toContain('出租屋')
    expect(table.rows[2].name).toContain('天台')

    // 图片提示词就是该场正文：台词原文也在里面（它随后就是配音台词的来源）
    expect(table.rows[0].imagePrompt).toContain('她把伞收了起来')
    expect(table.rows[0].imagePrompt).toContain('小满：你终于来了')
    // 拆镜本身不生成、不扣费：所有节点都停在待生成
    expect(state.nodes.every((node) => node.data.status === 'idle')).toBe(true)
  })

  it('一次撤销把整批镜头拿走，画布回到拆镜之前', () => {
    reset()
    expect(splitToStoryboard(SCRIPT).ok).toBe(true)
    expect(useCanvasStore.getState().nodes).toHaveLength(6)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(useCanvasStore.getState().groups).toHaveLength(0)
    expect(useCanvasStore.getState().edges).toHaveLength(0)
  })

  it('只有图片模型时拆成纯图片分镜（mode 退回 image），分镜表仍然认得出', () => {
    reset([IMAGE_MODEL])
    expect(splitToStoryboard(SCRIPT, [IMAGE_MODEL]).ok).toBe(true)

    const state = useCanvasStore.getState()
    expect(kinds(state.nodes)).toEqual(['image', 'image', 'image'])
    const table = deriveRows(state)
    expect(table.skipped).toEqual([])
    expect(table.rows).toHaveLength(3)
    expect(table.rows.every((row) => row.videoNodeId === null)).toBe(true)
  })

  it('解析失败时不拆任何东西（不插入、不改画布）', () => {
    reset()
    const parsed = parseScriptDoc('   ')
    expect(parsed.ok).toBe(false)
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })
})
