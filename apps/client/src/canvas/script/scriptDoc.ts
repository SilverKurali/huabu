import {
  DEFAULT_STORYBOARD_MOTION,
  MAX_SHOT_PROMPT,
  MAX_SHOT_TITLE,
  MAX_SHOTS,
  textLength,
} from '@/canvas/storyboard/planner'
import { PARAM_PROMPT_MAX } from '@/store/graphCodec'

/**
 * 剧本解析层：把一段**纯文本**剧本切成场次，抽出台词，再适配成分镜镜头。
 *
 * 全部是确定性本地规则：不读 store、不发请求、不生成、不扣费，也不调用任何模型。
 * 界面上不能把它说成"AI 自动拆稿"——同样的输入永远得到同样的场次。
 *
 * 上限数字一律 import，不在这里写死：剧本拆出来的场次会直接喂给分镜层，
 * 两处各写一份数字必然漂移，最后表现为"剧本能拆、拆完却被分镜层拦下"。
 *
 * 总长上限为什么要用 `PARAM_PROMPT_MAX`（4000）而不是分镜向导的
 * `MAX_STORYBOARD_SCRIPT`（6000）：**剧本正文是要落进节点 `prompt` 的**
 * （契约 §0「节点即数据」）。节点的 prompt 受两道 4000 限制——客户端
 * `graphCodec.PARAM_PROMPT_MAX` 与服务端 `GenerateIn.prompt` 的 `max_length=4000`。
 * 分镜向导那份 6000 只是不落节点的临时表单字段，所以它可以更宽；
 * 剧本正文按 6000 放行的话，用户写 5000 字→解析通过→存得下→点生成直接 422。
 */

/** 场次数上限：与分镜上限同一个数字，超限就报错，不悄悄丢掉末尾几场 */
export const MAX_SCENES = MAX_SHOTS
/** 单场正文上限：一场正文就是一个镜头 prompt，与分镜的 prompt 上限对齐 */
export const MAX_SCENE_BODY = MAX_SHOT_PROMPT
/** 场次标题上限：与分镜标题上限对齐（同样按码点计） */
export const MAX_SCENE_TITLE = MAX_SHOT_TITLE
/** 整段剧本上限：正文要落进节点 prompt，所以跟生成接口的 4000 走，不是向导的 6000 */
export const MAX_SCRIPT_TOTAL = PARAM_PROMPT_MAX

export interface ScriptDialogueLine {
  speaker: string
  text: string
}

export interface ScriptScene {
  /** 1 起：界面上直接显示"第 N 场" */
  index: number
  /** 识别到的标题行去掉标记后的文字；没有标题行时是"开场"/"第 N 段" */
  title: string
  /** 该场正文（含台词行原文，保留换行），只去首尾空白 */
  body: string
  dialogue: ScriptDialogueLine[]
}

export interface ScriptDoc {
  scenes: ScriptScene[]
  /** 如实标注这次用的是哪种切分规则，界面/日志不得含糊其辞 */
  source: 'heading' | 'blank-line'
}

export type ScriptParseError =
  | { ok: false; code: 'empty'; message: string }
  | { ok: false; code: 'too_many_scenes'; message: string; count: number }
  | { ok: false; code: 'scene_too_long'; message: string; scene: number; length: number }
  | { ok: false; code: 'too_long'; message: string; length: number }

export type ScriptParseResult = { ok: true; doc: ScriptDoc } | ScriptParseError

/** 标题行之前那段正文的场次名 */
const PRELUDE_TITLE = '开场'
/** 一个标题行都没有时，空行分场给段落用的标题前缀 */
const paragraphTitle = (index: number) => `第 ${index} 段`

/**
 * `#` / `##` / `###` + 空格才算标题。
 *
 * 四级以上、或 `#` 后不带空格（`#标签`）都不算：Markdown 语法里前者不是标题，
 * 后者在剧本里常是随手打的标记，当成场次会凭空多出一场。
 */
const HASH_HEADING = /^(#{1,3})\s+(.+)$/

/**
 * 场次编号允许阿拉伯数字与中文数字两种写法——剧本里「第3场」与「第十场」都常见。
 * 字符集与契约一致（一二三四五六七八九十百零〇），不额外扩张。
 */
const SCENE_NUMBER = String.raw`(?:\d+|[一二三四五六七八九十百零〇]+)`

/**
 * 编号后面必须是行尾、空白或冒号。
 *
 * 这条 `(?=…)` 是必要的：否则「第一场的雨里」这种正文会被认成标题行，
 * 整段剧本被切碎。宁可漏认一个不规范的标题，也不能把正文当标题。
 */
const CHAPTER_HEADING = new RegExp(String.raw`^第\s*${SCENE_NUMBER}\s*场(?=$|[\s:：])`)

const PLACE_HEADING = new RegExp(String.raw`^场景\s*${SCENE_NUMBER}(?=$|[\s:：])`)

/** `INT.` / `EXT.`（大小写不敏感）：英文剧本的场次标记 */
const SLUG_HEADING = /^(?:int|ext)\.(?=$|[\s:：])/i

/** 内景 / 外景：中文剧本最常见的一行式场次标记 */
const INDOOR_HEADING = /^(?:内景|外景)(?=$|[\s:：])/

/**
 * 台词：冒号前是说话人（中英文冒号都认），冒号后是台词正文。
 *
 * 契约写的是 `[^:：]{0,19}`，这里拆成两步：先按"第一个冒号之前都是说话人"切出来，
 * 再用 `textLength` 校验码点长度。原因是 `{0,19}` 数的是 UTF-16 码元，
 * 一个 emoji 占两个码元——20 个 emoji 的说话人会被提前判超长，而全文其余长度
 * 都按码点计，只有说话人一处口径不同会让作者莫名其妙。
 */
const DIALOGUE_LINE = /^([^\s:：][^:：]*)[:：]\s*(.+)$/

/** 说话人长度上限：契约「说话人 1..20 字」，与全文同口径按码点计 */
const MAX_DIALOGUE_SPEAKER = 20

/** 纯数字不可能是角色名（`1998：那一年`），按不是台词处理 */
const NUMERIC_SPEAKER = /^[0-9０-９]+$/

/**
 * 时间/比例形态（`12:30 她走进来`、`3:2`）：冒号两边都是数字。
 *
 * 这类行认成台词会凭空多一条「12 说「30 她走进来」」的配音；剧本里的动作提示
 * 常带时间戳，所以宁可漏一条数字开头的怪异台词，也不能把时间当说话人。
 */
const TIME_LIKE_LINE = /^[0-9０-９]{1,2}[:：][0-9０-９]/

interface HeadingMark {
  /** 命中的标记原文（`##`、`第3场`、`INT.`、`外景` ……） */
  marker: string
  /** 标记之后剩下的原文，可能为空 */
  rest: string
}

/** 标记与标题之间允许落一个冒号/空白，例如 `第3场：雨夜`、`INT. 咖啡馆` */
const stripSeparator = (text: string) => text.replace(/^[\s:：]+/, '').trim()

/**
 * Markdown 待办占位（`# 待补`、`## TODO`）：写剧本时留的空位，不是一场戏。
 *
 * 只拦"整行就是个占位符"的写法，且按整标题精确比对：`# 待补：雨夜打斗` 已经写了内容，
 * 仍算真标题。留一个待办就被拆出一个空镜头，比漏认一个标题更气人。
 */
const TODO_TITLES = new Set(['待补', '待定', '待写', 'todo', 'tbd', 'fixme', 'xxx'])

/** 依次尝试所有场次标题写法；命中就返回标记与标记之后的原文 */
function readHeadingMark(text: string): HeadingMark | null {
  const hash = HASH_HEADING.exec(text)
  if (hash) {
    if (TODO_TITLES.has(stripSeparator(hash[2]).toLowerCase())) return null
    return { marker: hash[1], rest: hash[2] }
  }
  for (const pattern of [CHAPTER_HEADING, PLACE_HEADING, SLUG_HEADING, INDOOR_HEADING]) {
    const matched = pattern.exec(text)
    if (matched) return { marker: matched[0], rest: text.slice(matched[0].length) }
  }
  return null
}

/**
 * 标题 = 标记之后的文字。
 *
 * 剥两层是因为「## 第3场：雨夜」这种把井号、编号、标题叠在一起的写法很常见；
 * 但只在**下一层后面确实还有字**时才继续剥——否则「## 第3场」会被剥成空标题，
 * 而空标题在界面上等于没有标题，比留着编号更糟。
 */
function headingTitle(text: string): string {
  const first = readHeadingMark(text)
  if (!first) return text
  const afterFirst = stripSeparator(first.rest)
  if (!afterFirst) return first.marker.trim()
  const second = readHeadingMark(afterFirst)
  if (!second) return afterFirst
  const afterSecond = stripSeparator(second.rest)
  return afterSecond || second.marker.trim()
}

/**
 * 标题截断：只有标题允许截断，且只用于展示。
 *
 * 正文一律不截断——正文字数逐字对应付费镜头的内容，砍掉就是悄悄改用户的作品。
 */
function clampSceneTitle(title: string): string {
  const chars = Array.from(title)
  if (chars.length <= MAX_SCENE_TITLE) return title
  return `${chars.slice(0, MAX_SCENE_TITLE - 1).join('')}…`
}

interface DraftScene {
  title: string
  /** 该场原始行（尚未 trim）：body 要保留场内换行 */
  lines: string[]
}

interface Draft {
  scenes: DraftScene[]
  source: ScriptDoc['source']
}

/** 一个标题行都没有时，按与分镜向导同一套规则切段：一个或多个空白行分段 */
function splitByBlankLine(normalized: string): Draft {
  const paragraphs = normalized
    .split(/\n[ \t]*\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  return {
    scenes: paragraphs.map((part, index) => ({
      title: paragraphTitle(index + 1),
      lines: part.split('\n'),
    })),
    source: 'blank-line',
  }
}

function splitScenes(normalized: string): Draft {
  const scenes: DraftScene[] = []
  let current: DraftScene | null = null
  let prelude: string[] = []
  let hasHeading = false

  for (const line of normalized.split('\n')) {
    const mark = readHeadingMark(line.trim())
    if (mark) {
      hasHeading = true
      if (current) {
        scenes.push(current)
      } else if (prelude.some((item) => item.trim())) {
        // 标题行之前的正文归"开场"场；只有空白就不产生这一场，
        // 否则每份带前置空行的剧本都会多出一个空场，拆镜就多一个空镜头。
        scenes.push({ title: PRELUDE_TITLE, lines: prelude })
      }
      prelude = []
      current = { title: headingTitle(line.trim()), lines: [] }
      continue
    }
    if (current) current.lines.push(line)
    else prelude.push(line)
  }
  if (current) scenes.push(current)

  if (!hasHeading) {
    // 一个标题行都没认出来：退回空行分场（source 如实标成 blank-line）
    return splitByBlankLine(normalized)
  }
  return { scenes, source: 'heading' }
}

/**
 * 场内台词：逐行匹配，不匹配的行不算台词（叙述、动作说明本来就没有冒号）。
 *
 * 三道过滤都只拦"明显不是说话人"的形态，不去猜语义：
 * - 说话人里夹空格（「小满 说：…」）：那多半是被折断的行内对白，认成台词会让
 *   配音段落莫名其妙地变成"小满 说"；
 * - 纯数字说话人（「1998：那一年」）：数字不可能是角色名；
 * - 整行是时间/比例（「12:30 她走进来」）：那是时间戳，不是谁在说话。
 *
 * 「注意：别回头」这种短句加冒号**仍然算台词**：规则是结构性的，没有角色名词典，
 * 也就无法把"字幕/提示"和"说话人"分开；只拦上面三种能确定不是说话人的形态，
 * 剩下的交给预览里可见的"台词 N 条"。
 */
function readDialogue(body: string): ScriptDialogueLine[] {
  const lines: ScriptDialogueLine[] = []
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (TIME_LIKE_LINE.test(line)) continue
    const matched = DIALOGUE_LINE.exec(line)
    if (!matched) continue
    const speaker = matched[1].trim()
    if (!speaker || /\s/.test(speaker)) continue
    if (textLength(speaker) > MAX_DIALOGUE_SPEAKER) continue
    if (NUMERIC_SPEAKER.test(speaker)) continue
    lines.push({ speaker, text: matched[2].trim() })
  }
  return lines
}

/**
 * 解析剧本正文。
 *
 * 校验顺序：空 → 总字数 → 场次数 → 单场字数。
 *
 * 总字数排在最前，是因为它是**存储/生成的硬上限**（正文要落进节点 prompt）：
 * 超了根本存不进去，场次和单场再合规也白搭。所以「12 场满编、每场 600 字」
 * （7200 字）报的是 `too_long` 而不是 `too_many_scenes`/`scene_too_long`——
 * 先告诉用户"整份太长"，而不是让他一场一场删到还剩 6 场才发现总长仍然超。
 * 单场字数放在最后，报错里的"第 N 场"才是按最终场次顺序算出来的。
 *
 * 任何一项失败都**整份拒绝**：不截断、不丢场次、不返回半成品。
 */
export function parseScriptDoc(text: string): ScriptParseResult {
  // 先归一换行：Windows 剧本粘进来带 \r 时，行尾 trim 与分段都会错位
  const normalized = text.replace(/\r\n?/g, '\n')
  const trimmed = normalized.trim()

  if (!trimmed) {
    return {
      ok: false,
      code: 'empty',
      message: '这段剧本还没有内容：先写正文，或用一行「第 1 场：」这样的场次标题分段',
    }
  }

  const total = textLength(trimmed)
  if (total > MAX_SCRIPT_TOTAL) {
    return {
      ok: false,
      code: 'too_long',
      length: total,
      message: `剧本共 ${total} 字，超过总上限 ${MAX_SCRIPT_TOTAL} 字；没有做任何修改，请删减后再拆镜`,
    }
  }

  const draft = splitScenes(normalized)
  if (draft.scenes.length > MAX_SCENES) {
    return {
      ok: false,
      code: 'too_many_scenes',
      count: draft.scenes.length,
      message: `剧本分出 ${draft.scenes.length} 场，超过上限 ${MAX_SCENES} 场；没有做任何修改，请合并或删减场次`,
    }
  }

  const scenes: ScriptScene[] = []
  for (const scene of draft.scenes) {
    const body = scene.lines.join('\n').trim()
    const length = textLength(body)
    if (length > MAX_SCENE_BODY) {
      const index = scenes.length + 1
      return {
        ok: false,
        code: 'scene_too_long',
        scene: index,
        length,
        // 报错直接可显示：写清第几场、多少字、上限多少
        message:
          `第 ${index} 场「${clampSceneTitle(scene.title)}」正文 ${length} 字，` +
          `超过单场上限 ${MAX_SCENE_BODY} 字；没有做任何修改，请把这一场拆成两场`,
      }
    }
    scenes.push({
      index: scenes.length + 1,
      title: clampSceneTitle(scene.title),
      body,
      dialogue: readDialogue(body),
    })
  }

  return { ok: true, doc: { scenes, source: draft.source } }
}

/**
 * 拆镜适配：场次 → 分镜镜头。
 *
 * `motion` 直接用分镜层的固定默认值，不在这里另写一句——否则同一批镜头会同时存在
 * 两种"默认运动描述"，回填与展示就对不上了。
 */
export function toStoryboardShots(
  doc: ScriptDoc,
): { title: string; prompt: string; motion: string }[] {
  return doc.scenes.map((scene) => ({
    title: clampSceneTitle(scene.title),
    prompt: scene.body,
    motion: DEFAULT_STORYBOARD_MOTION,
  }))
}
