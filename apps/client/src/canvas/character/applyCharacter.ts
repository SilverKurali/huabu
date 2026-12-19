import type { NodeKind } from '@huabu/shared'

import { textLength } from '@/canvas/storyboard/planner'
import { PARAM_PROMPT_MAX, PARAM_REFS_MAX } from '@/store/graphCodec'

/**
 * 「应用角色」的**纯**计算层（R19 契约 §3）。
 *
 * 这里只回答一个问题：把一张角色卡套到一个已有节点上，节点该变成什么样。
 * 它不读 store、不发请求、不生成、不扣费，也不改任何入参——同样的输入永远
 * 得到同样的输出，所以画布那边可以在一个 `edit()` 里批量调用，撤销一次全回退。
 *
 * 上限一律 import，不在这里另写数字。两处各写一份必然漂移，最后的表现是
 * 「面板显示还能写 500 字、应用时却被拦下」这种自相矛盾。
 */

/** 角色标记的前半截：与名字拼成 `【角色：小美】`，用于识别"这个角色已经拼过了" */
export const CHARACTER_MARK_PREFIX = '【角色：'
/** 标记的收尾：单独抽出来，保证拼接与识别用的是同一份字面量 */
const CHARACTER_MARK_SUFFIX = '】'

/** 与 `graphCodec.PARAM_REFS_MAX` 一致；导出只是为了让测试断言用同一个数字 */
export const MAX_TARGET_REFS = PARAM_REFS_MAX
/** 与 `graphCodec.PARAM_PROMPT_MAX` 一致；超了服务端 `GenerateIn.prompt` 会 422 */
export const MAX_TARGET_PROMPT = PARAM_PROMPT_MAX

/** 角色卡节点上承载的三样东西，全部复用既有字段（契约 §0「节点即数据」） */
export interface CharacterSource {
  /** 角色卡节点标题 = 角色名 */
  name: string
  /** 角色卡节点 prompt = 设定正文 */
  setting: string
  /** 角色卡节点 refAssetIds */
  refAssetIds: readonly string[]
  /** 角色卡节点 voice；没选就是 undefined */
  voice?: string
}

export interface ApplyTarget {
  id: string
  kind: NodeKind
  prompt: string
  refAssetIds: readonly string[]
  /**
   * 目标节点当前的音色。契约 §3 的接口没有这个字段，但 §3 规则 4 要求
   * 「patch 只包含真正变化的键」——要判断音色有没有变化，就必须能看到目标现值。
   * 缺省表示调用方不知道（视作没有），此时仍然写入，行为与契约字面一致。
   */
  voice?: string
}

export type ApplyCharacterOutcome =
  | {
      ok: true
      id: string
      patch: { prompt?: string; refAssetIds?: string[]; voice?: string }
      notes: string[]
    }
  | { ok: false; id: string; reason: string }

/** 与契约逐字对齐的四条提示/原因文案 */
const REASON_NO_NAME = '角色卡还没有名字'
const REASON_UNSUPPORTED = '角色卡只能应用到图片、视频或音频节点'
const REASON_NO_VOICE = '这个角色还没有选音色'
const NOTE_ALREADY_MERGED = '提示词已包含该角色设定，未重复追加'
const NOTE_NO_SETTING = '这个角色还没有设定正文'
const NOTE_NO_REFS = '这个角色没有参考图'
const NOTE_REFS_ALREADY = '参考图已经在这个节点里，没有重复追加'
const NOTE_VOICE_WRITTEN = '只写入了音色，台词与参考图没有改动'
const NOTE_VOICE_SAME = '音色已经一致，没有重复写入'

const reasonPromptTooLong = (name: string) =>
  `「${name}」的设定会让这个节点的提示词超出 ${MAX_TARGET_PROMPT} 字上限`

const reasonTooManyRefs = (existing: number, incoming: number) =>
  `这个节点已经有 ${existing} 张参考图，加上角色的 ${incoming} 张会超过 ${MAX_TARGET_REFS} 张上限`

/**
 * 角色标记：`【角色：<name>】`。
 *
 * 内部再 trim 一次。名字的空白不该进标记——标记是用来做**字面串**匹配的，
 * 一旦 `小美 ` 和 `小美` 生成两个不同的标记，同一个角色就会被反复追加，
 * 幂等性当场失效。这里再 trim 只是兜底，主路径仍由 `applyCharacterToTarget` 先 trim。
 */
export function characterMark(name: string): string {
  return `${CHARACTER_MARK_PREFIX}${name.trim()}${CHARACTER_MARK_SUFFIX}`
}

/**
 * 把角色块拼进提示词；已含标记就原样返回（幂等）。
 *
 * 为什么标记用「角色名 + 定界符」而不是别的：名字是用户唯一稳定的锚点，
 * 改名就等于换角色，重新追加是正确行为，不该被当成"已经拼过"。
 *
 * 提示词本来就是空的时候不加那个 `\n\n` 前缀：两个空行分不出任何东西，
 * 只会在面板里留下一个看不出原因的空白开头。
 */
export function mergeCharacterPrompt(prompt: string, character: CharacterSource): string {
  const mark = characterMark(character.name)
  if (prompt.includes(mark)) return prompt
  const setting = character.setting.trim()
  const block = setting === '' ? mark : `${mark}\n${setting}`
  return prompt.trim() === '' ? block : `${prompt}\n\n${block}`
}

/** 去掉空串与重复项，保留首次出现的顺序；空的 id 送进接口只会换来一次 422 */
function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const kept: string[] = []
  for (const id of ids) {
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    kept.push(id)
  }
  return kept
}

/**
 * 参考图合并：目标已有的顺序与内容一律不动，角色的 id 按顺序往后追加。
 *
 * 为什么**不**替目标去重、更不裁剪：`refAssetIds` 是用户自己在素材库里挑的，
 * 纯函数悄悄删掉一张，用户看到的是"我明明选了三张、生成出来少一张"。
 * 超限一律失败并说清「已有几张 + 角色几张」，把决定权交回面板。
 */
function mergeRefs(existing: readonly string[], incoming: readonly string[]): {
  refAssetIds: string[]
  added: string[]
} {
  const refAssetIds = [...existing]
  const seen = new Set(existing)
  const added: string[] = []
  for (const id of dedupeIds(incoming)) {
    if (seen.has(id)) continue
    seen.add(id)
    refAssetIds.push(id)
    added.push(id)
  }
  return { refAssetIds, added }
}

/**
 * 把角色卡应用到一个目标节点，返回**只含真正变化的键**的 patch。
 *
 * 顺序是有意的：先名字、再 kind、再提示词长度、最后参考图张数。
 * 名字为空是所有目标共同的前置条件；kind 决定走哪条规则；提示词与参考图
 * 都是"整批失败"而不是"应用一半"——半套角色比不应用更难排查。
 */
export function applyCharacterToTarget(
  character: CharacterSource,
  target: ApplyTarget,
): ApplyCharacterOutcome {
  // 全角空格（U+3000）也在 trim 的范围内，只打空格的标题同样算"没有名字"
  const name = character.name.trim()
  if (name === '') return { ok: false, id: target.id, reason: REASON_NO_NAME }

  // kind 是共享层的联合类型；这里先降到 string 再比，避免把分支绑死在某几个字面量上
  const kind: string = target.kind

  if (kind === 'audio') {
    const voice = (character.voice ?? '').trim()
    if (voice === '') return { ok: false, id: target.id, reason: REASON_NO_VOICE }
    if (target.voice !== undefined && target.voice.trim() === voice) {
      return { ok: true, id: target.id, patch: {}, notes: [NOTE_VOICE_SAME] }
    }
    // 台词是用户自己写的，参考图是配音用不上的，两样一律不碰
    return { ok: true, id: target.id, patch: { voice }, notes: [NOTE_VOICE_WRITTEN] }
  }

  if (kind !== 'image' && kind !== 'video') {
    return { ok: false, id: target.id, reason: REASON_UNSUPPORTED }
  }

  const notes: string[] = []
  const mark = characterMark(name)
  let prompt = target.prompt
  if (prompt.includes(mark)) {
    notes.push(NOTE_ALREADY_MERGED)
  } else {
    const setting = character.setting.trim()
    if (setting === '') notes.push(NOTE_NO_SETTING)
    prompt = mergeCharacterPrompt(prompt, { name, setting, refAssetIds: character.refAssetIds })
    // 按码点计长：`String.length` 会把一个 emoji 算成 2，4000 个 emoji 的设定
    // 会被提前拦下，而服务端（Python len）明明是放行的
    if (textLength(prompt) > MAX_TARGET_PROMPT) {
      return { ok: false, id: target.id, reason: reasonPromptTooLong(name) }
    }
  }

  const patch: { prompt?: string; refAssetIds?: string[]; voice?: string } = {}
  if (prompt !== target.prompt) patch.prompt = prompt

  const incoming = dedupeIds(character.refAssetIds)
  if (incoming.length === 0) {
    notes.push(NOTE_NO_REFS)
  } else {
    const merged = mergeRefs(target.refAssetIds, incoming)
    if (merged.refAssetIds.length > MAX_TARGET_REFS) {
      return {
        ok: false,
        id: target.id,
        reason: reasonTooManyRefs(target.refAssetIds.length, incoming.length),
      }
    }
    if (merged.added.length === 0) notes.push(NOTE_REFS_ALREADY)
    else patch.refAssetIds = merged.refAssetIds
  }

  return { ok: true, id: target.id, patch, notes }
}
