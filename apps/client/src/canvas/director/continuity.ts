import type { StoryboardTableRow } from '@/canvas/storyboard-table/rows'
import type { CanvasNode } from '@/store/canvas'

import type { DirectorFinding } from './inspect'

/**
 * 体检层「叙事与物理连续性」五条（R21 契约 §2 的扩展）。
 *
 * 依据：Toonflow `packages/teams/storyboardTeam/knowledge/continuity.md` 的五条核对点，
 * 以及 `members/reviewer.md` 的审查口径（"没有依据时说明不确定，不制造问题，
 * 也不把未看到的素材当作已经检查"）。这里只取它的**判定口径**，不复制它的代码。
 *
 * 与结构检查（缺提示词、缺统一设定……）的区别，也是这一层最容易写坏的地方：
 * 连续性**没有权威答案**，只有"证据能不能对上"。所以这五条的定位一律是
 * **提示**（warn），不是 blocker —— 报了不代表错，只代表"这里需要一个交代"。
 * 一旦写成 blocker，用户会被一堆"可能"挡住生成，然后学会无视整个体检台。
 *
 * 三条自我约束（写在这里，免得后来人放宽）：
 *
 * 1. **只说能证明的**：每条规则都要求提示词里出现**显式词标**（出画方向、持物手、
 *    无声标注、质量词……）才开口。没有词标就闭嘴，绝不去猜"这句话可能暗示状态变了"。
 *    宁可漏报，不可误报——连续性提醒一旦变成噪声，真出问题时没人看。
 * 2. **只报矛盾，不评好坏**：环境声配得好不好、机位跳不跳得漂亮，这些没有机器可判的
 *    标准；这里只报**自相矛盾**（写了无声却配了台词、写着右手持伞下一镜却是左手）。
 * 3. **不评价不存在的素材**：画布上还没有生成结果时，这里绝不评价画质、口型、运动效果
 *    ——那正是 continuity.md 第 5 条禁止的事。第 5 条在本层的落地是反过来用的：
 *    不是"去检查成片质量"，而是**提示用户"你把无法核对的要求写进了提示词"**。
 *
 * 与另外两条边界的关系：本层是纯函数，不读 store、不发请求、不生成、不扣费，
 * 也不改入参（`deriveRows` 已经在 inspectCanvas 里算好，这里只做只读比对）。
 * 五条检查**没有对应的自动修复**：它们的依据全在用户写的剧情文字里，任何"自动补"
 * 都是替用户编造设定，违反"不覆盖用户内容"那条边界（见 fixes.ts 的头注释）。
 */

/** 相邻镜头之间的「承接标注」：写了就算用户已经交代过，本层不再提示 */
const STATE_MARKS: readonly string[] = [
  '【承接】',
  '承接上一镜',
  '承接上一镜头',
  '【状态延续】',
  '状态延续',
  '与上一镜头一致',
]

/**
 * 状态词族：衣着、携带物、伤势、情绪。
 *
 * 词表刻意只收**状态发生变化的标记词**（"换装""血迹""破涕为笑"），
 * 不收"衣服""情绪"这类常态词 —— 否则每一句描写都会命中，规则立刻退化成噪声。
 */
const STATE_FAMILIES: readonly { label: string; words: readonly string[] }[] = [
  { label: '伤势', words: ['血迹', '伤口', '包扎', '绷带', '淤青', '擦伤', '纱布', '拄拐'] },
  { label: '衣着', words: ['换装', '换了衣服', '换上', '脱下外套', '油污', '湿透', '破洞'] },
  { label: '情绪变化', words: ['破涕为笑', '转怒', '突然落泪', '情绪崩溃', '强颜欢笑'] },
]

/** 出画方向：必须写清"往哪一侧走出画面"，只说"走出画面"不算（那是可理解的，不必提示） */
const EXIT_PATTERN = /(?:从|向|往)?(?:画面|镜头)?(左|右)侧?(?:出画|走出画面|走出镜头|离开画面)/
/** 入画方向：同理，必须写清"从哪一侧进入" */
const ENTER_PATTERN = /(?:从|自)(?:画面|镜头)?(左|右)侧?(?:入画|走进画面|进入画面)/
/** 主光方向 */
const KEY_LIGHT_PATTERN = /主光(?:在|来自|位于|从)(左|右)侧?/

/** 跳切/转场标注：方向不接时，只要用户标了这些就不再提示（那本来就是合法的切） */
const CUT_MARKS: readonly string[] = [
  '【跳切】',
  '跳切',
  '【转场】',
  '转场',
  '【时空转换】',
  '时空转换',
  '另一空间',
  '另一场景',
]

/** 持物手：手别 + 动作词 + 后面跟的物件（物件最多 3 字，只为了在文案里给个可读的锚点） */
const HAND_PATTERN = /(左|右|双)手(持|拿|握|拎|端|举|攥|抱)([\u4e00-\u9fa5]{0,3})/
/** 换手说明 */
const HAND_MARKS: readonly string[] = [
  '换手',
  '换到另一只',
  '改用另一只',
  '接过',
  '倒手',
  '另一只手',
  '换了个手',
]

/** 道具数量：数字 + 量词 + 名词（只收实体量词，不收"个"——"一个人"太容易撞车） */
const PROP_PATTERN = /([一两二三四五])(把|只|束|杯|支|根|块|条)([\u4e00-\u9fa5]{1,3})/g

/**
 * 名词尾巴要剪掉的虚词/动词。
 *
 * `[\u4e00-\u9fa5]{1,3}` 会贪婪地把后面的动词一起吞进来：「两把黑伞站在门口」里的名词是
 * 「黑伞」，正则却给出「黑伞站」。不剪掉的话，「一把黑伞」和「两把黑伞站在门口」会被算成
 * 两个不同的名词，数量变化永远对不上——规则静默失效，比以前者误报更难发现。
 */
const PROP_NOUN_TAIL = new Set([
  '的', '在', '和', '与', '被', '把', '将', '往', '向', '从', '里', '中', '上', '下',
  '着', '了', '过', '站', '走', '坐', '跑', '说', '看', '是', '有', '就', '都', '也',
  '又', '再', '还', '已', '正', '要', '会', '能',
])
/** 数量变化说明 */
const COUNT_MARKS: readonly string[] = ['只剩', '多出', '又拿出', '丢掉', '少了', '捡起', '多了']

/** 无声/静音标注：写了它又配台词就是自相矛盾 */
const SILENT_MARKS: readonly string[] = [
  '无声',
  '静音',
  '没有对白',
  '无对白',
  '没有人说话',
  '默片',
  '无台词',
]

/**
 * 成品质感词（画质、口型、运动流畅度……）。
 *
 * 这些词描述的是**成片**的属性，不是生成描述。写着它们时，画布上要么已有结果
 * （那该由人眼/后续视觉审查去评），要么还没有结果（那现在无从核对）。
 * 本层的立场是后者：只提示"这一镜还没生成结果，这条要求现在核对不了"。
 */
const MEDIA_CLAIM_WORDS: readonly string[] = [
  '画质',
  '分辨率',
  '4k',
  '8k',
  '1080p',
  '720p',
  '口型',
  '对口型',
  '唇形',
  '帧率',
  '流畅度',
  '穿模',
  '噪点',
]

/** 提示词截断长度：消息里带台词/状态词时不能把整段念出来，只给可辨认的开头 */
const CLIP = 12

const hasAny = (text: string, words: readonly string[]): boolean =>
  words.some((word) => text.includes(word))

const clip = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= CLIP ? flat : `${flat.slice(0, CLIP)}…`
}

/** 一个镜头里"给生成模型看的文字"：图片提示词 + 视频运动描述 */
function shotText(row: StoryboardTableRow): string {
  return `${row.imagePrompt}\n${row.videoPrompt}`
}

/** 只保留画布上还存在的节点：定位按钮落到空节点上比不给按钮更糟 */
function existingIds(nodeById: ReadonlyMap<string, CanvasNode>, ids: readonly string[]): string[] {
  const out: string[] = []
  for (const id of ids) {
    if (!nodeById.has(id) || out.includes(id)) continue
    out.push(id)
  }
  return out
}

/** 相邻两镜头共用的发现构造：五条规则都要"指出是哪两个镜头之间"，所以统一从这里出 */
function pairFinding(input: {
  code: DirectorFinding['code']
  message: string
  prev: StoryboardTableRow
  cur: StoryboardTableRow
  nodeById: ReadonlyMap<string, CanvasNode>
}): DirectorFinding {
  return {
    code: input.code,
    severity: 'warn',
    message: input.message,
    nodeIds: existingIds(input.nodeById, [input.prev.imageNodeId, input.cur.imageNodeId]),
    // 归属后一个镜头：用户读到时是"这个镜头和上一个对不上"，定位也该落在这里
    groupId: input.cur.groupId,
  }
}

/**
 * 第 1 条：衣着 / 携带物 / 伤势 / 情绪的变化要能追溯到故事或前一镜头。
 *
 * 判定：本镜头出现了某族的"变化标记词"，而上一镜头的文字里没有任何同族词、
 * 本镜头也没有写承接标注 —— 这时"这个状态是从哪来的"没有交代，值得提一句。
 *
 * 为什么必须锚在**状态词**上而不是"两镜文字不同"：镜头之间本来就应该有变化，
 * 文字不同是常态。只有"凭空出现的新状态"才是问题。
 */
function stateFindings(
  rows: readonly StoryboardTableRow[],
  nodeById: ReadonlyMap<string, CanvasNode>,
): DirectorFinding[] {
  const out: DirectorFinding[] = []
  for (let index = 1; index < rows.length; index += 1) {
    const cur = rows[index]
    const prev = rows[index - 1]
    const text = shotText(cur)
    if (hasAny(text, STATE_MARKS)) continue
    const prevText = shotText(prev)
    for (const family of STATE_FAMILIES) {
      const word = family.words.find((one) => text.includes(one))
      if (!word) continue
      if (family.words.some((one) => prevText.includes(one))) continue
      out.push(pairFinding({
        code: 'continuity_state_unmarked',
        prev,
        cur,
        nodeById,
        message: `「${cur.name}」出现「${word}」（${family.label}），但上一镜头「${prev.name}」`
          + '没有对应状态，也没有标注承接：这个状态从哪来的需要交代',
      }))
    }
  }
  return out
}

/**
 * 第 2 条：空间相对位置、出入方向、视线与主光方向要可理解，跳切要标注。
 *
 * 只做两件机器能证的事：
 * - 上一镜"向右出画"、下一镜"从右侧入画"：人物的屏幕运动方向反了；
 * - 相邻两镜主光从一侧换到另一侧：光轴翻转，同场景里不可能自然发生。
 *
 * 两条都只在下一镜**没有**写跳切/转场标注时才提示 —— 标了就是用户已经交代过，
 * 那属于合法剪辑，不该再被提醒。
 */
function spaceFindings(
  rows: readonly StoryboardTableRow[],
  nodeById: ReadonlyMap<string, CanvasNode>,
): DirectorFinding[] {
  const out: DirectorFinding[] = []
  for (let index = 1; index < rows.length; index += 1) {
    const cur = rows[index]
    const prev = rows[index - 1]
    const prevText = shotText(prev)
    const text = shotText(cur)
    if (hasAny(text, CUT_MARKS)) continue

    const exit = EXIT_PATTERN.exec(prevText)
    const enter = ENTER_PATTERN.exec(text)
    if (exit && enter && exit[1] === enter[1]) {
      const side = enter[1] === '左' ? '左侧' : '右侧'
      out.push(pairFinding({
        code: 'continuity_space_unmarked',
        prev,
        cur,
        nodeById,
        message: `「${prev.name}」从${side}出画，「${cur.name}」又从${side}入画：`
          + '屏幕方向反了，若确为跳切或换了场景请标注',
      }))
    }

    const prevLight = KEY_LIGHT_PATTERN.exec(prevText)
    const light = KEY_LIGHT_PATTERN.exec(text)
    if (prevLight && light && prevLight[1] !== light[1]) {
      const from = prevLight[1] === '左' ? '左侧' : '右侧'
      const to = light[1] === '左' ? '左侧' : '右侧'
      out.push(pairFinding({
        code: 'continuity_space_unmarked',
        prev,
        cur,
        nodeById,
        message: `主光从「${prev.name}」的${from}换到「${cur.name}」的${to}：`
          + '同一空间里光轴不会自己翻面，若确为跳切请标注',
      }))
    }
  }
  return out
}

/** 抽出"哪只手在持物"，返回 `右手持伞` 这样的可读片段；没有就返回 null */
function handOf(text: string): { hand: string; phrase: string } | null {
  const match = HAND_PATTERN.exec(text)
  if (!match) return null
  return { hand: match[1], phrase: `${match[1]}手${match[2]}${match[3] ?? ''}` }
}

/** 抽出本文里出现的道具数量：名词 → 数量（"一把黑伞" → { 黑伞: 1 }） */
function propCounts(text: string): Map<string, number> {
  const out = new Map<string, number>()
  const digits: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5 }
  for (const match of text.matchAll(PROP_PATTERN)) {
    let noun = match[3]
    while (noun.length > 0 && PROP_NOUN_TAIL.has(noun[noun.length - 1])) {
      noun = noun.slice(0, -1)
    }
    if (noun === '') continue
    if (!out.has(noun)) out.set(noun, digits[match[1]] ?? 1)
  }
  return out
}

/**
 * 第 3 条：动作起终点衔接，不能无说明地换持物手、道具数量或人物位置。
 *
 * 人物位置的自动判定需要画面坐标，文字层没有可靠依据，所以本层只做两件能证的：
 * 换持物手、道具数量变化。位置漂移留给人工与后续视觉审查 —— 把它写成"猜"的规则
 * 才是真正的失职。
 */
function actionFindings(
  rows: readonly StoryboardTableRow[],
  nodeById: ReadonlyMap<string, CanvasNode>,
): DirectorFinding[] {
  const out: DirectorFinding[] = []
  for (let index = 1; index < rows.length; index += 1) {
    const cur = rows[index]
    const prev = rows[index - 1]
    const prevText = shotText(prev)
    const text = shotText(cur)

    const before = handOf(prevText)
    const now = handOf(text)
    if (before && now && before.hand !== now.hand && !hasAny(text, HAND_MARKS)) {
      out.push(pairFinding({
        code: 'continuity_action_unmarked',
        prev,
        cur,
        nodeById,
        message: `「${prev.name}」是${before.phrase}，「${cur.name}」变成${now.phrase}：`
          + '中间没有换手说明，动作接不上',
      }))
    }

    const prevProps = propCounts(prevText)
    for (const [noun, count] of propCounts(text)) {
      const prevCount = prevProps.get(noun)
      if (prevCount === undefined || prevCount === count) continue
      if (hasAny(text, COUNT_MARKS)) continue
      out.push(pairFinding({
        code: 'continuity_action_unmarked',
        prev,
        cur,
        nodeById,
        message: `「${prev.name}」有 ${prevCount} ${noun}，「${cur.name}」变成 ${count} ${noun}：`
          + '道具数量变了却没有交代',
      }))
    }
  }
  return out
}

/**
 * 第 4 条：对话、环境声、动作声要与镜头里实际发生的事一致。
 *
 * 声音"贴不贴"没法用词表判定，所以只做能证的自相矛盾：镜头文字写了无声/静音，
 * 同一个镜头却挂着有台词的配音节点（continuity.md 明确"不为无声设定擅自添加对白"）。
 *
 * 注意这里**不改**任何东西：台词和无声标注都是用户写的内容，谁对谁错只有用户知道，
 * 面板只把矛盾摆出来，不替任何一方删除。
 */
function soundFindings(
  rows: readonly StoryboardTableRow[],
  nodeById: ReadonlyMap<string, CanvasNode>,
): DirectorFinding[] {
  const out: DirectorFinding[] = []
  for (const row of rows) {
    const text = shotText(row)
    const mark = SILENT_MARKS.find((one) => text.includes(one))
    if (!mark) continue
    if (row.audioNodeId === null || row.audioPrompt.trim() === '') continue
    out.push({
      code: 'sound_conflict',
      severity: 'warn',
      message: `「${row.name}」写了「${mark}」，但配音节点有台词「${clip(row.audioPrompt)}」：`
        + '两者只能留一个',
      nodeIds: existingIds(nodeById, [row.imageNodeId, row.audioNodeId]),
      groupId: row.groupId,
    })
  }
  return out
}

/**
 * 第 5 条：还没有实际图像或视频时只能审阅文字方案，不能评价画质、口型、运动效果。
 *
 * 这条在体检层是**反向**落地的，也是本文件最容易被误解的一处：
 * 本层从来不去评价成片（也评价不了，这里没有像素），它做的是——当用户把
 * "4K 画质""口型同步""运动流畅"这类**成片属性**写进提示词、而这一镜还没有生成结果时，
 * 明确告诉他"这条要求现在核对不了"。素材已经生成的那一镜不报：那时该由人去看，
 * 面板冒充"检查过了"比不检查更糟。
 */
function mediaFindings(
  rows: readonly StoryboardTableRow[],
  nodeById: ReadonlyMap<string, CanvasNode>,
): DirectorFinding[] {
  const out: DirectorFinding[] = []
  for (const row of rows) {
    const imageReady = row.imageStatus === 'succeeded' && row.imageAssetId !== undefined
    const videoReady = row.videoStatus === 'succeeded' && row.videoAssetId !== undefined

    const claimed = (text: string): string | undefined =>
      MEDIA_CLAIM_WORDS.find((word) => text.toLowerCase().includes(word))

    const imageWord = claimed(row.imagePrompt)
    if (imageWord && !imageReady) {
      out.push({
        code: 'media_claim_uncheckable',
        severity: 'warn',
        message: `「${row.name}」的图片提示词写了「${imageWord}」，但这一镜还没有生成结果：`
          + '现在只能审文字方案，无从核对成片效果',
        nodeIds: existingIds(nodeById, [row.imageNodeId]),
        groupId: row.groupId,
      })
    }

    if (row.videoNodeId === null) continue
    const videoWord = claimed(row.videoPrompt)
    if (!videoWord || videoReady) continue
    out.push({
      code: 'media_claim_uncheckable',
      severity: 'warn',
      message: `「${row.name}」的视频提示词写了「${videoWord}」，但这一镜还没有生成结果：`
        + '现在只能审文字方案，无从核对运动效果',
      nodeIds: existingIds(nodeById, [row.videoNodeId]),
      groupId: row.groupId,
    })
  }
  return out
}

/**
 * 五条连续性检查的入口：输入是**已经派生好的镜头表**（顺序即画布上的镜头顺序），
 * 输出是待合并的发现。
 *
 * 只比较**相邻**镜头：连续性本来就是"前一镜头 → 这一镜头"的接续关系，
 * 隔一个镜头去比会把"第三镜换场"这种正常写法当成问题。
 */
export function continuityFindings(
  rows: readonly StoryboardTableRow[],
  nodeById: ReadonlyMap<string, CanvasNode>,
): DirectorFinding[] {
  if (rows.length === 0) return []
  return [
    ...stateFindings(rows, nodeById),
    ...spaceFindings(rows, nodeById),
    ...actionFindings(rows, nodeById),
    ...soundFindings(rows, nodeById),
    ...mediaFindings(rows, nodeById),
  ]
}
