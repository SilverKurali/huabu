import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'

import type { CanvasNode } from './canvas'
import { HISTORY_LIMIT, createHistory, sameSnapshot, type GraphSnapshot } from './history'

function node(id: string): CanvasNode {
  return {
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    data: { kind: 'image', title: id, status: 'idle' },
  }
}

function edge(id: string): Edge {
  return { id, source: `${id}-a`, target: `${id}-b` }
}

/** 用节点 id 造快照：既能区分不同历史条目，也方便断言"恢复的是哪一条" */
function snap(...ids: string[]): GraphSnapshot {
  return {
    nodes: ids.map(node),
    edges: [],
    groups: [],
  }
}

function idsOf(snapshot: GraphSnapshot): string[] {
  return snapshot.nodes.map((item) => item.id)
}

describe('撤销/重做历史栈', () => {
  it('commit 之后就有可撤销的一层历史', () => {
    const history = createHistory()
    expect(history.depths()).toEqual({
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
    })

    history.commit(snap('n1'))

    expect(history.depths()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 1,
      redoDepth: 0,
    })
  })

  it('undo 返回编辑前的快照，并把当前状态放进 redo', () => {
    const history = createHistory()
    const beforeEdit = snap('n1')
    const afterEdit = snap('n1', 'n2')

    history.commit(beforeEdit)

    expect(history.undo(afterEdit)).toBe(beforeEdit)
    expect(history.depths()).toEqual({
      canUndo: false,
      canRedo: true,
      undoDepth: 0,
      redoDepth: 1,
    })
  })

  it('redo 返回被撤销掉的状态，并把它放回 undo', () => {
    const history = createHistory()
    const beforeEdit = snap('n1')
    const afterEdit = snap('n1', 'n2')

    history.commit(beforeEdit)
    history.undo(afterEdit)

    expect(history.redo(beforeEdit)).toBe(afterEdit)
    expect(history.depths()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 1,
      redoDepth: 0,
    })
    // 回到编辑后的状态，再撤销依旧能回到编辑前
    expect(history.undo(afterEdit)).toBe(beforeEdit)
  })

  it('新的一次编辑会清空 redo 分支', () => {
    const history = createHistory()
    history.commit(snap('n1'))
    history.undo(snap('n1', 'n2'))
    expect(history.depths().canRedo).toBe(true)

    // 撤销之后用户改走另一条路
    history.commit(snap('n1'))
    expect(history.depths()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 1,
      redoDepth: 0,
    })
  })

  it('重复提交同一份快照只留一条历史，且不会清掉已有的 redo 分支', () => {
    const history = createHistory()
    const first = snap('n1')
    const second = snap('n1', 'n2')

    // 连续两次 commit 同一份快照：第二次必须幂等丢弃
    history.commit(first)
    history.commit(first)
    expect(history.depths()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 1,
      redoDepth: 0,
    })

    // 再造一个"栈顶相同 + redo 里还有分支"的局面：
    // commit(first) / commit(second) → undo 栈 [first, second]；
    // undo(third) 把 second 恢复出来，undo 栈剩 [first]、redo 得到 [third]。
    history.commit(second)
    history.undo(snap('n1', 'n2', 'n3'))
    expect(history.depths()).toEqual({
      canUndo: true,
      canRedo: true,
      undoDepth: 1,
      redoDepth: 1,
    })

    // 此时 commit 与栈顶同源的快照：不产生新历史，也绝不能清掉用户还能重做的分支
    history.commit(first)
    history.commit(first)
    expect(history.depths()).toEqual({
      canUndo: true,
      canRedo: true,
      undoDepth: 1,
      redoDepth: 1,
    })
  })

  it('超过上限后只保留最近 50 条，最旧的一条被丢弃', () => {
    expect(HISTORY_LIMIT).toBe(50)

    const history = createHistory()
    // 51 次 commit：n0 最旧，n50 最新
    for (let index = 0; index <= HISTORY_LIMIT; index += 1) {
      history.commit(snap(`n${index}`))
    }
    expect(history.depths().undoDepth).toBe(HISTORY_LIMIT)

    // 一路撤销到底，看能回退到哪一条
    let current = snap('n-current')
    const restored: string[][] = []
    for (;;) {
      const previous = history.undo(current)
      if (!previous) break
      restored.push(idsOf(previous))
      current = previous
    }

    expect(restored).toHaveLength(HISTORY_LIMIT)
    expect(restored[0]).toEqual(['n50']) // 最近一次编辑前的状态
    expect(restored[restored.length - 1]).toEqual(['n1']) // n0 已被上限挤掉
    expect(restored.some((ids) => ids.includes('n0'))).toBe(false)
    // 50 层全撤销完，redo 里正好也是 50 条（同样受上限约束）
    expect(history.depths().redoDepth).toBe(HISTORY_LIMIT)
  })

  it('自定义上限同时约束 undo 与 redo 两个栈', () => {
    const history = createHistory(3)
    for (let index = 0; index < 5; index += 1) {
      history.commit(snap(`n${index}`))
    }
    expect(history.depths().undoDepth).toBe(3)

    let current = snap('n-current')
    for (;;) {
      const previous = history.undo(current)
      if (!previous) break
      current = previous
    }
    expect(history.depths().undoDepth).toBe(0)
    expect(history.depths().redoDepth).toBe(3)

    // redo 到顶后栈空，继续 redo 不会凭空造出历史
    let cursor = current
    for (;;) {
      const next = history.redo(cursor)
      if (!next) break
      cursor = next
    }
    expect(history.depths().redoDepth).toBe(0)
    expect(history.depths().undoDepth).toBe(3)
  })

  it('空栈时 undo/redo 返回 null，depths 全是 false/0', () => {
    const history = createHistory()
    expect(history.undo(snap('n1'))).toBeNull()
    expect(history.redo(snap('n1'))).toBeNull()
    expect(history.depths()).toEqual({
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
    })
  })

  it('reset 同时清空两个栈（切画布/换账号/载入服务器版本时用）', () => {
    const history = createHistory()
    history.commit(snap('n1'))
    history.commit(snap('n1', 'n2'))
    history.undo(snap('n1', 'n2', 'n3'))
    expect(history.depths().canUndo).toBe(true)
    expect(history.depths().canRedo).toBe(true)

    history.reset()

    expect(history.depths()).toEqual({
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
    })
    expect(history.undo(snap('n9'))).toBeNull()
  })

  it('null/undefined 一律安全早退，不抛异常也不污染栈', () => {
    const history = createHistory()
    history.commit(snap('n1'))

    expect(() => history.commit(null as unknown as GraphSnapshot)).not.toThrow()
    expect(() => history.commit(undefined as unknown as GraphSnapshot)).not.toThrow()
    expect(history.undo(undefined as unknown as GraphSnapshot)).toBeNull()
    expect(history.redo(null as unknown as GraphSnapshot)).toBeNull()

    // 上面的脏输入不该动到既有历史
    expect(history.depths()).toEqual({
      canUndo: true,
      canRedo: false,
      undoDepth: 1,
      redoDepth: 0,
    })
    expect(history.undo(snap('n1', 'n2'))).toEqual(snap('n1'))
  })
})

describe('sameSnapshot 是引用级比较', () => {
  // 这里故意只比三个数组的引用与长度，不逐字段深比较：
  // store 侧所有编辑都走不可变更新，"复用同一份数组引用"就等价于"内容一定没变"（O(1) 判定）；
  // 反之新建的数组哪怕内容一模一样也算变过——重建即一次真实编辑，不能被误判成没变而丢掉历史。
  it('同一个快照对象、或共享同一批数组引用的副本 → true', () => {
    const a = snap('n1', 'n2')
    expect(sameSnapshot(a, a)).toBe(true)
    expect(sameSnapshot(a, { ...a })).toBe(true)
  })

  it('换了数组（哪怕内容完全一样）→ false', () => {
    const a = snap('n1', 'n2')
    const b = snap('n1', 'n2') // 内容相同，引用不同
    expect(sameSnapshot(a, b)).toBe(false)

    // 只换 edges 也算变化
    const withEdge = { ...a, edges: [edge('e1')] }
    expect(sameSnapshot(a, withEdge)).toBe(false)

    // 只换 groups 也算变化
    const withGroup = {
      ...a,
      groups: [{ id: 'g1', name: '组', x: 0, y: 0, w: 10, h: 10, memberIds: ['n1'] }],
    }
    expect(sameSnapshot(a, withGroup)).toBe(false)
  })

  it('脏输入返回 false 而不是抛异常', () => {
    expect(sameSnapshot(null as unknown as GraphSnapshot, snap('n1'))).toBe(false)
    expect(sameSnapshot(snap('n1'), undefined as unknown as GraphSnapshot)).toBe(false)
    expect(
      sameSnapshot({} as unknown as GraphSnapshot, {} as unknown as GraphSnapshot),
    ).toBe(false)
  })
})

describe('撤销/重做的预检', () => {
  it('peekUndo 只观察不入栈：连续两次结果相同且不改深度', () => {
    const history = createHistory()
    const a = snap('a')
    const b = snap('b')
    history.commit(a)
    expect(history.peekUndo()).toBe(a)
    expect(history.peekUndo()).toBe(a)
    expect(history.depths().undoDepth).toBe(1)
    expect(history.depths().canRedo).toBe(false)
    expect(history.undo(b)).toBe(a)
    expect(history.peekUndo()).toBeNull()
    expect(history.peekRedo()).toBe(b)
  })

  it('空栈时两个 peek 都返回 null', () => {
    const history = createHistory()
    expect(history.peekUndo()).toBeNull()
    expect(history.peekRedo()).toBeNull()
  })
})
