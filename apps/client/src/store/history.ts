import type { Edge } from '@xyflow/react'

import type { CanvasGroup, CanvasNode } from './canvas'

/**
 * 一次可撤销的编辑状态：只有图内容，不含视口/保存状态。
 *
 * 为什么只放图内容：视口缩放平移是"浏览行为"而不是"编辑行为"，把它塞进历史会让
 * Ctrl+Z 变成"退回到上一次滚轮位置"，用户按半天都退不回真正的编辑；dirty/saveStatus
 * 之类的保存态更不该被回滚，否则撤销会把"已保存"倒回"待保存"，触发一次假的脏数据。
 */
export interface GraphSnapshot {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
}

/**
 * 历史层数上限。选 50 是内存与体感之间的折中：
 * 每层只持有三个数组的引用（快照共享不可变节点对象，几乎不额外占内存），
 * 但撤销栈无限增长会让"按住 Ctrl+Z"退回到远古状态、也让调试时的时间线无法理解；
 * 50 层足够覆盖一次正常编辑会话的来回，退出更早的分支在真实使用里极少被需要。
 */
export const HISTORY_LIMIT = 50

export interface HistoryDepths {
  canUndo: boolean
  canRedo: boolean
  undoDepth: number
  redoDepth: number
}

export interface History {
  /** 一次用户编辑发生**之前**，用当时的快照入栈；重复提交同一快照要幂等 */
  commit(previous: GraphSnapshot): void
  /** 撤销：把 current 压入 redo，返回要恢复的快照；无可撤销时返回 null */
  undo(current: GraphSnapshot): GraphSnapshot | null
  /** 重做：把 current 压入 undo，返回要恢复的快照；无可重做时返回 null */
  redo(current: GraphSnapshot): GraphSnapshot | null
  /** 清空两个栈（切画布/换账号/载入服务器版本时） */
  reset(): void
  depths(): HistoryDepths
  /** 只看下一个可撤销的状态，不动任何栈（用于"撤销会不会删掉正在生成的节点"这类预检） */
  peekUndo(): GraphSnapshot | null
  /** 只看下一个可重做的状态，不动任何栈 */
  peekRedo(): GraphSnapshot | null
}

/**
 * 运行时防御：外部（或半途重构中的 store）可能传进 null/undefined 或残缺对象，
 * 历史栈是 UI 键盘快捷键的必经路径，这里抛异常就会把整个画布搞挂。
 */
function isSnapshot(value: unknown): value is GraphSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<GraphSnapshot>
  return (
    Array.isArray(candidate.nodes) &&
    Array.isArray(candidate.edges) &&
    Array.isArray(candidate.groups)
  )
}

/**
 * 两个快照是否"没有变化"：**引用级**比较，不比较内容。
 *
 * store 侧所有编辑都走不可变更新——每次编辑都会产生新的 nodes/edges/groups 数组，
 * 因此"数组引用相同"就等价于"图没被动过"，判定是 O(1)，可以放心放在每次编辑的热路径上。
 * 反过来，哪怕内容一模一样，只要换了一批数组引用就视为变化：重建数组意味着确实重算过一次图，
 * 按深比较会把它误判成"没变"而丢掉一条历史（例如整批节点重排后位置又回到原处）。
 */
export function sameSnapshot(a: GraphSnapshot, b: GraphSnapshot): boolean {
  // 同一引用（含两者都是 null/undefined 这种脏输入）直接算没变化，避免后续取属性炸掉
  if (a === b) return true
  if (!isSnapshot(a) || !isSnapshot(b)) return false
  return (
    a.nodes === b.nodes &&
    a.edges === b.edges &&
    a.groups === b.groups &&
    // 引用相同必然长度相同，这里再比一次长度是为了表达契约：只比引用与长度，不比内容
    a.nodes.length === b.nodes.length
  )
}

/** 非法/缺省的 limit 回落到 HISTORY_LIMIT，保证栈永远是有限且有界的 */
function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) return HISTORY_LIMIT
  return Math.floor(limit)
}

export function createHistory(limit?: number): History {
  const max = normalizeLimit(limit)
  // 两个栈都只保存不可变快照的引用，不放深拷贝：快照里的节点对象由 store 共享
  let undoStack: GraphSnapshot[] = []
  let redoStack: GraphSnapshot[] = []

  /**
   * 入栈并裁掉最旧的部分。
   * 每次都用新数组（[...stack] / slice）而不是原地 push：栈数组本身绝不能被外部拿到后再改，
   * 这样 undo/redo 返回快照时即使调用方继续不可变更新，也不会反向污染栈里的内容。
   */
  function pushBounded(stack: GraphSnapshot[], snapshot: GraphSnapshot): GraphSnapshot[] {
    const next = [...stack, snapshot]
    return next.length > max ? next.slice(next.length - max) : next
  }

  return {
    commit(previous: GraphSnapshot): void {
      if (!isSnapshot(previous)) return

      const top = undoStack[undoStack.length - 1]
      // 与栈顶完全同源说明上游把同一次编辑重复上报了（React 事件双触发、Agent 批量操作
      // 逐节点 commit、拖拽结束与点击各触发一次等）。再压一条的后果是用户要按两次撤销
      // 才动一下，所以这里幂等丢弃。
      // 关键：这一条并没有产生新历史，因此绝不能顺手清空 redo——用户刚撤销掉的那条分支
      // 依然可以重做回去。
      if (top !== undefined && sameSnapshot(previous, top)) return

      undoStack = pushBounded(undoStack, previous)
      // 真正产生了新历史 = 用户已从当前状态走出新分支，原先那条 redo 分支不再可能被
      // 重放到当前图上（重放会把两种编辑拼在一起），必须作废
      redoStack = []
    },

    undo(current: GraphSnapshot): GraphSnapshot | null {
      // current 未来得及提供（脏输入）时无从记录重做点，按 no-op 处理，不动任何栈
      if (!isSnapshot(current)) return null
      const target = undoStack[undoStack.length - 1]
      if (target === undefined) return null

      undoStack = undoStack.slice(0, -1)
      redoStack = pushBounded(redoStack, current)
      return target
    },

    redo(current: GraphSnapshot): GraphSnapshot | null {
      if (!isSnapshot(current)) return null
      const target = redoStack[redoStack.length - 1]
      if (target === undefined) return null

      redoStack = redoStack.slice(0, -1)
      undoStack = pushBounded(undoStack, current)
      return target
    },

    reset(): void {
      // 换画布/换账号/载入服务器版本后，旧快照里的节点 id 已经对不上任何图，留着只会
      // 让撤销把当前画布改成一堆不存在的节点
      undoStack = []
      redoStack = []
    },

    peekUndo(): GraphSnapshot | null {
      return undoStack[undoStack.length - 1] ?? null
    },

    peekRedo(): GraphSnapshot | null {
      return redoStack[redoStack.length - 1] ?? null
    },

    depths(): HistoryDepths {
      return {
        canUndo: undoStack.length > 0,
        canRedo: redoStack.length > 0,
        undoDepth: undoStack.length,
        redoDepth: redoStack.length,
      }
    },
  }
}
