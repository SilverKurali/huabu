import { describe, expect, it } from 'vitest'

import type { ModelDto } from '@/api/client'

import { defaultSkillModel, modelsForSkill, skillModelKey, skillRunBlocker } from './applySkill'

const model = (patch: Partial<ModelDto> & { id: string; kind: string }): ModelDto => ({
  provider: 'test',
  display_name: patch.id,
  credit_rate: 1,
  supports_reference: false,
  ...patch,
})

const IMAGE_A = model({ id: 'image-a', kind: 'image', credit_rate: 12 })
const IMAGE_CHEAP = model({ id: 'image-b', kind: 'image', credit_rate: 3 })
const IMAGE_FREE = model({ id: 'image-free', kind: 'image', credit_rate: 0, is_free: true, free_credit_rate: 1 })
const TEXT_A = model({ id: 'text-a', kind: 'text', credit_rate: 2 })
const VIDEO_A = model({ id: 'video-a', kind: 'video', credit_rate: 20 })

const ALL = [IMAGE_A, IMAGE_CHEAP, IMAGE_FREE, TEXT_A, VIDEO_A]

describe('modelsForSkill：技能类型 → 可选模型', () => {
  it('按节点的生成通道筛（image 技能只看到 image 模型）', () => {
    expect(modelsForSkill(ALL, 'image').map((item) => item.id)).toEqual([
      'image-free', 'image-b', 'image-a',
    ])
  })

  it('剧本与导演台借 text 通道（R18/R21 的通道表在这里生效）', () => {
    expect(modelsForSkill(ALL, 'script').map((item) => item.id)).toEqual(['text-a'])
    expect(modelsForSkill(ALL, 'director').map((item) => item.id)).toEqual(['text-a'])
  })

  it('认不出的技能类型按 text 兜底，不抛错', () => {
    expect(modelsForSkill(ALL, 'unknown-kind').map((item) => item.id)).toEqual(['text-a'])
    expect(modelsForSkill(ALL, '')).toHaveLength(1)
  })

  it('同价按 id 升序，顺序稳定（两次调用一样）', () => {
    const same = [
      model({ id: 'm-z', kind: 'image', credit_rate: 5 }),
      model({ id: 'm-a', kind: 'image', credit_rate: 5 }),
    ]
    expect(modelsForSkill(same, 'image').map((item) => item.id)).toEqual(['m-a', 'm-z'])
    expect(modelsForSkill(same, 'image').map((item) => item.id)).toEqual(['m-a', 'm-z'])
  })
})

describe('defaultSkillModel：默认落点', () => {
  it('优先免费通道', () => {
    expect(defaultSkillModel(ALL, 'image')?.id).toBe('image-free')
  })

  it('没有免费的就取最便宜的', () => {
    expect(defaultSkillModel([IMAGE_A, IMAGE_CHEAP], 'image')?.id).toBe('image-b')
  })

  it('一个都没有时返回 null，不虚构模型', () => {
    expect(defaultSkillModel([TEXT_A], 'image')).toBeNull()
    expect(defaultSkillModel([], 'image')).toBeNull()
  })
})

describe('skillModelKey：同一模型多供应商时优先 uid', () => {
  it('有 uid 用 uid，没有用 id', () => {
    expect(skillModelKey(model({ id: 'x', uid: 'uid-1', kind: 'image' }))).toBe('uid-1')
    expect(skillModelKey(model({ id: 'x', kind: 'image' }))).toBe('x')
  })
})

describe('skillRunBlocker：为什么点不动', () => {
  it('目录还没读到时给加载中文案', () => {
    expect(skillRunBlocker([], 'image', null)).toContain('正在读取')
  })

  it('该类型没有任何模型时说明是后台没启用', () => {
    expect(skillRunBlocker([TEXT_A], 'image', null)).toContain('后台没有启用')
  })

  it('没选模型时提示先选', () => {
    expect(skillRunBlocker(ALL, 'image', null)).toContain('先选一个模型')
  })

  it('选的模型已下架时要求重选，而不是悄悄换成别的', () => {
    expect(skillRunBlocker(ALL, 'image', 'gone-model')).toContain('已不在目录里')
  })

  it('可跑时返回空串（界面据此启用按钮）', () => {
    expect(skillRunBlocker(ALL, 'image', 'image-b')).toBe('')
    expect(skillRunBlocker(ALL, 'image', 'uid-1')).toContain('已不在目录里')
  })
})
