import { Alert, Button, Empty, Pagination, Typography, message } from 'antd'
import type { ReactNode } from 'react'

import { copyText } from '../format'

/** 页面统一标题区：22px 页面主标题 + 13px 一句话说明（全页唯一 h1，不再与顶栏重复） */
export function PageHeader({ title, hint, extra }: { title: string; hint?: ReactNode; extra?: ReactNode }) {
  return (
    <div className="admin-section-header">
      <div className="admin-section-header-row">
        <Typography.Title
          level={1}
          className="admin-section-header-title"
          style={{
            margin: 0,
            fontSize: 'var(--fs-page-title, 22px)',
            lineHeight: 1.35,
            fontWeight: 600,
          }}
        >
          {title}
        </Typography.Title>
        {extra && <div className="admin-section-header-extra">{extra}</div>}
      </div>
      {hint && (
        <Typography.Paragraph
          type="secondary"
          className="admin-section-header-hint"
          style={{
            fontSize: 'var(--fs-label, 13px)',
            lineHeight: 1.55,
            margin: '6px 0 0',
            maxWidth: 760,
          }}
        >
          {hint}
        </Typography.Paragraph>
      )}
    </div>
  )
}

/** 指标：标签 12、数字 28（--fs-display）等宽对齐，两个指标并排时能直接比大小 */
export function Metric({
  label,
  value,
  sub,
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
}) {
  return (
    <div>
      <div className="ws-metric-label">{label}</div>
      <div className="ws-metric-value">
        {value}
        {sub && <span className="ws-metric-sub">{sub}</span>}
      </div>
    </div>
  )
}

/** 接口失败的统一出口：说清楚是哪一步失败，并给重试，而不是空表格 */
export function ErrorState({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <Alert
      type="error"
      showIcon
      message="加载失败"
      description={error}
      action={
        onRetry ? (
          <Button size="small" onClick={onRetry}>
            重试
          </Button>
        ) : undefined
      }
    />
  )
}

export function EmptyState({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={<span style={{ fontSize: 13 }}>{text}</span>}
      style={{ padding: '24px 0' }}
    >
      {children}
    </Empty>
  )
}

/** 带 aria-label 的复制按钮：失败原因要能一键贴进工单/群里 */
export function CopyButton({
  value,
  label,
  size = 'small',
}: {
  value: string | null | undefined
  label: string
  size?: 'small' | 'middle'
}) {
  if (!value) return null
  return (
    <Button
      size={size}
      type="link"
      aria-label={label}
      /*
       * 只按 copyText 的真实返回值反馈：true 才说已复制，
       * false 明确让人手动选中复制，不做"默认成功"的假提示。
       */
      onClick={() => {
        void copyText(value).then((ok) => {
          if (ok) {
            message.success('已复制')
          } else {
            message.warning('复制失败，请手动选中文本后按 Ctrl/Cmd+C')
          }
        })
      }}
      style={{ padding: 0 }}
    >
      复制
    </Button>
  )
}

export function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 8, fontSize: 12, lineHeight: '20px' }}>
      <span style={{ color: 'var(--text-tertiary, #89949f)', minWidth: 78, flex: '0 0 auto' }}>{label}</span>
      <span style={{ wordBreak: 'break-word' }}>{children}</span>
    </div>
  )
}

export function CodeText({ children }: { children: ReactNode }) {
  return (
    <code
      style={{
        fontFamily: "var(--font-mono, ui-monospace, 'SFMono-Regular', Consolas, 'Liberation Mono', monospace)",
        fontSize: 12,
      }}
    >
      {children}
    </code>
  )
}

/** 统一分页栏：小号 Pagination + 「共 N 条」，页码变更只交给调用方 */
export function PageBar({
  page,
  pageSize,
  total,
  onChange,
}: {
  page: number
  pageSize: number
  total: number
  onChange: (page: number) => void
}) {
  return (
    <div className="cp-pager">
      <Pagination
        size="small"
        current={page}
        total={total}
        pageSize={pageSize}
        showSizeChanger={false}
        showTotal={(t) => `共 ${t} 条`}
        onChange={onChange}
      />
    </div>
  )
}
