import { describe, expect, it } from 'vitest'

import {
  speakerCharacters,
  speakerHint,
  suggestVoiceForSpeaker,
  type SpeakerCharacter,
} from './speakerVoice'

const char = (id: string, name: string, voice?: string): SpeakerCharacter => ({ id, name, voice })

const CAST = [
  char('c1', '小满', '冰糖'),
  char('c2', '老周', '苏打'),
  char('c3', '旁白'),
]

describe('suggestVoiceForSpeaker：说话人 → 角色音色', () => {
  it('同名角色有音色时给出建议', () => {
    const hit = suggestVoiceForSpeaker('小满', CAST)
    expect(hit).toMatchObject({ characterId: 'c1', characterName: '小满', voice: '冰糖' })
    expect(hit?.reason).toContain('小满')
  })

  it('说话人两侧的空白不影响匹配', () => {
    expect(suggestVoiceForSpeaker('  小满  ', CAST)?.voice).toBe('冰糖')
  })

  it('英文名大小写不敏感', () => {
    const cast = [char('e1', 'Mia', 'mimo_voice_mia')]
    expect(suggestVoiceForSpeaker('mia', cast)?.voice).toBe('mimo_voice_mia')
    expect(suggestVoiceForSpeaker('MIA', cast)?.voice).toBe('mimo_voice_mia')
  })

  it('没有同名角色 → null（不是错误，界面只是不显示建议）', () => {
    expect(suggestVoiceForSpeaker('路人甲', CAST)).toBeNull()
  })

  it('同名角色但没选音色 → null（不编造音色）', () => {
    expect(suggestVoiceForSpeaker('旁白', CAST)).toBeNull()
  })

  it('说话人为空 → null', () => {
    expect(suggestVoiceForSpeaker('   ', CAST)).toBeNull()
    expect(suggestVoiceForSpeaker('', CAST)).toBeNull()
  })

  it('同名角色有多张卡时取第一张（画布顺序）', () => {
    const cast = [char('a', '小满', '冰糖'), char('b', '小满', '苏打')]
    expect(suggestVoiceForSpeaker('小满', cast)?.characterId).toBe('a')
  })
})

describe('speakerHint：有角色但没配音色', () => {
  it('同名角色没音色时提示去补', () => {
    expect(speakerHint('旁白', CAST)).toContain('还没选音色')
  })

  it('已经有音色时不提示（避免和上面的建议重复）', () => {
    expect(speakerHint('小满', CAST)).toBe('')
  })

  it('没有同名角色时什么都不说', () => {
    expect(speakerHint('路人甲', CAST)).toBe('')
  })

  it('说话人为空时什么都不说', () => {
    expect(speakerHint('  ', CAST)).toBe('')
  })
})

describe('speakerCharacters：从画布节点取角色', () => {
  it('只挑 character 节点，顺序跟随画布', () => {
    const nodes = [
      { id: 'n1', data: { kind: 'image' as const, title: '图片' } },
      { id: 'n2', data: { kind: 'character' as const, title: '小满', voice: '冰糖' } },
      { id: 'n3', data: { kind: 'character' as const, title: '老周' } },
    ]
    expect(speakerCharacters(nodes)).toEqual([
      { id: 'n2', name: '小满', voice: '冰糖' },
      { id: 'n3', name: '老周', voice: undefined },
    ])
  })

  it('标题两侧空白被去掉', () => {
    const nodes = [{ id: 'n1', data: { kind: 'character' as const, title: '  小满  ' } }]
    expect(speakerCharacters(nodes)[0].name).toBe('小满')
  })
})
