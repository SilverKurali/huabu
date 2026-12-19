import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'

import {
  avatarSrc,
  bindEmail,
  changePassword,
  createForumPost,
  createForumTopic,
  getForumTopic,
  getDefaultServerBase,
  getServerBase,
  listAnnouncements,
  listForumCategories,
  listForumFavorites,
  listForumTopics,
  listMyMessages,
  markAnnouncementRead,
  markMessageRead,
  me,
  removeAvatar,
  sendBindEmailCode,
  setServerBase,
  submitFeedback,
  toggleForumFavorite,
  toggleForumLike,
  updatePhone,
  uploadAvatar,
  uploadForumImage,
  type AnnouncementDto,
  type ForumCategoryDto,
  type ForumTopicDetailDto,
  type ForumTopicDto,
  type FreeWalletDto,
  type MessageDto,
  type UserDto,
} from '@/api/client'
import { freeGrantTime } from '@/canvas/balances'
import { renderMarkdown } from '@/lib/markdown'
import { NodeGuide } from '@/onboarding/NodeGuide'
import { Onboarding } from '@/onboarding/Onboarding'
import { useNodeGuide } from '@/onboarding/nodeGuideStore'
import { resetOnboarding } from '@/onboarding/steps'
import { useProjectStore } from '@/project/store'

import { AgentAccessSection } from './AgentAccessSection'
import { DesktopUpdateSection } from './DesktopUpdateSection'
import { MyCaseSubmissions } from './MyCaseSubmissions'
import { RechargeModal } from './RechargeModal'

import './ProfileView.css'

type ProfileTab = 'overview' | 'feedback' | 'inbox' | 'forum'

/** 页签顺序即 tablist 的键盘左右顺序（WAI-ARIA Tabs 模式：自动激活） */
const PROFILE_TABS: { id: ProfileTab; label: string }[] = [
  { id: 'overview', label: '概览' },
  { id: 'feedback', label: '意见反馈' },
  { id: 'inbox', label: '站内信' },
  { id: 'forum', label: '论坛' },
]

/** 只有一个页签面板常驻：非当前页签整块不渲染（避免屏幕阅读器读到隐藏内容） */
function TabPanel({
  id,
  active,
  children,
}: {
  id: ProfileTab
  active: boolean
  children: ReactNode
}) {
  if (!active) return null
  return (
    <div
      className="pv-panel"
      role="tabpanel"
      id={`pv-panel-${id}`}
      aria-labelledby={`pv-tab-${id}`}
    >
      {children}
    </div>
  )
}

type Tip = { kind: 'ok' | 'err'; text: string }

/** 头像可上传的类型/大小上限，与服务端 routers/account.py 的约束一致 */
const AVATAR_ACCEPT = ['image/png', 'image/jpeg', 'image/webp']
const AVATAR_MAX_BYTES = 5 * 1024 * 1024

const ROLE_LABEL: Record<string, string> = { admin: '管理员', user: '用户' }

/**
 * 免费积分不是长期有效的余额：每天定时发放、当天有效。
 * 个人中心把它单列一张卡，就必须把「什么时候发、现在开不开放」写清楚，
 * 否则用户会把它当成「余额掉了」来报 bug。
 */
function freeWalletHint(wallet: FreeWalletDto | null | undefined): string {
  const grant = freeGrantTime(wallet)
  if (!wallet) return `每天 ${grant} 发放，当天有效。`
  if (!wallet.window_open) return `当前时段未开放免费通道，${grant} 重新发放。`
  return `免费通道开放中，每天 ${grant} 发放当天份额。`
}

function fmtAnnounceTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 个人中心：登录后查看账号信息、改设置、退出登录。
 *
 * R75 落地「概览」（账号信息 + 设置 + 退出）；反馈 / 站内信 / 论坛三个 Tab
 * 已由 R76 / R77 / R78 全部接入真实接口（收藏、私信、论坛分类都在本文件内直接调），
 * 不是占位。另有「Agent 接入」分组给创作者插件下载与 key 管理。
 * 用户信息来自 `GET /api/me`，不做本地缓存 —— 每次进入都拉最新值。
 */
export default function ProfileView({ onLogout }: { onLogout: () => void }) {
  const goHome = useProjectStore((s) => s.goHome)
  const [user, setUser] = useState<UserDto | null>(null)
  const [loadError, setLoadError] = useState('')
  const [tab, setTab] = useState<ProfileTab>('overview')

  const [serverDraft, setServerDraft] = useState(() => getServerBase())
  const [serverTip, setServerTip] = useState('')
  const [tourOpen, setTourOpen] = useState(false)

  const [feedbackContent, setFeedbackContent] = useState('')
  const [feedbackContact, setFeedbackContact] = useState('')
  const [feedbackBusy, setFeedbackBusy] = useState(false)
  const [feedbackTip, setFeedbackTip] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  )

  const [announcements, setAnnouncements] = useState<AnnouncementDto[]>([])
  const [inboxLoading, setInboxLoading] = useState(false)
  const [inboxError, setInboxError] = useState('')
  const [inboxLoaded, setInboxLoaded] = useState(false)
  const [openAnnouncementId, setOpenAnnouncementId] = useState<string | null>(null)

  const [inboxSub, setInboxSub] = useState<'announcements' | 'messages'>('announcements')
  const [messages, setMessages] = useState<MessageDto[]>([])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messagesError, setMessagesError] = useState('')
  const [messagesLoaded, setMessagesLoaded] = useState(false)
  const [openMessageId, setOpenMessageId] = useState<string | null>(null)

  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarTip, setAvatarTip] = useState<Tip | null>(null)
  const [rechargeOpen, setRechargeOpen] = useState(false)
  /** 从「我的内容 · 我的收藏」进来的论坛默认落在收藏视图；直接点「论坛」页签落在版块 */
  const [forumIntro, setForumIntro] = useState<'categories' | 'favorites'>('categories')
  const tabRefs = useRef<Record<ProfileTab, HTMLButtonElement | null>>({
    overview: null,
    feedback: null,
    inbox: null,
    forum: null,
  })
  const mountedRef = useRef(true)

  // StrictMode 下 dev 会「挂载→卸载→再挂载」走一遍，重挂载时必须把标记放回 true，
  // 否则第一次清理就把后面所有 setState 全挡掉，页面永远停在「正在加载账号信息」。
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  /** 重新拉一次 /api/me：充值提交后双钱包数字要立刻与侧栏一致 */
  const reloadUser = useCallback(async () => {
    try {
      const u = await me()
      if (!mountedRef.current) return
      setUser(u)
      setLoadError('')
    } catch (e) {
      if (mountedRef.current) setLoadError(e instanceof Error ? e.message : '加载用户信息失败')
    }
  }, [])

  useEffect(() => {
    void reloadUser()
  }, [reloadUser])

  /** WAI-ARIA Tabs：左右箭头循环、Home/End 跳首尾，选择与焦点同步（自动激活） */
  const onTabKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const ids = PROFILE_TABS.map((t) => t.id)
      const index = ids.indexOf(tab)
      let next: ProfileTab | null = null
      if (event.key === 'ArrowRight') next = ids[(index + 1) % ids.length]
      else if (event.key === 'ArrowLeft') next = ids[(index - 1 + ids.length) % ids.length]
      else if (event.key === 'Home') next = ids[0]
      else if (event.key === 'End') next = ids[ids.length - 1]
      if (!next) return
      event.preventDefault()
      setTab(next)
      tabRefs.current[next]?.focus()
    },
    [tab],
  )

  const saveServer = useCallback(() => {
    const next = serverDraft.trim() || getDefaultServerBase()
    setServerBase(next)
    setServerTip('已保存，刷新页面后生效')
  }, [serverDraft])

  const submitFeedbackForm = useCallback(async () => {
    const content = feedbackContent.trim()
    if (!content) {
      setFeedbackTip({ kind: 'err', text: '请先填写反馈内容' })
      return
    }
    setFeedbackBusy(true)
    setFeedbackTip(null)
    try {
      await submitFeedback(content, feedbackContact.trim() || undefined)
      setFeedbackContent('')
      setFeedbackTip({ kind: 'ok', text: '已提交，感谢你的反馈' })
    } catch (e) {
      setFeedbackTip({ kind: 'err', text: e instanceof Error ? e.message : '提交失败，请重试' })
    } finally {
      setFeedbackBusy(false)
    }
  }, [feedbackContent, feedbackContact])

  const handleAvatarPick = useCallback(async (file: File | undefined) => {
    if (!file) return
    if (!AVATAR_ACCEPT.includes(file.type)) {
      setAvatarTip({ kind: 'err', text: '仅支持 PNG / JPEG / WebP 图片' })
      return
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setAvatarTip({ kind: 'err', text: '头像不能超过 5MB' })
      return
    }
    setAvatarBusy(true)
    setAvatarTip(null)
    try {
      setUser(await uploadAvatar(file))
      setAvatarTip({ kind: 'ok', text: '头像已更新' })
    } catch (e) {
      setAvatarTip({ kind: 'err', text: e instanceof Error ? e.message : '上传失败，请重试' })
    } finally {
      setAvatarBusy(false)
    }
  }, [])

  const handleAvatarRemove = useCallback(async () => {
    setAvatarBusy(true)
    setAvatarTip(null)
    try {
      setUser(await removeAvatar())
      setAvatarTip({ kind: 'ok', text: '已恢复默认头像' })
    } catch (e) {
      setAvatarTip({ kind: 'err', text: e instanceof Error ? e.message : '操作失败，请重试' })
    } finally {
      setAvatarBusy(false)
    }
  }, [])

  const loadInbox = useCallback(async () => {
    setInboxLoading(true)
    setInboxError('')
    try {
      const data = await listAnnouncements()
      setAnnouncements(data.items)
    } catch (e) {
      setInboxError(e instanceof Error ? e.message : '加载公告失败')
    } finally {
      setInboxLoading(false)
      setInboxLoaded(true)
    }
  }, [])

  const openAnnouncement = useCallback(async (a: AnnouncementDto) => {
    setOpenAnnouncementId((prev) => (prev === a.id ? null : a.id))
    if (!a.read) {
      setAnnouncements((prev) => prev.map((x) => (x.id === a.id ? { ...x, read: true } : x)))
      try {
        await markAnnouncementRead(a.id)
      } catch {
        // 标记失败不打断阅读，下次进入仍会重试
      }
    }
  }, [])

  const loadMessages = useCallback(async () => {
    setMessagesLoading(true)
    setMessagesError('')
    try {
      const data = await listMyMessages()
      setMessages(data.items)
    } catch (e) {
      setMessagesError(e instanceof Error ? e.message : '加载私信失败')
    } finally {
      setMessagesLoading(false)
      setMessagesLoaded(true)
    }
  }, [])

  const openMessage = useCallback(async (m: MessageDto) => {
    setOpenMessageId((prev) => (prev === m.id ? null : m.id))
    if (!m.read) {
      setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, read: true } : x)))
      try {
        await markMessageRead(m.id)
      } catch {
        // 标记失败不打断阅读，下次进入仍会重试
      }
    }
  }, [])

  useEffect(() => {
    if (tab !== 'inbox') return
    if (inboxSub === 'announcements' && !inboxLoaded) loadInbox()
    if (inboxSub === 'messages' && !messagesLoaded) loadMessages()
  }, [tab, inboxSub, inboxLoaded, messagesLoaded, loadInbox, loadMessages])

  const initial = (user?.account ?? '?').trim().charAt(0).toUpperCase()
  const avatarPreview = user ? avatarSrc(user) : null

  return (
    <div className="pv-shell">
      <header className="pv-head">
        <button type="button" className="pv-back" onClick={goHome} aria-label="返回主页">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 6l-6 6 6 6" />
          </svg>
          返回主页
        </button>
        <h1 className="pv-title">个人中心</h1>
      </header>

      <div className="pv-body">
        <aside className="pv-card">
          <div className="pv-avatar-row">
            <label
              className="pv-avatar pv-avatar--editable"
              title="点击更换头像"
              aria-label="更换头像"
            >
              {avatarPreview ? (
                <img className="pv-avatar-img" src={avatarPreview} alt="头像" />
              ) : (
                <span aria-hidden="true">{initial}</span>
              )}
              <input
                type="file"
                accept={AVATAR_ACCEPT.join(',')}
                className="pv-avatar-input"
                data-testid="avatar-file"
                disabled={avatarBusy}
                onChange={(e: ChangeEvent<HTMLInputElement>) => {
                  const file = e.target.files?.[0]
                  e.target.value = '' // 允许再次选择同一个文件
                  void handleAvatarPick(file)
                }}
              />
            </label>
            {user?.avatar_url && (
              <button
                type="button"
                className="pv-avatar-remove"
                onClick={() => void handleAvatarRemove()}
                disabled={avatarBusy}
              >
                移除
              </button>
            )}
          </div>
          {avatarTip && (
            <div className={avatarTip.kind === 'ok' ? 'pv-tip pv-tip--ok' : 'pv-tip pv-tip--err'} role="status">
              {avatarTip.text}
            </div>
          )}
          <div className="pv-identity">
            <div className="pv-account">{user?.account ?? '…'}</div>
            <div className="pv-role">{user ? ROLE_LABEL[user.role] ?? user.role : '…'}</div>
          </div>
          {loadError && (
            <div className="pv-error" role="alert">{loadError}</div>
          )}
        </aside>

        <main className="pv-main">
          <div className="pv-tabs" role="tablist" aria-label="个人中心分区" onKeyDown={onTabKeyDown}>
            {PROFILE_TABS.map((item) => (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[item.id] = el
                }}
                type="button"
                role="tab"
                id={`pv-tab-${item.id}`}
                aria-selected={tab === item.id}
                aria-controls={`pv-panel-${item.id}`}
                tabIndex={tab === item.id ? 0 : -1}
                className={tab === item.id ? 'pv-tab is-active' : 'pv-tab'}
                onClick={() => {
                  if (item.id === 'forum') setForumIntro('categories')
                  setTab(item.id)
                }}
              >
                {item.label}
              </button>
            ))}
          </div>

          <TabPanel id="overview" active={tab === 'overview'}>
            <div className="pv-groups">
              <div className="pv-overview-top">
                <section className="pv-group pv-group--account" aria-labelledby="pv-group-account">
                  <h2 className="pv-group-title" id="pv-group-account">账户信息</h2>
                  {/* 账号与身份已在左侧名片卡里，这里只补登录凭证两行，避免同名文本重复出现 */}
                  {user ? (
                    <dl className="pv-meta">
                      <div className="pv-meta-row">
                        <dt>邮箱</dt>
                        <dd>{user.email || '未填写'}</dd>
                      </div>
                      <div className="pv-meta-row">
                        <dt>手机号</dt>
                        <dd>{user.phone || '未填写'}</dd>
                      </div>
                    </dl>
                  ) : (
                    <div className="pv-hint">正在加载账号信息…</div>
                  )}
                  {user && <AccountSecurity user={user} onUpdated={setUser} />}
                </section>

                <section className="pv-group pv-group--wallet" aria-labelledby="pv-group-wallet">
                  <h2 className="pv-group-title" id="pv-group-wallet">积分与钱包</h2>
                  <div className="pv-wallets">
                    <div className="pv-wallet">
                      <span className="pv-wallet-label">付费积分</span>
                      <span className="pv-wallet-value" data-testid="wallet-paid">
                        {user ? user.credits : '…'}
                      </span>
                      <span className="pv-wallet-hint">充值到账后计入付费积分，长期有效。</span>
                    </div>
                    <div className="pv-wallet">
                      <span className="pv-wallet-label">免费积分</span>
                      <span className="pv-wallet-value" data-testid="wallet-free">
                        {user ? (user.free_credits ?? 0) : '…'}
                      </span>
                      <span className="pv-wallet-hint">{freeWalletHint(user?.free_wallet ?? null)}</span>
                    </div>
                  </div>
                  <div className="pv-field-row">
                    <button
                      type="button"
                      className="pv-btn pv-btn--cta"
                      onClick={() => setRechargeOpen(true)}
                      data-testid="profile-recharge"
                    >
                      充值付费积分
                    </button>
                    <button
                      type="button"
                      className="pv-btn"
                      onClick={() => setRechargeOpen(true)}
                    >
                      查看充值记录
                    </button>
                  </div>
                </section>
              </div>

              <section className="pv-group" aria-labelledby="pv-group-content">
                <h2 className="pv-group-title" id="pv-group-content">我的内容</h2>
                <ul className="pv-links">
                  <li>
                    <button
                      type="button"
                      className="pv-link"
                      onClick={() => {
                        setForumIntro('favorites')
                        setTab('forum')
                      }}
                      data-testid="profile-my-favorites"
                    >
                      <span>我的收藏</span>
                      <span className="pv-link-hint">论坛里点过收藏的帖子</span>
                      <span aria-hidden="true">→</span>
                    </button>
                  </li>
                  <li>
                    <button type="button" className="pv-link" onClick={() => setTab('inbox')}>
                      <span>公告与私信</span>
                      <span className="pv-link-hint">站内信页签里的公告与管理员私信</span>
                      <span aria-hidden="true">→</span>
                    </button>
                  </li>
                  <li>
                    <button type="button" className="pv-link" onClick={() => setTab('feedback')}>
                      <span>反馈与建议</span>
                      <span className="pv-link-hint">提交建议、问题与截图</span>
                      <span aria-hidden="true">→</span>
                    </button>
                  </li>
                </ul>

                {/* 我发布的案例：状态 / 驳回理由 / 撤回，都在这组里就地展开 */}
                <MyCaseSubmissions />
              </section>

              {/*
                Agent 接入：账号级配置（自己的 key + 粘给 AI 助手的命令），
                放在「我的内容」之后、「偏好设置」之前；退出登录必须留在最后一组。
              */}
              <section className="pv-group" aria-labelledby="pv-group-agent">
                <h2 className="pv-group-title" id="pv-group-agent">Agent 接入</h2>
                <AgentAccessSection />
              </section>

              {/* 仅在 Electron 桌面客户端下渲染增量自动更新区；普通浏览器返回 null */}
              <DesktopUpdateSection />

              <section className="pv-group" aria-labelledby="pv-group-prefs">
                <h2 className="pv-group-title" id="pv-group-prefs">偏好设置</h2>

              <div className="pv-field">
                <label className="pv-label" htmlFor="pv-server">服务器地址</label>
                <div className="pv-field-row">
                  <input
                    id="pv-server"
                    className="pv-input"
                    value={serverDraft}
                    onChange={(e) => {
                      setServerDraft(e.target.value)
                      setServerTip('')
                    }}
                    placeholder={getDefaultServerBase()}
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="pv-btn pv-btn--primary"
                    onClick={saveServer}
                    data-testid="server-save"
                  >
                    保存
                  </button>
                </div>
                {serverTip && <div className="pv-tip" role="status">{serverTip}</div>}
                <div className="pv-hint">留空恢复默认地址；改完需刷新页面才会连到新服务器。</div>
              </div>

              <div className="pv-field">
                <span className="pv-label">新手引导</span>
                <button
                  type="button"
                  className="pv-btn"
                  onClick={() => {
                    resetOnboarding()
                    setTourOpen(true)
                  }}
                >
                  重新观看
                </button>
              </div>

              {/* 顶栏「？」/添加菜单/AI 面板欢迎区之外，个人中心也是最容易被翻到的地方：
                  找"怎么用"的人常先来这里。弹窗由本页自己挂一份 NodeGuide（同一份 store）。 */}
              <div className="pv-field">
                <span className="pv-label">节点图解</span>
                <button
                  type="button"
                  className="pv-btn"
                  data-testid="profile-node-guide"
                  onClick={() => useNodeGuide.getState().show()}
                >
                  30 秒看懂怎么连
                </button>
                <div className="pv-hint">每种节点是干嘛的、能连给谁、连线标签什么意思。</div>
              </div>

              <div className="pv-field pv-field--danger">
                <span className="pv-label">账号</span>
                <button type="button" className="pv-btn pv-btn--danger" onClick={onLogout}>
                  退出登录
                </button>
                <div className="pv-hint">退出后需要重新输入账号密码；本机草稿与画布不会丢失。</div>
              </div>
              </section>
            </div>
          </TabPanel>

          <TabPanel id="feedback" active={tab === 'feedback'}>
            <section className="pv-section" aria-label="意见反馈">
              <h2 className="pv-section-title">意见反馈</h2>
              <p className="pv-hint">告诉我们你的想法、建议或遇到的问题，管理员会在这里查看处理。</p>

              <div className="pv-field">
                <label className="pv-label" htmlFor="pv-feedback-content">反馈内容</label>
                <textarea
                  id="pv-feedback-content"
                  className="pv-input pv-textarea"
                  value={feedbackContent}
                  onChange={(e) => {
                    setFeedbackContent(e.target.value)
                    setFeedbackTip(null)
                  }}
                  placeholder="例如：希望支持批量导出、某个操作卡住了……"
                  rows={6}
                  maxLength={2000}
                />
              </div>

              <div className="pv-field">
                <label className="pv-label" htmlFor="pv-feedback-contact">联系方式（选填）</label>
                <input
                  id="pv-feedback-contact"
                  className="pv-input"
                  value={feedbackContact}
                  onChange={(e) => setFeedbackContact(e.target.value)}
                  placeholder={user?.email || '邮箱或其它联系方式，方便我们回复你'}
                  spellCheck={false}
                />
              </div>

              <div className="pv-field-row">
                <button
                  type="button"
                  className="pv-btn pv-btn--primary"
                  onClick={submitFeedbackForm}
                  disabled={feedbackBusy}
                >
                  {feedbackBusy ? '提交中…' : '提交反馈'}
                </button>
              </div>

              {feedbackTip && (
                <div
                  className={feedbackTip.kind === 'ok' ? 'pv-tip pv-tip--ok' : 'pv-tip pv-tip--err'}
                  role="status"
                >
                  {feedbackTip.text}
                </div>
              )}
            </section>
          </TabPanel>

          <TabPanel id="inbox" active={tab === 'inbox'}>
            <section className="pv-section" aria-label="站内信">
              <div className="pv-inbox-tabs">
                <button
                  type="button"
                  className={`pv-btn${inboxSub === 'announcements' ? ' pv-btn--primary' : ''}`}
                  onClick={() => setInboxSub('announcements')}
                  data-testid="inbox-tab-announcements"
                >
                  公告
                </button>
                <button
                  type="button"
                  className={`pv-btn${inboxSub === 'messages' ? ' pv-btn--primary' : ''}`}
                  onClick={() => setInboxSub('messages')}
                  data-testid="inbox-tab-messages"
                >
                  私信
                </button>
              </div>

              {inboxSub === 'announcements' ? (
                <>
                  {inboxError ? (
                    <div className="pv-error" role="alert">{inboxError}</div>
                  ) : inboxLoading ? (
                    <div className="pv-hint">加载中…</div>
                  ) : announcements.length === 0 ? (
                    <div className="pv-soon">
                      <div className="pv-soon-text">暂无公告</div>
                    </div>
                  ) : (
                    <div className="pv-inbox">
                      {announcements.map((a) => (
                        <div key={a.id} className="pv-inbox-item">
                          <button
                            type="button"
                            className="pv-inbox-row"
                            onClick={() => openAnnouncement(a)}
                            aria-expanded={openAnnouncementId === a.id}
                          >
                            {!a.read && <span className="pv-dot" aria-label="未读" />}
                            <span className="pv-inbox-title">{a.title}</span>
                            <span className="pv-inbox-time">{fmtAnnounceTime(a.created_at)}</span>
                          </button>
                          {openAnnouncementId === a.id && (
                            <div className="pv-inbox-detail">
                              <div className="pv-inbox-detail-meta">
                                {fmtAnnounceTime(a.created_at)}
                              </div>
                              <div className="pv-inbox-detail-text">{a.content}</div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <>
                  {messagesError ? (
                    <div className="pv-error" role="alert">{messagesError}</div>
                  ) : messagesLoading ? (
                    <div className="pv-hint">加载中…</div>
                  ) : messages.length === 0 ? (
                    <div className="pv-soon">
                      <div className="pv-soon-text">暂无私信</div>
                    </div>
                  ) : (
                    <div className="pv-inbox">
                      {messages.map((m) => (
                        <div key={m.id} className="pv-inbox-item">
                          <button
                            type="button"
                            className="pv-inbox-row"
                            onClick={() => openMessage(m)}
                            aria-expanded={openMessageId === m.id}
                          >
                            {!m.read && <span className="pv-dot" aria-label="未读" />}
                            <span className="pv-inbox-title">{m.title}</span>
                            <span className="pv-inbox-time">{fmtAnnounceTime(m.created_at)}</span>
                          </button>
                          {openMessageId === m.id && (
                            <div className="pv-inbox-detail">
                              <div className="pv-inbox-detail-meta">
                                {fmtAnnounceTime(m.created_at)}
                              </div>
                              <div className="pv-inbox-detail-text">{m.content}</div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </section>
          </TabPanel>

          <TabPanel id="forum" active={tab === 'forum'}>
            <ForumTab initialView={forumIntro} />
          </TabPanel>
        </main>
      </div>

      {rechargeOpen && user && (
        <RechargeModal
          onClose={() => setRechargeOpen(false)}
          onDone={() => {
            void reloadUser()
          }}
          balances={{ paid: user.credits, free: user.free_credits ?? 0 }}
        />
      )}
      {rechargeOpen && !user && <RechargeModal onClose={() => setRechargeOpen(false)} onDone={() => {}} />}

      {tourOpen && <Onboarding onFinish={() => setTourOpen(false)} />}
      <NodeGuide />
    </div>
  )
}

function fmtForumTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 与服务端 schemas._EMAIL_PATTERN 一致的轻量邮箱校验 */
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

/**
 * 账号安全（R79）：修改密码 / 换绑邮箱 / 手机号绑定。
 * 三个表单各自独立 busy/tip；成功后把服务端返回的最新 UserDto 通过
 * onUpdated 同步回 ProfileView，侧栏与 /api/me 视图即时一致，不整页重拉。
 */
function AccountSecurity({ user, onUpdated }: { user: UserDto; onUpdated: (u: UserDto) => void }) {
  const [oldPwd, setOldPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [confirmPwd, setConfirmPwd] = useState('')
  const [pwdBusy, setPwdBusy] = useState(false)
  const [pwdTip, setPwdTip] = useState<Tip | null>(null)

  const [newEmail, setNewEmail] = useState('')
  const [emailCode, setEmailCode] = useState('')
  const [codeCountdown, setCodeCountdown] = useState(0)
  const [codeBusy, setCodeBusy] = useState(false)
  const [emailBusy, setEmailBusy] = useState(false)
  const [emailTip, setEmailTip] = useState<Tip | null>(null)

  const [phoneDraft, setPhoneDraft] = useState(user.phone ?? '')
  const [phoneBusy, setPhoneBusy] = useState(false)
  const [phoneTip, setPhoneTip] = useState<Tip | null>(null)

  useEffect(() => {
    if (codeCountdown <= 0) return
    const timer = setTimeout(() => setCodeCountdown((c) => c - 1), 1000)
    return () => clearTimeout(timer)
  }, [codeCountdown])

  const submitPassword = useCallback(async () => {
    if (!oldPwd) {
      setPwdTip({ kind: 'err', text: '请先填写旧密码' })
      return
    }
    if (newPwd.length < 6) {
      setPwdTip({ kind: 'err', text: '新密码至少 6 位' })
      return
    }
    if (newPwd !== confirmPwd) {
      setPwdTip({ kind: 'err', text: '两次输入的新密码不一致' })
      return
    }
    setPwdBusy(true)
    setPwdTip(null)
    try {
      await changePassword(oldPwd, newPwd)
      setOldPwd('')
      setNewPwd('')
      setConfirmPwd('')
      setPwdTip({ kind: 'ok', text: '密码已修改，下次登录请使用新密码' })
    } catch (e) {
      setPwdTip({ kind: 'err', text: e instanceof Error ? e.message : '修改失败，请重试' })
    } finally {
      setPwdBusy(false)
    }
  }, [oldPwd, newPwd, confirmPwd])

  const sendCode = useCallback(async () => {
    const email = newEmail.trim()
    if (!EMAIL_RE.test(email)) {
      setEmailTip({ kind: 'err', text: '请填写正确的新邮箱地址' })
      return
    }
    if (email === (user.email ?? '')) {
      setEmailTip({ kind: 'err', text: '该邮箱已是当前绑定邮箱' })
      return
    }
    setCodeBusy(true)
    setEmailTip(null)
    try {
      await sendBindEmailCode(email)
      setCodeCountdown(60)
      setEmailTip({ kind: 'ok', text: '验证码已发送到新邮箱，10 分钟内有效' })
    } catch (e) {
      setEmailTip({ kind: 'err', text: e instanceof Error ? e.message : '发送失败，请重试' })
    } finally {
      setCodeBusy(false)
    }
  }, [newEmail, user.email])

  const submitEmail = useCallback(async () => {
    const email = newEmail.trim()
    if (!EMAIL_RE.test(email)) {
      setEmailTip({ kind: 'err', text: '请填写正确的新邮箱地址' })
      return
    }
    if (!emailCode.trim()) {
      setEmailTip({ kind: 'err', text: '请填写邮箱验证码' })
      return
    }
    setEmailBusy(true)
    setEmailTip(null)
    try {
      onUpdated(await bindEmail(email, emailCode.trim()))
      setNewEmail('')
      setEmailCode('')
      setCodeCountdown(0)
      setEmailTip({ kind: 'ok', text: '邮箱已更新' })
    } catch (e) {
      setEmailTip({ kind: 'err', text: e instanceof Error ? e.message : '绑定失败，请重试' })
    } finally {
      setEmailBusy(false)
    }
  }, [newEmail, emailCode, onUpdated])

  const submitPhone = useCallback(async () => {
    const phone = phoneDraft.trim()
    if (phone === (user.phone ?? '')) {
      setPhoneTip({ kind: 'err', text: '手机号没有变化' })
      return
    }
    setPhoneBusy(true)
    setPhoneTip(null)
    try {
      onUpdated(await updatePhone(phone))
      setPhoneTip({ kind: 'ok', text: phone ? '手机号已保存' : '手机号已解绑' })
    } catch (e) {
      setPhoneTip({ kind: 'err', text: e instanceof Error ? e.message : '保存失败，请重试' })
    } finally {
      setPhoneBusy(false)
    }
  }, [phoneDraft, user.phone, onUpdated])

  const hasEmail = Boolean(user.email)

  return (
    <section className="pv-subsection" aria-label="账号安全">
      <h3 className="pv-subsection-title">账号安全</h3>

      <div className="pv-field">
        <span className="pv-field-heading">修改密码</span>
        <div className="pv-control-group">
          <label className="pv-label" htmlFor="pv-pwd-old">旧密码</label>
          <input
            id="pv-pwd-old"
            className="pv-input"
            type="password"
            placeholder="请输入当前密码"
            value={oldPwd}
            autoComplete="current-password"
            onChange={(e) => {
              setOldPwd(e.target.value)
              setPwdTip(null)
            }}
            data-testid="pwd-old"
          />
        </div>
        <div className="pv-pwd-grid">
          <div className="pv-control-group">
            <label className="pv-label" htmlFor="pv-pwd-new">新密码</label>
            <input
              id="pv-pwd-new"
              className="pv-input"
              type="password"
              placeholder="至少 6 位"
              value={newPwd}
              autoComplete="new-password"
              onChange={(e) => {
                setNewPwd(e.target.value)
                setPwdTip(null)
              }}
              data-testid="pwd-new"
            />
          </div>
          <div className="pv-control-group">
            <label className="pv-label" htmlFor="pv-pwd-confirm">确认新密码</label>
            <input
              id="pv-pwd-confirm"
              className="pv-input"
              type="password"
              placeholder="再次输入新密码"
              value={confirmPwd}
              autoComplete="new-password"
              onChange={(e) => {
                setConfirmPwd(e.target.value)
                setPwdTip(null)
              }}
              data-testid="pwd-confirm"
            />
          </div>
        </div>
        <div className="pv-field-row">
          <button
            type="button"
            className="pv-btn pv-btn--primary"
            onClick={() => void submitPassword()}
            disabled={pwdBusy}
            data-testid="pwd-submit"
          >
            {pwdBusy ? '提交中…' : '修改密码'}
          </button>
          {pwdTip && (
            <span className={pwdTip.kind === 'ok' ? 'pv-tip pv-tip--ok' : 'pv-tip pv-tip--err'}>
              {pwdTip.text}
            </span>
          )}
        </div>
      </div>

      <div className="pv-field pv-field--split">
        <span className="pv-field-heading">
          {hasEmail ? `换绑邮箱（当前：${user.email}）` : '绑定邮箱（当前：未绑定）'}
        </span>
        <div className="pv-control-group">
          <label className="pv-label" htmlFor="pv-email-new">{hasEmail ? '新邮箱' : '邮箱地址'}</label>
          <div className="pv-field-row">
            <input
              id="pv-email-new"
              className="pv-input"
              type="email"
              placeholder={hasEmail ? '请输入新邮箱' : '请输入要绑定的邮箱'}
              value={newEmail}
              spellCheck={false}
              onChange={(e) => {
                setNewEmail(e.target.value)
                setEmailTip(null)
              }}
              data-testid="email-new"
            />
            <button
              type="button"
              className="pv-btn"
              onClick={() => void sendCode()}
              disabled={codeBusy || codeCountdown > 0}
              data-testid="email-send-code"
            >
              {codeCountdown > 0 ? `${codeCountdown}s 后可重发` : codeBusy ? '发送中…' : '发送验证码'}
            </button>
          </div>
        </div>
        <div className="pv-control-group">
          <label className="pv-label" htmlFor="pv-email-code">邮箱验证码</label>
          <div className="pv-field-row">
            <input
              id="pv-email-code"
              className="pv-input"
              placeholder="请输入邮件里的验证码"
              value={emailCode}
              onChange={(e) => {
                setEmailCode(e.target.value)
                setEmailTip(null)
              }}
              data-testid="email-code"
            />
            <button
              type="button"
              className="pv-btn pv-btn--primary"
              onClick={() => void submitEmail()}
              disabled={emailBusy}
              data-testid="email-submit"
            >
              {emailBusy ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
        {emailTip && (
          <div className={emailTip.kind === 'ok' ? 'pv-tip pv-tip--ok' : 'pv-tip pv-tip--err'} role="status">
            {emailTip.text}
          </div>
        )}
        <div className="pv-hint">
          {hasEmail
            ? '验证码发到新邮箱（10 分钟内有效）；换绑后登录、通知都走新邮箱。'
            : '验证码发到该邮箱（10 分钟内有效）；绑定后可用于登录与接收通知。'}
        </div>
      </div>

      <div className="pv-field pv-field--split">
        <label className="pv-label" htmlFor="pv-phone-input">手机号（当前：{user.phone || '未绑定'}）</label>
        <div className="pv-field-row">
          <input
            id="pv-phone-input"
            className="pv-input"
            placeholder="手机号（清空后保存即解绑）"
            value={phoneDraft}
            spellCheck={false}
            onChange={(e) => {
              setPhoneDraft(e.target.value)
              setPhoneTip(null)
            }}
            data-testid="phone-input"
          />
          <button
            type="button"
            className="pv-btn pv-btn--primary"
            onClick={() => void submitPhone()}
            disabled={phoneBusy}
            data-testid="phone-submit"
          >
            {phoneBusy ? '保存中…' : '保存'}
          </button>
        </div>
        {phoneTip && (
          <div className={phoneTip.kind === 'ok' ? 'pv-tip pv-tip--ok' : 'pv-tip pv-tip--err'} role="status">
            {phoneTip.text}
          </div>
        )}
      </div>
    </section>
  )
}

/**
 * 论坛（R78 版块/帖子/回复 + R80 增强：Markdown、内嵌图片、点赞、收藏、加载更多）。
 * 纯浏览 + 发帖/回复，管理操作在后台（admin/Forum）。
 */
function ForumTab({ initialView = 'categories' }: { initialView?: 'categories' | 'favorites' }) {
  const PAGE_SIZE = 20

  const [view, setView] = useState<'categories' | 'topics' | 'topic' | 'favorites'>(initialView)
  const [categories, setCategories] = useState<ForumCategoryDto[]>([])
  const [category, setCategory] = useState<ForumCategoryDto | null>(null)
  const [topics, setTopics] = useState<ForumTopicDto[]>([])
  const [topicsPage, setTopicsPage] = useState(1)
  const [topicsTotal, setTopicsTotal] = useState(0)
  const [topic, setTopic] = useState<ForumTopicDetailDto | null>(null)
  const [favorites, setFavorites] = useState<ForumTopicDto[]>([])
  const [favPage, setFavPage] = useState(1)
  const [favTotal, setFavTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [composing, setComposing] = useState(false)
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)
  const [formTip, setFormTip] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const [reply, setReply] = useState('')
  const [replyBusy, setReplyBusy] = useState(false)
  const [replyTip, setReplyTip] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const [likeBusy, setLikeBusy] = useState(false)
  const [favBusy, setFavBusy] = useState(false)

  const composeImageRef = useRef<HTMLInputElement>(null)
  const replyImageRef = useRef<HTMLInputElement>(null)

  const loadCategories = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await listForumCategories()
      setCategories(data.items)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载版块失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadCategories()
  }, [loadCategories])

  const openCategory = useCallback(async (c: ForumCategoryDto) => {
    setCategory(c)
    setView('topics')
    setLoading(true)
    setError('')
    try {
      const data = await listForumTopics(c.id, 1, PAGE_SIZE)
      setTopics(data.items)
      setTopicsPage(1)
      setTopicsTotal(data.total)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载帖子失败')
    } finally {
      setLoading(false)
    }
  }, [])

  const openTopic = useCallback(async (t: ForumTopicDto) => {
    setView('topic')
    setLoading(true)
    setError('')
    setReply('')
    setReplyTip(null)
    try {
      const detail = await getForumTopic(t.id)
      setTopic(detail)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载帖子失败')
    } finally {
      setLoading(false)
    }
  }, [])

  const submitTopic = useCallback(async () => {
    const t = title.trim()
    const c = content.trim()
    if (!t || !c) {
      setFormTip({ kind: 'err', text: '标题和内容都不能为空' })
      return
    }
    if (!category) return
    setBusy(true)
    setFormTip(null)
    try {
      await createForumTopic(category.id, t, c)
      setTitle('')
      setContent('')
      setComposing(false)
      const data = await listForumTopics(category.id, 1, PAGE_SIZE)
      setTopics(data.items)
      setTopicsPage(1)
      setTopicsTotal(data.total)
      setFormTip({ kind: 'ok', text: '已发布' })
    } catch (e) {
      setFormTip({ kind: 'err', text: e instanceof Error ? e.message : '发布失败，请重试' })
    } finally {
      setBusy(false)
    }
  }, [title, content, category])

  const submitReply = useCallback(async () => {
    const r = reply.trim()
    if (!r) {
      setReplyTip({ kind: 'err', text: '回复不能为空' })
      return
    }
    if (!topic) return
    setReplyBusy(true)
    setReplyTip(null)
    try {
      await createForumPost(topic.id, r)
      setReply('')
      const detail = await getForumTopic(topic.id)
      setTopic(detail)
    } catch (e) {
      setReplyTip({ kind: 'err', text: e instanceof Error ? e.message : '回复失败，请重试' })
    } finally {
      setReplyBusy(false)
    }
  }, [reply, topic])

  const loadMoreTopics = useCallback(async () => {
    if (!category || topics.length >= topicsTotal) return
    setLoading(true)
    try {
      const data = await listForumTopics(category.id, topicsPage + 1, PAGE_SIZE)
      setTopics((prev) => [...prev, ...data.items])
      setTopicsPage((p) => p + 1)
      setTopicsTotal(data.total)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载更多失败')
    } finally {
      setLoading(false)
    }
  }, [category, topics.length, topicsPage, topicsTotal])

  const openFavorites = useCallback(async () => {
    setView('favorites')
    setLoading(true)
    setError('')
    try {
      const data = await listForumFavorites(1, PAGE_SIZE)
      setFavorites(data.items)
      setFavPage(1)
      setFavTotal(data.total)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载收藏失败')
    } finally {
      setLoading(false)
    }
  }, [])

  // 从概览的「我的收藏」进来时直接落到收藏视图。页签面板切走即卸载，所以只需首帧判断一次。
  useEffect(() => {
    if (initialView === 'favorites') void openFavorites()
    // openFavorites 是空依赖 useCallback，引用稳定；initialView 变化才需要重跑
  }, [initialView, openFavorites])

  const loadMoreFavorites = useCallback(async () => {
    if (favorites.length >= favTotal) return
    setLoading(true)
    try {
      const data = await listForumFavorites(favPage + 1, PAGE_SIZE)
      setFavorites((prev) => [...prev, ...data.items])
      setFavPage((p) => p + 1)
      setFavTotal(data.total)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载更多失败')
    } finally {
      setLoading(false)
    }
  }, [favorites.length, favPage, favTotal])

  const handleLike = useCallback(async () => {
    if (!topic) return
    setLikeBusy(true)
    try {
      const r = await toggleForumLike(topic.id)
      setTopic((prev) => (prev ? { ...prev, liked: r.liked, like_count: r.like_count } : prev))
    } catch (e) {
      setError(e instanceof Error ? e.message : '点赞失败，请重试')
    } finally {
      setLikeBusy(false)
    }
  }, [topic])

  const handleFavorite = useCallback(async () => {
    if (!topic) return
    setFavBusy(true)
    try {
      const r = await toggleForumFavorite(topic.id)
      setTopic((prev) => (prev ? { ...prev, favorited: r.favorited } : prev))
    } catch (e) {
      setError(e instanceof Error ? e.message : '收藏失败，请重试')
    } finally {
      setFavBusy(false)
    }
  }, [topic])

  const insertComposeImage = useCallback(async (file: File) => {
    if (!AVATAR_ACCEPT.includes(file.type)) {
      setFormTip({ kind: 'err', text: '仅支持 PNG / JPEG / WebP 图片' })
      return
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setFormTip({ kind: 'err', text: '图片不能超过 5MB' })
      return
    }
    try {
      const { url } = await uploadForumImage(file)
      setContent((prev) => (prev ? `${prev}\n` : '') + `![](${url})\n`)
      setFormTip({ kind: 'ok', text: '图片已插入正文' })
    } catch (e) {
      setFormTip({ kind: 'err', text: e instanceof Error ? e.message : '图片上传失败，请重试' })
    }
  }, [])

  const insertReplyImage = useCallback(async (file: File) => {
    if (!AVATAR_ACCEPT.includes(file.type)) {
      setReplyTip({ kind: 'err', text: '仅支持 PNG / JPEG / WebP 图片' })
      return
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setReplyTip({ kind: 'err', text: '图片不能超过 5MB' })
      return
    }
    try {
      const { url } = await uploadForumImage(file)
      setReply((prev) => (prev ? `${prev}\n` : '') + `![](${url})\n`)
      setReplyTip({ kind: 'ok', text: '图片已插入回复' })
    } catch (e) {
      setReplyTip({ kind: 'err', text: e instanceof Error ? e.message : '图片上传失败，请重试' })
    }
  }, [])

  if (view === 'topic' && topic) {
    return (
      <section className="pv-section pv-forum" aria-label="帖子详情">
        <div className="pv-forum-nav">
          <button className="pv-btn" onClick={() => setView('topics')}>
            ← 返回帖子列表
          </button>
        </div>
        <div className="pv-forum-topic">
          <h3 className="pv-forum-topic-title">{topic.title}</h3>
          <div className="pv-forum-meta">
            {topic.author} · {fmtForumTime(topic.created_at)} · {topic.view_count} 浏览 ·{' '}
            {topic.reply_count} 回复
          </div>
          <div className="pv-forum-body">{renderMarkdown(topic.content)}</div>
          <div className="pv-forum-actions">
            <button
              className={`pv-btn${topic.liked ? ' pv-btn--primary' : ''}`}
              onClick={handleLike}
              disabled={likeBusy}
              data-testid="forum-like"
            >
              {topic.liked ? '已赞' : '点赞'} · {topic.like_count}
            </button>
            <button
              className={`pv-btn${topic.favorited ? ' pv-btn--primary' : ''}`}
              onClick={handleFavorite}
              disabled={favBusy}
              data-testid="forum-favorite"
            >
              {topic.favorited ? '已收藏' : '收藏'}
            </button>
          </div>
        </div>

        <div className="pv-forum-posts">
          <div className="pv-section-title">回复（{topic.posts.length}）</div>
          {topic.posts.length === 0 && <div className="pv-hint">还没有回复，来抢沙发</div>}
          {topic.posts.map((p) => (
            <div className="pv-forum-post" key={p.id}>
              <div className="pv-forum-meta">
                {p.author} · {fmtForumTime(p.created_at)}
              </div>
              <div className="pv-forum-body">{renderMarkdown(p.content)}</div>
            </div>
          ))}
        </div>

        <div className="pv-forum-reply">
          <textarea
            className="pv-input pv-textarea"
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            placeholder="写下你的回复…"
            maxLength={2000}
          />
          <div className="pv-field-row">
            <button
              className="pv-btn pv-btn--primary"
              onClick={submitReply}
              disabled={replyBusy}
              data-testid="forum-reply-submit"
            >
              {replyBusy ? '回复中…' : '回复'}
            </button>
            <button
              className="pv-btn"
              onClick={() => replyImageRef.current?.click()}
              disabled={replyBusy}
              data-testid="forum-reply-image"
            >
              插图
            </button>
            <input
              ref={replyImageRef}
              type="file"
              accept={AVATAR_ACCEPT.join(',')}
              className="pv-file-hidden"
              data-testid="forum-reply-image-input"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) void insertReplyImage(f)
                e.target.value = ''
              }}
            />
            {replyTip && (
              <span className={`pv-tip ${replyTip.kind === 'ok' ? 'pv-tip--ok' : 'pv-tip--err'}`}>
                {replyTip.text}
              </span>
            )}
          </div>
        </div>
      </section>
    )
  }

  if (view === 'topics') {
    return (
      <section className="pv-section pv-forum" aria-label="帖子列表">
        <div className="pv-forum-nav">
          <button className="pv-btn" onClick={() => setView('categories')}>
            ← 返回版块
          </button>
          <button
            className="pv-btn pv-btn--primary"
            onClick={() => {
              setComposing((v) => !v)
              setFormTip(null)
            }}
            data-testid="forum-new-topic"
          >
            {composing ? '取消发帖' : '发帖'}
          </button>
        </div>
        <h3 className="pv-section-title">{category?.name ?? ''}</h3>

        {composing && (
          <div className="pv-forum-compose">
            <input
              className="pv-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="标题"
              maxLength={200}
            />
            <textarea
              className="pv-input pv-textarea"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="正文内容…"
              maxLength={4000}
            />
            <div className="pv-field-row">
              <button
                className="pv-btn pv-btn--primary"
                onClick={submitTopic}
                disabled={busy}
                data-testid="forum-submit-topic"
              >
                {busy ? '发布中…' : '发布'}
              </button>
              <button
                className="pv-btn"
                onClick={() => composeImageRef.current?.click()}
                disabled={busy}
                data-testid="forum-compose-image"
              >
                插图
              </button>
              <input
                ref={composeImageRef}
                type="file"
                accept={AVATAR_ACCEPT.join(',')}
                className="pv-file-hidden"
                data-testid="forum-compose-image-input"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) void insertComposeImage(f)
                  e.target.value = ''
                }}
              />
              {formTip && (
                <span className={`pv-tip ${formTip.kind === 'ok' ? 'pv-tip--ok' : 'pv-tip--err'}`}>
                  {formTip.text}
                </span>
              )}
            </div>
          </div>
        )}

        {loading && <div className="pv-hint">加载中…</div>}
        {error && <div className="pv-error">{error}</div>}
        {!loading && !error && topics.length === 0 && (
          <div className="pv-hint">这个版块还没有帖子，来发第一帖</div>
        )}
        <div className="pv-forum-topics">
          {topics.map((t) => (
            <button className="pv-forum-topic-row" key={t.id} onClick={() => openTopic(t)}>
              <span className="pv-forum-topic-title">{t.title}</span>
              <span className="pv-forum-meta">
                {t.author} · {t.like_count} 赞 · {t.reply_count} 回复 · {fmtForumTime(t.created_at)}
              </span>
            </button>
          ))}
        </div>
        {topics.length < topicsTotal && (
          <button className="pv-btn" onClick={loadMoreTopics} disabled={loading} data-testid="forum-load-more">
            {loading ? '加载中…' : '加载更多'}
          </button>
        )}
      </section>
    )
  }

  if (view === 'favorites') {
    return (
      <section className="pv-section pv-forum" aria-label="我的收藏">
        <div className="pv-forum-nav">
          <button className="pv-btn" onClick={() => setView('categories')}>
            ← 返回版块
          </button>
        </div>
        <h3 className="pv-section-title">我的收藏</h3>
        {loading && <div className="pv-hint">加载中…</div>}
        {error && <div className="pv-error">{error}</div>}
        {!loading && !error && favorites.length === 0 && (
          <div className="pv-hint">还没有收藏的帖子，看到感兴趣的帖子点「收藏」</div>
        )}
        <div className="pv-forum-topics">
          {favorites.map((t) => (
            <button className="pv-forum-topic-row" key={t.id} onClick={() => openTopic(t)}>
              <span className="pv-forum-topic-title">{t.title}</span>
              <span className="pv-forum-meta">
                {t.author} · {t.like_count} 赞 · {t.reply_count} 回复 · {fmtForumTime(t.created_at)}
              </span>
            </button>
          ))}
        </div>
        {favorites.length < favTotal && (
          <button className="pv-btn" onClick={loadMoreFavorites} disabled={loading} data-testid="forum-fav-load-more">
            {loading ? '加载中…' : '加载更多'}
          </button>
        )}
      </section>
    )
  }

  return (
    <section className="pv-section pv-forum" aria-label="论坛版块">
      <div className="pv-forum-nav">
        <h3 className="pv-section-title">版块</h3>
        <button className="pv-btn" onClick={openFavorites} data-testid="forum-my-favorites">
          我的收藏
        </button>
      </div>
      {loading && <div className="pv-hint">加载中…</div>}
      {error && <div className="pv-error">{error}</div>}
      {!loading && !error && categories.length === 0 && (
        <div className="pv-hint">还没有版块，敬请期待</div>
      )}
      <div className="pv-forum-categories">
        {categories.map((c) => (
          <button className="pv-forum-category-row" key={c.id} onClick={() => openCategory(c)}>
            <div className="pv-forum-category-main">
              <div className="pv-forum-topic-title">{c.name}</div>
              {c.description && <div className="pv-hint">{c.description}</div>}
            </div>
            <span className="pv-forum-meta">{c.topic_count} 帖子</span>
          </button>
        ))}
      </div>
    </section>
  )
}
