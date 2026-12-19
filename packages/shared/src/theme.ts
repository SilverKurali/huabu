/** 白标主题配置：服务端下发，客户端注入为 CSS 变量。 */
export interface ThemeConfig {
  brand: {
    name: string
    logoUrl: string
    faviconUrl: string
    loginBgUrl?: string
  }
  colors: {
    primary: string
    primaryHover: string
    onPrimary: string
    success: string
    warning: string
    danger: string
    canvasBg: string
    nodeBg: string
    nodeBorder: string
    nodeBorderSelected: string
    canvasDot: string
    edge: string
    controlsBg: string
    floatBg: string
    bodyBg: string
    text: { primary: string; secondary: string; tertiary: string }
    border: { l1: string; l2: string; l3: string; control: string }
  }
  radius: { node: number; toolbar: number; button: number }
  typography: { fontFamily: string; baseSize: number }
}

/** 默认主题：色值与尺寸取自 LibTV 前端实测（见 docs/specs/liblib-前端分析.md）。 */
export const DEFAULT_THEME: ThemeConfig = {
  brand: { name: 'huabu', logoUrl: '', faviconUrl: '' },
  colors: {
    primary: '#04caf6',
    primaryHover: '#3fdafd',
    onPrimary: '#000000',
    success: '#22c55e',
    warning: '#f59e0b',
    danger: '#ef4444',
    canvasBg: '#101315',
    nodeBg: '#171b1f',
    nodeBorder: '#2a3035',
    nodeBorderSelected: '#04caf6',
    canvasDot: '#343b40',
    edge: '#86909c',
    controlsBg: '#20262b',
    floatBg: '#191e22',
    bodyBg: '#0d1114',
    text: { primary: '#f5f7fa', secondary: '#b2bbc5', tertiary: '#89949f' },
    border: { l1: '#ffffff12', l2: '#ffffff1c', l3: '#ffffff2b', control: '#89949f' },
  },
  radius: { node: 12, toolbar: 14, button: 10 },
  typography: {
    fontFamily:
      'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Micro Hei", sans-serif',
    baseSize: 13,
  },
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) return base
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    const cur = out[k]
    out[k] = isPlainObject(v) && isPlainObject(cur) ? deepMerge(cur, v) : v
  }
  return out as T
}

/** 把服务端可能残缺的主题合并到默认主题上，缺字段一律回退默认值。 */
export function mergeTheme(partial: DeepPartial<ThemeConfig> | null | undefined): ThemeConfig {
  if (!partial) return DEFAULT_THEME
  const merged = deepMerge(DEFAULT_THEME, partial)
  if (partial.colors?.primary !== undefined && partial.colors.nodeBorderSelected === undefined) {
    merged.colors.nodeBorderSelected = merged.colors.primary
  }
  return merged
}

/** 把主题拍平成 CSS 变量表，客户端与后台共用。 */
export function themeToCssVars(t: ThemeConfig): Record<string, string> {
  return {
    '--brand': t.colors.primary,
    '--brand-hover': t.colors.primaryHover,
    '--on-brand': t.colors.onPrimary,
    '--success': t.colors.success,
    '--warning': t.colors.warning,
    '--danger': t.colors.danger,
    '--canvas-bg': t.colors.canvasBg,
    '--canvas-node-bg': t.colors.nodeBg,
    '--canvas-node-border': t.colors.nodeBorder,
    '--canvas-node-border-selected': t.colors.nodeBorderSelected,
    '--canvas-dot': t.colors.canvasDot,
    '--edge': t.colors.edge,
    '--controls-bg': t.colors.controlsBg,
    '--float-bg': t.colors.floatBg,
    '--body-bg': t.colors.bodyBg,
    '--text-primary': t.colors.text.primary,
    '--text-secondary': t.colors.text.secondary,
    '--text-tertiary': t.colors.text.tertiary,
    '--border-l1': t.colors.border.l1,
    '--border-l2': t.colors.border.l2,
    '--border-l3': t.colors.border.l3,
    '--control-border': t.colors.border.control,
    '--radius-node': `${t.radius.node}px`,
    '--radius-toolbar': `${t.radius.toolbar}px`,
    '--radius-button': `${t.radius.button}px`,
    '--font-family': t.typography.fontFamily,
    '--base-size': `${t.typography.baseSize}px`,
  }
}
