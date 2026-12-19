import { describe, expect, it } from 'vitest'

import type { DirectorShotContext } from '@/studios/types'

import { migrateSceneDoc } from '../persist'
import {
  applyCreativePreset,
  applyDirectorShotContext,
  createEmptyScene,
  defaultShot,
} from '../scene'
import { shotContextFromShot } from '../shotContext'
import { parseSceneDoc } from '../types'

const IMAGE = '11111111-1111-4111-8111-111111111111'
const REF_CHARACTER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REF_STYLE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const CONTEXT: DirectorShotContext = {
  shotId: 'S07-02',
  groupId: 'group-rain',
  title: '雨夜收伞',
  intent: '小满在雨夜收伞，回头望向灯光',
  videoPrompt: '固定机位，雨丝清晰',
  imageAssetId: IMAGE,
  referenceAssetIds: [REF_CHARACTER, REF_STYLE],
}

function legacyDoc(version: number) {
  const doc = JSON.parse(JSON.stringify(createEmptyScene())) as Record<string, any>
  doc.version = version
  delete doc.activeShotId
  for (const shot of doc.shots) {
    delete shot.sourceGroupId
    delete shot.intent
    delete shot.videoPrompt
    delete shot.imageAssetId
    delete shot.referenceAssetIds
  }
  doc.subjects[0].kind = 'mannequin'
  doc.shots.push({ ...doc.shots[0], id: 'S01-02', label: '第二镜' })
  return doc
}

describe('scene v3 与兼容迁移', () => {
  it.each([1, 2])('v%s 迁移到 v3，保留人物 kind、其它镜头并补 activeShotId；镜头不带分镜身份', (version) => {
    const migrated = migrateSceneDoc(legacyDoc(version))

    expect(migrated.version).toBe(3)
    expect(migrated.activeShotId).toBe('S01-01')
    expect(migrated.subjects[0]!.kind).toBe('mannequin')
    expect(migrated.shots.map((shot) => shot.id)).toEqual(['S01-01', 'S01-02'])
    expect(migrated.shots[0]).toMatchObject({ intent: '', videoPrompt: '', referenceAssetIds: [] })
    // 旧版本没有分镜上下文：迁移不能拿 sceneId 伪造一个分组
    expect(migrated.shots[0]!.sourceGroupId).toBeUndefined()
    expect(migrated.shots[1]!.sourceGroupId).toBeUndefined()
    expect(JSON.parse(JSON.stringify(migrated)).shots[0]).not.toHaveProperty('sourceGroupId')
  })

  it('早期构建写入的 sourceGroupId = sceneId 按未绑定读取，不显示假溯源', () => {
    const legacy = legacyDoc(3)
    legacy.shots[0].sourceGroupId = legacy.sceneId
    legacy.shots[1].sourceGroupId = legacy.sceneId
    const parsed = parseSceneDoc(legacy)

    expect(parsed.shots[0]!.sourceGroupId).toBeUndefined()
    expect(parsed.shots[1]!.sourceGroupId).toBeUndefined()
    expect(parsed.sceneId).toBe('scene-1')
  })

  it('v3 往返保存 activeShotId、镜头上下文和 importedModel 元数据', () => {
    const doc = createEmptyScene()
    doc.activeShotId = doc.shots[0]!.id
    doc.subjects[0] = {
      ...doc.subjects[0]!,
      kind: 'importedModel',
      modelId: 'model-obj-1',
      fileName: 'hero.obj',
      format: 'obj',
    }
    doc.shots[0] = {
      ...doc.shots[0]!,
      intent: CONTEXT.intent,
      sourceGroupId: CONTEXT.groupId,
      videoPrompt: CONTEXT.videoPrompt,
      imageAssetId: CONTEXT.imageAssetId,
      referenceAssetIds: CONTEXT.referenceAssetIds,
    }
    const parsed = parseSceneDoc(JSON.parse(JSON.stringify(doc)))

    expect(parsed.version).toBe(3)
    expect(parsed.activeShotId).toBe(doc.activeShotId)
    expect(parsed.subjects[0]).toMatchObject({
      kind: 'importedModel',
      modelId: 'model-obj-1',
      fileName: 'hero.obj',
      format: 'obj',
    })
    expect(parsed.shots[0]).toMatchObject({
      id: doc.shots[0]!.id,
      label: doc.shots[0]!.label,
      intent: CONTEXT.intent,
      sourceGroupId: CONTEXT.groupId,
      videoPrompt: CONTEXT.videoPrompt,
      imageAssetId: CONTEXT.imageAssetId,
      referenceAssetIds: CONTEXT.referenceAssetIds,
    })
  })
})

describe('shot context 与创作预设', () => {
  it('按 sourceGroupId 创建再更新同一镜头，保留其它镜头并回读固定契约', () => {
    const doc = createEmptyScene()
    doc.shots = [{ ...defaultShot('S99-01', '其它镜头'), intent: '不要覆盖', sourceGroupId: 'other' }]

    const created = applyDirectorShotContext(doc, CONTEXT)
    expect(created.activeShotId).toBe(CONTEXT.shotId)
    expect(created.shots.map((shot) => shot.id)).toEqual(['S99-01', CONTEXT.shotId])
    expect(created.shots[0]!.intent).toBe('不要覆盖')
    expect(shotContextFromShot(created.shots[1]!)).toEqual(CONTEXT)

    const updated = applyDirectorShotContext(created, { ...CONTEXT, intent: '更新后的意图' })
    expect(updated.shots).toHaveLength(2)
    expect(updated.shots[1]!.intent).toBe('更新后的意图')
  })

  it('更新已有镜头时清除新上下文不再携带的旧 imageAssetId', () => {
    const created = applyDirectorShotContext(createEmptyScene(), CONTEXT)
    const updated = applyDirectorShotContext(created, { ...CONTEXT, imageAssetId: undefined })
    const active = updated.shots.find((shot) => shot.id === updated.activeShotId)!

    expect(shotContextFromShot(active)).toEqual({ ...CONTEXT, imageAssetId: undefined })
  })

  it('创作语言映射复用现有机位和运镜文档', () => {
    const doc = createEmptyScene()
    expect(applyCreativePreset(doc, 'S01-01', 'close').shots[0]!.distance).toBe(2)
    expect(applyCreativePreset(doc, 'S01-01', 'wide').shots[0]!.distance).toBe(8)
    expect(applyCreativePreset(doc, 'S01-01', 'side').shots[0]!.azimuthDeg).toBe(90)
    expect(applyCreativePreset(doc, 'S01-01', 'back').shots[0]!.azimuthDeg).toBe(180)
    expect(applyCreativePreset(doc, 'S01-01', 'level').shots[0]!.elevationDeg).toBe(0)
    expect(applyCreativePreset(doc, 'S01-01', 'high').shots[0]!.elevationDeg).toBe(35)
    expect(applyCreativePreset(doc, 'S01-01', 'push').shots[0]!.motion?.preset).toBe('push-in')
    expect(applyCreativePreset(doc, 'S01-01', 'orbit').shots[0]!.motion?.preset).toBe('orbit')
    expect(applyCreativePreset(doc, 'S01-01', 'fixed').shots[0]!.motion).toBeUndefined()
  })
})
