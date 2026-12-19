# R75 个人中心入口（骨架 + 设置 + 退出登录）契约

> 依赖：R73 注册登录（User.email/phone 已在服务端 UserOut）。纯客户端为主，服务端只补 UserDto 字段透传。

## 目标

登录后给用户一个「个人中心」入口，第一版（R75）落地骨架 + 账号信息展示 + 设置 + 退出登录。
R76（意见反馈）、R77（站内信/公告）、R78（论坛）作为个人中心内的后续 Tab 逐个补齐。

## 语义决策

1. **入口两处**：
   - `ProjectsView` 左侧 nav rail：在「回收站」与「API Key」之间加「个人中心」项（`aria-label="个人中心"`）。
   - `TopBar` 账户组：在 `SettingsMenu`（齿轮）左侧加「个人中心」文字按钮（`data-testid="topbar-profile"`）。
2. **视图路由**：`useProjectStore` 的 `View` 联合类型加 `'profile'`；新增 `goProfile()`（`beginNavigation()` + `set({view:'profile'})`）。`App.tsx` 加 `view === 'profile' ? <ProfileView onLogout={logout} />` 分支。
3. **个人中心内容**（`ProfileView`）：
   - 顶部用户卡：头像（account 首字母大写）、用户名 account、邮箱 email、手机号 phone（可空显示「未填写」）、角色 role（admin 显示「管理员」）、积分（复用 paidLabel/freeLabel）。
   - 右侧操作区：退出登录按钮（复用 App.logout）。
   - 设置区：服务器地址（`getServerBase()` / `setServerBase()`，改完保存提示）、重新观看新手引导（复用 resetOnboarding + Onboarding 弹窗）。保留后续 Tab 占位（反馈/站内信/论坛，R76-R78 接入）。
4. **用户信息获取**：`ProfileView` 挂载时调 `me()` 拉取；`UserDto` 补 `email?: string | null`、`phone?: string | null`（与 `UserOut` 对齐）。
5. **不新建服务端表**：R75 全部复用现有 `GET /api/me`（已返回 email/phone）。

## 文件清单

- 改 `apps/client/src/api/client.ts`：`UserDto` 加 `email`/`phone`。
- 改 `apps/client/src/project/store.ts`：`View` 加 `'profile'`、`goProfile`。
- 改 `apps/client/src/App.tsx`：加 `ProfileView` 路由分支。
- 新 `apps/client/src/pages/ProfileView.tsx` + `ProfileView.css`：个人中心页面。
- 改 `apps/client/src/project/ProjectsView.tsx`：nav rail 加「个人中心」。
- 改 `apps/client/src/canvas/TopBar.tsx`：账户组加「个人中心」按钮。
- 新 `apps/client/src/pages/ProfileView.test.tsx`：用户信息渲染 + 退出登录回调 + 服务器地址设置。
- 改 `apps/client/src/canvas/TopBar.test.tsx`（如需）：个人中心按钮存在。

## 门禁

`npm run typecheck` / `lint` / `build`，客户端 `pnpm vitest run`（单独跑，避免并发 OOM），全 exit 0。
