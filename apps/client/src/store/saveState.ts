/**
 * 保存状态的展示与重试节奏。
 *
 * 单独抽成纯函数，是为了让"顶栏到底该显示什么"只有一处定义：
 * 旧实现用 `dirty ? '保存中…' : '已保存'` 推导，保存失败时会永远显示
 * "保存中…"，等于对用户说谎。
 */
export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict'
export type SaveTone = 'ok' | 'muted' | 'warn' | 'danger'

/** 有界退避：2s → 5s → 15s → 30s → 60s，超过次数就交回人工重试 */
export const RETRY_DELAYS_MS: readonly number[] = [2000, 5000, 15000, 30000, 60000]

/** attempt = 已经失败的次数（从 1 起）；返回 null 表示不再自动重试 */
export function nextRetryDelay(attempt: number): number | null {
  const index = Math.max(1, Math.floor(attempt)) - 1
  if (index >= RETRY_DELAYS_MS.length) return null
  return RETRY_DELAYS_MS[index]
}

export interface SaveStatusView {
  text: string
  tone: SaveTone
  canRetry: boolean
}

export function describeSaveStatus(input: {
  dirty: boolean
  saveStatus: SaveStatus
  saveAttempts: number
}): SaveStatusView {
  const { dirty, saveStatus, saveAttempts } = input

  if (saveStatus === 'conflict') {
    return { text: '版本冲突·待处理', tone: 'danger', canRetry: false }
  }
  if (saveStatus === 'error') {
    const willRetry = nextRetryDelay(saveAttempts) !== null
    return {
      text: willRetry && saveAttempts > 0
        ? `保存失败·第 ${saveAttempts} 次重试`
        : '保存失败·自动重试已暂停',
      tone: 'danger',
      canRetry: true,
    }
  }
  if (saveStatus === 'saving') {
    return { text: '保存中…', tone: 'muted', canRetry: false }
  }
  if (dirty) {
    return { text: '待保存', tone: 'warn', canRetry: false }
  }
  return { text: '已保存', tone: 'ok', canRetry: false }
}

/** 有未保存工作（或保存失败/冲突）时，关窗/刷新要拦一下 */
export function shouldWarnBeforeUnload(input: { dirty: boolean; saveStatus: SaveStatus }): boolean {
  return input.dirty || input.saveStatus === 'error' || input.saveStatus === 'conflict'
}

/**
 * 冲突处理后的备份横幅文案。
 *
 * 之前这里是"选了以本地为准"就直接写"并保存成功"，可那时候 PUT 还没回来 ——
 * 网络失败时界面在说谎。现在必须按真实保存状态说话：只有 saved 且没有新编辑才算成功。
 */
export function describeConflictBackup(input: {
  resolution: 'keep-local' | 'use-server' | null
  saveStatus: SaveStatus
  dirty: boolean
  saveError: string
}): string {
  const { resolution, saveStatus, dirty, saveError } = input

  if (resolution === 'use-server') {
    return '已载入服务器版本，本地内容没有被采用。这份备份可以下载留存。'
  }
  if (resolution !== 'keep-local') {
    return '刚才的本地内容可以下载留存，确认无误后再丢掉。'
  }

  if (saveStatus === 'conflict') {
    return '又出现了新的版本冲突，需要重新选择保留哪一边。这份备份先留着。'
  }
  if (saveStatus === 'error') {
    const reason = saveError ? `（${saveError}）` : ''
    return `已按你的选择改用本地内容，但写回服务器失败${reason}。这份备份可以下载留存，重试成功前请不要丢弃。`
  }
  if (saveStatus === 'saving') {
    return '已按你的选择改用本地内容，正在写回服务器…这份备份可以下载留存，确认保存完成后再丢弃。'
  }
  if (dirty) {
    return '已按你的选择改用本地内容，但之后又有新编辑尚未保存。这份备份可以下载留存。'
  }
  return '已按你的选择用本地内容覆盖服务器并保存成功。这份备份可以下载留存，确认无误后再丢掉。'
}
