import { describe, expect, it } from 'vitest'
import { MODEL_CHANNEL, modelChannel } from './nodeKind'
import type { NodeKind } from './types'

/** 9 种节点品类；这里显式列全，等于把 `NodeKind` 的成员再钉一遍 */
const ALL_KINDS: NodeKind[] = [
  'image',
  'video',
  'audio',
  'text',
  'transcribe',
  'edit',
  'script',
  'director',
  'character',
]

/** 走别的通道的品类：script 借 text 生成正文，character 借 image 生成定妆照 */
const CHANNEL_OVERRIDE: Partial<Record<NodeKind, NodeKind>> = {
  script: 'text',
  character: 'image',
  director: 'text',
}

describe('MODEL_CHANNEL', () => {
  it('覆盖全部 9 种节点品类', () => {
    expect(Object.keys(MODEL_CHANNEL).sort()).toEqual([...ALL_KINDS].sort())
  })

  it('只有 script 与 director 改道 text、character 改道 image，其余恒等', () => {
    for (const kind of ALL_KINDS) {
      expect(MODEL_CHANNEL[kind]).toBe(CHANNEL_OVERRIDE[kind] ?? kind)
    }
  })

  it('character 的生成通道是 image', () => {
    expect(MODEL_CHANNEL.character).toBe('image')
  })

  it('director 的生成通道是 text（导演台产出的是文本，不是影像）', () => {
    expect(MODEL_CHANNEL.director).toBe('text')
  })
})

describe('modelChannel', () => {
  it('9 种品类逐个断言（script/director → text，character → image）', () => {
    expect(modelChannel('script')).toBe('text')
    expect(modelChannel('image')).toBe('image')
    expect(modelChannel('video')).toBe('video')
    expect(modelChannel('audio')).toBe('audio')
    expect(modelChannel('text')).toBe('text')
    expect(modelChannel('transcribe')).toBe('transcribe')
    expect(modelChannel('edit')).toBe('edit')
    expect(modelChannel('director')).toBe('text')
    expect(modelChannel('character')).toBe('image')
  })

  it('运行时脏值原样返回，不抛异常', () => {
    // 流程文件可能被手改成任意字符串；类型断言模拟这条脏数据路径
    expect(modelChannel('bogus' as NodeKind)).toBe('bogus')
    expect(modelChannel('' as NodeKind)).toBe('')
  })
})
