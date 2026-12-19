# 贡献指南（Contributing Guide）

欢迎参与画布（`huabu`）的开源共建！提交代码或文档前，请先阅读本指南与仓库工作规范 [`AGENTS.md`](AGENTS.md)。

---

## 一、许可与双向贡献条款（Licensing & Reciprocal Contribution）

本仓库源代码采用 [`LICENSE`](LICENSE) 中的 **源代码可用商业与双向贡献许可协议**（`Copyright (c) 2026 SilverKurali`）：

- **衍生项目反哺上游**：任何基于本项目的 Fork、衍生作品或二次开发项目，均须在同等许可条款下保持开源，并将改进、修复与增强持续通过 Pull Request 回馈到上游仓库（`https://github.com/SilverKurali/huabu`）共同参与维护；
- **贡献授权**：向本仓库提交 Pull Request 或补丁即表示您确认所提交内容为原创或已取得合法开源授权，并同意按根目录 [`LICENSE`](LICENSE) 授权给著作权人与上游项目使用、集成与再分发；
- **第三方代码边界**：严禁向仓库引入未获开源再分发许可的第三方专有代码、竞品素材/模板、闭源字体或含他人隐私信息的数据；新增第三方开源依赖需遵守其原许可并更新 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

---

## 二、开发环境准备

环境要求：Node ≥ 22、`pnpm`（`12.11.2`）、Python 3.11+（推荐 3.12）。

```bash
pnpm install
cd apps/server && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
```

本地全栈开发需同时运行 4 个进程（详见 [`README.md`](README.md)）：

```bash
# 1. FastAPI 后端 API（:8000）
cd apps/server && .venv/bin/uvicorn app.main:app --reload --port 8000
# 2. SQL 队列 worker（必起，否则生成任务一直停在排队中）
cd apps/server && .venv/bin/python -m app.queue_worker
# 3. 客户端（:5173）
pnpm --filter @huabu/client dev
# 4. 管理后台（:5174）
pnpm --filter @huabu/admin dev
```

如需在不接触真实 `.env` 或真实供应商的前提下快速调试前端与后台，推荐使用离线隔离预览：

```bash
pnpm preview:admin api --demo --data-dir /tmp/huabu-demo
pnpm preview:admin worker --demo --data-dir /tmp/huabu-demo
```

---

## 三、开发规范与设计合约

- 完整架构地图、数据库迁移同步清单（`migrate.py` + 迁移测试）、`NodeKind` 前后端同义同步要求与已知坑，请先查阅 [`AGENTS.md`](AGENTS.md)。
- 修改任何客户端或后台 UI / 样式前，请先阅读设计合约 [`design/contract/DESIGN.md`](design/contract/DESIGN.md) 与 [`design/contract/tokens.css`](design/contract/tokens.css)：颜色全部走 CSS 变量，保留石墨中性表面与单一品牌青 `#04caf6`。
- 自动化测试一律采用离线 mock，不触发真实供应商调用与真实扣费；不向代码中硬编码个人绝对路径、私有域名或真实凭据。
- 本仓库刻意不引入 ESLint / Prettier / Ruff，新增第三方依赖前请先在 Issue / PR 中说明必要性。

---

## 四、提交前验证门禁（Pre-PR Checks）

提交 Pull Request 前，请按改动范围运行以下门禁并如实记录实际命令与退出码：

```bash
pnpm typecheck                                             # client / admin / shared 类型检查
pnpm lint                                                  # 一方源码 AST 规则检查
pnpm test                                                  # 前端/共享测试 + 服务端全量 pytest
pnpm build                                                 # 构建 client + admin Web 产物
git diff --check                                           # 空白与冲突标记检查
```

按需补充专项验证：

```bash
pnpm --filter @huabu/client exec vitest run --maxWorkers=2 # 单跑客户端测试（避免 jsdom 峰值内存过高）
pnpm --filter @huabu/client test:electron                  # 改动 Electron 桌面壳层或更新器时
node scripts/check-client-styles.mjs                       # 改动 UI / 样式时（设计合约守卫）
node tools/huabu-cli/huabu.mjs coverage --stable           # 改动路由或 CLI/MCP 时（100% 活跃路由覆盖校验）
```

---

## 五、Commit 与 Pull Request 规范

- **提交信息格式**：采用 Conventional Commits，例如：
  - `feat(client): 支持分镜节点批量导出`
  - `fix(server): 修复免费额度跨日结算边界`
  - `docs(deploy): 补充企业私有更新源配置说明`
- **小步提交、聚焦改动**：每个 PR 尽量聚焦一个明确目标，避免将无关格式化改动或未跟踪的编辑器私有配置（如 `.zcode/`）混入提交。
- **诚实汇报验证结果**：在 PR 描述中列出实际运行过的验证命令与结果；未验证的场景（例如 Windows/macOS 真机安装包实测）请如实标注「未验证」。
- 行为准则请遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)，安全漏洞请遵循 [`SECURITY.md`](SECURITY.md) 私有上报。

---

## English Summary

We welcome contributions to Huabu (`huabu`). Please read [`AGENTS.md`](AGENTS.md) and [`LICENSE`](LICENSE) before submitting a PR:

1. **Reciprocal Open-Source Terms**: Under [`LICENSE`](LICENSE), forks and derivative projects must remain open source under equivalent license terms and submit improvements and fixes back upstream via Pull Request to `https://github.com/SilverKurali/huabu`. All PR contributions are licensed under the repository [`LICENSE`](LICENSE).
2. **Pre-PR Verification**: Run `pnpm typecheck`, `pnpm lint`, `pnpm test` (use `--maxWorkers=2` for client Vitest if memory-constrained), `pnpm build`, and `git diff --check` (plus `node scripts/check-client-styles.mjs` for UI changes).
3. **Clean & Honest PRs**: Use conventional commit messages, keep changes focused, never include secrets/real keys/local paths, and report only tests you actually ran.
