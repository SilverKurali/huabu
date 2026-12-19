import { describe, expect, it } from 'vitest'

import {
  FILTER_LABEL,
  ROW_FILTERS,
  filterAndSearch,
  filterCounts,
  filterRows,
  isMissing,
  rowMatches,
} from './filter'
import type { StoryboardTableRow } from './rows'

const row = (patch: Partial<StoryboardTableRow> = {}): StoryboardTableRow => ({
  groupId: 'g1',
  name: '镜头 01',
  order: 1,
  imageNodeId: 'img-1',
  videoNodeId: 'vid-1',
  imagePrompt: '画面',
  videoPrompt: '运动',
  imageStatus: 'idle',
  videoStatus: 'idle',
  audioNodeId: 'aud-1',
  audioPrompt: '台词',
  audioStatus: 'idle',
  ...patch,
})

describe('isMissing：什么算"还缺"', () => {
  it('图片没有产物就算缺图', () => {
    expect(isMissing(row(), 'missing_image')).toBe(true)
    expect(isMissing(row({ imageAssetId: 'a' }), 'missing_image')).toBe(false)
  })

  it('没有视频节点的镜头不算"缺视频"（纯图片分镜本来就没有这一段）', () => {
    expect(isMissing(row({ videoNodeId: null }), 'missing_video')).toBe(false)
    expect(isMissing(row(), 'missing_video')).toBe(true)
    expect(isMissing(row({ videoAssetId: 'v' }), 'missing_video')).toBe(false)
  })

  it('同理，没建配音节点的镜头不算"缺配音"', () => {
    expect(isMissing(row({ audioNodeId: null }), 'missing_audio')).toBe(false)
    expect(isMissing(row(), 'missing_audio')).toBe(true)
    expect(isMissing(row({ audioAssetId: 'a' }), 'missing_audio')).toBe(false)
  })
})

describe('filterCounts：chip 上的计数', () => {
  const rows = [
    row({ groupId: 'g1', order: 1 }),                                      // 三样都缺
    row({ groupId: 'g2', order: 2, imageAssetId: 'i' }),                   // 缺视频+配音
    row({ groupId: 'g3', order: 3, imageAssetId: 'i', videoNodeId: null }), // 无视频节点 → 只缺配音
    row({ groupId: 'g4', order: 4, imageAssetId: 'i', videoAssetId: 'v', audioAssetId: 'a' }),
  ]

  it('每种口径各自计数', () => {
    expect(filterCounts(rows)).toEqual({
      all: 4,
      missing_image: 1,
      missing_video: 2,   // g1 g2（g3 没有视频节点，不算）
      missing_audio: 3,   // g1 g2 g3
    })
  })

  it('全部口径就是总行数', () => {
    expect(filterCounts([]).all).toBe(0)
  })
})

describe('filterRows：过滤', () => {
  const rows = [
    row({ groupId: 'g1', order: 1 }),
    row({ groupId: 'g2', order: 2, imageAssetId: 'i' }),
    row({ groupId: 'g3', order: 3, imageAssetId: 'i', videoNodeId: null }),
  ]

  it('all 原样返回，且是副本（调用方改它不影响入参）', () => {
    const out = filterRows(rows, 'all')
    expect(out).toEqual(rows)
    expect(out).not.toBe(rows)
  })

  it('缺图只留真的缺图的那些', () => {
    expect(filterRows(rows, 'missing_image').map((item) => item.groupId)).toEqual(['g1'])
  })

  it('缺视频不含"没有视频节点"的镜头', () => {
    expect(filterRows(rows, 'missing_video').map((item) => item.groupId)).toEqual(['g1', 'g2'])
  })

  it('筛完保持原顺序、不重排序号（序号是用户认镜头的锚点）', () => {
    const out = filterRows(rows, 'missing_audio')
    expect(out.map((item) => item.order)).toEqual([1, 2, 3])
  })
})

describe('常量：口径集合与文案', () => {
  it('四个口径都有中文名', () => {
    for (const filter of ROW_FILTERS) expect(FILTER_LABEL[filter]).toBeTruthy()
  })
})

describe('rowMatches：搜索', () => {
  it('空关键词匹配所有行', () => {
    expect(rowMatches(row(), '')).toBe(true)
    expect(rowMatches(row(), '   ')).toBe(true)
  })

  it('镜头名命中', () => {
    expect(rowMatches(row({ name: '雨夜巷口' }), '雨夜')).toBe(true)
  })

  it('图片提示词命中', () => {
    expect(rowMatches(row({ imagePrompt: '她站在雨里' }), '雨里')).toBe(true)
  })

  it('台词命中', () => {
    expect(rowMatches(row({ audioPrompt: '小满：你终于来了' }), '终于')).toBe(true)
  })

  it('视频运动描述不参与匹配（否则搜"推进"每镜都中）', () => {
    expect(rowMatches(row({ videoPrompt: '镜头缓慢推进' }), '推进')).toBe(false)
  })

  it('英文不区分大小写', () => {
    expect(rowMatches(row({ imagePrompt: 'Cinematic lighting' }), 'cinematic')).toBe(true)
  })

  it('两侧空白被忽略', () => {
    expect(rowMatches(row({ name: '雨夜' }), '  雨夜  ')).toBe(true)
  })
})

describe('filterAndSearch：两个条件是与关系', () => {
  const rows = [
    row({ groupId: 'g1', order: 1, name: '雨夜', imageAssetId: undefined }),
    row({ groupId: 'g2', order: 2, name: '雨夜', imageAssetId: 'i' }),
    row({ groupId: 'g3', order: 3, name: '天台', imageAssetId: undefined }),
  ]

  it('点「缺图」再搜"雨夜" → 只剩缺图的雨夜', () => {
    expect(filterAndSearch(rows, 'missing_image', '雨夜').map((item) => item.groupId)).toEqual(['g1'])
  })

  it('不选口径时搜索作用于全表', () => {
    expect(filterAndSearch(rows, 'all', '雨夜').map((item) => item.groupId)).toEqual(['g1', 'g2'])
  })

  it('搜索词为空时等价于纯口径筛选', () => {
    expect(filterAndSearch(rows, 'missing_image', '').map((item) => item.groupId)).toEqual(['g1', 'g3'])
  })
})
