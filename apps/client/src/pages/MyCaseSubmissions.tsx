import { useEffect, useState } from 'react'

import { deleteCaseSubmission, listMyCaseSubmissions, type CaseSubmission } from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { describeWithdrawError } from '@/canvas/publish-case/publishCase'

import './MyCaseSubmissions.css'

/** 三种状态的中文（契约 §4.1：审核中 / 已上架 / 未通过 + 理由） */
const STATUS_TEXT: Record<CaseSubmission['status'], string> = {
  pending: '审核中',
  approved: '已上架',
  rejected: '未通过',
}

export const EMPTY_HINT = '还没有发布过案例。打开一张画布，从顶栏项目菜单里选「把这张画布发布为案例」。'
export const LOAD_FAILED_HINT = '案例列表没加载出来'

/** `created_at` 只取日期部分（服务端给的是 ISO 时间；解析不了就原样显示，不编造时间） */
export function submittedDate(raw: string): string {
  const matched = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim())
  return matched ? matched[1] : raw.trim()
}

/**
 * 「我的内容 · 我发布的案例」。
 *
 * - 状态用**文字 + 颜色**双重表达（徽标文字就是「审核中 / 已上架 / 未通过」），不只靠颜色。
 * - 未通过必须把理由摆出来，否则作者不知道该改哪儿。
 * - 撤回走二次确认（FormDialog mode="confirm"）→ `DELETE /api/cases/submissions/{id}`，
 *   成功后**当场把行移除**，不留在列表里装作还在。
 * - 空态只有一行安静说明，不上插画、不加号召按钮。
 */
export function MyCaseSubmissions() {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [items, setItems] = useState<CaseSubmission[]>([])
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [target, setTarget] = useState<CaseSubmission | null>(null)
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let alive = true
    setState('loading')
    setError('')
    listMyCaseSubmissions()
      .then((list) => {
        if (!alive) return
        setItems(list)
        setState('ready')
      })
      .catch((cause) => {
        if (!alive) return
        setError(cause instanceof Error && cause.message ? cause.message : LOAD_FAILED_HINT)
        setState('error')
      })
    return () => {
      alive = false
    }
  }, [reloadKey])

  async function withdraw(item: CaseSubmission) {
    try {
      await deleteCaseSubmission(item.id)
    } catch (cause) {
      // 交给 FormDialog 显示：抛出去才会落在弹窗的错误行里
      throw new Error(describeWithdrawError(cause))
    }
    setItems((prev) => prev.filter((row) => row.id !== item.id))
    setNotice(`已撤回「${item.title || '这条案例'}」，它不再出现在案例库。`)
    setTarget(null)
  }

  return (
    <section className="pv-subsection mc-section" aria-label="我发布的案例">
      <h3 className="pv-subsection-title">我发布的案例</h3>

      {state === 'loading' && <p className="mc-hint">正在读取…</p>}

      {state === 'error' && (
        <div className="mc-error" role="alert">
          <span>{error}</span>
          <button type="button" className="mc-link" onClick={() => setReloadKey((n) => n + 1)}>
            重试
          </button>
        </div>
      )}

      {state === 'ready' && items.length === 0 && <p className="mc-hint">{EMPTY_HINT}</p>}

      {state === 'ready' && items.length > 0 && (
        <>
          <ul className="mc-list">
            {items.map((item) => (
              <li className="mc-row" key={item.id} data-testid={`mc-row-${item.id}`}>
                <div className="mc-row-head">
                  <span className="mc-title">{item.title || '未命名案例'}</span>
                  <span className={`mc-badge mc-badge--${item.status}`} data-testid={`mc-status-${item.id}`}>
                    {STATUS_TEXT[item.status]}
                  </span>
                </div>

                {item.status === 'rejected' && item.reject_reason && (
                  <p className="mc-reason" data-testid={`mc-reason-${item.id}`}>
                    未通过原因：{item.reject_reason}
                  </p>
                )}

                <div className="mc-row-foot">
                  <span className="mc-meta">
                    {item.node_count > 0 ? `${item.node_count} 个节点` : '节点数未知'}
                    {submittedDate(item.created_at) ? ` · 提交于 ${submittedDate(item.created_at)}` : ''}
                  </span>
                  <button
                    type="button"
                    className="mc-link"
                    onClick={() => {
                      setNotice('')
                      setTarget(item)
                    }}
                    aria-label={`撤回「${item.title || '未命名案例'}」`}
                  >
                    撤回
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {notice && <p className="mc-hint" role="status">{notice}</p>}
        </>
      )}

      {target && (
        <FormDialog
          mode="confirm"
          title="撤回这条案例"
          description={`撤回「${target.title || '这条案例'}」？撤回后它不再出现在案例库，要重新提交才会再次进入审核。`}
          confirmLabel="撤回"
          busyLabel="撤回中…"
          onSubmit={() => withdraw(target)}
          onClose={() => setTarget(null)}
        />
      )}
    </section>
  )
}

export default MyCaseSubmissions
