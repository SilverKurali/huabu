import { describe, expect, it } from 'vitest'

import {
  DEFAULT_STORYBOARD_MOTION,
  MAX_SHOT_PROMPT,
  MAX_SHOT_TITLE,
  MAX_SHOTS,
  textLength,
} from '@/canvas/storyboard/planner'
import { PARAM_PROMPT_MAX } from '@/store/graphCodec'

import {
  MAX_SCENE_BODY,
  MAX_SCENE_TITLE,
  MAX_SCENES,
  MAX_SCRIPT_TOTAL,
  parseScriptDoc,
  toStoryboardShots,
  type ScriptParseResult,
} from './scriptDoc'

/** 造一份"总字数正好是 target"的十二场剧本，零头补在最后一场正文里 */
function scriptOfTotalChars(target: number, unit = '甲'): string {
  const heads = Array.from({ length: MAX_SCENES }, (_, i) => `## 第${i + 1}场`)
  const overhead = heads.join('\n').length + heads.length * 2
  const bodyLength = Math.floor((target - overhead) / MAX_SCENES)
  const body = unit.repeat(bodyLength)
  const script = heads.map((head) => `${head}\n${body}`).join('\n')
  // 零头必然很小（< 场次数），补上去以后单场正文仍远低于上限
  return script + unit.repeat(target - textLength(script))
}

/** `${count} 场`的剧本：正文里故意写"第N场的正文"，它不该被当成标题行 */
function scriptOfScenes(count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `第${i + 1}场：场次${i + 1}\n第${i + 1}场的正文`,
  ).join('\n')
}

const lines = (...items: string[]) => items.join('\n')

describe('上限口径', () => {
  it('场次/单场/标题取自 storyboard/planner，总长取自 graphCodec.PARAM_PROMPT_MAX', () => {
    expect(MAX_SCENES).toBe(MAX_SHOTS)
    expect(MAX_SCENE_BODY).toBe(MAX_SHOT_PROMPT)
    expect(MAX_SCENE_TITLE).toBe(MAX_SHOT_TITLE)
    // 正文要落进节点 prompt：客户端 PARAM_PROMPT_MAX 与服务端 GenerateIn.prompt(4000)
    // 才是这条线。分镜向导的 6000 是不落节点的临时表单字段，比这里宽，不能拿来做上限。
    expect(MAX_SCRIPT_TOTAL).toBe(PARAM_PROMPT_MAX)
    expect(PARAM_PROMPT_MAX).toBe(4000)
  })
})

describe('场次标题行：井号', () => {
  it('#/##/### 都开新场，标题去掉井号', () => {
    const result = parseScriptDoc(
      lines('# 雨夜巷口', '雨从檐口滴下来', '## 门内', '她推门进来', '### 尾声', '灯灭了'),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.source).toBe('heading')
    expect(result.doc.scenes.map((s) => s.title)).toEqual(['雨夜巷口', '门内', '尾声'])
    expect(result.doc.scenes.map((s) => s.body)).toEqual([
      '雨从檐口滴下来',
      '她推门进来',
      '灯灭了',
    ])
    expect(result.doc.scenes.map((s) => s.index)).toEqual([1, 2, 3])
  })

  it('## 第3场：雨夜 这种叠加写法剥到只剩标题，不重复显示编号', () => {
    const result = parseScriptDoc(lines('## 第3场：雨夜', '她停下脚步'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].title).toBe('雨夜')
  })

  it('井号不带空格、四级以上井号都不算标题行', () => {
    const result = parseScriptDoc(lines('#标签', '雨还在下', '#### 这不是标题', '她抬头'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    // 一个标题行都没认出来 → 全文只有一个段落（空行分场）
    expect(result.doc.source).toBe('blank-line')
    expect(result.doc.scenes).toHaveLength(1)
    expect(result.doc.scenes[0].title).toBe('第 1 段')
  })

  it('「# 待补」「## TODO」是写作占位，不是场次', () => {
    const onlyPlaceholder = parseScriptDoc(lines('# 待补', '## TODO', '她推门进来'))
    if (!onlyPlaceholder.ok) throw new Error('这份剧本应当解析成功')
    // 两行占位都不算标题 → 退回空行分场，不会凭空多出两个空镜头
    expect(onlyPlaceholder.doc.source).toBe('blank-line')
    expect(onlyPlaceholder.doc.scenes).toHaveLength(1)
    expect(onlyPlaceholder.doc.scenes[0].body).toBe('# 待补\n## TODO\n她推门进来')

    // 有真标题时，占位行留在该场正文里（原文不丢，只是不切场）
    const mixed = parseScriptDoc(lines('# 雨夜巷口', '她推门进来', '# 待补'))
    if (!mixed.ok) throw new Error('这份剧本应当解析成功')
    expect(mixed.doc.scenes.map((s) => s.title)).toEqual(['雨夜巷口'])
    expect(mixed.doc.scenes[0].body).toBe('她推门进来\n# 待补')
  })

  it('占位后面写了内容的「# 待补：雨夜打斗」仍是真标题', () => {
    const result = parseScriptDoc(lines('# 待补：雨夜打斗', '她和他撞在一起'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.source).toBe('heading')
    expect(result.doc.scenes[0].title).toBe('待补：雨夜打斗')
  })
})

describe('场次标题行：第N场 / 场景N / INT. / 内景', () => {
  it('阿拉伯数字、中文数字、中英文冒号都能认', () => {
    const result = parseScriptDoc(
      lines('第3场：雨夜巷口', '她停下脚步', '第十场 天亮', '他抬头', '第12场:门外', '雨停了'),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes.map((s) => s.title)).toEqual(['雨夜巷口', '天亮', '门外'])
    expect(result.doc.scenes.map((s) => s.body)).toEqual([
      '她停下脚步',
      '他抬头',
      '雨停了',
    ])
  })

  it('场景 2（编号后没有标题）用标记本身当标题', () => {
    const result = parseScriptDoc(lines('场景 2', '她推门进来', '场景3：门外', '他抬头'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes.map((s) => s.title)).toEqual(['场景 2', '门外'])
  })

  it('INT./EXT. 大小写不敏感，内景/外景同样开新场', () => {
    const result = parseScriptDoc(
      lines('INT. 咖啡馆 - 夜', '她坐在窗边', 'ext. 街道 - 日', '他走过', '内景：楼道', '灯坏了'),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes.map((s) => s.title)).toEqual([
      '咖啡馆 - 夜',
      '街道 - 日',
      '楼道',
    ])
    expect(result.doc.scenes[2].body).toBe('灯坏了')
  })

  it('光秃秃的「外景」也算标题行', () => {
    const result = parseScriptDoc(lines('外景', '雨停了', '内景', '她擦干头发'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes.map((s) => s.title)).toEqual(['外景', '内景'])
  })

  it('「第1场的雨里」是正文，不是标题行', () => {
    const result = parseScriptDoc(lines('第1场：雨夜', '第1场的雨里她停下了脚步'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes).toHaveLength(1)
    expect(result.doc.scenes[0].body).toBe('第1场的雨里她停下了脚步')
  })
})

describe('标题行之前的正文归「开场」场', () => {
  it('有开场正文时第一场叫「开场」', () => {
    const result = parseScriptDoc(lines('雨从檐口滴下来。', '## 第一场', '她推门进来'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes.map((s) => s.title)).toEqual(['开场', '第一场'])
    expect(result.doc.scenes[0].body).toBe('雨从檐口滴下来。')
    expect(result.doc.scenes[1].index).toBe(2)
  })

  it('开场只有空行时不产生空的「开场」场', () => {
    const result = parseScriptDoc(lines('', '', '   ', '## 第一场', '她推门进来', ''))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes).toHaveLength(1)
    expect(result.doc.scenes[0].title).toBe('第一场')
  })
})

describe('一个标题行都没有时按空行分场', () => {
  it('首尾空行、连续多空行、段内换行都按分镜向导的规则处理', () => {
    const result = parseScriptDoc(
      lines('', '', '雨夜的巷口，她停下脚步', '把伞收了起来', '', '', '他抬头看她', '', '门开了', ''),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.source).toBe('blank-line')
    expect(result.doc.scenes.map((s) => s.title)).toEqual(['第 1 段', '第 2 段', '第 3 段'])
    expect(result.doc.scenes.map((s) => s.body)).toEqual([
      '雨夜的巷口，她停下脚步\n把伞收了起来',
      '他抬头看她',
      '门开了',
    ])
  })

  it('全空白输入直接报 empty，不产出空场', () => {
    for (const blank of ['', '   ', '\n\n\n', '\r\n\r\n', '\t\n \n\t']) {
      const result = parseScriptDoc(blank)
      if (result.ok || result.code !== 'empty') throw new Error(`期望 empty：${JSON.stringify(blank)}`)
      expect(result.message).toContain('还没有内容')
    }
  })
})

describe('台词提取', () => {
  it('中文冒号、英文冒号都算台词，顺序与原文一致', () => {
    const result = parseScriptDoc(
      lines('第1场：雨夜', '她推门进来', '小满：你来了', '阿澈: 我来了', '小满：把伞给我'),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].dialogue).toEqual([
      { speaker: '小满', text: '你来了' },
      { speaker: '阿澈', text: '我来了' },
      { speaker: '小满', text: '把伞给我' },
    ])
  })

  it('body 保留台词行原文与换行，只去首尾空白', () => {
    const result = parseScriptDoc('  第1场：雨夜  \n  她推门进来  \n小满：你来了  \n')
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    // 首尾空白被去掉（行首缩进、块尾空行），场内行尾空格是原文，不擅自改写
    expect(result.doc.scenes[0].body).toBe('她推门进来  \n小满：你来了')
    expect(result.doc.scenes[0].dialogue).toHaveLength(1)
  })

  it('没有冒号的行、说话人带空格的行都不算台词', () => {
    const result = parseScriptDoc(
      lines('第1场：雨夜', '她推门进来', '雨停了', '小 满：你来了', '她说 别走：也不算'),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].dialogue).toEqual([])
  })

  it('说话人最多 20 字：20 字算台词，21 字不算', () => {
    const twenty = '一二三四五六七八九十一二三四五六七八九十'
    expect(textLength(twenty)).toBe(20)
    const result = parseScriptDoc(
      lines('第1场：雨夜', `${twenty}：二十字说话人`, `${twenty}多：二十一字说话人`),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].dialogue).toEqual([
      { speaker: twenty, text: '二十字说话人' },
    ])
  })

  it('说话人长度按码点算：20 个 emoji 算台词，21 个不算', () => {
    const twenty = '🎬'.repeat(20)
    // UTF-16 长度是 40：按码元算会把这条正常台词丢掉
    expect(twenty.length).toBe(40)
    expect(textLength(twenty)).toBe(20)
    const result = parseScriptDoc(
      lines('第1场：雨夜', `${twenty}：二十个 emoji`, `${'🎬'.repeat(21)}：二十一个`),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].dialogue).toEqual([
      { speaker: twenty, text: '二十个 emoji' },
    ])
  })

  it('时间戳与比例不算台词，正常台词一条都不少', () => {
    const result = parseScriptDoc(
      lines(
        '第1场：雨夜',
        '12:30 她走进来',
        '１２：３０ 她走进来',
        '3:2 比分挂在墙上',
        '小满：你来了',
        '旁白：夜很深',
      ),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    // 时间行若被认成台词会多出「12 说 30 她走进来」这条不存在的配音
    expect(result.doc.scenes[0].dialogue).toEqual([
      { speaker: '小满', text: '你来了' },
      { speaker: '旁白', text: '夜很深' },
    ])
  })

  it('纯数字说话人（1998：那一年）不算台词', () => {
    const result = parseScriptDoc(lines('第1场：雨夜', '1998：那一年夏天', '１９９８：全角数字同样不算'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].dialogue).toEqual([])
  })

  it('「注意：别回头」仍算台词（结构性规则不猜语义）', () => {
    // 没有角色名词典就分不开"说话人"和"带冒号的短提示"；只拦能确定不是说话人的形态
    // （时间 / 纯数字 / 带空格 / 超长），其余交给预览里可见的"台词 N 条"。
    const result = parseScriptDoc(lines('第1场：雨夜', '注意：别回头'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].dialogue).toEqual([{ speaker: '注意', text: '别回头' }])
  })

  it('冒号后没有台词的行（「小满：」）不算台词', () => {
    const result = parseScriptDoc(lines('第1场：雨夜', '小满：'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].dialogue).toEqual([])
  })
})

describe('四种错误码（超限一律报错、绝不截断）', () => {
  it('12 场通过，13 场报 too_many_scenes 且不丢场次', () => {
    const ok = parseScriptDoc(scriptOfScenes(MAX_SCENES))
    if (!ok.ok) throw new Error('12 场应当解析成功')
    expect(ok.doc.scenes).toHaveLength(MAX_SCENES)
    expect(ok.doc.scenes[MAX_SCENES - 1].title).toBe(`场次${MAX_SCENES}`)

    const many = parseScriptDoc(scriptOfScenes(MAX_SCENES + 1))
    if (many.ok || many.code !== 'too_many_scenes') throw new Error('期望 too_many_scenes')
    expect(many.count).toBe(MAX_SCENES + 1)
    expect(many.message).toContain(String(MAX_SCENES + 1))
    expect(many.message).toContain(String(MAX_SCENES))
    // 失败就是一场都没用，不能说成"已截断到 12 场"
    expect(many.message).toContain('没有做任何修改')
  })

  it('单场 600 字通过，601 字报 scene_too_long 并写清第几场', () => {
    const ok = parseScriptDoc(lines('第1场：雨夜', '甲'.repeat(MAX_SCENE_BODY)))
    if (!ok.ok) throw new Error('600 字应当通过')
    expect(textLength(ok.doc.scenes[0].body)).toBe(MAX_SCENE_BODY)

    const long = parseScriptDoc(lines('第1场：雨夜', '甲'.repeat(MAX_SCENE_BODY + 1)))
    if (long.ok || long.code !== 'scene_too_long') throw new Error('期望 scene_too_long')
    expect(long.scene).toBe(1)
    expect(long.length).toBe(MAX_SCENE_BODY + 1)
    expect(long.message).toContain('第 1 场')
    expect(long.message).toContain(String(MAX_SCENE_BODY + 1))
    expect(long.message).toContain(String(MAX_SCENE_BODY))
  })

  it('超长的第二场报的场次序号仍是 2', () => {
    const long = parseScriptDoc(
      lines('第1场：雨夜', '她停下脚步', '第2场：门内', '乙'.repeat(MAX_SCENE_BODY + 5)),
    )
    if (long.ok || long.code !== 'scene_too_long') throw new Error('期望 scene_too_long')
    expect(long.scene).toBe(2)
    expect(long.length).toBe(MAX_SCENE_BODY + 5)
  })

  it(`全文 ${MAX_SCRIPT_TOTAL} 字通过，${MAX_SCRIPT_TOTAL + 1} 字报 too_long`, () => {
    const exact = scriptOfTotalChars(MAX_SCRIPT_TOTAL)
    expect(textLength(exact)).toBe(MAX_SCRIPT_TOTAL)
    const ok = parseScriptDoc(exact)
    if (!ok.ok) throw new Error(`${MAX_SCRIPT_TOTAL} 字应当通过`)
    expect(ok.doc.scenes).toHaveLength(MAX_SCENES)

    const long = parseScriptDoc(scriptOfTotalChars(MAX_SCRIPT_TOTAL + 1))
    if (long.ok || long.code !== 'too_long') throw new Error('期望 too_long')
    expect(long.length).toBe(MAX_SCRIPT_TOTAL + 1)
    expect(long.message).toContain(String(MAX_SCRIPT_TOTAL))
  })

  it('12 场满编（每场 600 字，共 7200+）报的是 too_long，不是场次数或单场长度', () => {
    // 顺序钉死：总长是"存不进节点 prompt"的硬上限，先报它才不会让用户
    // 白删到只剩 6 场还超长。场次/单场都合规也救不回整份超长。
    const full = Array.from(
      { length: MAX_SCENES },
      (_, i) => `## 第${i + 1}场\n${'甲'.repeat(MAX_SCENE_BODY)}`,
    ).join('\n')
    expect(MAX_SCENES * MAX_SCENE_BODY).toBeGreaterThan(MAX_SCRIPT_TOTAL)
    const result = parseScriptDoc(full)
    if (result.ok || result.code !== 'too_long') throw new Error('期望 too_long')
    expect(result.length).toBeGreaterThan(MAX_SCENES * MAX_SCENE_BODY)
    expect(result.message).toContain(String(MAX_SCRIPT_TOTAL))
  })
})

describe('长度按 Unicode 码点计（与 planner.textLength 同口径）', () => {
  it('400 个 emoji 的正文通过（UTF-16 会算成 800 字而被误拦）', () => {
    const body = '🎬'.repeat(400)
    expect(body.length).toBe(800)
    const result = parseScriptDoc(lines('第1场：雨夜', body))
    if (!result.ok) throw new Error('400 个 emoji 应当通过')
    expect(textLength(result.doc.scenes[0].body)).toBe(400)
  })

  it('601 个 emoji 报 scene_too_long，length 记的是码点数', () => {
    const result = parseScriptDoc(lines('第1场：雨夜', '🎬'.repeat(MAX_SCENE_BODY + 1)))
    if (result.ok || result.code !== 'scene_too_long') throw new Error('期望 scene_too_long')
    expect(result.length).toBe(MAX_SCENE_BODY + 1)
  })

  it(`整份 ${MAX_SCRIPT_TOTAL} 个 emoji 通过（UTF-16 字符数是上限的两倍也不误判）`, () => {
    const emoji = scriptOfTotalChars(MAX_SCRIPT_TOTAL, '🎬')
    expect(textLength(emoji)).toBe(MAX_SCRIPT_TOTAL)
    expect(emoji.length).toBeGreaterThan(MAX_SCRIPT_TOTAL)
    const result = parseScriptDoc(emoji)
    if (!result.ok) throw new Error(`${MAX_SCRIPT_TOTAL} 个 emoji 应当通过`)
    expect(result.doc.scenes).toHaveLength(MAX_SCENES)
  })

  it('中文混排 + emoji 的台词原文一字不改', () => {
    const result = parseScriptDoc(lines('第1场：雨夜', '小满：别走🎬——“等等”'))
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    expect(result.doc.scenes[0].dialogue).toEqual([
      { speaker: '小满', text: '别走🎬——“等等”' },
    ])
  })
})

describe('标题 40 码点边界（只有标题允许截断）', () => {
  it('40 码点不截，41 码点截成 39 + …', () => {
    const forty = '甲'.repeat(MAX_SCENE_TITLE)
    const ok = parseScriptDoc(lines(`# ${forty}`, '她推门进来'))
    if (!ok.ok) throw new Error('40 码点标题应当通过')
    expect(ok.doc.scenes[0].title).toBe(forty)

    const truncated = parseScriptDoc(lines(`# ${'甲'.repeat(MAX_SCENE_TITLE + 1)}`, '她推门进来'))
    if (!truncated.ok) throw new Error('这份剧本应当解析成功')
    expect(truncated.doc.scenes[0].title).toBe(`${'甲'.repeat(MAX_SCENE_TITLE - 1)}…`)
    expect(textLength(truncated.doc.scenes[0].title)).toBe(MAX_SCENE_TITLE)
  })

  it('emoji 标题按码点算：30 个不截，41 个截成 39 + …', () => {
    const thirty = parseScriptDoc(lines(`# ${'🎬'.repeat(30)}`, '她推门进来'))
    if (!thirty.ok) throw new Error('30 个 emoji 标题应当通过')
    expect(thirty.doc.scenes[0].title).toBe('🎬'.repeat(30))
    expect(textLength(thirty.doc.scenes[0].title)).toBe(30)

    const many = parseScriptDoc(lines(`# ${'🎬'.repeat(MAX_SCENE_TITLE + 1)}`, '她推门进来'))
    if (!many.ok) throw new Error('这份剧本应当解析成功')
    expect(many.doc.scenes[0].title).toBe(`${'🎬'.repeat(MAX_SCENE_TITLE - 1)}…`)
  })

  it('正文永远不截断：超长正文是报错，不是悄悄砍掉', () => {
    const result = parseScriptDoc(lines('第1场：雨夜', '乙'.repeat(MAX_SCENE_BODY + 1)))
    if (result.ok || result.code !== 'scene_too_long') throw new Error('期望 scene_too_long')
    // 报错里没有出现任何"已截断"的说法
    expect(result.message).not.toContain('截断')
  })
})

describe('toStoryboardShots 适配分镜', () => {
  it('条数与顺序跟场次一致，prompt 就是正文，motion 用分镜层的默认值', () => {
    const result = parseScriptDoc(
      lines('第1场：雨夜', '她推门进来', '小满：你来了', '', '第2场：门外', '他抬头'),
    )
    if (!result.ok) throw new Error('这份剧本应当解析成功')
    const shots = toStoryboardShots(result.doc)
    expect(shots).toHaveLength(result.doc.scenes.length)
    expect(shots.map((s) => s.title)).toEqual(['雨夜', '门外'])
    expect(shots.map((s) => s.prompt)).toEqual(['她推门进来\n小满：你来了', '他抬头'])
    expect(shots.map((s) => s.prompt)).toEqual(result.doc.scenes.map((s) => s.body))
    for (const shot of shots) expect(shot.motion).toBe(DEFAULT_STORYBOARD_MOTION)
    expect(DEFAULT_STORYBOARD_MOTION).toBe('')
  })

  it('一场景一条：12 场就是 12 条，1 场就是 1 条', () => {
    const twelve = parseScriptDoc(scriptOfScenes(MAX_SCENES))
    if (!twelve.ok) throw new Error('12 场应当解析成功')
    expect(toStoryboardShots(twelve.doc)).toHaveLength(MAX_SCENES)

    const one = parseScriptDoc('只有一段')
    if (!one.ok) throw new Error('单段应当解析成功')
    expect(toStoryboardShots(one.doc)).toHaveLength(1)
  })

  it('手工构造的 doc 也按 40 码点规则收标题（幂等，不改正文）', () => {
    const shots = toStoryboardShots({
      source: 'heading',
      scenes: [
        { index: 1, title: '甲'.repeat(MAX_SCENE_TITLE + 1), body: '正文原样', dialogue: [] },
      ],
    })
    expect(shots[0].title).toBe(`${'甲'.repeat(MAX_SCENE_TITLE - 1)}…`)
    expect(shots[0].prompt).toBe('正文原样')
  })
})

describe('解析结果是纯函数', () => {
  it('同一份输入解析两次得到完全相同的场次', () => {
    const script = lines('开场旁白', '第1场：雨夜', '小满：你来了', '第2场：门外', '他抬头')
    const first: ScriptParseResult = parseScriptDoc(script)
    const second = parseScriptDoc(script)
    if (!first.ok || !second.ok) throw new Error('这份剧本应当解析成功')
    expect(second.doc).toEqual(first.doc)
  })
})
