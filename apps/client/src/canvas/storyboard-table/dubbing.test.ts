import { describe, expect, it } from 'vitest'

import type { ModelDto } from '@/api/client'

import {
  DUBBING_SPEAKER_LIMIT,
  DUBBING_TEXT_LIMIT,
  FOCUSABLE,
  audioModelOptions,
  audioStatusHint,
  clipSpeaker,
  codePointLength,
  dubbingModelLabel,
  dubbingNodeTitle,
  dubbingTextProblem,
  modelKey,
  voiceLabel,
} from './dubbing'

const audio = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'aud-a',
  provider: 'mock',
  display_name: '旁白模型',
  kind: 'audio',
  credit_rate: 2,
  supports_reference: false,
  ...patch,
})

describe('配音草稿的纯校验', () => {
  it('按 Unicode 码点计数：emoji 只算一个', () => {
    expect(codePointLength('雨夜')).toBe(2)
    expect(codePointLength('🎬')).toBe(1)
    // UTF-16 长度是 2，码点长度是 1：上限必须按码点判，不能按 length
    expect('🎬'.length).toBe(2)
  })

  it('台词必填：空串和纯空白都不行', () => {
    expect(dubbingTextProblem('')).toContain('必填')
    expect(dubbingTextProblem('   \n ')).toContain('必填')
  })

  it(`台词上限 ${DUBBING_TEXT_LIMIT} 码点：刚好通过，多一个拒绝`, () => {
    expect(dubbingTextProblem('台'.repeat(DUBBING_TEXT_LIMIT))).toBeNull()
    expect(dubbingTextProblem('台'.repeat(DUBBING_TEXT_LIMIT + 1))).toContain(String(DUBBING_TEXT_LIMIT))
    // emoji 按码点算：2000 个 emoji（UTF-16 长度 4000）仍然合法
    expect(dubbingTextProblem('🎬'.repeat(DUBBING_TEXT_LIMIT))).toBeNull()
  })

  it(`说话人最多 ${DUBBING_SPEAKER_LIMIT} 码点，超出按码点裁剪并去掉首尾空白`, () => {
    expect(clipSpeaker('  小满  ')).toBe('小满')
    expect(clipSpeaker('配'.repeat(DUBBING_SPEAKER_LIMIT + 5))).toHaveLength(DUBBING_SPEAKER_LIMIT)
    expect(clipSpeaker('')).toBe('')
  })

  it('说话人只进节点标题，不进台词', () => {
    expect(dubbingNodeTitle('小满')).toBe('小满 · 配音')
    expect(dubbingNodeTitle('   ')).toBe('配音节点')
  })
})

describe('配音模型选项', () => {
  it('只列 audio 模型，按价格升序、再按 id；与 PromptPanel 同一套排序', () => {
    const options = audioModelOptions([
      audio({ id: 'aud-expensive', credit_rate: 9 }),
      audio({ id: 'aud-cheap', credit_rate: 1 }),
      audio({ id: 'aud-free', credit_rate: 0 }),
      { ...audio({ id: 'img-1' }), kind: 'image' },
    ])
    expect(options.map((one) => one.id)).toEqual(['aud-free', 'aud-cheap', 'aud-expensive'])
  })

  it('模型标识与价格文案用真实目录字段', () => {
    expect(modelKey(audio({ uid: 'uid-1' }))).toBe('uid-1')
    expect(modelKey(audio({ id: 'aud-a' }))).toBe('aud-a')
    expect(dubbingModelLabel(audio({ display_name: '旁白模型', credit_rate: 2 })))
      .toBe('旁白模型 · 2付费积分')
    expect(dubbingModelLabel(audio({ display_name: '免费配音', is_free: true, free_credit_rate: 1 })))
      .toBe('免费配音 · 1免费积分')
  })

  it('音色标签取目录里的真实名字，找不到就回退 id（不编造音色）', () => {
    const model = audio({ voices: [{ id: 'v-calm', label: '沉稳' }] })
    expect(voiceLabel(model, 'v-calm')).toBe('沉稳')
    expect(voiceLabel(model, 'v-gone')).toBe('v-gone')
    expect(voiceLabel(undefined, 'v-x')).toBe('v-x')
  })
})

describe('配音状态提示', () => {
  it('有产物时说明这是已有音频、不保证对应当前台词', () => {
    expect(audioStatusHint(true)).toContain('已有音频')
    expect(audioStatusHint(true)).toContain('台词')
  })

  it('没有产物时不假装有音频', () => {
    expect(audioStatusHint(false)).toBe('')
  })
})

describe('焦点陷阱选择器', () => {
  it('包含原生音频控件，试听时 Tab 不会漏出窗口', () => {
    expect(FOCUSABLE).toContain('audio[controls]')
    expect(FOCUSABLE).toContain('button:not([disabled])')
  })
})
