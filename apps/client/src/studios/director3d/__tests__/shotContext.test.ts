/**
 * 镜头上下文与导出元数据的**唯一校验口径**：宿主（StudioHost）与 iframe（main.ts / scene.ts）
 * 共用同一个纯模块，两边对"什么算合法的参考身份"不许各说各话。
 *
 * 口径与分镜规划器（`canvas/storyboard/planner.ts`）一致：
 *   - 素材 id 是 UUID（大小写无关），节点 id / 任意非空字符串一律不算；
 *   - 参考身份按首次出现顺序去重（键大小写无关，值原样保留）；
 *   - 数量不超过 `graphCodec.PARAM_REFS_MAX`。
 */
import { describe, expect, it } from 'vitest'

import { PARAM_REFS_MAX } from '@/store/graphCodec'
import { defaultShot } from '../scene'
import {
  ASSET_ID_PATTERN,
  exportMetadataForShot,
  parseDirectorShotContext,
  parseShotExportMetadata,
  sameDirectorShotContext,
  SHOT_REFERENCE_LIMIT,
  shotContextFromShot,
} from '../shotContext'
import type { Shot } from '../types'

const IMAGE = '11111111-1111-4111-8111-111111111111'
const REF_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REF_B = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB'

function context(patch: Record<string, unknown> = {}) {
  return {
    shotId: 'group-1',
    groupId: 'group-1',
    title: '镜头 01',
    intent: '小满在雨夜收伞',
    videoPrompt: '缓慢推进',
    imageAssetId: IMAGE,
    referenceAssetIds: [REF_A, REF_B],
    ...patch,
  }
}

describe('parseDirectorShotContext：分镜上下文入参校验', () => {
  it('合法上下文原样通过，只保留契约里的键', () => {
    const reading = parseDirectorShotContext({ ...context(), extra: '噪声' })
    expect(reading.ok).toBe(true)
    if (!reading.ok) return
    expect(reading.context).toEqual(context())
    expect(Object.keys(reading.context).sort()).toEqual([
      'groupId', 'imageAssetId', 'intent', 'referenceAssetIds', 'shotId', 'title', 'videoPrompt',
    ])
  })

  it('参考身份按首次出现顺序去重（键大小写无关，值保留首次那份）', () => {
    const reading = parseDirectorShotContext(context({
      referenceAssetIds: [REF_B, REF_A, REF_B.toLowerCase()],
    }))
    expect(reading.ok).toBe(true)
    if (reading.ok) expect(reading.context.referenceAssetIds).toEqual([REF_B, REF_A])
  })

  it('imageAssetId 空串 / 缺省都表示"没有图片"，不是非法', () => {
    const blank = parseDirectorShotContext(context({ imageAssetId: '' }))
    const missing = parseDirectorShotContext({ ...context(), imageAssetId: undefined })
    expect(blank.ok && blank.context.imageAssetId).toBeUndefined()
    expect(missing.ok && missing.context.imageAssetId).toBeUndefined()
  })

  it.each([
    ['不是对象', null],
    ['缺 shotId', context({ shotId: '  ' })],
    ['缺 groupId', context({ groupId: '' })],
    ['缺标题', context({ title: '' })],
    ['intent 不是字符串', context({ intent: 1 })],
    ['videoPrompt 缺失', { ...context(), videoPrompt: undefined }],
    ['参考身份不是数组', context({ referenceAssetIds: 'not-an-array' })],
    ['参考身份是节点 id', context({ referenceAssetIds: [`image-${REF_A}`] })],
    ['参考身份是任意非空字符串', context({ referenceAssetIds: ['asset-character-1'] })],
    ['参考身份为空串', context({ referenceAssetIds: [''] })],
    ['参考身份超上限', context({ referenceAssetIds: [
      REF_A, REF_B, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    ] })],
    ['imageAssetId 不是 UUID', context({ imageAssetId: 'asset-shot-image' })],
    ['imageAssetId 是 null', context({ imageAssetId: null })],
  ])('拒绝：%s（整份拒绝，不静默修剪）', (_label, value) => {
    const reading = parseDirectorShotContext(value)
    expect(reading.ok).toBe(false)
    if (!reading.ok) expect(reading.message).not.toBe('')
  })
})

describe('parseShotExportMetadata：导出事件里的 shot 元数据', () => {
  const shot = {
    shotId: 'S01-01',
    sourceGroupId: 'group-1',
    intent: '小满在雨夜收伞',
    motionPreset: 'orbit',
    timeSec: 2.5,
    referenceAssetIds: [REF_A],
  }

  it('合法元数据通过，多余键被丢掉', () => {
    expect(parseShotExportMetadata({ ...shot, extra: 1 })).toEqual(shot)
  })

  it('参考身份去重且保持顺序', () => {
    expect(parseShotExportMetadata({ ...shot, referenceAssetIds: [REF_A, REF_B, REF_A] })?.referenceAssetIds)
      .toEqual([REF_A, REF_B])
  })

  it('没有运镜 / 时刻时不带这两个键', () => {
    expect(parseShotExportMetadata({ shotId: 'S01-01', sourceGroupId: 'group-1', intent: '' })).toEqual({
      shotId: 'S01-01', sourceGroupId: 'group-1', intent: '',
    })
  })

  it.each([
    ['不是对象', 'x'],
    ['缺来源分镜', { ...shot, sourceGroupId: '' }],
    ['参考身份是节点 id', { ...shot, referenceAssetIds: [`image-${REF_A}`] }],
    ['参考身份超上限', { ...shot, referenceAssetIds: Array.from({ length: PARAM_REFS_MAX + 1 }, (_, i) => (
      `${String(i).repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
    )) }],
    ['timeSec 为负', { ...shot, timeSec: -1 }],
    ['timeSec 不是有限数', { ...shot, timeSec: Number.NaN }],
    ['motionPreset 是空串', { ...shot, motionPreset: ' ' }],
  ])('拒绝：%s', (_label, value) => {
    expect(parseShotExportMetadata(value)).toBeNull()
  })

  it('与画布参考上限是同一个数字（任何一处单独放大都会让节点参数非法）', () => {
    expect(SHOT_REFERENCE_LIMIT).toBe(PARAM_REFS_MAX)
  })
})

describe('sameDirectorShotContext：shot.get 回读的逐字段比较', () => {
  it('逐字段相等才算通过（参考身份大小写差异视为同一张素材）', () => {
    expect(sameDirectorShotContext(context(), context())).toBe(true)
    expect(sameDirectorShotContext(context(), context({ referenceAssetIds: [REF_A, REF_B.toLowerCase()] }))).toBe(true)
  })

  it.each([
    ['shotId', { shotId: 'group-2' }],
    ['groupId', { groupId: 'group-2' }],
    ['title', { title: '镜头 02' }],
    ['intent', { intent: '被改写过的意图' }],
    ['videoPrompt', { videoPrompt: '' }],
    ['imageAssetId', { imageAssetId: REF_A }],
    ['参考身份顺序', { referenceAssetIds: [REF_B, REF_A] }],
    ['参考身份少一个', { referenceAssetIds: [REF_A] }],
    ['参考身份多一个', { referenceAssetIds: [REF_A, REF_B, IMAGE] }],
  ])('%s 不同就不算载入成功', (_label, patch) => {
    expect(sameDirectorShotContext(context(), context(patch))).toBe(false)
  })

  it('一边非法时直接判不相等（不让坏数据混过比较）', () => {
    expect(sameDirectorShotContext(context(), null)).toBe(false)
    expect(sameDirectorShotContext('noise', context())).toBe(false)
  })
})

describe('未绑定分镜的镜头不伪造来源', () => {
  const bound: Shot = { ...defaultShot('S07-02', '雨夜收伞'), sourceGroupId: 'group-rain' }

  it('默认机位没有 sourceGroupId，回读与导出元数据都为空', () => {
    expect(defaultShot().sourceGroupId).toBeUndefined()
    expect(shotContextFromShot(defaultShot())).toBeNull()
    expect(exportMetadataForShot(defaultShot(), 2.5)).toBeUndefined()
  })

  it('真实分镜上下文绑定的镜头才带完整元数据', () => {
    expect(shotContextFromShot(bound)).toEqual({
      shotId: 'S07-02', groupId: 'group-rain', title: '雨夜收伞',
      intent: '', videoPrompt: '', referenceAssetIds: [],
    })
    expect(exportMetadataForShot(bound, 2.5)).toEqual({
      shotId: 'S07-02', sourceGroupId: 'group-rain', intent: '', timeSec: 2.5, referenceAssetIds: [],
    })
  })

  it('素材 id 形态只认 UUID（大小写无关）', () => {
    expect(ASSET_ID_PATTERN.test(IMAGE)).toBe(true)
    expect(ASSET_ID_PATTERN.test(REF_B)).toBe(true)
    expect(ASSET_ID_PATTERN.test(`image-${IMAGE}`)).toBe(false)
    expect(ASSET_ID_PATTERN.test('asset-character-1')).toBe(false)
  })
})
