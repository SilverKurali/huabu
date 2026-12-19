import { describe, expect, it } from 'vitest'

import { MAX_STORYBOARD_CONTEXT } from '../storyboard/planner'

import {
  MAX_MERGED_REFS,
  MERGED_CONTEXT_BLOCKER,
  characterRefIds,
  mergeCharacters,
  type CharacterShotParamsWithRefs,
} from './mergeCharacters'

const REF_A = '11111111-1111-4111-8111-111111111111'
const REF_B = '22222222-2222-4222-8222-222222222222'
const REF_C = '33333333-3333-4333-8333-333333333333'
const REF_D = '44444444-4444-4444-8444-444444444444'

const EMPTY = {
  context: '',
  referenceAssetIds: [],
  names: [],
  droppedRefs: 0,
  blocker: '',
}

/** 角色卡换算出来的默认形态：有名字、有设定、没有参考图 */
function char(patch: Partial<CharacterShotParamsWithRefs> = {}): CharacterShotParamsWithRefs {
  return { name: '小满', context: '黑长发，白衬衫', referenceAssetId: '', ...patch }
}

describe('mergeCharacters：0 个角色', () => {
  it('等价于"不带角色"：全空，连 blocker 都是空串', () => {
    expect(mergeCharacters([])).toEqual(EMPTY)
  })
})

describe('mergeCharacters：1 个角色（与 R28 完全一致）', () => {
  it('context 不加【角色：X】标记', () => {
    expect(mergeCharacters([char()]).context).toBe('黑长发，白衬衫')
  })

  it('设定首尾空白被裁掉，名字照收', () => {
    const merged = mergeCharacters([char({ name: '  小满 ', context: '\n 黑长发 \n' })])
    expect(merged.context).toBe('黑长发')
    expect(merged.names).toEqual(['小满'])
  })

  it('没写设定也没参考图：context 空串、不报错', () => {
    const merged = mergeCharacters([char({ name: '未填的角色', context: '   ' })])
    expect(merged.context).toBe('')
    expect(merged.referenceAssetIds).toEqual([])
    expect(merged.names).toEqual(['未填的角色'])
    expect(merged.blocker).toBe('')
  })
})

describe('mergeCharacters：≥2 个角色', () => {
  it('每段前加标记，段间两个换行', () => {
    const merged = mergeCharacters([
      char({ name: '小满', context: '黑长发' }),
      char({ name: '阿岚', context: '短发，红色外套' }),
    ])
    expect(merged.context).toBe('【角色：小满】\n黑长发\n\n【角色：阿岚】\n短发，红色外套')
    expect(merged.names).toEqual(['小满', '阿岚'])
  })

  it('只有一个角色写了设定，那一段仍然带标记（名字本身是信息）', () => {
    const merged = mergeCharacters([
      char({ name: '小满', context: '' }),
      char({ name: '阿岚', context: '短发' }),
    ])
    expect(merged.context).toBe('【角色：阿岚】\n短发')
    expect(merged.names).toEqual(['小满', '阿岚'])
  })

  it('名字为空的角色只贡献设定正文，不加空标记', () => {
    const merged = mergeCharacters([
      char({ name: '  ', context: '黑长发' }),
      char({ name: '阿岚', context: '短发' }),
    ])
    expect(merged.context).toBe('黑长发\n\n【角色：阿岚】\n短发')
    // 空名字不进 names：摘要里不出现空档
    expect(merged.names).toEqual(['阿岚'])
  })
})

describe('mergeCharacters：参考图', () => {
  it('按角色顺序拼接，重复的只留首次出现', () => {
    const merged = mergeCharacters([
      char({ name: '小满', referenceAssetId: REF_A }),
      char({ name: '阿岚', referenceAssetId: REF_B, referenceAssetIds: [REF_A, REF_C] }),
    ])
    expect(merged.referenceAssetIds).toEqual([REF_A, REF_B, REF_C])
    expect(merged.droppedRefs).toBe(0)
  })

  it('超过 3 张只截到 3 张，droppedRefs 记账且不报错', () => {
    const merged = mergeCharacters([
      char({ name: '甲', referenceAssetId: REF_A, referenceAssetIds: [REF_B] }),
      char({ name: '乙', referenceAssetId: REF_C, referenceAssetIds: [REF_D] }),
    ])
    expect(MAX_MERGED_REFS).toBe(3)
    expect(merged.referenceAssetIds).toEqual([REF_A, REF_B, REF_C])
    expect(merged.droppedRefs).toBe(1)
    // 拆镜仍然可用：只有统一设定超长才算 blocker
    expect(merged.blocker).toBe('')
  })
})

describe('mergeCharacters：800 码点上限', () => {
  it('正好 800 个码点（含 emoji）通过', () => {
    const text = '🎬'.repeat(MAX_STORYBOARD_CONTEXT)
    // 前提校验：UTF-16 长度是 1600，按 `String.length` 判会误伤
    expect(text.length).toBe(MAX_STORYBOARD_CONTEXT * 2)
    const merged = mergeCharacters([char({ context: text })])
    expect(merged.blocker).toBe('')
    expect(merged.context).toBe(text)
  })

  it('801 个码点报中文 blocker', () => {
    const merged = mergeCharacters([char({ context: '🎬'.repeat(MAX_STORYBOARD_CONTEXT + 1) })])
    expect(merged.blocker).toBe(MERGED_CONTEXT_BLOCKER)
    expect(merged.blocker).toContain('800 字')
  })

  it('多角色时标记行本身也算进字数', () => {
    // 两段各 400 码点，正文合计 800，但两个【角色：X】标记就把它顶过上限
    const body = '雨'.repeat(400)
    const merged = mergeCharacters([
      char({ name: '小满', context: body }),
      char({ name: '阿岚', context: body }),
    ])
    expect(merged.blocker).toBe(MERGED_CONTEXT_BLOCKER)
  })
})

describe('characterRefIds', () => {
  it('单张在前、多张在后，去空去重', () => {
    expect(characterRefIds({
      name: '小满',
      context: '',
      referenceAssetId: REF_B,
      referenceAssetIds: ['', REF_A, REF_B, '  '],
    })).toEqual([REF_B, REF_A])
  })
})

describe('mergeCharacters：纯函数', () => {
  it('不改入参（冻结的对象与数组原样可读）', () => {
    const list = Object.freeze([
      Object.freeze({
        name: '小满',
        context: '黑长发',
        referenceAssetId: REF_A,
        referenceAssetIds: Object.freeze([REF_B, REF_C, REF_D]),
      }),
    ])
    const merged = mergeCharacters(list)
    expect(merged.referenceAssetIds).toEqual([REF_A, REF_B, REF_C])
    expect(list[0].referenceAssetIds).toEqual([REF_B, REF_C, REF_D])
    // 返回的是新数组：调用方改它不能回头改到入参
    merged.referenceAssetIds.push(REF_D)
    expect(list[0].referenceAssetIds).toHaveLength(3)
  })
})
