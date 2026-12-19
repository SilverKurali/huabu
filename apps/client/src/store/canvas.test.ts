import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, getCanvas, listModels, nodeDataToDto, saveCanvas } from '@/api/client'
import type { ModelDto } from '@/api/client'
import type { GuidedPlan } from '@/canvas/guided/templateSpecs'
import type { StoryboardForm, StoryboardShot } from '@/canvas/storyboard/planner'

import { canvasBinding, isSameBinding, useCanvasStore, type CanvasNode } from './canvas'
import { readDraft } from './draft'
import { currentIdentity } from './identity'
import { RETRY_DELAYS_MS } from './saveState'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(), getCanvas: vi.fn(), listModels: vi.fn(),
}))

/** 身份只影响草稿隔离键；这里固定成一台服务器上的一个账号 */
const ME = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('./identity', async (original) => ({
  ...await original<typeof import('./identity')>(),
  currentIdentity: vi.fn(() => ME),
}))
const n = (id: string, kind: CanvasNode['data']['kind'] = 'text'): CanvasNode => ({
  id, type: kind, position: { x: 0, y: 0 }, data: { kind, title: id, status: 'idle' },
})
const connect = (source: string, target: string) => useCanvasStore.getState().onConnect({ source, target, sourceHandle: null, targetHandle: null })
beforeEach(() => {
  useCanvasStore.setState({ nodes: [n('a'), n('b'), n('c', 'audio')], edges: [], canvasId: 'canvas', dirty: false, groups: [] })
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas', name: '画布', viewport: {}, nodes: [], edges: [], version: 2 })
})
describe('画布连线与持久化', () => {
  it('手动连接拒绝自连、环路和未支持的类型', () => {
    connect('a', 'a')
    expect(useCanvasStore.getState().edges).toHaveLength(0)
    connect('a', 'b'); connect('b', 'a'); connect('c', 'b')
    expect(useCanvasStore.getState().edges.map((e) => [e.source, e.target])).toEqual([['a', 'b']])
  })
  it('Agent 也不能插入循环连接', () => {
    useCanvasStore.getState().applyOperations([{ op: 'connect', source: 'a', target: 'b' }, { op: 'connect', source: 'b', target: 'a' }])
    expect(useCanvasStore.getState().edges).toHaveLength(1)
  })
  it('恢复与再次保存保留视口，不把平移缩放重置', async () => {
    useCanvasStore.getState().loadFromServer({ canvas_id: 'canvas', name: '画布', version: 1,
      viewport: { x: 123, y: -70, zoom: 0.65 }, nodes: [], edges: [], groups: [] })
    await useCanvasStore.getState().save()
    expect(vi.mocked(saveCanvas).mock.calls[0][1].viewport).toEqual({ x: 123, y: -70, zoom: 0.65 })
  })
  it('生成前保存失败会抛出，防止生成未保存的拓扑', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('模拟保存失败'))
    await expect(useCanvasStore.getState().flushSave()).rejects.toThrow('模拟保存失败')
  })
  it('不同画布的新节点 id 不冲突', () => {
    const empty = { canvas_id: 'first', name: '画布', version: 1, viewport: {}, nodes: [], edges: [] }
    useCanvasStore.getState().loadFromServer(empty)
    const first = useCanvasStore.getState().addNode('image', { x: 0, y: 0 })
    useCanvasStore.getState().loadFromServer({ ...empty, canvas_id: 'second' })
    const second = useCanvasStore.getState().addNode('image', { x: 0, y: 0 })
    expect(second).not.toBe(first)
  })
  it('分组成员移出最初的矩形后，刷新仍保留分组', () => {
    useCanvasStore.getState().loadFromServer({ canvas_id: 'canvas', name: '画布', version: 1, viewport: {},
      nodes: [{ id: 'a', kind: 'text', title: 'A', x: 3000, y: 3000, status: 'idle', params: {} }], edges: [],
      groups: [{ id: 'group', name: '分组', x: 0, y: 0, w: 500, h: 500, member_ids: ['a'] }] })
    expect(useCanvasStore.getState().groups.map((g) => g.memberIds)).toEqual([['a']])
  })
  it('自动保存和生成前保存串行使用最新版本，不能制造自身冲突', async () => {
    let finish!: (state: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const first = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))
    const second = useCanvasStore.getState().flushSave()
    expect(saveCanvas).toHaveBeenCalledTimes(1)
    finish({ canvas_id: 'canvas', name: '画布', viewport: {}, nodes: [], edges: [], version: 8 })
    await Promise.all([first, second])
    expect(vi.mocked(saveCanvas).mock.calls[1][1].version).toBe(8)
  })
  it('A画布迟到的保存响应不能改写B画布版本', async () => {
    let finish!: (state: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const pending = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))
    useCanvasStore.getState().loadFromServer({ canvas_id: 'other', name: 'B', version: 20, viewport: {}, nodes: [], edges: [] })
    finish({ canvas_id: 'canvas', name: 'A', viewport: {}, nodes: [], edges: [], version: 9 })
    await pending
    expect(useCanvasStore.getState().version).toBe(20)
    expect(useCanvasStore.getState().canvasId).toBe('other')
  })
  it('切画布后的保存只写新画布，绝不把B的数据塞给A', async () => {
    let finish!: (state: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const first = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))
    useCanvasStore.getState().loadFromServer({ canvas_id: 'other', name: 'B', version: 20, viewport: {},
      nodes: [{ id: 'z', kind: 'text', title: 'Z', x: 0, y: 0, status: 'idle', params: {} }], edges: [] })
    const second = useCanvasStore.getState().save()
    finish({ canvas_id: 'canvas', name: 'A', viewport: {}, nodes: [], edges: [], version: 9 })
    await Promise.all([first, second])
    const calls = vi.mocked(saveCanvas).mock.calls
    expect(calls[0][0]).toBe('canvas')
    expect((calls[0][1].nodes as { id: string }[]).map((n) => n.id)).toEqual(['a', 'b', 'c'])
    expect(calls[1][0]).toBe('other')
    expect((calls[1][1].nodes as { id: string }[]).map((n) => n.id)).toEqual(['z'])
  })
  it('A 的排队保存绑定 A 的快照：切到 B 也不丢 A 的新编辑，也不写脏 B', async () => {
    let finish!: (state: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const first = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))
    // A 在第一次保存没返回时又改了内容，并再次请求保存（此时还没切画布）
    useCanvasStore.getState().updateNodeData('a', { prompt: 'A 的新编辑' })
    const second = useCanvasStore.getState().save()
    // 随后切到 B
    useCanvasStore.getState().loadFromServer({ canvas_id: 'other', name: 'B', version: 20, viewport: {},
      nodes: [{ id: 'z', kind: 'text', title: 'Z', x: 0, y: 0, status: 'idle', params: {} }], edges: [] })
    finish({ canvas_id: 'canvas', name: 'A', viewport: {}, nodes: [], edges: [], version: 9 })
    await Promise.all([first, second])
    const calls = vi.mocked(saveCanvas).mock.calls
    expect(calls).toHaveLength(2)
    // 第二次仍然是 A，带着排队期间的新编辑，并且串行续写拿到的版本号是 9
    expect(calls[1][0]).toBe('canvas')
    expect(calls[1][1].version).toBe(9)
    const savedNodes = calls[1][1].nodes as { id: string; params: { prompt?: string } }[]
    expect(savedNodes.find((n) => n.id === 'a')?.params.prompt).toBe('A 的新编辑')
    // B 的数据和版本完全不受影响
    expect(useCanvasStore.getState().canvasId).toBe('other')
    expect(useCanvasStore.getState().version).toBe(20)
    expect(useCanvasStore.getState().nodes.map((n) => n.id)).toEqual(['z'])
  })
  it('保存过程中产生的新编辑仍然保持脏，等下一次保存带走', async () => {
    let finish!: (state: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const pending = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))
    useCanvasStore.getState().updateNodeData('a', { prompt: '运行中又改了' })
    finish({ canvas_id: 'canvas', name: '画布', viewport: {}, nodes: [], edges: [], version: 5 })
    await pending
    expect(useCanvasStore.getState().version).toBe(5)
    expect(useCanvasStore.getState().dirty).toBe(true)
  })
  it('恢复画布时带回仍在运行的任务 id，供面板继续轮询', () => {
    useCanvasStore.getState().loadFromServer({ canvas_id: 'canvas', name: '画布', version: 3, viewport: {}, edges: [],
      nodes: [{ id: 'image', kind: 'image', title: '图', x: 0, y: 0, status: 'queued', params: {}, task_id: 'task-1' }] })
    const restored = useCanvasStore.getState().nodes[0]
    expect(restored.data.taskId).toBe('task-1')
    expect(restored.data.status).toBe('queued')
  })
  it('没有在跑的任务却存着 queued/running 的节点恢复成 idle，否则永远不能再生成', () => {
    useCanvasStore.getState().loadFromServer({ canvas_id: 'canvas', name: '画布', version: 4, viewport: {}, edges: [],
      nodes: [
        { id: 'a', kind: 'image', title: 'A', x: 0, y: 0, status: 'queued', params: {} },
        { id: 'b', kind: 'image', title: 'B', x: 0, y: 0, status: 'running', params: {} },
      ] })
    expect(useCanvasStore.getState().nodes.map((n) => n.data.status)).toEqual(['idle', 'idle'])
  })
  it('刷新时安全解析并去重版本，顶层不是新资产时尊重有效选择', () => {
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas', name: '画布', version: 4, viewport: {}, edges: [],
      nodes: [{
        id: 'a', kind: 'image', title: 'A', x: 0, y: 0, status: 'succeeded',
        asset_id: 'asset-v2',
        params: {
          selected_asset_id: 'asset-v1',
          result_versions: [
            { asset_id: 'asset-v1', task_id: 'task-1', created_at: new Date(10).toISOString() },
            { asset_id: 'asset-v1', task_id: 'duplicate' },
            null,
            { asset_id: '' },
            { asset_id: 'asset-v2', created_at: Number.NaN },
          ],
        },
      }],
    } as never)

    const data = useCanvasStore.getState().nodes[0].data
    expect(data.assetId).toBe('asset-v1')
    expect(data.resultVersions).toEqual([
      { assetId: 'asset-v1', taskId: 'task-1', createdAt: 10 },
      { assetId: 'asset-v2' },
    ])
  })
  it('刷新遇到顶层新 asset 时补历史并优先选中，老数据保持单版本', () => {
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas', name: '画布', version: 4, viewport: {}, edges: [],
      nodes: [{
        id: 'a', kind: 'image', title: 'A', x: 0, y: 0, status: 'succeeded',
        asset_id: 'asset-v3',
        params: {
          selected_asset_id: 'asset-v1',
          result_versions: [{ asset_id: 'asset-v1' }, { asset_id: 'asset-v2' }],
        },
      }],
    } as never)
    let data = useCanvasStore.getState().nodes[0].data
    expect(data.assetId).toBe('asset-v3')
    expect(data.resultVersions?.map((version) => version.assetId)).toEqual([
      'asset-v1', 'asset-v2', 'asset-v3',
    ])

    useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas', name: '画布', version: 5, viewport: {}, edges: [],
      nodes: [{
        id: 'a', kind: 'image', title: 'A', x: 0, y: 0, status: 'succeeded', params: {},
        asset_id: 'legacy-asset',
      }],
    })
    data = useCanvasStore.getState().nodes[0].data
    expect(data.assetId).toBe('legacy-asset')
    expect(data.resultVersions).toEqual([{ assetId: 'legacy-asset' }])
  })
  it('保存 DTO 带完整版本、任务时间和当前选择', () => {
    const dto = nodeDataToDto('a', { x: 0, y: 0 }, {
      kind: 'image', title: 'A', status: 'succeeded', assetId: 'asset-v1',
      resultVersions: [
        { assetId: 'asset-v1', taskId: 'task-1', createdAt: 10 },
        { assetId: 'asset-v2', taskId: 'task-2', createdAt: 20 },
      ],
    })
    expect(dto.asset_id).toBe('asset-v1')
    expect(dto.params.selected_asset_id).toBe('asset-v1')
    expect(dto.params.result_versions).toEqual([
      { asset_id: 'asset-v1', task_id: 'task-1', created_at: new Date(10).toISOString() },
      { asset_id: 'asset-v2', task_id: 'task-2', created_at: new Date(20).toISOString() },
    ])
  })
  it('无效 Date 的有限数值不会导致版本序列化抛错，只省略 created_at', () => {
    let dto: ReturnType<typeof nodeDataToDto> | undefined
    expect(() => {
      dto = nodeDataToDto('a', { x: 0, y: 0 }, {
        kind: 'image', title: 'A', status: 'succeeded', assetId: 'asset-v1',
        resultVersions: [
          { assetId: 'asset-v1', createdAt: 1e20 },
          { assetId: 'asset-v2', createdAt: 10 },
        ],
      })
    }).not.toThrow()
    expect(dto?.params.result_versions).toEqual([
      { asset_id: 'asset-v1' },
      { asset_id: 'asset-v2', created_at: new Date(10).toISOString() },
    ])
  })
})

const serverState = (patch: Record<string, unknown> = {}) => ({
  canvas_id: 'canvas', name: '画布', version: 7,
  viewport: { x: 0, y: 0, zoom: 1 },
  nodes: [{ id: 'srv', kind: 'text', title: '服务器节点', x: 0, y: 0, status: 'idle', params: {} }],
  edges: [], groups: [],
  ...patch,
})

function resetSaveState() {
  useCanvasStore.setState({
    saveStatus: 'saved', saveError: '', saveAttempts: 0,
    conflict: null, conflictBackup: null,
    draftStatus: 'idle', draftError: '', draftOffer: null,
  })
  vi.mocked(currentIdentity).mockReturnValue(ME)
  localStorage.clear()
}

describe('保存失败的可见错误与有界重试', () => {
  beforeEach(() => {
    resetSaveState()
    vi.mocked(getCanvas).mockReset()
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('失败时给出错误、保留本地编辑，并按退避自动重试成功后恢复', async () => {
    vi.useFakeTimers()
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('断网了'))
    await useCanvasStore.getState().save()

    const failed = useCanvasStore.getState()
    expect(failed.saveStatus).toBe('error')
    expect(failed.saveError).toContain('断网了')
    expect(failed.saveAttempts).toBe(1)
    // 本地编辑必须原样保留，不能被失败清掉或回滚
    expect(failed.dirty).toBe(true)
    expect(failed.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])

    vi.mocked(saveCanvas).mockResolvedValueOnce(serverState() as never)
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0])
    expect(saveCanvas).toHaveBeenCalledTimes(2)
    expect(useCanvasStore.getState().saveStatus).toBe('saved')
    expect(useCanvasStore.getState().saveAttempts).toBe(0)
    expect(useCanvasStore.getState().saveError).toBe('')
  })

  it('连续失败按 2s/5s/15s/30s/60s 退避，超过上限停手等人工重试', async () => {
    vi.useFakeTimers()
    vi.mocked(saveCanvas).mockRejectedValue(new Error('还是不通'))
    await useCanvasStore.getState().save()
    expect(saveCanvas).toHaveBeenCalledTimes(1)

    for (const delay of RETRY_DELAYS_MS) {
      await vi.advanceTimersByTimeAsync(delay)
    }
    expect(saveCanvas).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(saveCanvas).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length)
    expect(useCanvasStore.getState().saveStatus).toBe('error')

    // 自动重试停了，但手动重试仍然可用
    vi.mocked(saveCanvas).mockResolvedValueOnce(serverState() as never)
    await useCanvasStore.getState().retrySave()
    expect(saveCanvas).toHaveBeenCalledTimes(2 + RETRY_DELAYS_MS.length)
    expect(useCanvasStore.getState().saveStatus).toBe('saved')
  })

  it('生成前强制保存失败同样进入错误态，不静默', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('写不进去'))
    await expect(useCanvasStore.getState().flushSave()).rejects.toThrow('写不进去')
    expect(useCanvasStore.getState().saveStatus).toBe('error')
    expect(useCanvasStore.getState().saveError).toContain('写不进去')
  })
})

describe('409 版本冲突保留本地编辑', () => {
  beforeEach(() => {
    resetSaveState()
    vi.mocked(getCanvas).mockReset()
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('冲突时不拉服务器覆盖本地，而是保留本地并把本地快照落成草稿', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new ApiError('version_conflict', '版本冲突', 409))
    await useCanvasStore.getState().save()

    const state = useCanvasStore.getState()
    expect(state.saveStatus).toBe('conflict')
    expect(state.conflict).not.toBeNull()
    expect(getCanvas).not.toHaveBeenCalled()
    expect(state.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])
    expect(state.dirty).toBe(true)
    const draft = readDraft(ME, 'canvas')
    expect(draft?.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])
  })

  it('冲突期间的重试不能悄悄覆盖远端', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new ApiError('version_conflict', '版本冲突', 409))
    await useCanvasStore.getState().save()
    vi.mocked(saveCanvas).mockClear()
    await useCanvasStore.getState().retrySave()
    expect(saveCanvas).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().saveStatus).toBe('conflict')
  })

  it('选择载入服务器版本：先留本地备份，再载入服务器内容', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new ApiError('version_conflict', '版本冲突', 409))
    await useCanvasStore.getState().save()
    vi.mocked(getCanvas).mockResolvedValue(serverState({ version: 9 }) as never)

    await useCanvasStore.getState().resolveConflict('use-server')

    const state = useCanvasStore.getState()
    expect(getCanvas).toHaveBeenCalledWith('canvas')
    expect(state.nodes.map((node) => node.id)).toEqual(['srv'])
    expect(state.conflict).toBeNull()
    expect(state.saveStatus).toBe('saved')
    // 本地内容仍可下载/恢复，不会被静默丢弃
    expect(state.conflictBackup?.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])
    expect(readDraft(ME, 'canvas')?.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])
  })

  it('载入服务器版本后本地备份仍在，直到用户确认丢弃', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new ApiError('version_conflict', '版本冲突', 409))
    await useCanvasStore.getState().save()
    vi.mocked(getCanvas).mockResolvedValue(serverState({ version: 9 }) as never)
    await useCanvasStore.getState().resolveConflict('use-server')

    expect(useCanvasStore.getState().conflictBackup?.nodes.map((node) => node.id))
      .toEqual(['a', 'b', 'c'])
    useCanvasStore.getState().clearConflictBackup()
    expect(useCanvasStore.getState().conflictBackup).toBeNull()
  })

  it('选择以本地为准：用最新服务器版本号重写本地内容，不反向替换本地', async () => {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new ApiError('version_conflict', '版本冲突', 409))
    await useCanvasStore.getState().save()
    vi.mocked(getCanvas).mockResolvedValue(serverState({ version: 11 }) as never)
    vi.mocked(saveCanvas).mockResolvedValueOnce(serverState({ version: 12 }) as never)

    await useCanvasStore.getState().resolveConflict('keep-local')

    const body = vi.mocked(saveCanvas).mock.calls.at(-1)![1]
    expect(body.version).toBe(11)
    expect((body.nodes as { id: string }[]).map((node) => node.id)).toEqual(['a', 'b', 'c'])
    const state = useCanvasStore.getState()
    expect(state.saveStatus).toBe('saved')
    expect(state.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('本机草稿与恢复', () => {
  beforeEach(() => {
    resetSaveState()
    vi.mocked(getCanvas).mockReset()
  })

  it('按当前身份与画布写下草稿，如实报告已写', () => {
    useCanvasStore.getState().writeDraftNow()
    expect(useCanvasStore.getState().draftStatus).toBe('written')
    expect(readDraft(ME, 'canvas')?.nodes).toHaveLength(3)
  })

  it('身份不明时不写共享键，明确告知本机备份未写入', () => {
    vi.mocked(currentIdentity).mockReturnValueOnce(null)
    useCanvasStore.getState().writeDraftNow()
    expect(useCanvasStore.getState().draftStatus).toBe('unavailable')
    expect(useCanvasStore.getState().draftError).toContain('身份')
    expect(Object.keys(localStorage)).toHaveLength(0)
  })

  it('存储写不进去时不谎称已备份', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    useCanvasStore.getState().writeDraftNow()
    spy.mockRestore()
    expect(useCanvasStore.getState().draftStatus).toBe('failed')
    expect(useCanvasStore.getState().draftError).toContain('本机')
    expect(readDraft(ME, 'canvas')).toBeNull()
  })

  it('切换画布后不把上一块画布的本地备份带给新画布', () => {
    const backup = {
      schema: 'huabu.draft/1' as const, canvasId: 'canvas', server: ME.server, userId: ME.userId,
      baseVersion: 3, savedAt: Date.now(), viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [], edges: [], groups: [],
    }
    // 画布 A 的备份，切到 B 之后必须消失
    useCanvasStore.setState({ conflictBackup: backup })
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'other', name: 'B', version: 1, viewport: {}, nodes: [], edges: [],
    } as never)
    expect(useCanvasStore.getState().conflictBackup).toBeNull()

    // 回到自己的画布仍然保留，供用户下载
    useCanvasStore.setState({ conflictBackup: backup })
    useCanvasStore.getState().loadFromServer(serverState({ version: 3 }) as never)
    expect(useCanvasStore.getState().conflictBackup?.canvasId).toBe('canvas')
  })

  it('内容与服务器一致时不打扰，内容不同才提示', () => {
    useCanvasStore.setState({ version: 5 })
    useCanvasStore.getState().writeDraftNow()

    // 草稿里是 a/b/c，服务器是 srv：内容不同，必须提示
    useCanvasStore.getState().loadFromServer(serverState({ version: 5 }) as never)
    expect(useCanvasStore.getState().draftOffer?.draft.canvasId).toBe('canvas')

    // 服务器内容与草稿完全一样（保存成功后场景）：不提示
    useCanvasStore.setState({
      draftOffer: null, version: 5,
      nodes: [n('a'), n('b'), n('c', 'audio')], edges: [], groups: [],
    })
    useCanvasStore.getState().writeDraftNow()
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas', name: '画布', version: 5, viewport: {},
      nodes: [
        { id: 'a', kind: 'text', title: 'a', x: 0, y: 0, status: 'idle', params: {} },
        { id: 'b', kind: 'text', title: 'b', x: 0, y: 0, status: 'idle', params: {} },
        { id: 'c', kind: 'audio', title: 'c', x: 0, y: 0, status: 'idle', params: {} },
      ],
      edges: [], groups: [],
    } as never)
    expect(useCanvasStore.getState().draftOffer).toBeNull()
  })

  it('基线落后于服务器的草稿仍然提供恢复，只标记为旧基线，不偷偷隐藏', () => {
    useCanvasStore.setState({ version: 2 })
    useCanvasStore.getState().writeDraftNow()

    useCanvasStore.getState().loadFromServer(serverState({ version: 6 }) as never)
    const offer = useCanvasStore.getState().draftOffer
    expect(offer).not.toBeNull()
    expect(offer?.stale).toBe(true)
    expect(offer?.blank).toBe(false)
    expect(offer?.draft.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c'])
  })

  it('离线清空画布后的空草稿也提供恢复，并标记为空画布', () => {
    useCanvasStore.setState({ nodes: [], edges: [], groups: [], version: 4 })
    useCanvasStore.getState().writeDraftNow()

    useCanvasStore.getState().loadFromServer(serverState({ version: 4 }) as never)
    const offer = useCanvasStore.getState().draftOffer
    expect(offer?.blank).toBe(true)
    expect(offer?.draft.nodes).toEqual([])
  })

  it('恢复草稿时保留服务器在跑的任务与已生成产物', () => {
    useCanvasStore.setState({ version: 5 })
    useCanvasStore.getState().writeDraftNow()

    useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas', name: '画布', version: 5, viewport: {},
      nodes: [
        { id: 'a', kind: 'text', title: 'a', x: 0, y: 0, status: 'running', params: {}, task_id: 'task-77' },
        { id: 'b', kind: 'text', title: 'b', x: 40, y: 0, status: 'succeeded', params: {}, asset_id: 'asset-new' },
      ],
      edges: [], groups: [],
    } as never)

    useCanvasStore.getState().restoreDraft()
    const restored = useCanvasStore.getState()
    const a = restored.nodes.find((n) => n.id === 'a')!
    const b = restored.nodes.find((n) => n.id === 'b')!
    // 草稿里的 a 是 idle、b 没有产物：执行态必须回到服务器权威
    expect(a.data.status).toBe('running')
    expect(a.data.taskId).toBe('task-77')
    expect(b.data.status).toBe('succeeded')
    expect(b.data.assetId).toBe('asset-new')
    // 位置来自草稿
    expect(b.position.x).toBe(0)
    expect(restored.nodes.map((n) => n.id).sort()).toEqual(['a', 'b', 'c'])
  })

  it('保存成功后清掉本机草稿，下次打开不会误报未同步', async () => {
    useCanvasStore.setState({ version: 5, dirty: true })
    useCanvasStore.getState().writeDraftNow()
    expect(readDraft(ME, 'canvas')).not.toBeNull()

    vi.mocked(saveCanvas).mockResolvedValueOnce(serverState({ version: 6 }) as never)
    await useCanvasStore.getState().save()

    expect(useCanvasStore.getState().dirty).toBe(false)
    expect(readDraft(ME, 'canvas')).toBeNull()
    useCanvasStore.getState().loadFromServer(serverState({ version: 6 }) as never)
    expect(useCanvasStore.getState().draftOffer).toBeNull()
  })

  it('恢复草稿把本地编辑放回画布并标脏等待保存，丢失草稿清掉', () => {
    useCanvasStore.setState({ version: 5 })
    useCanvasStore.getState().writeDraftNow()
    useCanvasStore.getState().loadFromServer(serverState({ version: 5, nodes: [] }) as never)
    expect(useCanvasStore.getState().draftOffer).not.toBeNull()

    useCanvasStore.getState().restoreDraft()
    const restored = useCanvasStore.getState()
    expect(restored.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])
    expect(restored.dirty).toBe(true)
    expect(restored.version).toBe(5)
    expect(restored.draftOffer).toBeNull()
  })
})

describe('旧异步响应不改新画布', () => {
  beforeEach(() => {
    resetSaveState()
    vi.mocked(getCanvas).mockReset()
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('旧画布的保存失败不把新画布标成失败，也不为新画布排重试', async () => {
    let fail!: (error: unknown) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const pending = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'other', name: 'B', version: 3, viewport: {}, edges: [], nodes: [],
    } as never)
    fail(new Error('A 的请求失败'))
    await pending

    const state = useCanvasStore.getState()
    expect(state.canvasId).toBe('other')
    expect(state.saveStatus).not.toBe('error')
    expect(state.saveError).toBe('')
    expect(saveCanvas).toHaveBeenCalledTimes(1)
  })
})

describe('保存快照绑定身份与会话', () => {
  beforeEach(() => {
    resetSaveState()
    vi.mocked(getCanvas).mockReset()
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('身份切换后，排队中的旧快照不会再被新账号发出去', async () => {
    let finish!: (state: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const first = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))

    // 第一 PUT 还没回，用户又改了东西并保存 → 排队
    useCanvasStore.getState().updateNodeData('a', { prompt: 'A 的第二版' })
    const second = useCanvasStore.getState().save()

    // 此时换到同一台服务器上的另一个账号，排队快照绝不能借用新身份发出去
    vi.mocked(currentIdentity).mockReturnValue({ server: ME.server, userId: 'user-b' })
    finish(serverState() as never)
    await Promise.all([first, second])

    expect(saveCanvas).toHaveBeenCalledTimes(1)
  })

  it('旧身份的响应不改新身份的版本与保存状态', async () => {
    let finish!: (state: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const pending = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))

    vi.mocked(currentIdentity).mockReturnValue({ server: ME.server, userId: 'user-b' })
    useCanvasStore.getState().beginSession()
    useCanvasStore.setState({ version: 42 })

    finish(serverState({ version: 7 }) as never)
    await pending

    const state = useCanvasStore.getState()
    expect(state.version).toBe(42)
    expect(state.saveStatus).toBe('saved')
    expect(state.saveError).toBe('')
  })

  it('切号后不替旧画布继续自动重试', async () => {
    vi.useFakeTimers()
    vi.mocked(saveCanvas).mockRejectedValue(new Error('断网'))
    await useCanvasStore.getState().save()
    expect(saveCanvas).toHaveBeenCalledTimes(1)

    vi.mocked(currentIdentity).mockReturnValue({ server: ME.server, userId: 'user-b' })
    useCanvasStore.getState().beginSession()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(saveCanvas).toHaveBeenCalledTimes(1)
  })

  it('切换服务器地址也算换会话，旧排队快照作废', async () => {
    let finish!: (state: Awaited<ReturnType<typeof saveCanvas>>) => void
    vi.mocked(saveCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const first = useCanvasStore.getState().save()
    await vi.waitFor(() => expect(saveCanvas).toHaveBeenCalledTimes(1))
    useCanvasStore.getState().updateNodeData('a', { prompt: '第二版' })
    const second = useCanvasStore.getState().save()

    vi.mocked(currentIdentity).mockReturnValue({ server: 'http://other:8000', userId: ME.userId })
    finish(serverState() as never)
    await Promise.all([first, second])
    expect(saveCanvas).toHaveBeenCalledTimes(1)
  })
})

describe('切画布前的保护', () => {
  beforeEach(() => resetSaveState())

  it('没有未保存内容时直接放行', async () => {
    useCanvasStore.setState({ dirty: false })
    await expect(useCanvasStore.getState().prepareLeaveCanvas()).resolves.toMatchObject({ ok: true })
  })

  it('保存失败但本机草稿写好时允许切换（内容可恢复）', async () => {
    useCanvasStore.setState({ dirty: true })
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('断网'))
    const result = await useCanvasStore.getState().prepareLeaveCanvas()
    expect(result.ok).toBe(true)
    expect(useCanvasStore.getState().draftStatus).toBe('written')
  })

  it('保存失败且本机也写不进去时不允许静默切换', async () => {
    useCanvasStore.setState({ dirty: true })
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('断网'))
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    const result = await useCanvasStore.getState().prepareLeaveCanvas()
    spy.mockRestore()
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('断网')
  })
})

describe('冲突处理后的提示与选择一致', () => {
  beforeEach(() => {
    resetSaveState()
    vi.mocked(getCanvas).mockReset()
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  async function conflict() {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new ApiError('version_conflict', '版本冲突', 409))
    await useCanvasStore.getState().save()
  }

  it('以本地为准后记录的是本地内容已被采用，而不是"载入了服务器版本"', async () => {
    await conflict()
    expect(useCanvasStore.getState().conflictResolution).toBeNull()

    vi.mocked(getCanvas).mockResolvedValue(serverState({ version: 11 }) as never)
    vi.mocked(saveCanvas).mockResolvedValueOnce(serverState({ version: 12 }) as never)
    await useCanvasStore.getState().resolveConflict('keep-local')

    const state = useCanvasStore.getState()
    expect(state.saveStatus).toBe('saved')
    expect(state.conflictResolution).toBe('keep-local')
    expect(state.conflictBackup).not.toBeNull()
  })

  it('载入服务器版本后记录的是服务器内容被采用', async () => {
    await conflict()
    vi.mocked(getCanvas).mockResolvedValue(serverState({ version: 9 }) as never)
    await useCanvasStore.getState().resolveConflict('use-server')

    const state = useCanvasStore.getState()
    expect(state.conflictResolution).toBe('use-server')
    expect(state.nodes.map((n) => n.id)).toEqual(['srv'])
  })

  it('确认丢弃备份后连带清掉选择记录；新冲突重新开始记录', async () => {
    await conflict()
    vi.mocked(getCanvas).mockResolvedValue(serverState({ version: 9 }) as never)
    await useCanvasStore.getState().resolveConflict('use-server')
    useCanvasStore.getState().clearConflictBackup()
    expect(useCanvasStore.getState().conflictResolution).toBeNull()

    await conflict()
    expect(useCanvasStore.getState().conflictResolution).toBeNull()
  })
})

describe('冲突处理绑定会话与世代', () => {
  beforeEach(() => {
    resetSaveState()
    vi.mocked(getCanvas).mockReset()
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  async function conflict() {
    vi.mocked(saveCanvas).mockRejectedValueOnce(new ApiError('version_conflict', '版本冲突', 409))
    await useCanvasStore.getState().save()
    vi.mocked(saveCanvas).mockClear()
  }

  it('延迟的 GET 期间换身份：不得载入服务器内容，也不得发 PUT', async () => {
    await conflict()
    let finish!: (state: Awaited<ReturnType<typeof getCanvas>>) => void
    vi.mocked(getCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))

    const pending = useCanvasStore.getState().resolveConflict('use-server')
    await vi.waitFor(() => expect(getCanvas).toHaveBeenCalledTimes(1))

    vi.mocked(currentIdentity).mockReturnValue({ server: ME.server, userId: 'user-b' })
    useCanvasStore.getState().beginSession()
    finish(serverState({ version: 9 }) as never)
    await pending

    const state = useCanvasStore.getState()
    expect(state.nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])
    expect(saveCanvas).not.toHaveBeenCalled()
    expect(state.conflict).toBeNull()
  })

  it('同一账号重新登录（新世代）同样作废旧 GET 与随后的 PUT', async () => {
    await conflict()
    let finish!: (state: Awaited<ReturnType<typeof getCanvas>>) => void
    vi.mocked(getCanvas).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))

    const pending = useCanvasStore.getState().resolveConflict('keep-local')
    await vi.waitFor(() => expect(getCanvas).toHaveBeenCalledTimes(1))

    useCanvasStore.getState().beginSession()
    finish(serverState({ version: 42 }) as never)
    await pending

    expect(saveCanvas).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().version).not.toBe(42)
    expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(['a', 'b', 'c'])
  })

  it('延迟的 GET 失败时，换过会话就不再污染新会话的错误状态', async () => {
    await conflict()
    let fail!: (error: unknown) => void
    vi.mocked(getCanvas).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }) as never)

    const pending = useCanvasStore.getState().resolveConflict('use-server')
    await vi.waitFor(() => expect(getCanvas).toHaveBeenCalledTimes(1))

    useCanvasStore.getState().beginSession()
    fail(new Error('服务器开小差'))
    await pending

    const state = useCanvasStore.getState()
    expect(state.saveStatus).toBe('saved')
    expect(state.saveError).toBe('')
  })
})

const model = (id: string, patch: Partial<ModelDto> = {}): ModelDto => ({
  id, provider: 'mock', display_name: id, kind: 'image',
  credit_rate: 10, supports_reference: true, ...patch,
})

const guidedPlan = (patch: Partial<GuidedPlan> = {}): GuidedPlan => ({
  ok: true,
  blockers: [],
  nodes: [
    { kind: 'image', title: '场景主图', prompt: '商品：咖啡机', modelId: 'img-1', refAssetIds: ['asset-1'] },
  ],
  links: [],
  prices: [],
  ...patch,
})

const serverCanvas = (canvasId: string) => ({
  canvas_id: canvasId, name: canvasId, version: 1, viewport: {},
  nodes: [], edges: [], groups: [],
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('引导模板的绑定与原子插入', () => {
  beforeEach(() => {
    vi.mocked(listModels).mockReset().mockResolvedValue([model('img-1')])
    useCanvasStore.setState({
      nodes: [], edges: [], groups: [], canvasId: 'canvas', dirty: false,
      models: [], modelsLoaded: false,
    })
  })

  it('缺画布或缺身份时绑定为 null', () => {
    useCanvasStore.setState({ canvasId: null })
    expect(canvasBinding()).toBeNull()

    useCanvasStore.setState({ canvasId: 'canvas' })
    vi.mocked(currentIdentity).mockReturnValueOnce(null)
    expect(canvasBinding()).toBeNull()
  })

  it('切到别的画布再切回来，旧绑定仍然失效', () => {
    const bind = canvasBinding()!
    expect(isSameBinding(bind)).toBe(true)
    useCanvasStore.getState().loadFromServer(serverCanvas('B') as never)
    useCanvasStore.getState().loadFromServer(serverCanvas('canvas') as never)
    // canvasId 又回到原值，但世代变了：不允许旧异步结果落地
    expect(isSameBinding(bind)).toBe(false)
  })

  it('beginSession 让旧绑定失效（重新登录同一账号也算）', () => {
    const bind = canvasBinding()!
    useCanvasStore.getState().beginSession()
    expect(isSameBinding(bind)).toBe(false)
  })

  it('plan.ok=false 时不插图，直接返回原因', () => {
    const result = useCanvasStore.getState().insertGuided(
      guidedPlan({ ok: false, blockers: ['请选择生成模型'], nodes: [] }),
      { x: 0, y: 0 },
      [model('img-1')],
    )
    expect(result).toEqual({ ok: false, added: 0, message: '请选择生成模型' })
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('插入生成新 id、正确连线、初始为 idle 且不写 asset_id，一次撤销复原', () => {
    useCanvasStore.setState({ nodes: [n('keep')], edges: [] })
    const plan = guidedPlan({
      nodes: [
        { kind: 'text', title: '改写画面描述', prompt: '改写：文案', modelId: 'txt-1' },
        { kind: 'image', title: '配图', prompt: '', modelId: 'img-1' },
      ],
      links: [[0, 1]],
    })
    const result = useCanvasStore.getState().insertGuided(plan, { x: 100, y: 50 }, [model('img-1'), model('txt-1', { kind: 'text' })])
    expect(result).toEqual({ ok: true, added: 2 })

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(3)
    const [, first, second] = state.nodes
    expect(first.id).toMatch(/^text-[0-9a-f-]{36}$/)
    expect(second.id).toMatch(/^image-[0-9a-f-]{36}$/)
    expect(first.position).toEqual({ x: 100, y: 50 })
    expect(second.position).toEqual({ x: 520, y: 50 })
    // 只建节点：idle、没有任务、没有产物
    for (const node of [first, second]) {
      expect(node.data.status).toBe('idle')
      expect(node.data.taskId).toBeUndefined()
      expect(node.data.assetId).toBeUndefined()
    }
    expect(first.data.modelId).toBe('txt-1')
    expect(second.data.modelId).toBe('img-1')
    expect(state.edges).toEqual([{ id: `edge-${first.id}-${second.id}`, source: first.id, target: second.id }])
    expect(state.dirty).toBe(true)
    expect(state.connectionNotice).toContain('未生成、未扣费')

    // 一次撤销整体还原
    expect(useCanvasStore.getState().canUndo).toBe(true)
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(['keep'])
    expect(useCanvasStore.getState().edges).toHaveLength(0)
  })

  it('参考素材只写进 ref_asset_ids，不冒充产物', () => {
    useCanvasStore.setState({ nodes: [], edges: [] })
    useCanvasStore.getState().insertGuided(guidedPlan(), { x: 0, y: 0 }, [model('img-1')])
    const node = useCanvasStore.getState().nodes[0]
    expect(node.data.refAssetIds).toEqual(['asset-1'])
    expect(node.data.assetId).toBeUndefined()
  })

  it('合并后超出节点上限时整批拒绝：画布零修改、不留半张图、不新增历史', () => {
    // 先把历史重置成干净基线：beginSession 会 reset 历史，之后"有没有新历史"才可判定
    useCanvasStore.getState().beginSession()
    expect(useCanvasStore.getState().canUndo).toBe(false)

    const many = Array.from({ length: 500 }, (_, i) => n(`n-${i}`))
    useCanvasStore.setState({ nodes: many, edges: [{ id: 'e-keep', source: 'n-0', target: 'n-1' }] })
    const result = useCanvasStore.getState().insertGuided(guidedPlan(), { x: 0, y: 0 }, [model('img-1')])
    expect(result.ok).toBe(false)
    expect(result.message).toContain('超过单画布上限')

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(500)
    expect(state.nodes.some((node) => node.data.title === '场景主图')).toBe(false)
    expect(state.edges.map((edge) => edge.id)).toEqual(['e-keep'])
    // 被拒绝的插入不能留下一条可撤销的历史
    expect(state.canUndo).toBe(false)
    expect(state.canRedo).toBe(false)
  })

  it('插入成功后同步发布校验过的目录', () => {
    const fresh = [model('img-1', { credit_rate: 200 })]
    useCanvasStore.getState().insertGuided(guidedPlan(), { x: 0, y: 0 }, fresh)
    expect(useCanvasStore.getState().models).toEqual(fresh)
    expect(useCanvasStore.getState().modelsLoaded).toBe(true)
  })

  it('插入前发出的 loadModels 晚返回也不会覆盖新目录', async () => {
    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReset().mockImplementationOnce(() => pending.promise)
    const early = useCanvasStore.getState().loadModels()

    const fresh = [model('img-1', { credit_rate: 200 })]
    useCanvasStore.getState().insertGuided(guidedPlan(), { x: 0, y: 0 }, fresh)

    pending.resolve([model('stale')])
    await early
    expect(useCanvasStore.getState().models).toEqual(fresh)
  })

  it('同一账号重新登录（beginSession）后旧目录响应也丢弃', async () => {
    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReset().mockImplementationOnce(() => pending.promise)
    const early = useCanvasStore.getState().loadModels()

    // 身份没变，只有会话世代变了：字符串比较挡不住这种情况
    useCanvasStore.getState().beginSession()
    pending.resolve([model('from-before-relogin')])
    await early
    expect(useCanvasStore.getState().models).toEqual([])
  })

  it('换账号后旧目录响应被丢弃，之后的正常刷新仍然生效', async () => {
    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReset().mockImplementationOnce(() => pending.promise)
    const early = useCanvasStore.getState().loadModels()

    // 换到另一个账号：会话键变了，旧请求的结果不能落到新账号的目录里
    vi.mocked(currentIdentity).mockReturnValue({ server: 'http://test:8000', userId: 'user-b' })
    pending.resolve([model('from-old-account')])
    await early
    expect(useCanvasStore.getState().models).toEqual([])

    vi.mocked(listModels).mockResolvedValueOnce([model('fresh')])
    await useCanvasStore.getState().loadModels()
    expect(useCanvasStore.getState().models.map((m) => m.id)).toEqual(['fresh'])
  })
})

const videoModel = (id: string, patch: Partial<ModelDto> = {}): ModelDto => ({
  id, provider: 'mock', display_name: id, kind: 'video',
  credit_rate: 30, supports_reference: true, ...patch,
})

const shot = (patch: Partial<StoryboardShot> = {}): StoryboardShot => ({
  id: `shot-${Math.random().toString(36).slice(2, 9)}`,
  title: '', prompt: '她推门进来', motion: '', ...patch,
})

const storyboardForm = (patch: Partial<StoryboardForm> = {}): StoryboardForm => ({
  script: '', context: '', mode: 'image', imageModelId: 'img-1', videoModelId: '',
  shots: [shot()], ...patch,
})

describe('分镜创作的绑定与原子插入', () => {
  const image = () => model('img-1', { credit_rate: 120 })
  const video = () => videoModel('vid-1')

  beforeEach(() => {
    vi.mocked(currentIdentity).mockReturnValue(ME)
    useCanvasStore.setState({
      nodes: [], edges: [], groups: [], canvasId: 'canvas', dirty: false,
      models: [], modelsLoaded: false,
    })
  })

  it('缺绑定时不插图：切走再切回来（A→B→A）也认旧绑定失效', () => {
    useCanvasStore.getState().beginSession()
    const bind = canvasBinding()!
    useCanvasStore.getState().loadFromServer(serverCanvas('B') as never)
    useCanvasStore.getState().loadFromServer(serverCanvas('canvas') as never)
    expect(isSameBinding(bind)).toBe(false)

    const result = useCanvasStore.getState().insertStoryboard(
      storyboardForm(), { x: 0, y: 0 }, [image()], bind,
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('画布或账号已变化')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(useCanvasStore.getState().groups).toHaveLength(0)
    // 被拒绝的插入不能把目录也写进去
    expect(useCanvasStore.getState().models).toEqual([])
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('换账号后旧绑定失效（同一张画布也算）', () => {
    const bind = canvasBinding()!
    vi.mocked(currentIdentity).mockReturnValue({ server: 'http://test:8000', userId: 'user-b' })
    const result = useCanvasStore.getState().insertStoryboard(
      storyboardForm(), { x: 0, y: 0 }, [image()], bind,
    )
    expect(result.ok).toBe(false)
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('坏计划整批拒绝，一条历史都不留', () => {
    useCanvasStore.getState().beginSession()
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().insertStoryboard(
      storyboardForm({ imageModelId: '' }), { x: 0, y: 0 }, [image()], bind,
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('请选择图片模型')
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(0)
    expect(state.groups).toHaveLength(0)
    expect(state.canUndo).toBe(false)
    expect(state.models).toEqual([])
  })

  it('两镜头图片+视频：追加 4 节点 2 连线 2 分组，旧内容与位置完全不动', () => {
    const keep = { ...n('keep'), position: { x: 1000, y: 0 } }
    useCanvasStore.setState({
      nodes: [keep],
      edges: [{ id: 'e-keep', source: 'keep', target: 'keep' }],
      groups: [{ id: 'g-keep', name: '旧分组', x: 900, y: 0, w: 500, h: 300, memberIds: ['keep'] }],
    })
    const bind = canvasBinding()!
    const models = [image(), video()]
    const result = useCanvasStore.getState().insertStoryboard(
      storyboardForm({
        mode: 'image-video', videoModelId: 'vid-1', context: '民国巷口，胶片颗粒',
        shots: [shot({ prompt: '她推门进来' }), shot({ prompt: '他抬头' })],
      }),
      { x: 10, y: 20 },
      models,
      bind,
    )
    expect(result.ok).toBe(true)
    expect(result.added).toBe(4)

    const state = useCanvasStore.getState()
    // 旧节点、旧连线、旧分组一字不动（只有"选中与否"这类 UI 状态会随定位反馈变化）
    expect(state.nodes[0]).toMatchObject({ id: 'keep', type: 'text', position: { x: 1000, y: 0 } })
    expect(state.nodes[0].data).toEqual(keep.data)
    expect(state.nodes[0].selected).toBe(false)
    expect(state.edges[0]).toEqual({ id: 'e-keep', source: 'keep', target: 'keep' })
    expect(state.groups[0]).toMatchObject({ id: 'g-keep', memberIds: ['keep'], x: 900, y: 0, w: 500, h: 300 })

    expect(state.nodes).toHaveLength(5)
    expect(state.edges).toHaveLength(3)
    expect(state.groups).toHaveLength(3)

    const added = state.nodes.slice(1)
    expect(added.map((node) => node.type)).toEqual(['image', 'video', 'image', 'video'])
    // 整批落在既有内容最右侧之后 80px（旧分组右边 1400、旧节点右边 1350）
    expect(added[0].position.x).toBe(1400 + 80)
    expect(added[2].position.y - added[0].position.y).toBe(560)
    for (const node of added) {
      expect(node.data.status).toBe('idle')
      expect(node.data.assetId).toBeUndefined()
      expect(node.data.taskId).toBeUndefined()
    }
    expect(added[0].data.prompt).toContain('民国巷口，胶片颗粒')
    expect(added[1].data.prompt).toBe('')
    expect(added[0].data.modelId).toBe('img-1')
    expect(added[1].data.modelId).toBe('vid-1')

    // 每镜头一个分组，成员准确，组内连线
    const [, group1, group2] = state.groups
    expect(group1.memberIds).toEqual([added[0].id, added[1].id])
    expect(group2.memberIds).toEqual([added[2].id, added[3].id])
    expect(state.edges.slice(1).map((edge) => [edge.source, edge.target])).toEqual([
      [added[0].id, added[1].id],
      [added[2].id, added[3].id],
    ])
    expect(state.connectionNotice).toContain('未生成、未扣费')
    expect(state.connectionNotice).toContain('4')

    // 插入成功后同步发布本次复核过的目录
    expect(state.models).toEqual(models)
    expect(state.modelsLoaded).toBe(true)
    expect(state.dirty).toBe(true)
  })

  it('一次撤销移除整批（节点与分组一起），一次重做整体恢复', () => {
    const bind = canvasBinding()!
    useCanvasStore.getState().insertStoryboard(
      storyboardForm({ shots: [shot(), shot()] }), { x: 0, y: 0 }, [image()], bind,
    )
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
    expect(useCanvasStore.getState().groups).toHaveLength(2)
    const ids = useCanvasStore.getState().nodes.map((node) => node.id)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(useCanvasStore.getState().groups).toHaveLength(0)
    expect(useCanvasStore.getState().canRedo).toBe(true)

    useCanvasStore.getState().redo()
    expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(ids)
    expect(useCanvasStore.getState().groups).toHaveLength(2)
  })

  it('合并后超过节点上限：图、历史、目录三者全部零修改', () => {
    useCanvasStore.getState().beginSession()
    const many = Array.from({ length: 499 }, (_, i) => n(`n-${i}`))
    useCanvasStore.setState({ nodes: many, edges: [{ id: 'e-keep', source: 'n-0', target: 'n-1' }] })
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().insertStoryboard(
      storyboardForm({ mode: 'image-video', videoModelId: 'vid-1', shots: [shot(), shot()] }),
      { x: 0, y: 0 },
      [image(), video()],
      bind,
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('超过单画布上限')

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(499)
    expect(state.edges.map((edge) => edge.id)).toEqual(['e-keep'])
    expect(state.groups).toHaveLength(0)
    expect(state.canUndo).toBe(false)
    expect(state.canRedo).toBe(false)
    expect(state.models).toEqual([])
  })

  it('插入前发出的 loadModels 晚返回也不覆盖刚发布的目录', async () => {
    const pending = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReset().mockImplementationOnce(() => pending.promise)
    const early = useCanvasStore.getState().loadModels()
    const bind = canvasBinding()!
    const fresh = [image()]
    useCanvasStore.getState().insertStoryboard(storyboardForm(), { x: 0, y: 0 }, fresh, bind)
    pending.resolve([model('stale')])
    await early
    expect(useCanvasStore.getState().models).toEqual(fresh)
  })

  it('两镜头图片模式只建 2 节点 0 连线，仍按镜头分组', () => {
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().insertStoryboard(
      storyboardForm({ shots: [shot({ title: '开场' }), shot({ title: '' })] }),
      { x: 0, y: 0 },
      [image()],
      bind,
    )
    expect(result).toEqual({ ok: true, added: 2 })
    const state = useCanvasStore.getState()
    expect(state.edges).toHaveLength(0)
    expect(state.groups.map((group) => group.name)).toEqual(['镜头 01 · 开场', '镜头 02'])
    expect(state.nodes.map((node) => node.data.title)).toEqual(['镜头 01 · 开场', '镜头 02'])
    // 插入后选中新批次，方便在画布上直接找到（选中态不算历史）
    expect(state.nodes.every((node) => node.selected)).toBe(true)
  })
})

/** R4：角色参考图必须带本次复核证明，缺证明整批拒绝（不静默降级成无图） */
const REF_UUID = '3f7c5a10-2b4d-4f8e-9a1c-5d6e7f8a9b0c'

describe('角色参考图：第五个参数是本次校验的证明', () => {
  const imageModel = () => model('img-1', { credit_rate: 120, supports_reference: true })
  const videoModelRef = () => videoModel('vid-1')
  const refShot = (patch: Partial<StoryboardShot> = {}): StoryboardShot => ({
    id: `shot-${Math.random().toString(36).slice(2, 9)}`,
    title: '', prompt: '她推门进来', motion: '', ...patch,
  })
  const refForm = (patch: Partial<StoryboardForm> = {}): StoryboardForm => ({
    script: '', context: '', mode: 'image-video', imageModelId: 'img-1', videoModelId: 'vid-1',
    shots: [refShot(), refShot()], referenceAssetId: REF_UUID, ...patch,
  })

  beforeEach(() => {
    vi.mocked(currentIdentity).mockReturnValue(ME)
    useCanvasStore.setState({
      nodes: [], edges: [], groups: [], canvasId: 'canvas', dirty: false,
      models: [], modelsLoaded: false, canUndo: false, canRedo: false,
    })
  })

  it('有图却没有传本次校验证明：整批拒绝，节点/历史/目录零修改', () => {
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().insertStoryboard(
      refForm(), { x: 0, y: 0 }, [imageModel(), videoModelRef()], bind,
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('参考图')
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(0)
    expect(state.groups).toHaveLength(0)
    expect(state.canUndo).toBe(false)
    expect(state.models).toEqual([])
  })

  it('证明里的 id 不精确命中或类型不是 image：同样整批拒绝', () => {
    const bind = canvasBinding()!
    const wrongId = useCanvasStore.getState().insertStoryboard(
      refForm(), { x: 0, y: 0 }, [imageModel(), videoModelRef()], bind,
      [{ id: '9a1c5d6e-7f8a-9b0c-1d2e-3f4a5b6c7d8e', kind: 'image' }],
    )
    expect(wrongId.ok).toBe(false)

    const wrongKind = useCanvasStore.getState().insertStoryboard(
      refForm(), { x: 0, y: 0 }, [imageModel(), videoModelRef()], bind,
      [{ id: REF_UUID, kind: 'audio' }],
    )
    expect(wrongKind.ok).toBe(false)

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(0)
    expect(state.canUndo).toBe(false)
    expect(state.models).toEqual([])
  })

  it('有效证明：两镜头 4 节点 2 边 2 组，两个 image 引用同一 id，video 没有手动参考', () => {
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().insertStoryboard(
      refForm(), { x: 0, y: 0 }, [imageModel(), videoModelRef()], bind,
      [{ id: REF_UUID, kind: 'image' }],
    )
    expect(result.ok).toBe(true)
    expect(result.added).toBe(4)

    const state = useCanvasStore.getState()
    expect(state.edges).toHaveLength(2)
    expect(state.groups).toHaveLength(2)
    const [img1, vid1, img2, vid2] = state.nodes
    expect(img1.data.kind).toBe('image')
    expect(vid1.data.kind).toBe('video')
    expect(img1.data.refAssetIds).toEqual([REF_UUID])
    expect(img2.data.refAssetIds).toEqual([REF_UUID])
    expect(vid1.data.refAssetIds).toBeUndefined()
    expect(vid2.data.refAssetIds).toBeUndefined()

    // 一次撤销移除整批（含引用），一次重做把引用一并恢复
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    useCanvasStore.getState().redo()
    const restored = useCanvasStore.getState().nodes
    expect(restored.map((node) => node.data.refAssetIds)).toEqual([
      [REF_UUID], undefined, [REF_UUID], undefined,
    ])
  })

  it('有图但合并后超预算：证明有效也零修改（不留半批历史）', () => {
    const many = Array.from({ length: 498 }, (_, i) => n(`n-${i}`))
    useCanvasStore.setState({ nodes: many })
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().insertStoryboard(
      refForm(), { x: 0, y: 0 }, [imageModel(), videoModelRef()], bind,
      [{ id: REF_UUID, kind: 'image' }],
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('超过单画布上限')
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(498)
    expect(state.groups).toHaveLength(0)
    expect(state.canUndo).toBe(false)
    expect(state.models).toEqual([])
  })

  it('referenceAssetId 传 null（运行时非法类型）：即便带着证明也整批拒绝、零修改', () => {
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().insertStoryboard(
      refForm({ referenceAssetId: null as unknown as string }),
      { x: 0, y: 0 },
      [imageModel(), videoModelRef()],
      bind,
      [{ id: REF_UUID, kind: 'image' }],
    )
    expect(result.ok).toBe(false)
    expect(result.message).toContain('角色参考图')
    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(0)
    expect(state.groups).toHaveLength(0)
    expect(state.canUndo).toBe(false)
    expect(state.models).toEqual([])
  })

  it('老的 4 参数无图调用完全兼容：节点不带 ref_asset_ids', () => {
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().insertStoryboard(
      {
        script: '', context: '', mode: 'image', imageModelId: 'img-1', videoModelId: '',
        shots: [refShot()],
      },
      { x: 0, y: 0 },
      [imageModel()],
      bind,
    )
    expect(result.ok).toBe(true)
    expect(useCanvasStore.getState().nodes[0].data.refAssetIds).toBeUndefined()
  })
})

describe('addFilledNode：技能库/案例库的一次性插入', () => {
  beforeEach(() => {
    useCanvasStore.setState({
      nodes: [], edges: [], groups: [], canvasId: 'canvas', dirty: false, canUndo: false, canRedo: false,
    })
  })

  it('插入的节点带标题与提示词，且整次插入只留一条撤销', () => {
    const id = useCanvasStore.getState().addFilledNode('image', { x: 120, y: 80 }, {
      title: '软糯Q弹黏土风',
      prompt: '把主体转成黏土质感',
    })
    const node = useCanvasStore.getState().nodes.find((item) => item.id === id)
    expect(node?.data.title).toBe('软糯Q弹黏土风')
    expect(node?.data.prompt).toBe('把主体转成黏土质感')
    expect(node?.position).toEqual({ x: 120, y: 80 })
    expect(node?.data.status).toBe('idle')

    // 一次撤销必须把节点整体带走：如果内部拆成两条历史，这里会剩一个没标题的空节点
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('不传标题时保留按类型生成的默认标题', () => {
    const id = useCanvasStore.getState().addFilledNode('text', { x: 0, y: 0 }, { prompt: '只给提示词' })
    const node = useCanvasStore.getState().nodes.find((item) => item.id === id)
    expect(node?.data.title).toBeTruthy()
    expect(node?.data.prompt).toBe('只给提示词')
  })
})
