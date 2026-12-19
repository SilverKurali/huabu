/**
 * 任务轮询的"接管权"登记簿：一个 taskId 同时只允许一个轮询者。
 *
 * 为什么需要它：同一个排队中的任务可能被**两处**同时盯着 ——
 *
 * - `PromptPanel.pollTask`：节点展开时 2s 一拍，还要顺手处理结算警告、余额刷新、
 *   上游错误翻译（它比裸对账知道得多）；
 * - `canvas/reconcileTasks`：页面加载后（以及任务看门狗扫描时）的兜底对账，
 *   专门救"没人看着"的节点。
 *
 * 两者都按 taskId 调 `getTask`、都写回节点，于是出现最常见的并发病：谁先拿到终态
 * 谁写回，另一个的 `ownsTask()` 立刻判"taskId 已被清"而直接返回 —— 于是它本来该做
 * 的事（刷新余额、写结算警告、清错误提示）就再也没人做了。表现是余额停在旧数字、
 * 结算警告丢失，而不是任何一行报错。
 *
 * 规则是**先到先得**（不是"面板优先"——这里没有优先级，只有先后）：谁先
 * `claimTaskPoll` 成功谁轮询，后来者一律让位。
 *
 * 这个措辞很重要，因为它决定了失败路径由谁负责：加载时 `reconcileTasks` 的扫描
 * 通常**先**跑（它在 `loadFromServer` 结束时立刻发起），所以用户随后展开一个排队
 * 节点时，面板**拿不到**接管权、也不会重试（这一层没有别的触发器）—— 于是这次任务
 * 的终态写回、余额刷新、上游错误翻译全都落在对账身上。**因此对账的写回必须是完整的**
 * （`writeBack` + `syncNotice`），不能只写节点状态。把这条写成"面板优先"会让下一个
 * 读代码的人按错误的模型推理行为。
 *
 * 不变量：谁 `claimTaskPoll` 成功，谁必须 `releaseTaskPoll`（同一个 token）。释放用
 * token 比对而不是 taskId，避免"上一轮 finally 解掉下一轮的接管权"——与
 * `agent-tools/turnLock.ts` 里 `endTurn` 的口径一致。
 */

const owners = new Map<string, symbol>()

/**
 * 接管某个任务的轮询权。
 *
 * @returns 接管成功返回本次的 token；已被别人接管返回 `null`（调用方应当让位）
 */
export function claimTaskPoll(taskId: string): symbol | null {
  if (!taskId) return null
  if (owners.has(taskId)) return null
  const token = Symbol(taskId)
  owners.set(taskId, token)
  return token
}

/**
 * 释放接管权。token 不匹配时什么都不做 —— 别人的管辖区不归你解。
 *
 * @returns 是否真的释放了（`false` 说明这个 token 已经过期，例如超时兜底已先行接管）
 */
export function releaseTaskPoll(taskId: string, token: symbol): boolean {
  if (owners.get(taskId) !== token) return false
  owners.delete(taskId)
  return true
}

/** 这个任务现在有人盯着吗？（对账用：有就让位） */
export function isTaskPolled(taskId: string): boolean {
  return owners.has(taskId)
}

/** 接管权数量（对账用：一轮里最后收工的那位负责刷一次余额） */
export function taskPollLeaseCount(): number {
  return owners.size
}

/** 仅供测试：清空登记簿（生产代码不要调用，泄漏是要靠它暴露出来的） */
export function resetTaskPollLeases(): void {
  owners.clear()
}
