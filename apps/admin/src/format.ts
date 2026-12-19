import type { Wallet } from './api'

/**
 * 后端时间的真实形状：**不一定是带时区的 ISO**。
 *
 * `models.py` 用 `datetime.now(timezone.utc)` 写入，但 SQLite 不保存 tzinfo，
 * 读回来是 naive datetime，FastAPI 于是序列化成 `2026-10-30T17:14:10`（无偏移）。
 * 浏览器把这种串当**本地时间**解析，东八区就会整体早 8 小时——
 * 用户在 10/31 01:14 创建的记录，列表里显示成 10/30 17:14。
 *
 * 所以：**只对"没有时区标识"的 ISO 串补 Z（按 UTC 解释）**，
 * 显式带 `Z` 或 `±HH:MM` 的一律原样交给 Date，语义不变。
 * SQLite 原始导出里的空格分隔形式（`2026-10-30 17:14:10`）同样按 UTC 处理。
 */
const NAIVE_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?$/

function toDate(iso: string): Date {
  const s = iso.trim()
  if (NAIVE_DATETIME.test(s)) {
    return new Date(`${s.replace(' ', 'T')}Z`)
  }
  return new Date(s)
}

/** 统一的时间展示：无偏移 ISO 按 UTC 解释，再按浏览器本地时区显示 */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = toDate(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('zh-CN', { hour12: false })
}

export function fmtDuration(ms: number | null | undefined): string {
  if (!ms) return '—'
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} 分`
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`
  return `${ms} ms`
}

export function fmtWallet(w: Wallet | string | undefined): string {
  if (w === 'free') return '免费通道'
  if (w === 'paid') return '付费钱包'
  return '—'
}

/** 金额带符号，正负靠文案与颜色双重区分（颜色在 CSS 里） */
export function signedAmount(n: number): string {
  return n > 0 ? `+${n}` : String(n)
}

export function walletClass(n: number): string {
  if (n > 0) return 'ledger-amount ledger-amount--in'
  if (n < 0) return 'ledger-amount ledger-amount--out'
  return 'ledger-amount'
}

/**
 * 审计接口把 changes 存成 JSON 字符串（changes_json），直接 strinfigy 会得到一堆转义字符；
 * 这里先解析再美化，解析失败就原样显示（宁可难看，也不要吞掉内容）。
 */
export function prettyJson(raw: unknown): string {
  if (typeof raw === 'string') {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2)
    } catch {
      return raw
    }
  }
  return JSON.stringify(raw, null, 2)
}

/** 后端 user_id 滤镜要求完整 UUID，非 UUID 直接 400 invalid_filter，所以在前端先拦一道 */
export function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    /* 非安全上下文（http 内网）没有 clipboard，退回 execCommand */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/** 导出当前页为 CSV：只在本地生成，不新增后端接口；文件名带时间戳避免覆盖 */
export function downloadCsv(filename: string, rows: (string | number | null | undefined)[][]): void {
  const escape = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? '' : String(v)
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  // BOM 让 Excel 认出 UTF-8，否则中文列头是乱码
  const csv = '\ufeff' + rows.map((r) => r.map(escape).join(',')).join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}
