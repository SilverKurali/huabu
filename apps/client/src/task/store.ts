import { create } from 'zustand'

export type NoticeStatus = 'running' | 'succeeded' | 'failed'

export interface TaskNotice {
  id: string
  nodeId: string
  nodeTitle: string
  modelId: string
  status: NoticeStatus
  errorCode?: string
  errorMessage?: string
  /** 成功但有欠款等结算警告时，提示用户；不是失败 */
  billingWarning?: string
  createdAt: number
  finishedAt?: number
}

interface TaskStore {
  notices: TaskNotice[]
  drawerOpen: boolean
  activeId: string | null
  add: (n: Omit<TaskNotice, 'createdAt' | 'status'> & { status?: NoticeStatus }) => void
  update: (id: string, patch: Partial<TaskNotice>) => void
  dismiss: (id: string) => void
  openDrawer: (id: string) => void
  closeDrawer: () => void
}

export const useTaskStore = create<TaskStore>((set) => ({
  notices: [],
  drawerOpen: false,
  activeId: null,

  add: (n) =>
    set((s) => ({
      notices: [
        ...s.notices,
        { ...n, status: n.status ?? 'running', createdAt: Date.now() },
      ],
    })),

  update: (id, patch) =>
    set((s) => ({
      notices: s.notices.map((n) =>
        n.id === id
          ? {
              ...n,
              ...patch,
              finishedAt:
                patch.status && patch.status !== 'running' ? Date.now() : n.finishedAt,
            }
          : n,
      ),
    })),

  dismiss: (id) => set((s) => ({ notices: s.notices.filter((n) => n.id !== id) })),

  openDrawer: (id) => set({ drawerOpen: true, activeId: id }),

  // 关闭抽屉时清掉已查看过的失败通知（成功通知本来就会自动消失）
  closeDrawer: () =>
    set((s) => ({
      drawerOpen: false,
      notices: s.notices.filter((n) => !(n.id === s.activeId && n.status === 'failed')),
    })),
}))

/** 成功通知 3 秒后自动消失；失败通知、以及带结算警告的成功通知保留到用户手动关闭。 */
export function scheduleAutoDismiss(id: string, ms = 3200) {
  window.setTimeout(() => {
    const { notices, dismiss } = useTaskStore.getState()
    const target = notices.find((n) => n.id === id)
    if (target?.status === 'succeeded' && !target.billingWarning) dismiss(id)
  }, ms)
}
