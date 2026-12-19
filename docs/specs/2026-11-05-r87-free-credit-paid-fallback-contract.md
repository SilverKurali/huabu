# R87 免费额度耗尽 → 付费钱包 0.5 倍兜底

> 依赖：双钱包（`app/wallet.py`）、计费快照与结算（`app/settlement.py`）、生成/助手扣费入口（`routers/generate.py`、`routers/agent.py`）。

## 目标

用户把当日免费额度用完之后，如果还想继续用「免费积分模型」，不再直接 402 拒绝，
而是改用**付费钱包**继续扣费，单价 = 该模型原免费单价（`Model.free_credit_rate`）的 **0.5 倍**。

## 语义决策

1. **单价**：`free_fallback_cost(free_rate) = ceil(free_rate / 2)`，且至少 1。
   积分是整数，0.5 倍遇到奇数只能向上取整（1→1、2→1、3→2、4→2），绝不出现 0 分白用。
2. **触发条件**：`charge_free` 抛 `InsufficientFreeCredits`（免费余额 < 本次免费单价）。
   - `FreeQuotaUnavailable`（每天 07:00 前窗口未开）**不**兜底，仍是 402：这是"还没发"，
     不是"用完了"，保持原有窗口语义。
3. **同一事务内转换**：任务先按免费通道占位（`claim_submission(wallet=free)`），
   免费扣失败后**不 rollback**，而是把未提交的任务改成 `wallet=paid`、`credit_cost=兜底价`、
   计费快照换成 `mode=free_paid_fallback`，再 `consume` 付费积分。扣不动才整体回滚。
4. **欠款**：兜底属于付费通道，欠款用户按与付费通道一致的 `account_in_debt` 拒绝。
5. **结算**：`settle_task` 新增 `free_paid_fallback` 分支——按次收费，成功即已扣费，
   **不**按 token 结算、**不**把预扣退回（否则等于白用）。
6. **退款**：任务失败时 `refund_task` 按 `task.wallet` 路由；兜底任务 wallet=paid，
   退款进付费钱包，不会退成免费额度。
7. **助手（agent）/ 画布生成（generate）两个入口**同步生效；`operate` 本就拒绝免费模型、
   `characters` 兑换是另一套语义，均不改。

## 文件清单

- 改 `apps/server/app/wallet.py`（`free_fallback_cost`）。
- 改 `apps/server/app/settlement.py`（`MODE_FREE_FALLBACK` + `free_fallback_snapshot` + 结算分支）。
- 改 `apps/server/app/routers/generate.py`（免费扣失败 → 付费兜底）。
- 改 `apps/server/app/routers/agent.py`（同上，`_begin_agent_charge`）。
- 改 `apps/server/app/routers/generate.py` 的 `_free_quota_detail` 文案（不再说"付费积分不能顶替"）。
- 测试：`tests/test_settlement.py`（+5）、`tests/test_agent_wallet.py`（+1）、
  `tests/test_wallet.py`（旧「never_touches_paid」改为兜底行为）。

## 门禁

服务端 pytest + 客户端 vitest + lint/build，全 exit 0。
