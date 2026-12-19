# R93 · 加载后任务对账：消灭"永久排队中"节点

日期：2026-11-06
关联：R90 §9（画布防御）、任务队列（`app/task_queue.py`）

## 0. 用户诉求（实测抓到）

> "为什么有一个节点一直在排队中啊？"

两条独立的因，一条共同的果：

1. **worker 没人启动**：Web 进程（uvicorn）刻意只入队不执行，执行者是独立进程
   `python -m app.queue_worker`。开发环境只起了 uvicorn+vite，10 月 30 日后 worker
   再没跑过——所有生成任务入队后永远 pending，节点永远"排队中"。
2. **客户端刷新后不对账**：`runnerStore.waitTask` 只轮询本次批次提交的任务，
   `PromptPanel` 只在面板打开时轮询。节点上存的 `taskId`（`fromDto` 注释承诺
   "挂载后据此恢复轮询"）从未有实现。页面刷新/重开应用后，任务在服务端早已
   终态（worker 收割/上游失败），节点却仍显示"排队中"，且被
   `runnerStore` 的"已有任务在运行"检查挡住，**连重跑都不行**。

## 1. 服务端（无改动）

任务状态本就以服务端为准：`GET /api/tasks/{id}` 存在；worker 的 `stale_candidates`
会把过 `deadline_at` 的 pending 行 `take_over → fail_deadline + 幂等退款`。
本次实测验证：worker 一启动，昨天卡住的 Atria-Dawn 文本任务立即判死
（`deadline_exceeded`），免费钱包退款 +1（`free_refund`，原日期桶）。

## 2. 客户端：`canvas/reconcileTasks.ts`（新模块）

`loadFromServer` 末尾 fire-and-forget 调用 `reconcileLoadedTasks()`（不阻塞渲染）：

- 扫描当前画布"挂着 `taskId` 且状态为 queued/running"的节点，逐个对账；
- `succeeded` → 回写 `status/assetId/billingWarning`，清 `taskId`；
- `failed` → 回写 failed 并清 `taskId`（**解锁重跑**：runner 的跳过检查看的就是
  `taskId || queued/running`）；
- `pending/running` → **接管轮询**直到终态（2s 起步，10 拍后 ×3、40 拍后 ×8 退避；
  服务端 deadline+worker 回收保证终态）；
- `404`（换账号残留的旧 taskId 等）→ 判失败解锁；`401/403` → 静默放弃；
  其它错误连跑 15 次失败 → 放弃本轮（下次加载再对账）；
- 守卫：每轮检查节点仍挂着同一 `taskId`（被面板/runner 解决、或切画布节点消失
  即静默退出）；按 `taskId` 去重并发（模块级 inFlight Set）；
- 终态回写后 `refreshBalances()`（退款/补扣发生在页面看不到的时段）。

写回一律走 `updateNodeData` 执行态字段（不产生撤销点），与 runner/面板同路径。

## 3. 运维约定（写进 HANDOFF 与项目记忆）

本地开发起三件套之外**必须起 worker**，否则点"生成/运行全部"的节点全部排队：

```bash
cd apps/server && setsid nohup .venv/bin/python -m app.queue_worker >> /tmp/huabu-worker.log 2>&1 &
```

## 4. 测试

`src/canvas/reconcileTasks.test.ts`（7 例）：failed 回写解锁 / succeeded 回写产物与
警告 / pending→running→succeeded 接管轮询 / taskId 被别处清则静默退出 / 404 判死 /
连续网络错误 15 次放弃 / 同 taskId 并发去重 + 无关节点不碰。
全量 163 文件 2866 例绿；tsc、vite build 绿。

## 5. 实测验证（真浏览器 + 真上游）

- 侧边画布助手一次对话搭出"图片→视频"两节点一连线（4 操作），页面不崩、零控制台报错；
- 图片任务 worker 真调 Agnes API 12 秒出图落节点，下游视频任务自动级联（上游完成
  180ms 后入队），上游 503 判失败、0 扣费（内测失败不扣积分）；
- 修复部署后刷新：昨日卡住的"排队中"节点自动翻"生成失败"，连线提示
  "上游失败，请先重新生成"，重跑解锁。
