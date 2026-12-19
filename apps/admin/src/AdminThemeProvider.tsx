import { ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { useEffect, useState, type ReactNode } from 'react'

import {
  DEFAULT_THEME,
  mergeTheme,
  type ThemeConfig,
} from '../../../packages/shared/src/theme'
import { PUBLIC_THEME_URL } from './api'
import { AdminThemeContext, applyThemeCssVars, createAdminAntdTheme } from './theme'

export function AdminThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<ThemeConfig>(DEFAULT_THEME)

  useEffect(() => {
    let alive = true
    fetch(PUBLIC_THEME_URL)
      .then((response) => (response.ok ? (response.json() as Promise<Partial<ThemeConfig>>) : null))
      .then((partial) => {
        if (alive && partial) setTheme(mergeTheme(partial))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    applyThemeCssVars(document.documentElement, theme)
    document.title = `${theme.brand.name} 管理后台`
  }, [theme])

  return (
    <AdminThemeContext.Provider value={theme}>
      <ConfigProvider
        locale={zhCN}
        button={{ autoInsertSpace: false }}
        theme={createAdminAntdTheme(theme)}
      >
        {children}
      </ConfigProvider>
    </AdminThemeContext.Provider>
  )
}
