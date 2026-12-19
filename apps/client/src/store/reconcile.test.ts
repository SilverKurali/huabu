import { describe, expect, it } from 'vitest'

import type { CanvasNodeData } from '@huabu/shared'
import type { CanvasNode } from './canvas'
import { mergeExecutionFields, reconcileNodes } from './reconcile'

const data = (patch: Partial<CanvasNodeData> = {}): CanvasNodeData => ({
  kind: 'image',
  title: '图 1',
  status: 'idle',
  ...patch,
})

const node = (id: string, patch: Partial<CanvasNodeData> = {}, x = 0): CanvasNode => ({
  id,
  type: (patch.kind ?? 'image'),
  position: { x, y: 0 },
  data: data(patch),
})

describe('执行态以服务端为权威', () => {
  it('服务端任务在跑时保留状态与任务 id，编辑器字段照常合并', () => {
    const merged = mergeExecutionFields(
      data({ prompt: '本地新提示词', status: 'idle' }),
      data({ status: 'running', taskId: 'task-1', prompt: '服务器旧提示词' }),
    )
    expect(merged.status).toBe('running')
    expect(merged.taskId).toBe('task-1')
    expect(merged.prompt).toBe('本地新提示词')
  })

  it('服务端已有产物时资产与结算警告不被草稿回滚', () => {
    const merged = mergeExecutionFields(
      data({ assetId: 'asset-old', status: 'succeeded' }),
      data({ assetId: 'asset-new', status: 'succeeded', billingWarning: '结算后余额为负' }),
    )
    expect(merged.assetId).toBe('asset-new')
    expect(merged.billingWarning).toBe('结算后余额为负')
  })

  it('旧编辑快照不会截断权威的新版本和选择', () => {
    const merged = mergeExecutionFields(
      data({ assetId: 'asset-v1', resultVersions: [{ assetId: 'asset-v1' }] }),
      data({
        status: 'succeeded',
        assetId: 'asset-v1',
        resultVersions: [{ assetId: 'asset-v1' }, { assetId: 'asset-v2' }],
      }),
    )
    expect(merged.assetId).toBe('asset-v1')
    expect(merged.resultVersions?.map((version) => version.assetId)).toEqual(['asset-v1', 'asset-v2'])
  })

  it('权威失败快照也保留历史版本与旧选择', () => {
    const merged = mergeExecutionFields(
      data({ status: 'idle' }),
      data({
        status: 'failed',
        assetId: 'asset-v1',
        resultVersions: [{ assetId: 'asset-v1' }, { assetId: 'asset-v2' }],
      }),
    )
    expect(merged.status).toBe('failed')
    expect(merged.assetId).toBe('asset-v1')
    expect(merged.resultVersions).toHaveLength(2)
  })

  it('服务端失败也以服务端为准，不能靠草稿改成成功', () => {
    const merged = mergeExecutionFields(
      data({ status: 'succeeded', assetId: 'asset-old' }),
      data({ status: 'failed' }),
    )
    expect(merged.status).toBe('failed')
    expect(merged.assetId).toBeUndefined()
  })

  it('服务端空闲且无产物时，草稿里合法的已拥有产物引用保留', () => {
    const merged = mergeExecutionFields(
      data({ assetId: 'asset-local', status: 'succeeded' }),
      data({ status: 'idle' }),
    )
    expect(merged.assetId).toBe('asset-local')
  })

  it('服务端空闲时草稿里残留的"运行中"不能复活', () => {
    const merged = mergeExecutionFields(
      data({ status: 'running', taskId: 'ghost-task' }),
      data({ status: 'idle' }),
    )
    expect(merged.status).toBe('idle')
    expect(merged.taskId).toBeUndefined()
  })

  it('服务端没有这个节点（离线新建）时保留节点，并清掉假执行态', () => {
    const merged = mergeExecutionFields(data({ status: 'queued', taskId: 'ghost' }), undefined)
    expect(merged.status).toBe('idle')
    expect(merged.taskId).toBeUndefined()
  })
})

describe('整图合并', () => {
  it('位置与编辑字段来自草稿，执行态来自服务端，服务端独有节点不保留', () => {
    const editor = [
      node('a', { prompt: '本地提示词', status: 'idle' }, 120),
      node('b', { kind: 'text', title: '离线新增' }, 300),
    ]
    const authority = [
      node('a', { status: 'running', taskId: 'task-9', prompt: '旧' }, 0),
      node('server-only', { kind: 'text', title: '别处新增' }, 800),
    ]

    const merged = reconcileNodes(editor, authority)
    expect(merged.map((n) => n.id)).toEqual(['a', 'b'])
    expect(merged[0].position.x).toBe(120)
    expect(merged[0].data.prompt).toBe('本地提示词')
    expect(merged[0].data.status).toBe('running')
    expect(merged[0].data.taskId).toBe('task-9')
    expect(merged[1].data.status).toBe('idle')
  })

  it('空草稿恢复成空画布时不复活任何服务器节点', () => {
    expect(reconcileNodes([], [node('a'), node('b')])).toEqual([])
  })
})
