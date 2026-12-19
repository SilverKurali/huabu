import { useAppConfig } from '@/store/appConfig'

/** 运营公告：客户端顶部一条，可关闭（关闭后记住） */
export function NoticeBanner() {
  const notice = useAppConfig((s) => s.client_notice)
  const dismissed = useAppConfig((s) => s.noticeDismissed)
  const dismiss = useAppConfig((s) => s.setNoticeDismissed)

  if (!notice || dismissed) return null

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        padding: '8px 14px',
        background: 'color-mix(in srgb, var(--brand, #04caf6) 12%, var(--body-bg, #0d1114))',
        borderBottom: '1px solid color-mix(in srgb, var(--brand, #04caf6) 28%, transparent)',
        fontSize: 12,
        color: 'var(--text-primary, #f5f7fa)',
        lineHeight: 1.55,
      }}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="var(--brand, #04caf6)"
        strokeWidth="2"
        strokeLinecap="round"
        style={{ marginTop: 2, flex: '0 0 auto' }}
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M12 8h.01M11 12h1v4h1" />
      </svg>
      <span style={{ whiteSpace: 'pre-wrap', flex: 1 }}>{notice}</span>
      <button
        onClick={dismiss}
        title="不再显示"
        style={{
          background: 'none',
          border: 'none',
          color: 'var(--text-tertiary, #89949f)',
          cursor: 'pointer',
          fontSize: 14,
          lineHeight: 1,
          padding: 0,
        }}
      >
        ×
      </button>
    </div>
  )
}
