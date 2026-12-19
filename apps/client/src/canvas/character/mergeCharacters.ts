import {
  MAX_STORYBOARD_CONTEXT,
  MAX_STORYBOARD_REFS,
  textLength,
} from '../storyboard/planner'

import type { CharacterShotParams } from './characterToStoryboard'

/**
 * 多角色合并：把 N 张角色卡的分镜参数压成**一份**统一设定 + **一组**参考图。
 *
 * 为什么需要这一层：R28 的「带角色拆镜」只有 `context` 和 `referenceAssetId` 两个
 * 落点，一次只能带一个角色；而真实镜头里常有 2–3 个角色。合并放在纯函数里做，
 * 是为了让"合并规则"能逐条钉在测试上，而不是散在组件的 render 里。
 *
 * 三条不变量：
 * - **不改入参**：面板每次 render 都会重算，动一下入参就会跟着 store 一起漂；
 * - **超上限不报错**：参考图超过 3 张只截断并记账（拆镜仍然可用），
 *   只有统一设定超出 800 码点才整体拦下（那会把每个镜头的 prompt 撑爆）；
 * - **单角色不加标记**：R28 的 context 是角色设定原文，多包一层会把老语义改脏。
 */

export interface MergedCharacters {
  /** 拼进每个镜头 prompt 的统一设定；空串表示没有一个角色写了设定 */
  context: string
  /** 合并后的参考图（去重、最多 3 张） */
  referenceAssetIds: string[]
  /** 参与合并的角色名，按传入顺序；没填名字的角色不进（界面上没有可显示的东西） */
  names: string[]
  /** 被丢掉的参考图数量（超过 3 张时 > 0） */
  droppedRefs: number
  /** 整体不可用的中文原因；可用时为空串 */
  blocker: string
}

/**
 * 一个镜头最多几张参考图。
 *
 * 直接取规划层的 `MAX_STORYBOARD_REFS`（它又取自 `graphCodec.PARAM_REFS_MAX`）：
 * 前端合并、规划、编解码、服务端校验必须是同一个数字。这里再写一个 3 就是
 * 第二处事实源，哪天上限变了会先在这里静默截断。
 */
export const MAX_MERGED_REFS = MAX_STORYBOARD_REFS

/** 超长时的统一提示：说清"超了哪一条"，并给出两条真实可做的处置 */
export const MERGED_CONTEXT_BLOCKER =
  `合并后的角色设定超过 ${MAX_STORYBOARD_CONTEXT} 字，请精简角色卡或减少角色`

/**
 * 角色卡上可能挂着**好几张**参考图（`refAssetIds` 本来就是数组），
 * 而 `characterToShotParams` 只取首张 —— 它服务的是 R28 单图路径，不在本轮改动范围。
 * 合并层因此接受一个可选的多图字段：面板把角色卡的全部参考图填进来，
 * 缺省时自然退回"单张"的老口径。
 */
export interface CharacterShotParamsWithRefs extends CharacterShotParams {
  referenceAssetIds?: readonly string[]
}

/**
 * 单个角色能贡献的参考图：R28 的单张在前，角色卡上的多张紧随其后。
 * 顺手去空、去重 —— 同一张图既当首图又挂在 `refAssetIds` 里是常见情形。
 */
export function characterRefIds(char: CharacterShotParamsWithRefs): string[] {
  const sources: readonly unknown[] = [
    char.referenceAssetId,
    ...(char.referenceAssetIds ?? []),
  ]
  const ids: string[] = []
  const seen = new Set<string>()
  for (const value of sources) {
    if (typeof value !== 'string') continue
    const id = value.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * 合并多个角色卡的分镜参数。
 *
 * 单个角色时行为与 R28 完全一致（`context` 不加角色标记）：面板那侧的
 * 「带角色拆镜」用例、用户的既有提示词模板都按"设定原文"这个口径写着，
 * 换成 `【角色：X】\n设定` 会让同一段设定在改角色时无法整体替换。
 */
export function mergeCharacters(
  chars: readonly CharacterShotParamsWithRefs[],
): MergedCharacters {
  const names: string[] = []
  const segments: string[] = []
  const refs: string[] = []
  const seenRefs = new Set<string>()
  /** 只有多角色才需要标记：单个角色的 context 就是设定原文（R28 口径） */
  const withMarkers = chars.length > 1

  for (const char of chars) {
    const name = (char.name ?? '').trim()
    // 没名字也进不了 names：摘要里会出现「已选 2 个角色」但列表只画得出一个名字
    if (name) names.push(name)

    const body = (char.context ?? '').trim()
    /**
     * 没写设定的角色不占一段：`【角色：X】` 后面空着只会白烧 prompt 预算，
     * 而名字本身已经通过 `names` 回到界面上了。
     * 名字为空的角色仍然贡献它的设定正文，只是没有标记行。
     */
    if (body) segments.push(withMarkers && name ? `【角色：${name}】\n${body}` : body)

    for (const id of characterRefIds(char)) {
      if (seenRefs.has(id)) continue
      seenRefs.add(id)
      refs.push(id)
    }
  }

  // 段间两个换行：prompt 里就是两个段落，模型读得出"这是两个角色"的分界
  const context = segments.join('\n\n')
  const droppedRefs = Math.max(0, refs.length - MAX_MERGED_REFS)
  return {
    context,
    referenceAssetIds: refs.slice(0, MAX_MERGED_REFS),
    names,
    droppedRefs,
    // 长度按码点算（与服务端 Python len() 同口径），emoji 不会被算成两个字
    blocker: textLength(context) > MAX_STORYBOARD_CONTEXT ? MERGED_CONTEXT_BLOCKER : '',
  }
}
