# R96 · 再扫两修：任务中心画布误报 / 免费兜底规则被 UI 否决

日期：2026-11-07（凌晨实测；免费额度恰好在 0/窗口未开状态，暴露第二问题）
关联：R95（挑刺整改）；`app/wallet.py`、`routers/generate.py`（兜底规则的服务端事实源）

## 0. 由头

「继续找问题然后修复」轮：扫任务中心 + 免费耗尽场景，抓出两个真 bug。

## 1. 任务中心全员「目标画布已删除或不可访问」（服务端）

**现象**：任务中心每条任务都标"目标画布已删除或不可访问"，画布明明活着。
**根因**：`task_history.load_targets` 只认 `Project.owner_id == 当前用户`。
实测数据：演示项目属于 demo 账号（同为 admin 角色），测试号 admin 依
`canvas.py` 的访问模型（owner/**admin**/**协作者**均可读写）在其画布上生成
——合法访问，但归属查询不认识 admin/协作者，全部误报"不可访问"。
**修法**：`load_targets` 可见性与 canvas.py 对齐——`owner_id == user` 或
`user.role == 'admin'` 或项目在用户的 `project_collaborators` 里；无关画布
（脏数据）仍不披露项目/画布名。签名 user_id → user。
**测试**：`test_canvas_visible_to_admin_and_collaborator`（四角色各一条任务：
owner/admin/协作者可定位，stranger 不可访问且不披露名字）。
**验收**：真浏览器重开任务中心，误报清零，显示"演示项目 / 画布 1"。

## 2. 「付费积分不能顶替」——UI 掐死了自己设计的兜底规则（客户端）

**现象**：免费额度用完，所有免费模型节点/AI 助手/批量入口全部锁死，文案称
"付费积分不能顶替"。用户（规则设计者本人）都以为没有兜底。
**服务端事实**（早就实现，generate.py:258-292 + wallet.py）：免费额度耗尽
（窗口已开）→ **自动转付费兜底**，单价 = 原免费单价 × 0.5（向上取整、至少
1 分），同事务改 wallet/计费快照；只有付费也不够才 402。窗口未开（07:00 前）
→ 免费通道关闸，兜底也不可用。
**修法**（`canvas/balances.ts::walletGate` 重写，同式 `freeFallbackCost`）：
- 免费够 → 走免费；
- 免费不足 + 窗口未开 → 拦："免费通道每天 07:00 发放，当前未到开放时间"；
- 免费不足 + 窗口开 + 付费 ≥ 兜底价 → **放行** + `notice`"本次将按 N 付费
  积分半价兜底"；付费欠款 → 欠款文案；
- 免费不足 + 付费 < 兜底价 → 拦："兜底需要 N 积分，当前付费 M"；
- 付费模型：不欠款即放行（不变）。
**接入**（全部传 `windowOpen`，notice 分通道展示）：
runnerStore（兜底说明进警告区）/ PromptPanel（红/黄两态）/ AgentPanel
（gate + notice 行）/ TranscribePanel / AiStoryboardSplitter / audioBatch /
imageBatch / videoBatch / runImageBatch；`priceNote` 免费明细同步改口。
**测试**：balances.test 重写 gate 组 + 新增 `freeFallbackCost` 同式用例；
9 处旧"不能顶替"断言全部翻新为兜底语义（含批量计划"整批 0 提交"改为
"付费够兜底可提交/连兜底不够才拦"两条路径）。
**验收**：真浏览器（当前窗口未开）显示"未到开放时间"；"不能顶替"清零。
窗口开的兜底放行路径由单测覆盖（真机要等 07:00 后自然验证）。

## 3. 门禁

服务端 1052 例全绿（+1）；客户端 tsc / build / 全量 2891 例全绿（+6）。

## 4. 留观

- 任务中心历史失败的通知徽标跨画布残留（切画布后旧通知仍在顶栏）；
- 兜底结算的 `free_fallback_snapshot` 在任务详情中的展示口径（结算区块已
  能显示，未逐字核对半价字段）。
