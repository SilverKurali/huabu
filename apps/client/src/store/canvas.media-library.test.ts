import type { Edge } from '@xyflow/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { saveCanvas, type ModelDto, type OwnedAssetMeta } from '@/api/client'

import { useProjectStore } from '@/project/store'

import { MAX_CANVAS_NODES } from './canvasBudget'
import {
  canvasBinding,
  useCanvasStore,
  type CanvasBinding,
  type CanvasGroup,
  type CanvasNode,
  type LibraryInsertItem,
} from './canvas'

/**
 * 素材中心批量插入的 store 合同。
 *
 * 这些测试只碰 store：不联网（api/client 全部 mock）、不渲染 UI。
 * 关注点是"要么整批进画布并只留一条历史，要么一个字节都不写"。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
  uploadImage: vi.fn(),
  uploadAudio: vi.fn(),
  uploadVideo: vi.fn(),
  validateAssets: vi.fn(async () => []),
}))

/** 身份固定成一台服务器上的一个账号；用例里直接改 userId 模拟换账号 */
const ME = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('./identity', async (original) => ({
  ...await original<typeof import('./identity')>(),
  currentIdentity: () => ME,
}))

const node = (
  id: string,
  kind: CanvasNode['data']['kind'] = 'text',
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({
  id, type: kind, position, data: { kind, title: id, status: 'idle', ...patch },
})

const link = (source: string, target: string): Edge => ({
  id: `edge-${source}-${target}`, source, target,
})

const group = (id: string, memberIds: string[]): CanvasGroup => ({
  id, name: id, x: 0, y: 0, w: 420, h: 440, memberIds,
})

/** 一张"已经有内容"的画布：两个节点（其中一个带已生成素材）、一条边、一个分组 */
function reset(patch: { nodes?: CanvasNode[]; edges?: Edge[]; groups?: CanvasGroup[] } = {}) {
  useCanvasStore.setState({
    nodes: patch.nodes ?? [
      node('a', 'text', {}, { x: 40, y: 60 }),
      // 已有节点都带着"面板早就补好的"模型：这也是线上真实状态，
      // 否则发布新目录会被判成"会改写旧节点"而整批拒绝（那是另一个用例专门测的）
      node('img', 'image', { assetId: 'old-asset', status: 'succeeded', modelId: 'img-a' }, { x: 480, y: 60 }),
    ],
    edges: patch.edges ?? [link('a', 'img')],
    groups: patch.groups ?? [group('g1', ['a', 'img'])],
    canvasId: 'canvas', version: 3, viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false, saveStatus: 'saved', saveError: '', saveAttempts: 0, conflict: null,
    conflictBackup: null, conflictResolution: null, draftStatus: 'idle', draftError: '',
    draftOffer: null, canUndo: false, canRedo: false, clipboard: null,
    models: [], modelsLoaded: false, connectionNotice: '',
  })
  // 历史与世代在 beginSession 时重置（这里借用它的语义，和 canvas.test.ts 一致）
  useCanvasStore.getState().beginSession()
  // 导航目标必须指向同一张图：插入前会连"导航目标"一起核对（切图时画布 id 先变、
  // 旧图随后才卸载，只比绑定挡不住那段间隙）
  useProjectStore.setState({ canvasId: 'canvas' })
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas', name: '画布', version: 4, viewport: {}, nodes: [], edges: [], groups: [],
  } as never)
  reset()
})

afterEach(() => {
  // 换账号的用例要把身份改回来，避免影响后续用例
  ME.userId = 'user-a'
})

const binding = (): CanvasBinding => {
  const bind = canvasBinding()
  if (!bind) throw new Error('测试缺少画布绑定')
  return bind
}

const item = (
  assetId: string,
  kind: LibraryInsertItem['kind'] = 'image',
  label?: string,
): LibraryInsertItem => ({ assetId, kind, label: label ?? `${assetId}.png` })

const proof = (assetId: string, kind: string): OwnedAssetMeta => ({ id: assetId, kind })

/** 造一批"勾选顺序固定、三类型轮转"的素材与其归属证明 */
function batch(count: number): { items: LibraryInsertItem[]; proofs: OwnedAssetMeta[] } {
  const kinds: LibraryInsertItem['kind'][] = ['image', 'audio', 'video']
  const items = Array.from({ length: count }, (_, i) => item(`asset-${i + 1}`, kinds[i % 3], `素材 ${i + 1}`))
  return { items, proofs: items.map((one) => proof(one.assetId, one.kind)) }
}

/** 与 PromptPanel 同一套选择规则的模型目录：价格升序、同价按 id 升序，音频带音色 */
const CATALOG: ModelDto[] = [
  { id: 'img-b', provider: 'mock', display_name: '图片 B', kind: 'image', credit_rate: 5, supports_reference: true },
  { id: 'img-a', provider: 'mock', display_name: '图片 A', kind: 'image', credit_rate: 1, supports_reference: true },
  { id: 'vid-a', provider: 'mock', display_name: '视频 A', kind: 'video', credit_rate: 2, supports_reference: false },
  {
    id: 'aud-a', provider: 'mock', display_name: '音频 A', kind: 'audio', credit_rate: 1, supports_reference: false,
    voices: [{ id: 'voice-1', label: '清亮' }, { id: 'voice-2', label: '低沉' }],
  },
]

const insert = (
  items: LibraryInsertItem[],
  proofs: OwnedAssetMeta[],
  origin?: { x: number; y: number },
  expected: CanvasBinding = binding(),
  models: ModelDto[] = CATALOG,
) => useCanvasStore.getState().insertLibraryAssets(items, expected, proofs, models, origin)

describe('素材中心批量插入：12 项一次原子落图', () => {
  it('节点数 +12、全部 idle、assetId 与勾选顺序一致，原图/边/分组一个都没动', () => {
    const { items, proofs } = batch(12)
    const before = useCanvasStore.getState()
    const beforeNodes = before.nodes

    const result = insert(items, proofs, { x: 0, y: 0 })

    expect(result.ok).toBe(true)
    expect(result.added).toBe(12)
    expect(result.message).toContain('12')

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(beforeNodes.length + 12)
    const added = state.nodes.slice(beforeNodes.length)
    expect(added.map((one) => one.data.assetId)).toEqual(items.map((one) => one.assetId))
    expect(added.map((one) => one.data.kind)).toEqual(items.map((one) => one.kind))
    expect(added.map((one) => one.type)).toEqual(items.map((one) => one.kind))
    // 只允许 idle：不能伪造"已生成成功"
    expect(added.every((one) => one.data.status === 'idle')).toBe(true)
    expect(added.every((one) => one.data.taskId === undefined)).toBe(true)
    // 标签按传入的展示名落到标题上
    expect(added.map((one) => one.data.title)).toEqual(items.map((one) => one.label))

    // 原节点位置与 data 完全没变
    expect(state.nodes.slice(0, beforeNodes.length)).toEqual(beforeNodes)
    // 不新增边、不新增分组：连引用都没换
    expect(state.edges).toBe(before.edges)
    expect(state.groups).toBe(before.groups)
    // store 动作不该写提示、也不该改选中态（提示由调用方负责）
    expect(state.connectionNotice).toBe(before.connectionNotice)
    expect(state.nodes.every((one) => !one.selected)).toBe(true)
    // 与 addNode 一致：标脏等自动保存带走
    expect(state.dirty).toBe(true)
  })

  it('一次撤销移除整批 12 个，再一次重做恢复，原节点自始至终都在', () => {
    const { items, proofs } = batch(12)
    const beforeNodes = useCanvasStore.getState().nodes

    expect(insert(items, proofs, { x: 0, y: 0 }).added).toBe(12)
    expect(useCanvasStore.getState().nodes).toHaveLength(beforeNodes.length + 12)
    expect(useCanvasStore.getState().canUndo).toBe(true)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((one) => one.id)).toEqual(beforeNodes.map((one) => one.id))
    expect(useCanvasStore.getState().canRedo).toBe(true)

    useCanvasStore.getState().redo()
    const restored = useCanvasStore.getState().nodes
    expect(restored).toHaveLength(beforeNodes.length + 12)
    expect(restored.slice(beforeNodes.length).map((one) => one.data.assetId))
      .toEqual(items.map((one) => one.assetId))
  })

  it('落点在旧图最右侧 80px 之后，横向按 420 排列，不覆盖任何旧内容', () => {
    const { items, proofs } = batch(3)
    const before = useCanvasStore.getState()
    const rightmost = Math.max(
      ...before.nodes.map((one) => one.position.x + (one.measured?.width ?? 350)),
      ...before.groups.map((one) => one.x + one.w),
    )
    const minY = Math.min(...before.nodes.map((one) => one.position.y))

    insert(items, proofs)

    const added = useCanvasStore.getState().nodes.slice(before.nodes.length)
    expect(added[0].position.x).toBe(rightmost + 80)
    expect(added[0].position.x).toBeGreaterThanOrEqual(rightmost + 80)
    expect(added.map((one) => one.position.x)).toEqual([
      rightmost + 80,
      rightmost + 80 + 420,
      rightmost + 80 + 840,
    ])
    // 没给 origin 时 y 跟既有节点最小 y 走
    expect(added.every((one) => one.position.y === minY)).toBe(true)
  })

  it('空画布用传入的 origin 定位，y 也取 origin 的 y', () => {
    reset({ nodes: [], edges: [], groups: [] })
    const { items, proofs } = batch(2)

    expect(insert(items, proofs, { x: 123, y: 456 }).added).toBe(2)
    expect(useCanvasStore.getState().nodes.map((one) => one.position)).toEqual([
      { x: 123, y: 456 },
      { x: 543, y: 456 },
    ])
  })
})

describe('绑定复核：窗口打开后上下文变了就整批零写', () => {
  const expectZeroWrite = (result: { ok: boolean; added: number; message?: string }, nodes: CanvasNode[]) => {
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(result.message).toBeTruthy()
    expect(useCanvasStore.getState().nodes).toBe(nodes)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  }

  it('切了画布（loadFromServer 换 canvasId）', () => {
    const { items, proofs } = batch(2)
    const expected = binding()
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'other', name: 'B', version: 2, viewport: {}, nodes: [], edges: [],
    })
    const nodes = useCanvasStore.getState().nodes
    const result = insert(items, proofs, { x: 0, y: 0 }, expected)
    expectZeroWrite(result, nodes)
    expect(result.message).toContain('已变化')
  })

  it('重新登录（beginSession 提升世代）', () => {
    const { items, proofs } = batch(2)
    const expected = binding()
    useCanvasStore.getState().beginSession()
    expectZeroWrite(insert(items, proofs, { x: 0, y: 0 }, expected), useCanvasStore.getState().nodes)
  })

  it('导航目标已经换到别的画布（旧图还没卸载的间隙）', () => {
    const { items, proofs } = batch(2)
    const expected = binding()
    // 画布 store 里仍是这张图、世代也没变，只是导航意图已经离开
    useProjectStore.setState({ canvasId: 'canvas-b' })
    expectZeroWrite(insert(items, proofs, { x: 0, y: 0 }, expected), useCanvasStore.getState().nodes)
  })

  it('换了账号（同一个 canvasId，userId 变了）', () => {
    const { items, proofs } = batch(2)
    const expected = binding()
    ME.userId = 'user-b'
    expectZeroWrite(insert(items, proofs, { x: 0, y: 0 }, expected), useCanvasStore.getState().nodes)
  })
})

describe('归属/类型/条数核对：任何一条不满足都零写', () => {
  it('validatedAssets 缺一项', () => {
    const { items, proofs } = batch(3)
    const nodes = useCanvasStore.getState().nodes
    const result = insert(items, proofs.slice(0, 2))
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(result.message).toContain('归属校验')
    expect(useCanvasStore.getState().nodes).toBe(nodes)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('id 命中但 kind 变了（image 变 audio）', () => {
    const nodes = useCanvasStore.getState().nodes
    const result = insert([item('asset-1', 'image')], [proof('asset-1', 'audio')])
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(useCanvasStore.getState().nodes).toBe(nodes)
  })

  it('item 的 kind 不是图片/音频/视频', () => {
    const nodes = useCanvasStore.getState().nodes
    const weird = [{ assetId: 'asset-1', kind: 'text', label: 'x' } as unknown as LibraryInsertItem]
    const result = insert(weird, [proof('asset-1', 'text')])
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(useCanvasStore.getState().nodes).toBe(nodes)
  })

  it('0 项与 13 项都拒绝，且提示里说明上限', () => {
    const nodes = useCanvasStore.getState().nodes
    expect(insert([], []).ok).toBe(false)
    expect(useCanvasStore.getState().nodes).toBe(nodes)

    const { items, proofs } = batch(13)
    const result = insert(items, proofs)
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(result.message).toContain('12')
    expect(useCanvasStore.getState().nodes).toBe(nodes)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('同一 assetId 重复勾选只插一次，顺序按首次出现', () => {
    const items = [
      item('asset-b', 'audio', 'B'),
      item('asset-a', 'image', 'A'),
      item('asset-b', 'audio', 'B'),
    ]
    const proofs = [proof('asset-a', 'image'), proof('asset-b', 'audio')]
    const before = useCanvasStore.getState().nodes.length

    const result = insert(items, proofs)
    expect(result.ok).toBe(true)
    expect(result.added).toBe(2)
    const added = useCanvasStore.getState().nodes.slice(before)
    expect(added.map((one) => one.data.assetId)).toEqual(['asset-b', 'asset-a'])
    expect(added.map((one) => one.data.title)).toEqual(['B', 'A'])
  })
})

describe('标签与预算', () => {
  it('label 按 Unicode 码点截断到 128，空/纯空白回退默认标题', () => {
    const long = `${'素'.repeat(120)}${'😀'.repeat(20)}`
    expect(Array.from(long)).toHaveLength(140)
    const items = [
      item('asset-1', 'image', long),
      item('asset-2', 'audio', '   '),
      item('asset-3', 'video', ''),
    ]
    const proofs = [proof('asset-1', 'image'), proof('asset-2', 'audio'), proof('asset-3', 'video')]
    const before = useCanvasStore.getState().nodes.length

    expect(insert(items, proofs).added).toBe(3)

    const [first, second, third] = useCanvasStore.getState().nodes.slice(before)
    expect(Array.from(first.data.title)).toHaveLength(128)
    expect(first.data.title).toBe(`${'素'.repeat(120)}${'😀'.repeat(8)}`)
    // 按码点截断而不是按 UTF-16 码元：emoji 不会被劈成半个
    expect(first.data.title.length).toBe(136)
    expect(second.data.title).toBe('音频节点')
    expect(third.data.title).toBe('视频节点')
  })

  it('接近节点上限时整批拒绝且零写（不产生可撤销的半批）', () => {
    const bulk = Array.from(
      { length: MAX_CANVAS_NODES - 5 },
      (_, i) => node(`tail-${i}`, 'text', {}, { x: i * 10, y: 0 }),
    )
    reset({ nodes: bulk, edges: [], groups: [] })
    const { items, proofs } = batch(12)
    const nodes = useCanvasStore.getState().nodes

    const result = insert(items, proofs)
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(result.message).toContain('上限')
    expect(useCanvasStore.getState().nodes).toBe(nodes)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})

describe('历史合并窗口', () => {
  it('插入会清掉输入合并窗口：紧接着改 prompt 另起一条历史，不并进这次插入', () => {
    // 先在既有节点上打字：占住"提示词连续输入"的合并窗口（同一节点、1.5 秒内）
    useCanvasStore.getState().updateNodeData('img', { prompt: '键入 A' })
    const before = useCanvasStore.getState().nodes.length
    const { items, proofs } = batch(1)
    expect(insert(items, proofs, { x: 0, y: 0 }).added).toBe(1)

    // 插入后立刻继续在同一个节点打字：合并窗口若没被清掉，这一步不会入栈
    useCanvasStore.getState().updateNodeData('img', { prompt: '键入 B' })
    expect(useCanvasStore.getState().nodes.find((one) => one.id === 'img')?.data.prompt).toBe('键入 B')

    // 第一步只退回这次打字：插入的节点还在，提示词回到"键入 A"
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(before + 1)
    expect(useCanvasStore.getState().nodes.find((one) => one.id === 'img')?.data.prompt).toBe('键入 A')

    // 再退一步才移除整批插入
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(before)
  })
})

describe('默认模型/音色预填：与 PromptPanel 的选择规则一致', () => {
  const addedNodes = () => useCanvasStore.getState().nodes.filter((n) => n.id.startsWith('image-')
    || n.id.startsWith('audio-') || n.id.startsWith('video-'))

  it('按 credit_rate 升序取第一个模型（同价再按 id），音频同时预填首个音色', () => {
    const { items, proofs } = batch(3)
    const result = insert(items, proofs, { x: 0, y: 0 })
    expect(result.ok).toBe(true)

    const [image, audio, video] = addedNodes()
    // img-a(1) 比 img-b(5) 便宜，所以是 img-a；图片没有音色列表，不写 voice
    expect(image.data.modelId).toBe('img-a')
    expect(image.data.voice).toBeUndefined()
    // 音频：价格同为 1，只有一条音频模型；音色取 voices[0]
    expect(audio.data.modelId).toBe('aud-a')
    expect(audio.data.voice).toBe('voice-1')
    expect(video.data.modelId).toBe('vid-a')
    expect(video.data.voice).toBeUndefined()
  })

  it('同一模型有多个供应商时用 uid（与面板同一个表达式）', () => {
    const catalog: ModelDto[] = [
      { uid: 'uid-a', id: 'shared', provider: 'p1', display_name: 'A', kind: 'image', credit_rate: 3, supports_reference: true },
      { uid: 'uid-b', id: 'shared', provider: 'p2', display_name: 'B', kind: 'image', credit_rate: 0, supports_reference: true },
      // 已有节点用的模型（目录里保留它，本轮才只测"新节点选谁"）
      { id: 'img-a', provider: 'mock', display_name: '基础', kind: 'image', credit_rate: 8, supports_reference: true },
    ]
    insert([item('x1', 'image')], [proof('x1', 'image')], { x: 0, y: 0 }, binding(), catalog)
    const node = useCanvasStore.getState().nodes.find((n) => n.id.startsWith('image-'))
    expect(node?.data.modelId).toBe('uid-b')
  })

  it('目录里没有该类型模型时什么都不填，绝不虚构模型 id 或音色', () => {
    const catalog: ModelDto[] = [
      { id: 'img-a', provider: 'mock', display_name: 'A', kind: 'image', credit_rate: 1, supports_reference: true },
    ]
    insert(
      [item('i1', 'image'), item('a1', 'audio'), item('v1', 'video')],
      [proof('i1', 'image'), proof('a1', 'audio'), proof('v1', 'video')],
      { x: 0, y: 0 }, binding(), catalog,
    )
    const nodes = useCanvasStore.getState().nodes.filter((n) => n.id !== 'a' && n.id !== 'img')
    const audio = nodes.find((n) => n.type === 'audio')
    const video = nodes.find((n) => n.type === 'video')
    expect(audio?.data.modelId).toBeUndefined()
    expect(audio?.data.voice).toBeUndefined()
    expect(video?.data.modelId).toBeUndefined()
    expect(video?.data.voice).toBeUndefined()
  })

  it('预填的目录会同步发布到 store，面板挂载时看到的就是这一份', () => {
    useCanvasStore.setState({ models: [], modelsLoaded: false })
    const { items, proofs } = batch(1)
    insert(items, proofs, { x: 0, y: 0 })
    expect(useCanvasStore.getState().models).toEqual(CATALOG)
    expect(useCanvasStore.getState().modelsLoaded).toBe(true)
  })
})

describe('不动旧节点：目录变化会改写已有节点时整批拒绝', () => {
  const expectZeroWrite = (result: { ok: boolean; added: number; message?: string }, nodes: CanvasNode[]) => {
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(result.message).toBeTruthy()
    expect(useCanvasStore.getState().nodes).toBe(nodes)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  }

  it('新目录里没有已有节点用的模型 → 拒绝加入，旧节点一个字段都不动', () => {
    const before = useCanvasStore.getState()
    const images = before.nodes.filter((node) => node.data.kind === 'image')
    expect(images).toHaveLength(1)
    const oldNode = images[0]
    expect(oldNode.data.modelId).toBe('img-a')

    // 后台把 img-a 下架，只剩另一条更便宜的新模型：发布这份目录会让旧节点被面板改写
    const catalog: ModelDto[] = [
      { id: 'img-new', provider: 'mock', display_name: '新图', kind: 'image', credit_rate: 1, supports_reference: true },
    ]
    const { items, proofs } = batch(2)
    const result = insert(items, proofs, { x: 0, y: 0 }, binding(), catalog)

    expectZeroWrite(result, before.nodes)
    expect(result.message).toContain('刷新')
    // 旧节点的模型/音色没有被顺手改掉，store 里的目录也没被发布
    expect(useCanvasStore.getState().nodes.find((node) => node.id === oldNode.id)?.data)
      .toEqual(oldNode.data)
    expect(useCanvasStore.getState().models).toEqual([])
  })

  it('旧节点本来就已经会被改写（当前目录下就不合法）时不算本次的账', () => {
    // 当前目录已经加载但没有这条模型：面板早就会改写它，R7 不该因此被拒
    useCanvasStore.setState({
      models: [{ id: 'img-new', provider: 'mock', display_name: '新图', kind: 'image', credit_rate: 1, supports_reference: true }],
      modelsLoaded: true,
    })
    const { items, proofs } = batch(2)
    const result = insert(items, proofs, { x: 0, y: 0 })
    expect(result.ok).toBe(true)
    expect(useCanvasStore.getState().nodes).toHaveLength(4)
  })

  it('目录里保住了旧节点的模型时照常加入，旧节点不动', () => {
    const oldNode = useCanvasStore.getState().nodes.find((node) => node.data.kind === 'image')
    const { items, proofs } = batch(2)
    const result = insert(items, proofs, { x: 0, y: 0 })
    expect(result.ok).toBe(true)
    expect(useCanvasStore.getState().nodes.find((node) => node.id === oldNode?.id)?.data)
      .toEqual(oldNode?.data)
  })
})

describe('转文字节点：只按 TranscribePanel 的真实规则判改写', () => {
  const transcribeNode = (modelId?: string): CanvasNode => ({
    id: 'tr-1',
    type: 'transcribe',
    position: { x: 0, y: 0 },
    data: { kind: 'transcribe', title: '转文字', status: 'idle', ...(modelId ? { modelId } : {}) },
  })
  const withTranscribe: ModelDto[] = [
    { id: 'tr-1', provider: 'mock', display_name: '转写', kind: 'transcribe', credit_rate: 1, supports_reference: false },
    ...CATALOG,
  ]

  it('模型为空 + 新目录里有 transcribe 模型 → 拒绝加入（面板会补默认值）', () => {
    reset({ nodes: [transcribeNode()], edges: [], groups: [] })
    const before = useCanvasStore.getState()
    const result = insert(batch(2).items, batch(2).proofs, { x: 0, y: 0 }, binding(), withTranscribe)
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(result.message).toContain('刷新')
    expect(useCanvasStore.getState().nodes).toBe(before.nodes)
    expect(useCanvasStore.getState().nodes[0].data).toEqual(before.nodes[0].data)
  })

  it('已有非空 transcribe 模型（哪怕新目录里没有它）→ 不误拒绝，面板也不会动它', () => {
    reset({ nodes: [transcribeNode('tr-legacy')], edges: [], groups: [] })
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBe('tr-legacy')
    const result = insert(batch(2).items, batch(2).proofs, { x: 0, y: 0 }, binding(), withTranscribe)
    expect(result.ok).toBe(true)
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBe('tr-legacy')
  })

  it('新目录里没有 transcribe 模型 → 空模型也不拒绝（面板同样不写）', () => {
    reset({ nodes: [transcribeNode()], edges: [], groups: [] })
    const result = insert(batch(2).items, batch(2).proofs, { x: 0, y: 0 }, binding(), CATALOG)
    expect(result.ok).toBe(true)
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBeUndefined()
  })
})

describe('图片节点带参考图：能力筛掉全部图片模型时按面板真实写条件判', () => {
  // 节点里有手动参考图 → 面板只留"支持参考图"的模型；这里给的目录里图片模型全都不支持
  const refNode = (modelId?: string): CanvasNode => ({
    id: 'img-ref',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { kind: 'image', title: '带参考图的图片', status: 'idle', refAssetIds: ['ref-1'], ...(modelId ? { modelId } : {}) },
  })
  const noRefCatalog: ModelDto[] = [
    { id: 'img-noref', provider: 'mock', display_name: '不支持参考图', kind: 'image', credit_rate: 1, supports_reference: false },
  ]

  it('当前模型为空、可用列表也为空：面板直接 return，不误拒绝', () => {
    reset({ nodes: [refNode()], edges: [], groups: [] })
    const result = insert(batch(2).items, batch(2).proofs, { x: 0, y: 0 }, binding(), noRefCatalog)
    expect(result.ok).toBe(true)
    expect(result.added).toBe(2)
    // 目录照常发布，旧节点的模型仍是空的（没人写它）
    expect(useCanvasStore.getState().nodes.find((node) => node.id === 'img-ref')?.data.modelId).toBeUndefined()
    expect(useCanvasStore.getState().models).toEqual(noRefCatalog)
  })

  it('当前有旧模型、可用列表为空：面板会把旧模型清成空，必须拒绝', () => {
    reset({ nodes: [refNode('img-old')], edges: [], groups: [] })
    const before = useCanvasStore.getState()
    const result = insert(batch(2).items, batch(2).proofs, { x: 0, y: 0 }, binding(), noRefCatalog)
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(result.message).toContain('刷新')
    expect(useCanvasStore.getState().nodes).toBe(before.nodes)
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBe('img-old')
    expect(useCanvasStore.getState().models).toEqual([])
  })
})
