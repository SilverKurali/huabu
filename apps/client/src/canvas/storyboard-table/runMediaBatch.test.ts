/**
 * 分镜批量执行器（`runMediaBatch`）的失败接线：**节点上必须留得住原因**。
 *
 * 为什么要单独一个文件、而且用**手写的假 adapter + 假 deps**：这条内核被图片批次、
 * 视频批次（以及后续配音批次）共用，真正的入口在弹窗里，弹窗测试跑不到"提交就被拒"
 * 这一支。而这一支恰恰是批量路径里最贵的一种失败——用户一次跑二十镜、二十镜全废，
 * 汇总一关就只剩一句"生成失败"。所以这里把 `generate` 打桩成抛错，直接验：
 *
 * 1. 被服务端拒绝（400）→ 这一镜进 `failed`、节点转 `failed`、`taskId` 清空、
 *    节点上写着**翻译过的**原因（`video queue is full` → 「上游繁忙（排队已满）…」）；
 * 2. 409 `task_in_progress` → 这一镜进 `pending`（不是 `failed`）、**不写**节点理由：
 *    它没失败，只是服务端已经有同一个节点的任务在跑。
 *
 * 第二条是边界用例：把"未知/进行中"写成"失败"，用户会以为要重新付费。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, generate, getTask, refreshBalances, saveCanvas } from '@/api/client'
import { getNodeFailure, resetNodeFailures } from '@/canvas/nodeFailure'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'

import {
  runMediaBatch,
  type MediaBatchAdapter,
  type MediaBatchGraph,
  type MediaBatchPlanLike,
  type MediaBatchRunnerDeps,
} from './runMediaBatch'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  saveCanvas: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
}))

const tokenFor = (sub: string) => [
  btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
  btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
  'sig-1',
].join('.')

/** 批次成员：名字（进文案）+ 快照（比对用，这里只放一个标记位） */
interface Shot {
  name: string
  snapshot: { shot: string }
}

/** `id` 是节点 id（adapter.targetNodeId 用它），`name` 只进文案 */
const shot = (id: string, name: string): Shot => ({ name, snapshot: { shot: id } })

function seed(nodes: CanvasNode[]) {
  useCanvasStore.setState({
    nodes,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 3,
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
    modelsLoaded: true,
    credits: 100,
    freeCredits: 0,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'p' })
}

const node = (id: string, patch: Partial<CanvasNode['data']> = {}): CanvasNode => ({
  id,
  type: 'image',
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: id, status: 'idle', prompt: '镜头', ...patch },
})

/** 手写 adapter：证明内核只依赖这六个字段，不偷偷读 store */
const adapter: MediaBatchAdapter<Shot['snapshot'], Shot> = {
  noun: '图片',
  targetNodeId: (item) => item.snapshot.shot,
  // 轮到时重新派生一次：这里快照永远成立
  derive: (item) => ({ ok: true, snapshot: item.snapshot }),
  compare: () => null,
  busyReason: () => '',
  payload: (item) => ({ modelKey: 'uid-image', prompt: item.name, referenceIds: [] }),
  wallet: () => ({ credit_rate: 0, kind: 'image' } as never),
}

function plan(items: Shot[]): MediaBatchPlanLike & { items: Shot[] } {
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要真实画布绑定')
  return {
    binding,
    token: currentToken(),
    navigation: useProjectStore.getState().canvasId,
    items,
  }
}

function deps(patch: Partial<MediaBatchRunnerDeps> = {}): MediaBatchRunnerDeps {
  return { progress: () => {}, cancelled: () => false, owns: () => true, ...patch }
}

const nodeOf = (id: string) =>
  useCanvasStore.getState().nodes.find((item) => item.id === id)

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  resetNodeFailures()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({ canvas_id: 'canvas-1', version: 4 } as never)
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  vi.mocked(getTask).mockReset().mockResolvedValue({
    id: 'task-1', status: 'succeeded', asset_id: 'asset-1',
    error_code: null, error_message: null, credit_cost: 0,
  })
})

afterEach(() => { vi.useRealTimers() })

describe('批量提交被拒：节点上必须留得住原因', () => {
  it('服务端拒绝（400）→ 这一镜进 failed，节点转 failed 且写着翻译过的原因', async () => {
    seed([node('shot-1')])
    vi.mocked(generate).mockReset().mockRejectedValue(
      // 供应商原句，括号里带 request id：认得出来就翻成人话，不用原文糊脸
      new ApiError('upstream_error', 'video queue is full, please retry later (request id: 6f1c9e)', 400),
    )

    const outcome = await runMediaBatch(plan([shot('shot-1', '第一镜')]), deps(), adapter)

    // (i) 汇总里说清是哪一镜
    expect(outcome.failed).toHaveLength(1)
    expect(outcome.failed[0]).toContain('第一镜')
    expect(outcome.pending).toHaveLength(0)
    // (ii) 节点是"失败"，且任务号必须清掉（否则会被当成还在跑）
    expect(nodeOf('shot-1')?.data.status).toBe('failed')
    expect(nodeOf('shot-1')?.data.taskId).toBeUndefined()
    // (iii) 节点上留着人话：批量汇总弹窗一关，这句话就是唯一能看到的东西
    expect(getNodeFailure('shot-1')?.kind).toBe('retry-later')
    expect(getNodeFailure('shot-1')?.reason).toBe('上游繁忙（排队已满），稍等几分钟再点一次生成即可')
  })

  it('409 task_in_progress → 这一镜进 pending，不是 failed，也不写节点理由', async () => {
    seed([node('shot-1')])
    vi.mocked(generate).mockReset().mockRejectedValue(
      new ApiError('task_in_progress', '这个节点已经有一个任务在生成', 409),
    )

    const outcome = await runMediaBatch(plan([shot('shot-1', '第一镜')]), deps(), adapter)

    // 它没失败：服务端已经有一个任务在跑，结果只是"这次没提交"
    expect(outcome.failed).toHaveLength(0)
    expect(outcome.pending).toHaveLength(1)
    expect(outcome.pending[0]).toContain('第一镜')
    expect(getNodeFailure('shot-1')).toBeUndefined()
    // 节点也没被改成 failed（否则用户会以为要重新付费）
    expect(nodeOf('shot-1')?.data.status).not.toBe('failed')
  })
})
