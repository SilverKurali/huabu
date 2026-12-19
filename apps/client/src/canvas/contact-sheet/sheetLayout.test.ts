import { describe, expect, it } from 'vitest'

import {
  CELL_EDGE,
  MAX_SHEET_EDGE,
  MAX_SHEET_SOURCES,
  MIN_SHEET_SOURCES,
  orderSources,
  planSheet,
  type SheetLayoutError,
  type SheetLayoutResult,
  type SheetSource,
} from './sheetLayout'

/**
 * 版式层是全本功能的地基：它算错一个像素，渲染层照画不误、用户看不出为什么，
 * 所以这里的用例按**具体坐标数字**断言，不写"大概在范围内"这种软断言。
 */

const source = (
  id: string,
  width = 1000,
  height = 1000,
  title = id,
): SheetSource => ({ id, title, width, height })

const sources = (count: number, width = 1000, height = 1000): SheetSource[] =>
  Array.from({ length: count }, (_, index) => source(`s${index + 1}`, width, height))

const plan = (count: number, columns: 2 | 3 = 2, gap = 0, fit: 'cover' | 'contain' = 'cover') =>
  planSheet(sources(count), { columns, gap, fit })

/**
 * 断言失败分支的 `code`，并把类型收窄到那一个分支。
 *
 * 不能写成 `expect(result.ok).toBe(false)` + `expect(result.code).toBe('too_many')`：
 * `expect` 不参与类型收窄，`count`/`index`/`width` 这些只在具体分支上存在的字段
 * 取不到，`tsc` 会报 TS2339。用 throw 收窄还有个好处——失败时的报错直接说清
 * "期望哪个 code、实际是哪个"。
 */
function expectFailure<K extends SheetLayoutError['code']>(
  result: SheetLayoutResult,
  code: K,
): Extract<SheetLayoutError, { code: K }> {
  if (result.ok) throw new Error(`期望失败（${code}），实际却成功了`)
  if (result.code !== code) throw new Error(`期望 code=${code}，实际是 ${result.code}`)
  return result as Extract<SheetLayoutError, { code: K }>
}

describe('planSheet：数量边界', () => {
  it('少于 2 张直接拒绝，并说明现在有几张', () => {
    const result = planSheet([source('a')], { columns: 2, gap: 0, fit: 'cover' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('too_few')
    expect(result.message).toContain('1 张')
    expect(result.message).toContain(String(MIN_SHEET_SOURCES))
  })

  it('0 张也走同一条拒绝路径，不是崩溃', () => {
    const result = planSheet([], { columns: 2, gap: 0, fit: 'cover' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('too_few')
  })

  it('超过 9 张拒绝，message 与 count 都带真实条数', () => {
    const result = planSheet(sources(MAX_SHEET_SOURCES + 1), { columns: 3, gap: 0, fit: 'cover' })
    const error = expectFailure(result, 'too_many')
    expect(error.count).toBe(10)
    expect(error.message).toContain('10')
  })

  it('正好 2 张与正好 9 张都放行', () => {
    expect(plan(2).ok).toBe(true)
    expect(plan(9, 3).ok).toBe(true)
  })
})

describe('planSheet：源图尺寸', () => {
  it('任一张宽或高为 0 时拒绝，并指出是第几张', () => {
    const bad = [source('a'), source('b', 0, 100), source('c')]
    const error = expectFailure(planSheet(bad, { columns: 2, gap: 0, fit: 'cover' }), 'empty_source')
    expect(error.index).toBe(1)
    expect(error.message).toContain('第 2 张')
  })

  it('负尺寸同样拒绝（脏数据不该被当成 0 处理）', () => {
    const result = planSheet([source('a'), source('b', -5, 10)], {
      columns: 2,
      gap: 0,
      fit: 'cover',
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('empty_source')
  })
})

describe('planSheet：输出尺寸', () => {
  it('2 列 4 张、无间距：1024×1024', () => {
    const result = plan(4, 2, 0)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.layout.columns).toBe(2)
    expect(result.layout.rows).toBe(2)
    expect(result.layout.width).toBe(CELL_EDGE * 2)
    expect(result.layout.height).toBe(CELL_EDGE * 2)
  })

  it('3 列 9 张、间距 16：1600×1600（每边各留 16，格间 16）', () => {
    const result = plan(9, 3, 16)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.layout.rows).toBe(3)
    // 3*512 + 4*16
    expect(result.layout.width).toBe(1600)
    expect(result.layout.height).toBe(1600)
  })

  it('最后一行不足列数时行数仍然按 ceil 算，右侧留空而不是拉伸', () => {
    const result = plan(3, 2, 0)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.layout.rows).toBe(2)
    expect(result.layout.cells).toHaveLength(3)
    // 第三张落在第二行第一列，宽度仍是单格宽（不因为独占一行而变宽）
    const third = result.layout.cells[2]
    expect(third.x).toBe(0)
    expect(third.y).toBe(CELL_EDGE)
    expect(third.width).toBe(CELL_EDGE)
  })

  it('输出超过 4096 时拒绝：用超大间距把边距撑爆，验证这道闸真的在', () => {
    // 3 列 + 每边 700 间距 → 3*512 + 4*700 = 4336 > 4096
    const error = expectFailure(
      planSheet(sources(3), { columns: 3, gap: 700, fit: 'cover' }),
      'too_large',
    )
    expect(error.width).toBe(4336)
    expect(error.message).toContain('4096')
  })

  it('上限常量本身自洽：当前最大组合远小于上限', () => {
    const widest = 3 * CELL_EDGE + 4 * 16
    expect(widest).toBeLessThan(MAX_SHEET_EDGE)
  })
})

describe('planSheet：cover（铺满裁切）', () => {
  it('正方形源图：整张铺满，无裁剪', () => {
    const result = plan(2, 2, 0, 'cover')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const cell = result.layout.cells[0]
    expect(cell).toMatchObject({ x: 0, y: 0, width: CELL_EDGE, height: CELL_EDGE })
    expect(cell.crop).toEqual({ sx: 0, sy: 0, sw: 1000, sh: 1000 })
  })

  it('横向宽图：左右被裁，保留居中的方形区域', () => {
    const result = planSheet([source('wide', 2000, 1000), source('b')], {
      columns: 2,
      gap: 0,
      fit: 'cover',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const cell = result.layout.cells[0]
    // 铺满 512 需要放大 0.512 倍/像素，能留下的宽度 = 512/0.512 = 1000
    expect(cell.crop.sw).toBe(1000)
    expect(cell.crop.sh).toBe(1000)
    // 居中：左边裁掉 (2000-1000)/2 = 500
    expect(cell.crop.sx).toBe(500)
    expect(cell.crop.sy).toBe(0)
    expect(cell.width).toBe(CELL_EDGE)
    expect(cell.height).toBe(CELL_EDGE)
  })

  it('纵向长图：上下被裁', () => {
    const result = planSheet([source('tall', 1000, 2000), source('b')], {
      columns: 2,
      gap: 0,
      fit: 'cover',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const cell = result.layout.cells[0]
    expect(cell.crop.sw).toBe(1000)
    expect(cell.crop.sh).toBe(1000)
    expect(cell.crop.sy).toBe(500)
    expect(cell.crop.sx).toBe(0)
  })

  it('小图允许放大到铺满（cover 的语义就是铺满，不能留边）', () => {
    const result = planSheet([source('tiny', 64, 64), source('b')], {
      columns: 2,
      gap: 0,
      fit: 'cover',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.layout.cells[0].width).toBe(CELL_EDGE)
    expect(result.layout.cells[0].height).toBe(CELL_EDGE)
  })
})

describe('planSheet：contain（完整留边）', () => {
  it('正方形小图被放大到整格？不 —— contain 不放大，只居中', () => {
    const result = planSheet([source('small', 200, 200), source('b')], {
      columns: 2,
      gap: 0,
      fit: 'contain',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const cell = result.layout.cells[0]
    // scale = min(1, 512/200, 512/200) = 1 → 保持 200×200
    expect(cell.width).toBe(200)
    expect(cell.height).toBe(200)
    // 居中：(512-200)/2 = 156
    expect(cell.x).toBe(156)
    expect(cell.y).toBe(156)
    expect(cell.crop).toEqual({ sx: 0, sy: 0, sw: 200, sh: 200 })
  })

  it('大图缩到装进整格，不裁剪', () => {
    const result = planSheet([source('big', 2048, 1024), source('b')], {
      columns: 2,
      gap: 0,
      fit: 'contain',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const cell = result.layout.cells[0]
    // scale = min(1, 512/2048, 512/1024) = 0.25 → 512×256
    expect(cell.width).toBe(512)
    expect(cell.height).toBe(256)
    expect(cell.x).toBe(0)
    // 纵向居中：(512-256)/2 = 128
    expect(cell.y).toBe(128)
    expect(cell.crop).toEqual({ sx: 0, sy: 0, sw: 2048, sh: 1024 })
  })

  it('与 cover 的关键差别：同一张宽图，contain 不裁剪、cover 裁一半', () => {
    const wide = source('wide', 2000, 1000)
    const cover = planSheet([wide, source('b')], { columns: 2, gap: 0, fit: 'cover' })
    const contain = planSheet([wide, source('b')], { columns: 2, gap: 0, fit: 'contain' })
    expect(cover.ok && contain.ok).toBe(true)
    if (!cover.ok || !contain.ok) return
    expect(cover.layout.cells[0].crop.sw).toBe(1000)
    expect(contain.layout.cells[0].crop.sw).toBe(2000)
  })
})

describe('planSheet：落位', () => {
  it('带间距时每格偏移 = gap + 列号 ×（单格 + gap）', () => {
    const result = plan(4, 2, 16)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const [a, b, c, d] = result.layout.cells
    expect([a.x, a.y]).toEqual([16, 16])
    expect([b.x, b.y]).toEqual([16 + 512 + 16, 16])
    expect([c.x, c.y]).toEqual([16, 16 + 512 + 16])
    expect([d.x, d.y]).toEqual([16 + 512 + 16, 16 + 512 + 16])
  })

  it('sourceIndex 与输入顺序一一对应（渲染层靠它取图）', () => {
    const result = plan(5, 3, 8)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.layout.cells.map((cell) => cell.sourceIndex)).toEqual([0, 1, 2, 3, 4])
  })

  it('负数间距被夹到 0，不会算出负坐标', () => {
    const result = planSheet(sources(2), { columns: 2, gap: -10, fit: 'cover' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.layout.cells[0].x).toBe(0)
    expect(result.layout.width).toBe(1024)
  })
})

describe('orderSources：与分镜表同一口径', () => {
  const node = (id: string, x: number, y: number) => ({ id, position: { x, y } })

  it('先按 y 升序、再按 x 升序', () => {
    const ordered = orderSources([node('c', 0, 100), node('a', 200, 0), node('b', 0, 0)])
    expect(ordered.map((n) => n.id)).toEqual(['b', 'a', 'c'])
  })

  it('同一位置用 id 兜底，顺序稳定', () => {
    const first = orderSources([node('z', 0, 0), node('a', 0, 0)])
    const second = orderSources([node('a', 0, 0), node('z', 0, 0)])
    expect(first.map((n) => n.id)).toEqual(['a', 'z'])
    expect(second.map((n) => n.id)).toEqual(['a', 'z'])
  })

  it('不修改入参', () => {
    const input = Object.freeze([node('b', 0, 10), node('a', 0, 0)])
    const ordered = orderSources(input)
    expect(ordered).not.toBe(input)
    expect(input.map((n) => n.id)).toEqual(['b', 'a'])
  })
})
