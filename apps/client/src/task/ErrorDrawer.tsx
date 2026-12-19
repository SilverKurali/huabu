import { useEffect, useRef, useState } from 'react'

import { getTask } from '@/api/client'
import { Tooltip } from '@/components/Tooltip'
import { useDialogFocus } from '@/components/useDialogFocus'

import { useTaskStore } from './store'
import { describeErrorParts } from './upstreamErrors'

import './ErrorDrawer.css'

export function ErrorDrawer() {
  const open = useTaskStore((s) => s.drawerOpen)
  const activeId = useTaskStore((s) => s.activeId)
  const notices = useTaskStore((s) => s.notices)
  const close = useTaskStore((s) => s.closeDrawer)
  const task = notices.find((n) => n.id === activeId)
  // windowEscape：焦点若被浏览器（或刚消失的触发按钮）挪到抽屉外，Esc 仍然关得掉
  const dialogFocus = useDialogFocus<HTMLElement>({ onClose: close, open, windowEscape: true })
  const settlement = useSettlement(task?.id, open && Boolean(task))
  // 第一行（中文原因）/ 下一步 / 详情层（错误码 + 脱敏原文）一次算齐，三处口径一致
  const parts = task ? describeErrorParts(task) : null
  const wasOpen = useRef(false)

  useEffect(() => {
    if (wasOpen.current && !open) {
      const active = document.activeElement
      if (
        !(active instanceof HTMLElement)
        || !active.isConnected
        || active === document.body
        || active.closest('[inert]')
      ) {
        document.querySelector<HTMLElement>('#topbar-resource-trigger, button[aria-label="任务中心"]')?.focus()
      }
    }
    wasOpen.current = open
  }, [open])

  return (
    <div
      inert={!open}
      aria-hidden={!open}
      onClick={(event) => {
        if (event.target === event.currentTarget) close()
      }}
      style={{
        position: 'fixed',
        inset: 0,
        background: open ? 'rgba(0,0,0,0.35)' : 'transparent',
        pointerEvents: open ? 'auto' : 'none',
        zIndex: 'var(--z-modal, 80)',
      }}
    >
      <aside
        {...dialogFocus}
        className="error-drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-label="任务详情"
        onClick={(event) => event.stopPropagation()}
        style={{
          position: 'fixed',
          top: 0,
          right: 0,
          height: '100%',
          width: 420,
          maxWidth: '90vw',
          zIndex: 'var(--z-modal, 80)',
          background: 'var(--float-bg, #191e22)',
          borderLeft: '1px solid var(--border-l2, #ffffff1c)',
          boxShadow: '-16px 0 40px rgba(0,0,0,0.45)',
          transform: open ? 'translateX(0)' : 'translateX(100%)',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <header
          style={{
            height: 52,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 var(--space-4, 16px)',
            borderBottom: '1px solid var(--border-l1, #ffffff12)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2, 8px)' }}>
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: 'var(--danger, #ef4444)',
              }}
            />
            <span style={{ fontSize: 'var(--fs-dialog-title, 18px)', fontWeight: 600 }}>任务详情</span>
          </div>
          <Tooltip content="收起任务详情，返回画布">
            <button
              type="button"
              className="error-drawer-close"
              onClick={close}
              aria-label="收起"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </Tooltip>
        </header>

        <div style={{ flex: 1, overflow: 'auto', padding: 'var(--space-4, 16px)' }}>
          {!task ? (
            <div style={{ color: 'var(--text-tertiary, #89949f)', fontSize: 13 }}>没有选中的任务</div>
          ) : (
            <>
              <div
                style={{
                  padding: 'var(--space-3, 12px)',
                  borderRadius: 'var(--radius-control, 10px)',
                  background: 'var(--canvas-node-bg, #171b1f)',
                  // 颜色只许来自令牌：旧写死色在自定义主题下会串色
                  border: '1px solid color-mix(in srgb, var(--danger, #ef4444) 30%, transparent)',
                  marginBottom: 'var(--space-4, 16px)',
                }}
              >
                <div
                  style={{
                    fontSize: 13,
                    color: 'var(--danger, #ef4444)',
                    marginBottom: 'var(--space-2, 8px)',
                  }}
                >
                  {/*
                    第一行只放**中文原因**：以前这里是 `task.errorMessage` 原文直出，
                    于是 `content policy violation: …` 这种英文技术串成了用户看到的第一句话。
                    错误码与上游原文移到下面「原始信息」区块（脱敏后）。
                  */}
                  {parts?.reason}
                </div>
                {settlement !== null && (
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary, #89949f)' }}>
                    {settlement}
                  </div>
                )}
              </div>

              <Section title="下一步">
                <div style={{ fontSize: 12, color: 'var(--text-secondary, #b2bbc5)', lineHeight: 1.7 }}>
                  {parts?.action}
                </div>
              </Section>

              <Section title="任务信息">
                <Row k="节点" v={task.nodeTitle} />
                <Row k="模型" v={task.modelId} />
                <Row k="错误码" v={task.errorCode || '—'} mono />
                <Row k="任务 ID" v={task.id} mono />
                <Row k="发起时间" v={new Date(task.createdAt).toLocaleString('zh-CN')} />
                {task.finishedAt && (
                  <Row k="结束时间" v={new Date(task.finishedAt).toLocaleString('zh-CN')} />
                )}
              </Section>

              <Section title="原始信息">
                <pre
                  style={{
                    margin: 0,
                    padding: 'var(--space-3, 12px)',
                    borderRadius: 'var(--radius-control, 10px)',
                    background: 'var(--canvas-node-bg, #171b1f)',
                    border: '1px solid var(--border-l1, #ffffff12)',
                    color: 'var(--text-secondary, #b2bbc5)',
                    fontSize: 11,
                    lineHeight: 1.6,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    maxHeight: 220,
                    overflow: 'auto',
                  }}
                >
                  {parts?.detail}
                </pre>
              </Section>
            </>
          )}
        </div>
      </aside>
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ marginBottom: 'var(--space-5, 20px)' }}>
      <div style={{ fontSize: 11, color: 'var(--text-tertiary, #89949f)', marginBottom: 'var(--space-2, 8px)' }}>{title}</div>
      {children}
    </section>
  )
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div
      style={{
        display: 'flex',
        gap: 'var(--space-3, 12px)',
        padding: 'var(--space-1, 4px) 0',
        fontSize: 12,
        borderBottom: '1px solid var(--border-l1, #ffffff12)',
      }}
    >
      <span style={{ width: 72, flex: '0 0 auto', color: 'var(--text-tertiary, #89949f)' }}>{k}</span>
      <span
        style={{
          color: 'var(--text-secondary, #b2bbc5)',
          fontFamily: mono ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : 'inherit',
          wordBreak: 'break-all',
        }}
      >
        {v}
      </span>
    </div>
  )
}

/**
 * 结算一句话——**按真实结果显示，读不到就不说**。
 *
 * 这里曾经写死「积分已自动退回，可修正后重试」：任务可能只退了一半（补扣/免费兜底），
 * 也可能一分没退（失败但已消耗供应商成本），还可能根本没走到结算。翻译层不认识钱包，
 * 唯一的事实源是 `GET /api/tasks/{id}` 的 `credit_cost`（服务端口径：实际净扣积分，
 * 与账本同口径）。拿不到（网络/权限/任务还在跑）就返回 null，界面不出现这句话。
 */
function useSettlement(taskId: string | undefined, open: boolean): string | null {
  const [line, setLine] = useState<string | null>(null)

  useEffect(() => {
    setLine(null)
    if (!open || !taskId) return
    let alive = true
    void getTask(taskId)
      .then((task) => {
        // 还在跑的任务净扣会继续变（补扣/退款都在终态之后），不下结论
        if (!alive || task.status === 'running' || task.status === 'pending') return
        const cost = Number.isFinite(task.credit_cost) ? task.credit_cost : 0
        setLine(cost > 0
          ? `本次净扣 ${cost} 积分（以任务中心的结算记录为准）`
          : '本次没有净扣积分（以任务中心的结算记录为准）')
      })
      .catch(() => {
        /* 读不到就闭嘴：宁可不显示，也不替服务端承诺退款 */
      })
    return () => { alive = false }
  }, [open, taskId])

  return line
}
