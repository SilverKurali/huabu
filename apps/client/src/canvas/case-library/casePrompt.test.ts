import { describe, expect, it } from 'vitest'

import type { CaseSummary } from '@/api/client'

import {
  AUTH_EXPIRED_HINT,
  EMPTY_HINT,
  FINAL_OUTPUT_LABEL,
  MAX_VISIBLE_TAGS,
  NO_MATCH_HINT,
  SEARCH_MAX_LENGTH,
  composeCasePrompt,
  insertPosition,
  isAuthExpired,
  likeText,
  pageCount,
  publishedText,
  rangeText,
  searchTooLong,
  splitTags,
} from './casePrompt'

const item = (patch: Partial<CaseSummary> = {}): CaseSummary => ({
  id: 'c1',
  name: '原创AI剧集-《死神十三》第三集',
  description: '关于规则的故事',
  cover_url: 'https://cdn.example/cover.jpg',
  final_output: 'https://cdn.example/final.mp4',
  author: 'Chuwei',
  like_count: 108,
  tags: ['仿真人', '全网点赞30万+'],
  published_at: '2026年10月26日 12:13',
  ...patch,
})

describe('splitTags 标签折叠', () => {
  it('不超过 3 个时全部展示，且不出现「+N」', () => {
    expect(splitTags(['仿真人', '短片'])).toEqual({ shown: ['仿真人', '短片'], hidden: 0 })
    expect(MAX_VISIBLE_TAGS).toBe(3)
  })

  it('超过 3 个时只留前 3 个，其余折成 hidden 计数', () => {
    const result = splitTags(['a', 'b', 'c', 'd', 'e'])
    expect(result.shown).toEqual(['a', 'b', 'c'])
    expect(result.hidden).toBe(2)
  })

  it('丢掉空标签与首尾空白，避免卡片上出现空胶囊', () => {
    expect(splitTags([' 仿真人 ', '', '   ', '短片']).shown).toEqual(['仿真人', '短片'])
  })

  it('undefined 与空数组都安全（服务端可能不给 tags）', () => {
    expect(splitTags(undefined)).toEqual({ shown: [], hidden: 0 })
    expect(splitTags([])).toEqual({ shown: [], hidden: 0 })
  })
})

describe('likeText 点赞数', () => {
  it('万以下按整数展示', () => {
    expect(likeText(108)).toBe('108 赞')
    expect(likeText(0)).toBe('0 赞')
  })

  it('万以上换算成「万赞」', () => {
    expect(likeText(12345)).toBe('1.2 万赞')
    expect(likeText(300000)).toBe('30 万赞')
  })

  it('非法值给破折号，不编造 0 赞', () => {
    expect(likeText(Number.NaN)).toBe('—')
    expect(likeText(-1)).toBe('—')
  })
})

describe('分页文案', () => {
  it('每页 24 条时的区间与总页数', () => {
    expect(pageCount(120, 24)).toBe(5)
    expect(rangeText(1, 24, 120)).toBe('第 1-24 条 / 共 120 条')
    expect(rangeText(5, 24, 120)).toBe('第 97-120 条 / 共 120 条')
  })

  it('空列表给「暂无案例」，没有案例也算 1 页', () => {
    expect(rangeText(1, 24, 0)).toBe('暂无案例')
    expect(pageCount(0, 24)).toBe(1)
  })

  it('页码越界时把起点夹到总量，不出现「第 193-120 条」', () => {
    expect(rangeText(9, 24, 120)).toBe('第 120-120 条 / 共 120 条')
  })
})

describe('searchTooLong 搜索词上限', () => {
  it('与服务端 q 的 60 字符上限一致', () => {
    expect(SEARCH_MAX_LENGTH).toBe(60)
    expect(searchTooLong('a'.repeat(60))).toBe(false)
    expect(searchTooLong('a'.repeat(61))).toBe(true)
  })

  it('按字符数而不是字节数算（emoji 只算一个）', () => {
    expect(searchTooLong('🎬'.repeat(60))).toBe(false)
  })
})

describe('isAuthExpired 401 判定', () => {
  it('结构上带 status=401 就算登录态失效', () => {
    expect(isAuthExpired({ status: 401 })).toBe(true)
    expect(isAuthExpired(Object.assign(new Error('请先登录'), { status: 401 }))).toBe(true)
  })

  it('其它错误、空值都不算', () => {
    expect(isAuthExpired({ status: 500 })).toBe(false)
    expect(isAuthExpired(new Error('boom'))).toBe(false)
    expect(isAuthExpired(null)).toBe(false)
    expect(isAuthExpired(undefined)).toBe(false)
    expect(isAuthExpired('401')).toBe(false)
  })

  it('401 的文案就是要求的那句中文', () => {
    expect(AUTH_EXPIRED_HINT).toBe('登录状态已失效，请重新登录')
  })
})

describe('publishedText 发布时间', () => {
  it('服务端给的本来就是人类可读串，原样展示', () => {
    expect(publishedText('2026年10月26日 12:13')).toBe('2026年10月26日 12:13')
  })

  it('缺失时明确写未标注，不给空串', () => {
    expect(publishedText('')).toBe('未标注发布时间')
    expect(publishedText('   ')).toBe('未标注发布时间')
  })
})

describe('composeCasePrompt 插入画布的提示词', () => {
  it('至少包含名称、描述与全部标签', () => {
    const prompt = composeCasePrompt(item())
    expect(prompt).toContain('原创AI剧集-《死神十三》第三集')
    expect(prompt).toContain('关于规则的故事')
    expect(prompt).toContain('仿真人')
    expect(prompt).toContain('全网点赞30万+')
  })

  it('带作者，方便回看时顺着作者找同类作品', () => {
    expect(composeCasePrompt(item())).toContain('作者：Chuwei')
  })

  it('不把竞品 CDN 的成片链接写进提示词', () => {
    expect(composeCasePrompt(item())).not.toContain('https://cdn.example/final.mp4')
  })

  it('描述/标签缺失时给明确占位，而不是空行', () => {
    const prompt = composeCasePrompt(item({ description: '', tags: [], author: '' }))
    expect(prompt).toContain('（这条案例没有附带描述）')
    expect(prompt).toContain('（无标签）')
    expect(prompt).not.toContain('作者：')
  })

  it('名称缺失也不让标题位置空着', () => {
    expect(composeCasePrompt(item({ name: '  ' }))).toContain('未命名案例')
  })
})

describe('insertPosition 插入落点', () => {
  it('落在当前视口中心（viewport 平移与缩放都算进去）', () => {
    expect(insertPosition({ x: 0, y: 0, zoom: 1 }, { width: 1200, height: 800 }))
      .toEqual({ x: 600, y: 400 })
    expect(insertPosition({ x: -200, y: -100, zoom: 2 }, { width: 1200, height: 800 }))
      .toEqual({ x: 400, y: 250 })
  })

  it('不把节点写死到 (0,0)：默认视口下就不是原点', () => {
    const point = insertPosition({ x: 0, y: 0, zoom: 1 }, { width: 1200, height: 800 })
    expect(point).not.toEqual({ x: 0, y: 0 })
  })

  it('zoom 非法时按 1 处理，不产生 NaN 坐标', () => {
    const point = insertPosition({ x: 0, y: 0, zoom: 0 }, { width: 1000, height: 600 })
    expect(point).toEqual({ x: 500, y: 300 })
  })
})

describe('空态文案', () => {
  it('「库里没有」与「筛选没命中」是两套说法', () => {
    expect(EMPTY_HINT).not.toBe(NO_MATCH_HINT)
    expect(NO_MATCH_HINT).toContain('没有符合条件')
    expect(EMPTY_HINT).toContain('案例库')
  })

  it('「看成片」是唯一的外链文案', () => {
    expect(FINAL_OUTPUT_LABEL).toBe('看成片')
  })
})
