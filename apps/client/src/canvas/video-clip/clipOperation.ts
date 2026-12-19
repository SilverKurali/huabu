/**
 * 视频剪辑弹窗的操作互斥。
 *
 * 手动剪辑、AI 生成方案、批量采用、送 FilmCraft、对账都会碰同一份草稿或往服务端写，
 * 任何两个同时跑都可能重复建段或互相覆盖。按钮的 `disabled` 与各入口函数开头的 guard
 * **共用这里的同一张表**：只靠按钮禁用不够 —— 状态更新是异步的，不同入口（按钮、
 * 输入框回车）各看各的状态时，两次都能通过"空闲"检查。
 */
export type ClipOperation =
  | 'reading'      // 读取 SRT 文件
  | 'plan'         // 请求 AI 生成方案
  | 'manual'       // 手动选区确认剪辑
  | 'adopt'        // 批量采用
  | 'film'         // 送入 FilmCraft
  | 'reconcile'    // 对账：去素材中心查找
  | 'claim'        // 对账：把素材中心的片段加入画布

/** 会往服务端写入的操作：进行中关窗会丢掉结果，所以关窗也要挡。 */
const WRITING: readonly ClipOperation[] = ['manual', 'adopt', 'film', 'claim']

export type ClipAction = ClipOperation | 'choose-srt' | 'close'

/** 按钮禁用与入口 guard 的唯一口径。 */
export function clipOperationBlocks(current: ClipOperation | null, action: ClipAction): boolean {
  if (current === null) return false
  if (action === 'close') return WRITING.includes(current)
  return true
}

export interface ClipOperationLock {
  current(): ClipOperation | null
  /**
   * 同步判定：拿到就返回**这一次获取自己的**释放函数；已有操作在进行返回 null。
   * 释放句柄只能用一次，且只释放它自己那一次 —— 被打断的旧操作迟到的 finally
   * 关不掉后来者的锁。
   */
  tryAcquire(operation: ClipOperation): (() => void) | null
}

export function createClipOperationLock(
  onChange: (current: ClipOperation | null) => void,
): ClipOperationLock {
  let current: ClipOperation | null = null
  let holder = 0
  return {
    current: () => current,
    tryAcquire(operation) {
      if (current !== null) return null
      current = operation
      holder += 1
      const mine = holder
      let released = false
      onChange(operation)
      return () => {
        if (released || holder !== mine) return
        released = true
        current = null
        onChange(null)
      }
    },
  }
}
