import { Button, Input, Layout, Menu, Result, Space, Spin, Typography } from 'antd'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { HashRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom'

import { getOverviewData } from './api'
import { clearSession, loadSession, saveRole, type Session } from './auth'
import { BUILD_INFO } from './build'
import { BuildTag } from './components/BuildTag'
import { METRICS, schemeForBackground, useAdminTheme } from './theme'
import Agent from './pages/Agent'
import Announcements from './pages/Announcements'
import AuditLog from './pages/AuditLog'
import CaseReview from './pages/CaseReview'
import Feedback from './pages/Feedback'
import FreeQuota from './pages/FreeQuota'
import Forum from './pages/Forum'
import Ledger from './pages/Ledger'
import LedgerHealth from './pages/LedgerHealth'
import Login from './pages/Login'
import Mailbox from './pages/Mailbox'
import Messages from './pages/Messages'
import Models from './pages/Models'
import Providers from './pages/Providers'
import Recharges from './pages/Recharges'
import Reports from './pages/Reports'
import Settings from './pages/Settings'
import Tasks from './pages/Tasks'
import Usage from './pages/Usage'
import Users from './pages/Users'
import Workspace from './pages/Workspace'

interface NavItem {
  path: string
  label: string
  hint: string
  icon: string
}

/** 导航图标：15px 线性图标，跟文字同色，选中态由菜单自身控制 */
function NavIcon({ name }: { name: string }) {
  const inner = ICONS[name] ?? null
  return (
    <svg
      width={15}
      height={15}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {inner}
    </svg>
  )
}

const ICONS: Record<string, ReactNode> = {
  dashboard: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </>
  ),
  providers: (
    <>
      <circle cx="8" cy="15" r="4" />
      <path d="M10.5 12.5 20 3M16 7l3 3" />
    </>
  ),
  models: (
    <>
      <path d="M12 3 3 8v8l9 5 9-5V8l-9-5z" />
      <path d="M3 8l9 5 9-5M12 13v8" />
    </>
  ),
  users: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20c1-3.5 3.8-5 7-5s6 1.5 7 5" />
    </>
  ),
  recharges: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 10h18M7 15h4" />
    </>
  ),
  ledger: (
    <>
      <path d="M4 5a2 2 0 0 1 2-2h14v18H6a2 2 0 0 1-2-2V5z" />
      <path d="M4 17a2 2 0 0 1 2-2h14" />
    </>
  ),
  ledgerHealth: (
    <>
      <path d="M3 12h4l2-5 3 10 2-5h7" />
      <circle cx="19" cy="6" r="2.5" />
    </>
  ),
  tasks: (
    <>
      <path d="M8 6h13M8 12h13M8 18h13" />
      <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  usage: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />,
  agent: (
    <>
      <rect x="5" y="8" width="14" height="12" rx="3" />
      <path d="M12 4v4M9 12h6M9 16h6" />
    </>
  ),
  audit: (
    <>
      <path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6l7-3z" />
      <path d="M9 12l2 2 4-4" />
    </>
  ),
  report: (
    <>
      <path d="M3 4h18v10H7l-4 4V4z" />
      <path d="M8 8h8M8 11h5" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1" />
    </>
  ),
  mailbox: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3 7 9 6 9-6" />
    </>
  ),
  feedback: (
    <>
      <path d="M4 4h16v12H8l-4 4V4z" />
      <path d="M8 8h8M8 11h5" />
    </>
  ),
  announcement: (
    <>
      <path d="M3 10v4a1 1 0 0 0 1 1h2l5 4V5L6 9H4a1 1 0 0 0-1 1z" />
      <path d="M16 8a5 5 0 0 1 0 8M19 5a9 9 0 0 1 0 14" />
    </>
  ),
  forum: (
    <>
      <path d="M4 5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9l-4 3v-3H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />
      <path d="M7 9h10M7 12h7" />
    </>
  ),
  message: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3 7 9 6 9-6" />
    </>
  ),
  quota: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M11 8v6M8 11h6M20 17v4M18 19h4" />
    </>
  ),
  caseReview: (
    <>
      <path d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M14 3v5h5M9 13l2 2 4-4" />
    </>
  ),
}

/**
 * 侧栏分组按"运营一天的操作顺序"排为 7 组：
 * 运营总览 → 通道与计费 → 用户与账务 → 监控与排错 → 内容与沟通 → 智能运维 → 系统与客户端。
 * 只放真有后端能力的入口。
 */
export const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: '运营总览',
    items: [{ path: '/', label: '工作台', hint: '今天要处理什么', icon: 'dashboard' }],
  },
  {
    group: '通道与计费',
    items: [
      { path: '/providers', label: '通道 / 密钥', hint: '供应商、Key 池、连通性测试', icon: 'providers' },
      { path: '/models', label: '模型 / 定价', hint: '上架、调价、免费通道', icon: 'models' },
      {
        path: '/free-quota',
        label: '免费额度',
        hint: '每日额度的参数、人工发放与加减',
        icon: 'quota',
      },
    ],
  },
  {
    group: '用户与账务',
    items: [
      { path: '/users', label: '用户 / 钱包', hint: '双钱包、发积分、停用', icon: 'users' },
      { path: '/recharges', label: '人工充值', hint: '核对到账、通过或驳回', icon: 'recharges' },
      { path: '/ledger', label: '积分账本', hint: '对账流水，含免费额度日期桶', icon: 'ledger' },
      {
        path: '/ledger-health',
        label: '账本体检',
        hint: '8 条规则扫异常流水，可点开明细',
        icon: 'ledgerHealth',
      },
    ],
  },
  {
    group: '监控与排错',
    items: [
      { path: '/tasks', label: '任务日志', hint: '失败原因可复制', icon: 'tasks' },
      { path: '/usage', label: '用量统计', hint: '按模型/供应商拆账', icon: 'usage' },
    ],
  },
  {
    group: '内容与沟通',
    items: [
      // 内容侧的人工审核：案例提交 → 通过后进案例库（契约 docs/specs/2026-12-02-case-publish.md）
      { path: '/case-review', label: '案例审核', hint: '创作者发布的案例，通过后进案例库', icon: 'caseReview' },
      { path: '/reports', label: '举报', hint: '用户举报的作品，标记已处理', icon: 'report' },
      { path: '/feedback', label: '意见反馈', hint: '用户在个人中心提交的建议与问题', icon: 'feedback' },
      { path: '/announcements', label: '站内公告', hint: '广播给所有用户，个人中心查看', icon: 'announcement' },
      { path: '/messages', label: '站内私信', hint: '定向发给单个用户', icon: 'message' },
      { path: '/forum', label: '论坛', hint: '版块、帖子与回复治理', icon: 'forum' },
    ],
  },
  {
    group: '智能运维',
    items: [
      { path: '/agent', label: '管理 Agent', hint: '提提案 → 人工确认', icon: 'agent' },
      { path: '/audit', label: 'Agent 操作记录', hint: '确认执行留痕', icon: 'audit' },
    ],
  },
  {
    group: '系统与客户端',
    items: [
      { path: '/mailbox', label: '发件邮箱', hint: '注册验证码发件，多个轮番', icon: 'mailbox' },
      { path: '/settings', label: '公告与开关', hint: '公告、功能开关，改完可回读', icon: 'settings' },
    ],
  },
]

const ALL_ITEMS = NAV.flatMap((g) => g.items.map((item) => ({ ...item, group: g.group })))

/** 页面用裸 key（'models'）跳转，这里统一补成绝对路径，避免相对路由解析出歧义 */
const toPath = (p: string) => (p.startsWith('/') ? p : `/${p}`)

export default function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession())

  if (!session) return <Login onDone={setSession} />
  // 改版前登录的会话只有 token、没有角色：用一次只读请求确认是不是 admin。
  // 既不会把老管理员挡在门外，也不会让 operator 进去看一屏 403。
  if (session.role === '') {
    return (
      <RoleProbe
        session={session}
        onResolved={(role) => {
          saveRole(role)
          setSession({ ...session, role })
        }}
        onLogout={() => setSession(null)}
      />
    )
  }
  // 后端 require_admin 只放行 admin；这里先挡住，避免 operator 进来看到一片 403
  if (session.role !== 'admin') return <NoAccess session={session} onLogout={() => setSession(null)} />

  return (
    <HashRouter>
      <Shell session={session} onLogout={() => setSession(null)} />
    </HashRouter>
  )
}

function RoleProbe({
  session,
  onResolved,
  onLogout,
}: {
  session: Session
  onResolved: (role: string) => void
  onLogout: () => void
}) {
  const [state, setState] = useState<'checking' | 'denied' | 'network'>('checking')
  const [message, setMessage] = useState('')

  useEffect(() => {
    let cancelled = false
    getOverviewData()
      .then(() => {
        if (!cancelled) onResolved('admin')
      })
      .catch((e) => {
        if (cancelled) return
        // 403/401 才是"没有权限"；网络抖动或 5xx 不该把人当成无权限
        const status = (e as { status?: number }).status
        if (status === 403 || status === 401) setState('denied')
        else {
          setState('network')
          setMessage((e as Error).message)
        }
      })
    return () => {
      cancelled = true
    }
  }, [onResolved])

  if (state === 'checking') {
    return (
      <div
        style={{ display: 'grid', placeItems: 'center', height: '100%', gap: 10, alignContent: 'center' }}
      >
        <Spin />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          正在校验登录状态…
        </Typography.Text>
      </div>
    )
  }

  if (state === 'network') {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
        <Result
          status="warning"
          title="暂时连不上服务器，无法确认权限"
          subTitle={message}
          extra={<Button onClick={() => window.location.reload()}>重试</Button>}
        />
      </div>
    )
  }

  return <NoAccess session={{ ...session, role: '无管理权限' }} onLogout={onLogout} />
}

function NoAccess({ session, onLogout }: { session: Session; onLogout: () => void }) {
  return (
    <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
      <Result
        status="403"
        title="当前账号没有管理权限"
        subTitle={
          <span>
            当前账号（<b>{session.account || '未登录'}</b>）没有管理权限。
            请使用管理员账号登录，或联系站点负责人开通。
          </span>
        }
        extra={
          <Button
            type="primary"
            onClick={() => {
              clearSession()
              onLogout()
            }}
          >
            退出登录
          </Button>
        }
      />
    </div>
  )
}

/** 窄屏阈值：低于它默认收起侧栏，把宽度让给表格 */
const NARROW = 1200

function Shell({ session, onLogout }: { session: Session; onLogout: () => void }) {
  const location = useLocation()
  const navigate = useNavigate()
  const { brand, colors } = useAdminTheme()
  const navTheme = schemeForBackground(colors.bodyBg)
  // 窄屏默认收起。用页头按钮切换，而不是 Sider 自带那个会盖住内容的浮动触发器。
  const [collapsed, setCollapsed] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < NARROW,
  )
  const [navQuery, setNavQuery] = useState('')

  const current = ALL_ITEMS.find((i) => i.path === location.pathname) ?? ALL_ITEMS[0]

  const filteredNav = useMemo(() => {
    const q = navQuery.trim().toLowerCase()
    if (!q) return NAV
    return NAV.map((g) => ({
      ...g,
      items: g.items.filter(
        (i) => i.label.toLowerCase().includes(q) || i.hint.toLowerCase().includes(q),
      ),
    })).filter((g) => g.items.length > 0)
  }, [navQuery])

  return (
    <Layout style={{ height: '100%', minWidth: 0 }}>
      <Layout.Sider
        width={METRICS.siderWidth}
        collapsedWidth={0}
        // 关掉内置触发器：它会浮在内容区上，窄屏正好压住页面标题
        trigger={null}
        collapsed={collapsed}
        theme={navTheme}
        style={{
          background: colors.bodyBg,
          borderRight: `1px solid ${colors.border.l1}`,
          height: '100%',
          overflowY: 'auto',
          minHeight: 0,
        }}
      >
        <div className="admin-sider-brand">
          <div className="admin-sider-logo">
            {brand.logoUrl ? (
              <img src={brand.logoUrl} alt={`${brand.name} Logo`} />
            ) : (
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="4" />
                <path d="M3 9h18M9 3v18" />
              </svg>
            )}
          </div>
          <div className="admin-sider-brand-text">
            <span className="admin-sider-name">{brand.name}</span>
            <span className="admin-sider-role">运营管理后台</span>
          </div>
        </div>
        <div className="admin-sider-search">
          <Input
            size="small"
            allowClear
            value={navQuery}
            onChange={(e) => setNavQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && navQuery) setNavQuery('')
            }}
            placeholder="搜索菜单…"
            aria-label="搜索菜单"
            className="admin-sider-search-input"
            prefix={
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ color: colors.text.tertiary }}
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            }
          />
        </div>
        {filteredNav.length > 0 ? (
          <Menu
            id="admin-nav"
            theme={navTheme}
            mode="inline"
            selectedKeys={[location.pathname]}
            onClick={(e) => navigate(e.key)}
            style={{ background: 'transparent', borderInlineEnd: 'none' }}
            items={filteredNav.map((g) => ({
              type: 'group' as const,
              key: g.group,
              label: (
                <span style={{ fontSize: 11, letterSpacing: '0.04em', color: colors.text.tertiary }}>
                  {g.group}
                </span>
              ),
              children: g.items.map((i) => ({
                key: i.path,
                icon: <NavIcon name={i.icon} />,
                label: i.label,
              })),
            }))}
          />
        ) : (
          <div id="admin-nav" className="admin-sider-empty">
            没有匹配的菜单项
          </div>
        )}
      </Layout.Sider>

      <Layout style={{ minWidth: 0 }}>
        <Layout.Header
          style={{
            height: METRICS.headerHeight,
            lineHeight: `${METRICS.headerHeight}px`,
            padding: `0 ${METRICS.contentPadding}px`,
            minWidth: 0,
            background: colors.bodyBg,
            borderBottom: `1px solid ${colors.border.l1}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div className="admin-header-left">
            <Button
              size="small"
              aria-label={collapsed ? '展开导航' : '收起导航'}
              aria-expanded={!collapsed}
              aria-controls="admin-nav"
              onClick={() => setCollapsed((v) => !v)}
              className="admin-nav-toggle"
              style={{ flex: 'none' }}
              icon={
                <svg
                  aria-hidden="true"
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="M9 4v16" />
                </svg>
              }
            />
            {/* 顶栏只给紧凑定位面包屑，页面主标题和说明统一由页面内 PageHeader 承担，避免双重标题 */}
            <nav className="admin-breadcrumb" aria-label="当前位置">
              <span className="admin-breadcrumb-group">{current.group}</span>
              <span className="admin-breadcrumb-sep" aria-hidden="true">
                /
              </span>
              <span className="admin-breadcrumb-current">{current.label}</span>
            </nav>
          </div>
          <Space size={10}>
            {/* 构建身份：一行 11px，悬停给完整四字段；旧后台一眼可辨 */}
            <BuildTag build={BUILD_INFO} />
            <span className="admin-account-pill" data-testid="admin-account-badge">
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="8" r="3.5" />
                <path d="M5 20c1-3.5 3.8-5 7-5s6 1.5 7 5" />
              </svg>
              <span className="admin-account-pill-name">{session.account || 'admin'}</span>
            </span>
            <Button
              size="small"
              onClick={() => {
                clearSession()
                onLogout()
              }}
            >
              退出登录
            </Button>
          </Space>
        </Layout.Header>

        {/* minWidth:0 是关键：flex 子项默认 min-width:auto，会把表格的最小宽度顶到页面外面，body 就出横向滚动条 */}
        <Layout.Content
          data-testid="app-content"
          style={{ padding: METRICS.contentPadding, overflow: 'auto', minWidth: 0 }}
        >
          <Routes>
            <Route path="/" element={<Workspace onNavigate={(p) => navigate(toPath(p))} />} />
            <Route path="/providers" element={<Providers />} />
            <Route path="/models" element={<Models />} />
            <Route path="/free-quota" element={<FreeQuota />} />
            <Route path="/users" element={<Users />} />
            <Route path="/recharges" element={<Recharges />} />
            <Route path="/ledger" element={<Ledger />} />
            <Route path="/ledger-health" element={<LedgerHealth />} />
            <Route path="/mailbox" element={<Mailbox />} />
            <Route path="/tasks" element={<Tasks />} />
            <Route path="/usage" element={<Usage />} />
            <Route path="/case-review" element={<CaseReview />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/feedback" element={<Feedback />} />
            <Route path="/announcements" element={<Announcements />} />
            <Route path="/messages" element={<Messages />} />
            <Route path="/forum" element={<Forum />} />
            <Route path="/agent" element={<Agent onNavigate={(p) => navigate(toPath(p))} />} />
            <Route path="/audit" element={<AuditLog />} />
            <Route path="/settings" element={<Settings />} />
            {/* 未知 hash 回工作台，而不是白屏：后端只在 /admin 下做 SPA 兜底，前端不能报错 */}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Layout.Content>
      </Layout>
    </Layout>
  )
}
