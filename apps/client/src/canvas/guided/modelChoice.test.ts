import { describe, expect, it } from 'vitest'

import type { ModelDto } from '@/api/client'

import { chooseModels, missingModelReason } from './modelChoice'

const model = (patch: Partial<ModelDto> & { id: string; uid?: string }): ModelDto => ({
  provider: 'p1',
  display_name: patch.id,
  kind: 'image',
  credit_rate: 10,
  supports_reference: false,
  is_free: false,
  ...patch,
})

describe('按能力筛选模型', () => {
  it('reference 只保留支持参考图的记录（图片与视频都适用）', () => {
    const models = [
      model({ id: 'img-ref', supports_reference: true }),
      model({ id: 'img-no-ref', supports_reference: false }),
      model({ id: 'vid-ref', kind: 'video', supports_reference: true }),
      model({ id: 'vid-no-ref', kind: 'video', supports_reference: false }),
    ]
    expect(chooseModels(models, 'image', 'reference').map((m) => m.id)).toEqual(['img-ref'])
    expect(chooseModels(models, 'video', 'reference').map((m) => m.id)).toEqual(['vid-ref'])
  })

  it('image_input 只保留支持读图的记录，不拿 supports_reference 顶替', () => {
    const models = [
      model({ id: 'reads-image', kind: 'text', supports_image_input: true, supports_reference: true }),
      model({ id: 'ref-only', kind: 'text', supports_image_input: false, supports_reference: true }),
      model({ id: 'neither', kind: 'text' }),
    ]
    expect(chooseModels(models, 'text', 'image_input').map((m) => m.id)).toEqual(['reads-image'])
  })

  it('reference 不收只有 supports_image_input 的记录，两类能力不互代', () => {
    const models = [
      model({ id: 'img-reads', supports_reference: false, supports_image_input: true }),
    ]
    expect(chooseModels(models, 'image', 'reference')).toEqual([])
  })

  it('none 不做能力筛选，只按 kind 过滤', () => {
    const models = [
      model({ id: 'a', kind: 'image' }),
      model({ id: 'b', kind: 'video' }),
      model({ id: 'c', kind: 'text' }),
    ]
    expect(chooseModels(models, 'image', 'none').map((m) => m.id)).toEqual(['a'])
    expect(chooseModels(models, 'text', 'none').map((m) => m.id)).toEqual(['c'])
  })

  it('排序：免费优先，再按积分升序，再按 id 稳定', () => {
    const models = [
      model({ id: 'paid-50', credit_rate: 50 }),
      model({ id: 'free', credit_rate: 0, is_free: true, free_credit_rate: 2 }),
      model({ id: 'paid-10', credit_rate: 10 }),
      model({ id: 'paid-10b', credit_rate: 10 }),
    ]
    expect(chooseModels(models, 'image', 'none').map((m) => m.id)).toEqual([
      'free',
      'paid-10',
      'paid-10b',
      'paid-50',
    ])
  })

  it('不修改传入数组', () => {
    const models = [model({ id: 'b', credit_rate: 20 }), model({ id: 'a', credit_rate: 5 })]
    const snapshot = models.map((m) => m.id)
    chooseModels(models, 'image', 'none')
    expect(models.map((m) => m.id)).toEqual(snapshot)
  })
})

describe('缺模型原因', () => {
  it('目录里完全没有该类型模型时说明未启用', () => {
    expect(missingModelReason([], 'video', 'reference')).toBe('后台还没有启用视频模型')
    expect(missingModelReason([model({ id: 'img' })], 'video', 'reference')).toBe('后台还没有启用视频模型')
    expect(missingModelReason([], 'image', 'none')).toBe('后台还没有启用图片模型')
  })

  it('有该类型但没有满足能力的记录时点名能力', () => {
    expect(missingModelReason([model({ id: 'v', kind: 'video' })], 'video', 'reference'))
      .toBe('后台没有支持参考图的视频模型')
    expect(missingModelReason([model({ id: 'i' })], 'image', 'reference'))
      .toBe('后台没有支持参考图的图片模型')
    expect(missingModelReason([model({ id: 't', kind: 'text' })], 'text', 'image_input'))
      .toBe('后台没有能读图的文本模型')
  })

  it('有可用记录时没有原因', () => {
    expect(missingModelReason([model({ id: 'i', supports_reference: true })], 'image', 'reference'))
      .toBeNull()
    expect(missingModelReason([model({ id: 't', kind: 'text', supports_image_input: true })], 'text', 'image_input'))
      .toBeNull()
    expect(missingModelReason([model({ id: 'a', kind: 'audio' })], 'audio', 'none')).toBeNull()
  })
})
