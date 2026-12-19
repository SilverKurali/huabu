import { create } from 'zustand'

interface AppConfig {
  loaded: boolean
  feature_video: boolean
  feature_recharge: boolean
  client_notice: string
  desktop_update_url: string
  load: () => Promise<void>
  setNoticeDismissed: () => void
  noticeDismissed: boolean
}

const NOTICE_KEY = 'huabu_notice_dismissed'

export const useAppConfig = create<AppConfig>((set) => ({
  loaded: false,
  feature_video: false,
  feature_recharge: true,
  client_notice: '',
  desktop_update_url: '',
  noticeDismissed: localStorage.getItem(NOTICE_KEY) === '1',

  load: async () => {
    try {
      const base = (import.meta.env.VITE_API_BASE as string | undefined) ?? 'http://localhost:8000'
      const saved = localStorage.getItem('huabu_server')
      const url = `${(saved && saved.trim()) || base}/api/app-config`
      const res = await fetch(url)
      if (!res.ok) throw new Error('config failed')
      const d = await res.json()
      set({
        loaded: true,
        feature_video: Boolean(d.feature_video),
        feature_recharge: Boolean(d.feature_recharge),
        client_notice: String(d.client_notice ?? ''),
        desktop_update_url:
          typeof d.desktop_update_url === 'string' ? d.desktop_update_url.trim() : '',
      })
    } catch {
      set({ loaded: true })
    }
  },

  setNoticeDismissed: () => {
    localStorage.setItem(NOTICE_KEY, '1')
    set({ noticeDismissed: true })
  },
}))
