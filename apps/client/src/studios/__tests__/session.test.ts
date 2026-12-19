import { beforeEach, describe, expect, it } from 'vitest'

import type { CanvasBinding } from '@/store/canvas'
import { useStudioSession, closeStudio, openFilmBatch, openStudio, readStudioToken } from '@/studios/session'
import type { StudioSeed } from '@/studios/types'

function seed(name: string): StudioSeed {
  return {
    file: { blob: new Blob(['v'], { type: 'video/mp4' }), name, type: 'video/mp4' },
    sourceAssetId: `asset-${name}`,
  }
}

const binding: CanvasBinding = { session: 's', canvasId: 'canvas-1', epoch: 1, canvasEpoch: 1 }

beforeEach(() => {
  useStudioSession.setState({ session: null })
  localStorage.clear()
})

describe('旧入口形状原样兼容', () => {
  it('openStudio(kind, assetId, label) 仍然只写这三个字段', () => {
    openStudio('photo', 'asset-1', '海报.png')
    expect(useStudioSession.getState().session).toEqual({
      kind: 'photo',
      assetId: 'asset-1',
      label: '海报.png',
    })
  })

  it('空工作台（不带素材）仍然可打开', () => {
    openStudio('film')
    expect(useStudioSession.getState().session).toEqual({
      kind: 'film',
      assetId: undefined,
      label: undefined,
    })
    expect(useStudioSession.getState().session?.seeds).toBeUndefined()
    expect(useStudioSession.getState().session?.binding).toBeUndefined()
  })
})

describe('批量成片会话：有序种子 + 打开时的绑定/token', () => {
  it('打开后保留种子顺序与打开时的绑定、token', () => {
    const opened = openFilmBatch([seed('01_a.mp4'), seed('02_b.mp4')], {
      binding,
      token: 'raw-token',
    })
    expect(opened).toBe(true)
    const session = useStudioSession.getState().session!
    expect(session.kind).toBe('film')
    expect(session.seeds?.map((item) => item.file.name)).toEqual(['01_a.mp4', '02_b.mp4'])
    expect(session.binding).toEqual(binding)
    expect(session.token).toBe('raw-token')
    // 单素材字段在批量路径下不填，避免走回旧的取素材分支
    expect(session.assetId).toBeUndefined()
  })

  it('已经有活动工作台时明确拒绝覆盖，原会话一个字段都不改', () => {
    openStudio('film', 'asset-single', '旧会话')
    const before = useStudioSession.getState().session

    const opened = openFilmBatch([seed('01_a.mp4')], { binding, token: 'raw-token' })
    expect(opened).toBe(false)
    expect(useStudioSession.getState().session).toBe(before)
    expect(useStudioSession.getState().session?.assetId).toBe('asset-single')
  })

  it('没有种子时不开会话', () => {
    expect(openFilmBatch([], { binding, token: null })).toBe(false)
    expect(useStudioSession.getState().session).toBeNull()
  })

  it('关闭后会话彻底清空（guard 靠实例身份失效）', () => {
    openFilmBatch([seed('01_a.mp4')], { binding, token: 'raw-token' })
    const opened = useStudioSession.getState().session
    closeStudio()
    expect(useStudioSession.getState().session).toBeNull()
    expect(opened).not.toBeNull()
  })
})

describe('带配音计划：随会话一起冻结', () => {
  const dubbed = { clips: [{ video: 0, audio: 1, label: '镜头1' }] }

  it('openFilmBatch 带上 plan 时原样存进会话（索引不能在上游被改写）', () => {
    const opened = openFilmBatch([seed('01_a.mp4'), seed('01_a.wav')], {
      binding,
      token: 'raw-token',
      dubbed,
    })
    expect(opened).toBe(true)
    const session = useStudioSession.getState().session!
    expect(session.dubbed).toEqual(dubbed)
    expect(session.seeds).toHaveLength(2)
  })

  it('不带 plan 的旧路径：会话里没有 dubbed 字段（video-only 合同不变）', () => {
    openFilmBatch([seed('01_a.mp4')], { binding, token: 'raw-token' })
    expect(useStudioSession.getState().session!.dubbed).toBeUndefined()
  })
})

describe('readStudioToken：同 subject 换 token 也能发现', () => {
  it('读出 localStorage 里的 raw token；没有就是 null', () => {
    expect(readStudioToken()).toBeNull()
    localStorage.setItem('huabu_token', 'token-a')
    expect(readStudioToken()).toBe('token-a')
  })
})
