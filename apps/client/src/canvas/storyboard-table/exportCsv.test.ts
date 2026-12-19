import { describe, expect, it } from 'vitest'

import { CSV_BOM, CSV_COLUMNS, CSV_EOL, csvField, storyboardToCsv } from './exportCsv'
import {
  audioStatusLabel,
  nodeStatusLabel,
  type StoryboardTableModel,
  type StoryboardTableRow,
} from './rows'

const row = (patch: Partial<StoryboardTableRow> = {}): StoryboardTableRow => ({
  groupId: 'g1',
  name: '镜头 1',
  order: 1,
  imageNodeId: 'img-1',
  videoNodeId: null,
  imagePrompt: '',
  videoPrompt: '',
  imageStatus: 'idle',
  videoStatus: null,
  audioNodeId: null,
  audioPrompt: '',
  audioStatus: null,
  ...patch,
})

const model = (...rows: StoryboardTableRow[]): StoryboardTableModel => ({ rows, skipped: [] })

/** 去掉 BOM 与结尾 EOL 后的数据行；CSV 的 EOL 是 CRLF，字段内部的 `\n` 不会把行拆开 */
function dataLines(text: string): string[] {
  const body = text.startsWith(CSV_BOM) ? text.slice(CSV_BOM.length) : text
  const trimmed = body.endsWith(CSV_EOL) ? body.slice(0, -CSV_EOL.length) : body
  return trimmed === '' ? [] : trimmed.split(CSV_EOL)
}

const TRUNCATED_SUFFIX = '…（已截断）'

describe('分镜清单 CSV：表头与列顺序', () => {
  it('列顺序逐字固定，顺序变了下游按列号取值就全错位', () => {
    expect([...CSV_COLUMNS]).toEqual([
      '镜头',
      '标题',
      '图片提示词',
      '视频提示词',
      '台词',
      '图片状态',
      '视频状态',
      '配音状态',
    ])
  })

  it('默认输出表头，逐列断言而不是整串比对（错位能被定位到具体列）', () => {
    const { text, rows, truncated } = storyboardToCsv(model())

    expect(text.startsWith(CSV_BOM)).toBe(true)
    const lines = dataLines(text)
    expect(lines).toHaveLength(1)
    expect(lines[0].split(',')).toEqual([...CSV_COLUMNS])
    expect(rows).toBe(0)
    expect(truncated).toBe(0)
  })

  it('includeHeader:false 时不输出表头，第一行就是第一条镜头', () => {
    const { text } = storyboardToCsv(model(row({ name: '开场' })), { includeHeader: false })

    const lines = dataLines(text)
    expect(lines).toHaveLength(1)
    expect(lines[0].split(',')[1]).toBe('开场')
    expect(text).not.toContain('图片提示词')
  })
})

describe('分镜清单 CSV：一行完整数据', () => {
  it('八个字段按列顺序取值，状态文案直接来自 rows.ts', () => {
    const source = row({
      order: 7,
      name: '第三镜',
      imagePrompt: '雨夜她停下',
      videoPrompt: '镜头推进',
      audioPrompt: '她：我来了',
      imageStatus: 'succeeded',
      imageAssetId: 'asset-img',
      videoStatus: 'running',
      audioStatus: 'idle',
      audioAssetId: 'asset-audio',
    })

    const { text, rows } = storyboardToCsv(model(source))

    expect(rows).toBe(1)
    // 期望文案调用同一对函数：测试要证明"导出用的是这套字典"，不是复述一份中文
    expect(dataLines(text)[1].split(',')).toEqual([
      '7',
      '第三镜',
      '雨夜她停下',
      '镜头推进',
      '她：我来了',
      nodeStatusLabel('succeeded', true),
      nodeStatusLabel('running', false),
      audioStatusLabel('idle', true),
    ])
    expect(dataLines(text)[1].split(',')[5]).toBe('已生成')
    expect(dataLines(text)[1].split(',')[6]).toBe('生成中')
    expect(dataLines(text)[1].split(',')[7]).toBe('已有音频')
  })

  it('没有视频/音频节点时对应四列都是空串，不写界面提示语', () => {
    const { text } = storyboardToCsv(model(row({ name: '仅图片' })), { includeHeader: false })

    expect(dataLines(text)[0].split(',')).toEqual([
      '1',
      '仅图片',
      '',
      '',
      '',
      nodeStatusLabel('idle', false),
      '',
      '',
    ])
  })
})

describe('分镜清单 CSV：转义', () => {
  it('逗号 / 双引号 / 换行 / 组合都要包引号，内部引号翻倍', () => {
    expect(csvField('普通文本')).toBe('普通文本')
    expect(csvField('a,b')).toBe('"a,b"')
    expect(csvField('他说"走"')).toBe('"他说""走"""')
    expect(csvField('第一行\n第二行')).toBe('"第一行\n第二行"')
    expect(csvField('a,"b"\nc')).toBe('"a,""b""\nc"')
    expect(csvField('她：我来了')).toBe('她：我来了')
  })

  it('空串不加引号，也不产生成对的 ""', () => {
    expect(csvField('')).toBe('')
  })

  it('字段内 \\r\\n 与裸 \\r 先统一成 \\n 再转义（否则 Excel 会把一行拆成两行）', () => {
    expect(csvField('第一行\r\n第二行')).toBe('"第一行\n第二行"')
    expect(csvField('第一行\r第二行')).toBe('"第一行\n第二行"')
    expect(csvField('a\r\nb\rc\nd')).toBe('"a\nb\nc\nd"')
  })

  it('整份文本里只有行分隔是 CR，字段内部的换行不会冒充行边界', () => {
    const { text } = storyboardToCsv(
      model(row({ imagePrompt: '第一行\r\n第二行', videoPrompt: '推进' })),
    )

    const crlfCount = text.split(CSV_EOL).length - 1
    const crCount = text.split('\r').length - 1
    expect(crCount).toBe(crlfCount)
    // 表头 + 1 条镜头
    expect(dataLines(text)).toHaveLength(2)
  })

  it('含逗号的提示词整格被引号包住，列数仍然是 8', () => {
    const { text } = storyboardToCsv(
      model(row({ imagePrompt: '她说,"别动"' })),
      { includeHeader: false },
    )

    const line = dataLines(text)[0]
    expect(line).toContain('"她说,""别动"""')
    // 只有数字、引号内的逗号与分隔用的逗号：8 列 = 7 个分隔逗号
    expect(line.match(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/g)).toHaveLength(7)
  })
})

describe('分镜清单 CSV：32000 码点上限', () => {
  it('正好 32000 个码点不截断（emoji 一个字符两个码元）', () => {
    const exact = '🎬'.repeat(32000)
    expect(exact.length).toBe(2 * 32000)

    expect(csvField(exact)).toBe(exact)
  })

  it('32001 个码点被截断，标记在末尾且总长不超过 32000 码点', () => {
    const over = '🎬'.repeat(32001)
    const out = csvField(over)

    expect(out).not.toBe(over)
    expect(out.endsWith(TRUNCATED_SUFFIX)).toBe(true)

    const chars = Array.from(out)
    expect(chars.length).toBeLessThanOrEqual(32000)
    const suffix = Array.from(TRUNCATED_SUFFIX)
    expect(chars.slice(chars.length - suffix.length).join('')).toBe(TRUNCATED_SUFFIX)

    // 截断按码点切：剩下的每个字符都还是完整的 🎬，没有半个代理对
    const body = chars.slice(0, chars.length - suffix.length)
    expect(body.every((ch) => ch === '🎬')).toBe(true)
    expect(out).not.toContain('\ufffd')
  })

  it('truncated 数的是"被截断的行"，同一行两列超长也只算 1', () => {
    const long = '🎬'.repeat(32001)
    const one = storyboardToCsv(model(row({ imagePrompt: long, videoPrompt: long })))
    expect(one.rows).toBe(1)
    expect(one.truncated).toBe(1)

    const two = storyboardToCsv(
      model(row({ imagePrompt: long }), row({ order: 2, name: '第二镜', videoPrompt: long })),
    )
    expect(two.truncated).toBe(2)
  })

  it('被截断的行在文本里带着标记，短行原样保留', () => {
    const { text } = storyboardToCsv(
      model(row({ imagePrompt: '🎬'.repeat(32001) }), row({ order: 2, name: '第二镜' })),
      { includeHeader: false },
    )

    const lines = dataLines(text)
    // 被截断的是第三列（图片提示词），后面还有状态列
    expect(lines[0].split(',')[2].endsWith(TRUNCATED_SUFFIX)).toBe(true)
    expect(lines[1]).not.toContain(TRUNCATED_SUFFIX)
  })
})

describe('分镜清单 CSV：空模型与结尾', () => {
  it('0 行时有表头就只输出表头 + 一个 EOL', () => {
    const { text } = storyboardToCsv(model())

    expect(text).toBe(`${CSV_BOM}${CSV_COLUMNS.join(',')}${CSV_EOL}`)
  })

  it('0 行且无表头时输出空串（连空行都不留）', () => {
    const { text } = storyboardToCsv(model(), { includeHeader: false })

    expect(text).toBe('')
  })

  it('有数据时末尾有且只有一个 EOL', () => {
    const { text } = storyboardToCsv(model(row({ name: '一' }), row({ order: 2, name: '二' })))

    expect(text.endsWith(CSV_EOL)).toBe(true)
    expect(text.endsWith(CSV_EOL + CSV_EOL)).toBe(false)
    // 表头 + 2 行 = 3 段，末尾 EOL 之后是空串
    expect(text.split(CSV_EOL)).toHaveLength(4)
    expect(text.split(CSV_EOL).at(-1)).toBe('')
  })
})

describe('分镜清单 CSV：BOM', () => {
  it('两种模式都以 BOM 开头，且只有一个', () => {
    expect(CSV_BOM).toBe('\ufeff')

    const withHeader = storyboardToCsv(model(row()))
    const withoutHeader = storyboardToCsv(model(row()), { includeHeader: false })

    for (const text of [withHeader.text, withoutHeader.text]) {
      expect(text.startsWith(CSV_BOM)).toBe(true)
      expect(text.charCodeAt(0)).toBe(0xfeff)
      expect(text.slice(1).includes(CSV_BOM)).toBe(false)
    }
  })
})

describe('分镜清单 CSV：纯函数', () => {
  const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value as Record<string, unknown>)) {
        deepFreeze((value as Record<string, unknown>)[key])
      }
      Object.freeze(value)
    }
    return value
  }

  it('不改入参（冻结的 model 与 options 调用后不抛错，内容也不变）', () => {
    const frozen = deepFreeze(
      model(
        row({ name: '第一镜', imagePrompt: '雨夜', audioPrompt: '她：我来了' }),
        row({ order: 2, name: '第二镜', imageStatus: 'failed' }),
      ),
    )
    const options = Object.freeze({ includeHeader: true })

    const first = storyboardToCsv(frozen, options)
    const second = storyboardToCsv(frozen, options)

    expect(second).toEqual(first)
    expect(frozen.rows[0].imagePrompt).toBe('雨夜')
    expect(frozen.rows[0].order).toBe(1)
    expect(frozen.rows[1].name).toBe('第二镜')
  })
})

describe('公式注入防护（主会话补）', () => {
  it('以 = + - @ 开头的字段前置单引号，Excel 才不会当公式算', () => {
    // 这些台词原样写进 CSV，Excel/WPS 打开会显示 #NAME? 或变成数字，
    // 用户看到的是"台词列串位了"，而不是"有个公式被拦住了"
    expect(csvField('=她说别走')).toBe("'=她说别走")
    expect(csvField('+1 号机位')).toBe("'+1 号机位")
    expect(csvField('-3 秒后切')).toBe("'-3 秒后切")
    expect(csvField('@小满')).toBe("'@小满")
  })

  it('普通文本一个字符都不加', () => {
    expect(csvField('她站在雨里')).toBe('她站在雨里')
    expect(csvField('3 秒后切')).toBe('3 秒后切')
    expect(csvField('')).toBe('')
  })

  it('加了标记之后仍要正确转义引号与逗号', () => {
    expect(csvField('=她说，"走"')).toBe(`"'=她说，""走"""`)
  })
})
