/**
 * 爆款题材 → 剧本计划（纯函数）。
 *
 * 只产出「剧本节点正文 + 标题 + 可选角色卡」，不碰 store、不发请求。
 * 剧本正文 = 题材说明 + 分集大纲，是确定性模板（不是 AI 生成的剧本）。
 */

import type { DramaPreset } from './presetSpecs'

export interface DramaPlan {
  scriptTitle: string
  scriptPrompt: string
  character?: {
    name: string
    setting: string
  }
}

export function planDrama(
  preset: DramaPreset,
  opts: { withCharacter: boolean },
): DramaPlan {
  const header = [
    `【题材】${preset.name}（${preset.genre}）`,
    `【简介】${preset.description}`,
    `【目标受众】${preset.audience}`,
    `【时代背景】${preset.era}`,
    `【核心看点】${preset.highlight}`,
    `【画风】${preset.artStyle}`,
    '',
    '【分集大纲】',
  ].join('\n')

  const episodes = preset.episodes
    .map((episode, index) => `第 ${index + 1} 集｜${episode}`)
    .join('\n')

  const scriptPrompt = `${header}\n${episodes}`

  const character = opts.withCharacter
    ? {
        name: preset.character.name,
        setting: [
          preset.character.setting,
          `受众：${preset.audience}`,
          `看点：${preset.highlight}`,
        ].join('；'),
      }
    : undefined

  return { scriptTitle: preset.name, scriptPrompt, character }
}
