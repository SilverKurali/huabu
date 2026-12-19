import { describe, expect, it } from 'vitest'

import { inputLabel, isValidConnection } from './connection'

/**
 * 连线规则表达的是「上游产物能不能被下游用上」：
 *   文字 → 拼进提示词，或直接作为配音内容
 *   图片 → 参考图，或多模态输入
 *   音频 → 语音识别输入
 * 连上却传不了数据的组合，一律不允许。
 */
describe('isValidConnection', () => {
  it('图片可以作为视频的参考', () => {
    expect(isValidConnection('image', 'video')).toBe(true)
  })

  it('图片可以接进文本节点（看图写文案）', () => {
    expect(isValidConnection('image', 'text')).toBe(true)
  })

  it('文本可以接进图片、视频、音频节点', () => {
    expect(isValidConnection('text', 'image')).toBe(true)
    expect(isValidConnection('text', 'video')).toBe(true)
    expect(isValidConnection('text', 'audio')).toBe(true)
  })

  it('音频不能接进图片节点（图片模型读不了音频）', () => {
    expect(isValidConnection('audio', 'image')).toBe(false)
  })

  it('图片不能接进语音识别（识别要的是音频）', () => {
    expect(isValidConnection('image', 'transcribe')).toBe(false)
  })

  it('音频可以接进语音识别', () => {
    expect(isValidConnection('audio', 'transcribe')).toBe(true)
  })

  it('转文字的结果可以继续给文本节点或音频节点', () => {
    expect(isValidConnection('transcribe', 'text')).toBe(true)
    expect(isValidConnection('transcribe', 'audio')).toBe(true)
  })

  it('剪辑没有输出', () => {
    expect(isValidConnection('edit', 'image')).toBe(false)
  })
})

/**
 * 角色卡的产物是图片（定妆照），所以连线的两端都要和 image 同权：
 * 上游接受文字设定与参考图，下游当参考图/读图用。
 */
describe('character 连线', () => {
  it('文字与图片都能接进角色卡（设定正文 / 参考图）', () => {
    expect(isValidConnection('text', 'character')).toBe(true)
    expect(isValidConnection('image', 'character')).toBe(true)
  })

  it('角色卡能接进图片、视频、文本节点', () => {
    expect(isValidConnection('character', 'image')).toBe(true)
    expect(isValidConnection('character', 'video')).toBe(true)
    expect(isValidConnection('character', 'text')).toBe(true)
  })

  it('角色卡不能接进音频、转文字、剪辑、剧本、导演台与另一个角色卡', () => {
    const rejected = ['audio', 'transcribe', 'edit', 'script', 'director', 'character'] as const
    for (const target of rejected) {
      expect(isValidConnection('character', target)).toBe(false)
    }
  })

  it('音频与转文字不能接进角色卡（角色卡读不了音频）', () => {
    expect(isValidConnection('audio', 'character')).toBe(false)
    expect(isValidConnection('transcribe', 'character')).toBe(false)
  })
})

describe('inputLabel', () => {
  it('角色卡接到图片/视频节点时标为「角色参考图」', () => {
    expect(inputLabel('character', 'image')).toBe('角色参考图')
    expect(inputLabel('character', 'video')).toBe('角色参考图')
  })

  it('角色卡接到文本节点时标为「读图」', () => {
    expect(inputLabel('character', 'text')).toBe('读图')
  })

  it('图片/音频/文字的既有文案不变', () => {
    expect(inputLabel('image', 'video')).toBe('参考图')
    expect(inputLabel('image', 'text')).toBe('读图')
    expect(inputLabel('audio', 'transcribe')).toBe('待转写音频')
    expect(inputLabel('text', 'audio')).toBe('配音正文')
    expect(inputLabel('text', 'image')).toBe('文本内容')
  })
})
