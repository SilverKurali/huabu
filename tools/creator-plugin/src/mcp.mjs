/**
 * `huabu-plugin mcp` —— 把创作者能力面暴露成 MCP stdio server。
 *
 * 协议实现**完全复用** `tools/huabu-cli/mcp.mjs`（JSON-RPC 2.0 行分隔、initialize /
 * tools/list / tools/call / ping 都是同一份代码），本文件只做两件事：
 *   1. 把能力面换成创作者白名单（`{ operations: CREATOR_OPERATIONS }`）；
 *   2. 改写 `initialize` 回包里的 serverInfo / instructions —— 面向终端用户的说明
 *      （不再说「驱动后台」，也不提运维口径）。
 *
 * 工具名沿用 `huabu_*`（共享表的 `mcp` 字段），所以老配置里已有的工具名粘过来还能对上。
 */
import { handleMessage } from '../../huabu-cli/mcp.mjs';
import { CREATOR_OPERATIONS, PLUGIN_NAME, PLUGIN_VERSION, MCP_TOOL_PREFIX } from './operations.mjs';

export const PLUGIN_MCP_INSTRUCTIONS = [
  '画布（huabu）创作者插件：全量覆盖创作者/用户侧能力（项目与画布、节点与快照、生成与算子、提示词与 Agent、上传/媒体编辑/素材库/导出、账号与充值、案例/模板/角色卡/课程/活动/分享/社区）。',
  '不需要浏览器、不需要截图；一次调用返回一段 JSON。',
  '扣费类与危险操作（如 run start、媒体编辑、删除、公开发布、改密等）需显式传 yes=true；支持 dry_run=true 的工具可先预览请求体再执行。',
].join('');

/** initialize 回包改写：serverInfo 用插件自己的名字与版本，instructions 换成创作者口径。 */
function patchInitialize(response) {
  if (!response || typeof response !== 'object' || !response.result) return response;
  return {
    ...response,
    result: {
      ...response.result,
      serverInfo: { name: `${MCP_TOOL_PREFIX.replace(/_$/, '')}-plugin`, version: PLUGIN_VERSION },
      instructions: PLUGIN_MCP_INSTRUCTIONS,
    },
  };
}

/**
 * `--dry-run` 在 MCP 层同样不该被扣费闸门拦住。
 *
 * 共享 handler 的规则是「danger 能力的 tools/call 必须带 yes:true」。但 `run start --dry-run`
 * 只读画布、一个字节的生成请求都不发（见共享条目 run.start 的 local 分支），
 * 对它要求「先确认扣费」既没道理、也让 Agent 没法先看请求体。所以：
 *
 *   只有当工具**自己声明了 dry-run 选项**、且本次调用 `dry_run: true`、又没显式给 `yes` 时，
 *   在转发前替它补上 `yes: true`。补的这个 `yes` 会被共享 handler 在组装参数时删掉
 *   （它只当确认位用），不会混进请求体；dry-run 分支本身不发生成请求，所以也不存在绕过扣费闸门的路径。
 */
function allowDryRun(message) {
  if (message?.method !== 'tools/call') return message;
  const name = message.params?.name;
  const args = message.params?.arguments || {};
  if (args.yes === true) return message;
  const wantsDryRun = args.dry_run === true || args['dry-run'] === true;
  if (!wantsDryRun) return message;
  const op = CREATOR_OPERATIONS.find((candidate) => candidate.mcp === name);
  const declaresDryRun = Boolean((op?.options || []).some((option) => option.name === 'dry-run'));
  if (!declaresDryRun) return message;
  return { ...message, params: { ...message.params, arguments: { ...args, yes: true } } };
}

/** 处理一条 JSON-RPC 消息（复用共享 handler，只补 initialize 的文案与 dry-run 例外）。 */
export async function handlePluginMessage(message, ctx, options = {}) {
  const response = await handleMessage(allowDryRun(message), ctx, {
    operations: CREATOR_OPERATIONS,
    ...options,
  });
  if (message?.method === 'initialize') return patchInitialize(response);
  return response;
}

/**
 * 真正启动 stdio server。
 *
 * 为什么不直接调共享的 `serveStdin`：它对每条消息调的是共享 `handleMessage`，
 * 我们没法在它内部插 initialize 文案。这里自己写一层同构的读循环（协议分派仍在共享模块里），
 * 每行 JSON 交给 `handlePluginMessage`（= 共享 handler + 创作者能力面 + initialize 补丁）。
 */
export async function servePluginMcp({ stdin = process.stdin, stdout = process.stdout, ctx, onError } = {}) {
  let buffer = '';
  for await (const chunk of stdin) {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        stdout.write(`${JSON.stringify(invalidJson())}\n`);
        continue;
      }
      try {
        const response = await handlePluginMessage(message, ctx);
        if (response) stdout.write(`${JSON.stringify(response)}\n`);
      } catch (err) {
        stdout.write(`${JSON.stringify(internalError(message?.id ?? null, err))}\n`);
        if (onError) onError(err);
      }
    }
  }
}

function invalidJson() {
  return { jsonrpc: '2.0', id: null, error: { code: -32700, message: '不是合法 JSON' } };
}

function internalError(id, err) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: err?.message || String(err) } };
}

export { PLUGIN_NAME, PLUGIN_VERSION };
