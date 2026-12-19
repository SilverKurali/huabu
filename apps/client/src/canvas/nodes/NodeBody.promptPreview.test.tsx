import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CanvasNodeData } from '@huabu/shared'

import { useCanvasStore } from '@/store/canvas'

import { resetNodeFailures } from '../nodeFailure'
import { useRunner } from '../runnerStore'
import { NodeBody } from './NodeBody'

vi.mock('@/api/useAsset', () => ({
  useAsset: (assetId?: string) => assetId ? { type: 'text', text: '结果' } : undefined,
}))

/**
 * 短剧/漫剧模板一次落下「剧本 + 角色卡」两个节点，剧本节点里已经写着整份
 * 分集大纲，但之前这里只有兜底那一行「填写内容或连接上游，生成剧本」——
 * 用户看到一个空盒子，会以为模板没生效。
 */
function data(patch: Partial<CanvasNodeData> = {}): CanvasNodeData {
  return { kind: 'script', title: '玄幻修仙逆袭', ...patch } as CanvasNodeData
}

beforeEach(() => {
  resetNodeFailures()
  useRunner.getState().reset()
  useCanvasStore.setState({ edges: [] })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('NodeBody 内容节点：已填好的内容要看得见', () => {
  it('剧本节点有提示词、还没有结果时，正文显示内容本身，不再说"去填写"', () => {
    render(<NodeBody data={data({ prompt: '【题材】玄幻修仙逆袭\n【分集大纲】第 1 集｜宗门杂役遭欺凌' })} />)

    expect(screen.getByText(/【分集大纲】第 1 集/)).toBeTruthy()
    expect(screen.getByText('内容已经填好，还没有结果')).toBeTruthy()
    expect(screen.queryByText('填写内容或连接上游，生成剧本')).toBeNull()
  })

  it('提示词是空的（或只有空白）时，仍然给"去填写"的指引', () => {
    render(<NodeBody data={data({ prompt: '   \n ' })} />)

    expect(screen.getByText('填写内容或连接上游，生成剧本')).toBeTruthy()
  })

  it('图片节点不受影响：没有产物时仍是原来的空态文案', () => {
    render(<NodeBody data={data({ kind: 'image', title: '开场', prompt: '一只猫' })} />)

    expect(screen.getByText('填写内容或连接上游，生成图片')).toBeTruthy()
  })
})
