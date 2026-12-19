import { describe, expect, it } from 'vitest'

import {
  SCENE_HISTORY_LIMIT,
  createEditSession,
  createSceneHistory,
} from '../history.js'
import { createEmptyScene, moveSubjectOnGround, orbitShot } from '../scene.js'
import type { Director3DSceneDoc } from '../types.js'

/** 造点不同的文档出来：文档是不可变对象，每次操作都换引用。 */
function sceneAt(x: number): Director3DSceneDoc {
  const base = createEmptyScene()
  return moveSubjectOnGround(base, base.subjects[0]!.id, x, 0)
}

describe('createSceneHistory：撤销/重做', () => {
  it('push 之后能撤回那一份，再 redo 能回到当前', () => {
    const history = createSceneHistory()
    const first = sceneAt(0)
    const second = sceneAt(1)
    history.push(first)
    expect(history.depth()).toEqual({ undo: 1, redo: 0 })

    const undone = history.undo(second)
    expect(undone).toEqual(first)
    expect(history.depth()).toEqual({ undo: 0, redo: 1 })

    const redone = history.redo(first)
    expect(redone).toEqual(second)
    expect(history.depth()).toEqual({ undo: 1, redo: 0 })
  })

  it('没得撤时返回 null，不会抛', () => {
    const history = createSceneHistory()
    expect(history.undo(sceneAt(0))).toBeNull()
    expect(history.redo(sceneAt(0))).toBeNull()
  })

  it('同一个引用不占格（没改动就不算一步）', () => {
    const history = createSceneHistory()
    const doc = sceneAt(0)
    history.push(doc)
    history.push(doc)
    expect(history.depth().undo).toBe(1)
  })

  it('走新分支后旧 redo 丢弃', () => {
    const history = createSceneHistory()
    const first = sceneAt(0)
    history.push(first)
    history.undo(sceneAt(1))
    expect(history.depth().redo).toBe(1)
    history.push(sceneAt(2))
    expect(history.depth().redo).toBe(0)
  })

  it('栈有上限，不会无限涨内存', () => {
    const history = createSceneHistory(3)
    for (let index = 0; index < 10; index += 1) history.push(sceneAt(index))
    expect(history.depth().undo).toBe(3)
  })

  it('clear 清空两边', () => {
    const history = createSceneHistory()
    history.push(sceneAt(0))
    history.undo(sceneAt(1))
    history.clear()
    expect(history.depth()).toEqual({ undo: 0, redo: 0 })
  })

  it('默认上限是 60', () => {
    expect(SCENE_HISTORY_LIMIT).toBe(60)
  })
})

describe('createEditSession：一次拖拽只入一条历史', () => {
  it('拖动过程中反复 begin，松手 commit 只落一条', () => {
    const history = createSceneHistory()
    let doc = createEmptyScene()
    const committed: boolean[] = []
    const edit = createEditSession(history, () => doc, (changed) => committed.push(changed))

    edit.begin()
    // 模拟 pointermove：一次拖拽里改 20 次，每次都会调 begin
    for (let step = 1; step <= 20; step += 1) {
      edit.begin()
      doc = moveSubjectOnGround(doc, doc.subjects[0]!.id, step * 0.1, 0)
    }
    edit.begin()
    expect(edit.commit()).toBe(true)

    expect(history.depth().undo).toBe(1)
    expect(committed).toEqual([true])
    // 撤回一步就回到拖之前的原状，而不是回到第 19 帧
    const undoOnce = history.undo(doc)
    expect(undoOnce?.subjects[0]!.position).toEqual({ x: 0, y: 0, z: 0 })
    expect(history.depth().undo).toBe(0)
  })

  it('连着拖两次 = 两条历史', () => {
    const history = createSceneHistory()
    let doc = createEmptyScene()
    const edit = createEditSession(history, () => doc)

    edit.begin()
    doc = moveSubjectOnGround(doc, doc.subjects[0]!.id, 1, 0)
    edit.commit()

    edit.begin()
    doc = orbitShot(doc, doc.shots[0]!.id, 45, 10)
    edit.commit()

    expect(history.depth().undo).toBe(2)
    // 连撤两次回到最初
    const first = history.undo(doc)
    const second = first ? history.undo(first) : null
    expect(second?.subjects[0]!.position).toEqual({ x: 0, y: 0, z: 0 })
    expect(second?.shots[0]!.azimuthDeg).toBe(0)
  })

  it('只 begin 没改动就 commit：不占格', () => {
    const history = createSceneHistory()
    const doc = createEmptyScene()
    const edit = createEditSession(history, () => doc)
    edit.begin()
    expect(edit.commit()).toBe(false)
    expect(history.depth().undo).toBe(0)
  })

  it('没有 begin 就 commit 也不会炸', () => {
    const history = createSceneHistory()
    const edit = createEditSession(history, () => createEmptyScene())
    expect(edit.commit()).toBe(false)
    expect(history.depth().undo).toBe(0)
  })

  it('pending 反映有没有悬挂的操作；adopt 会丢掉它', () => {
    const history = createSceneHistory()
    const edit = createEditSession(history, () => createEmptyScene())
    expect(edit.pending()).toBe(false)
    edit.begin()
    expect(edit.pending()).toBe(true)
    edit.adopt()
    expect(edit.pending()).toBe(false)
    expect(edit.commit()).toBe(false)
  })
})
