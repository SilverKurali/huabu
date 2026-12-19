import { describe, expect, it } from 'vitest'

import { DRAMA_PRESETS } from './presetSpecs'
import { planDrama } from './planDrama'

describe('爆款题材预设', () => {
  it('8 个预设齐全且字段完整', () => {
    expect(DRAMA_PRESETS).toHaveLength(8)
    for (const preset of DRAMA_PRESETS) {
      expect(preset.id).toBeTruthy()
      expect(preset.name).toBeTruthy()
      expect(preset.genre).toBeTruthy()
      expect(preset.episodes.length).toBeGreaterThan(0)
      expect(preset.character.name).toBeTruthy()
      expect(preset.character.setting).toBeTruthy()
    }
  })

  it('planDrama 拼出题材说明 + 分集大纲', () => {
    const preset = DRAMA_PRESETS[0]
    const plan = planDrama(preset, { withCharacter: false })

    expect(plan.scriptTitle).toBe(preset.name)
    expect(plan.scriptPrompt).toContain(preset.description)
    expect(plan.scriptPrompt).toContain('【分集大纲】')
    expect(plan.scriptPrompt).toContain(`第 1 集｜${preset.episodes[0]}`)
    expect(plan.scriptPrompt).toContain(`第 ${preset.episodes.length} 集｜${preset.episodes[preset.episodes.length - 1]}`)
    expect(plan.character).toBeUndefined()
  })

  it('withCharacter=true 时生成角色卡', () => {
    const preset = DRAMA_PRESETS[0]
    const plan = planDrama(preset, { withCharacter: true })

    expect(plan.character?.name).toBe(preset.character.name)
    expect(plan.character?.setting).toContain(preset.character.setting)
  })
})
