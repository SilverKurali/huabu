import type { Director3DSceneDoc } from './types.js'

/**
 * 页内撤销栈（只管场景文档，不碰画布历史）。
 *
 * 为什么进不了画布历史：画布撤销只认 `HISTORY_EDIT_FIELDS` 里那几个字段，而且
 * `applyHistorySnapshot` 是整份 nodes 替换 —— 把场景塞进节点 data 会让"撤销一次
 * 挪图片节点"把十分钟前的场景一起带回来。所以撤销在页内自己做，粒度也更合适：
 * 一次拖拽 / 一次松手 = 一条，而不是每帧一条。
 *
 * 存的是**改变之前的文档**（push previous），这样 undo 只要弹出栈顶即可，
 * 不必关心当前文档长什么样。
 */

/** 栈上限：一次布景通常几十步，60 条足够回溯，也不会无限涨内存。 */
export const SCENE_HISTORY_LIMIT = 60

export interface SceneHistoryDepth {
  undo: number
  redo: number
}

export interface SceneHistory {
  /** 记一条"改变前"的文档。连续拖动请在松手时调用一次，不要在 pointermove 里调。 */
  push(previous: Director3DSceneDoc): void
  /** 返回要恢复的文档；没得撤返回 null。 */
  undo(current: Director3DSceneDoc): Director3DSceneDoc | null
  redo(current: Director3DSceneDoc): Director3DSceneDoc | null
  depth(): SceneHistoryDepth
  clear(): void
}

function pushBounded<T>(stack: T[], item: T, limit: number): void {
  stack.push(item)
  if (stack.length > limit) stack.splice(0, stack.length - limit)
}

export function createSceneHistory(limit: number = SCENE_HISTORY_LIMIT): SceneHistory {
  let undoStack: Director3DSceneDoc[] = []
  let redoStack: Director3DSceneDoc[] = []
  const cap = Math.max(1, Math.floor(limit))

  return {
    push(previous) {
      // 文档是 immutable 的：同一个引用说明这次操作没改任何东西，不值得占一格
      if (undoStack[undoStack.length - 1] === previous) return
      pushBounded(undoStack, previous, cap)
      // 走出了新分支，原来那条 redo 再也回不去了
      redoStack = []
    },
    undo(current) {
      const target = undoStack.pop()
      if (!target) return null
      pushBounded(redoStack, current, cap)
      return target
    },
    redo(current) {
      const target = redoStack.pop()
      if (!target) return null
      pushBounded(undoStack, current, cap)
      return target
    },
    depth() {
      return { undo: undoStack.length, redo: redoStack.length }
    },
    clear() {
      undoStack = []
      redoStack = []
    },
  }
}

/**
 * 一次「编辑事务」：把页内所有交互（拖机位、拖关节、拉滑块）统一成
 * begin → 反复改 → commit，最终只落**一条**撤销记录。
 *
 * 单独抽出来是为了能测「一次拖拽 = 一条历史」，而不是靠在浏览器里数手指。
 */
export interface EditSession {
  /** 操作开始：记下当前文档。重复调用无副作用（拖动过程中的每次 pointermove 都会调）。 */
  begin(): void
  /** 操作结束：真的改过才入栈，返回这次是否产生了一条历史。 */
  commit(): boolean
  /** 有没有正在进行中的操作。 */
  pending(): boolean
  /** 外部直接替换文档（撤销/重做/清空）时丢掉悬挂的快照，免得下次 commit 记错基准。 */
  adopt(): void
}

export function createEditSession(
  history: SceneHistory,
  current: () => Director3DSceneDoc,
  onCommit?: (changed: boolean) => void,
): EditSession {
  let before: Director3DSceneDoc | null = null
  return {
    begin() {
      if (!before) before = current()
    },
    commit() {
      const changed = before !== null && before !== current()
      if (changed && before) history.push(before)
      before = null
      if (onCommit) onCommit(changed)
      return changed
    },
    pending() {
      return before !== null
    },
    adopt() {
      before = null
    },
  }
}
