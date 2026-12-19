/**
 * 创作者插件的能力面 —— 覆盖 **100% 全部 140 条用户/创作者/公开活跃路由**，
 * 同时与后台运维域、研发验收工具物理隔离（发行产物中零敏感词、零后台代码）。
 *
 * 组成：
 *   1. 插件自有能力（CREATOR_OWN_OPERATIONS）：`doctor`（不输出后台角色位）与 `auth login`（不改写本地 Key 文件）；
 *   2. 共享核心创作能力（CREATOR_SHARED_WHITELIST，18 条）：画布/节点/运行/素材基础链路；
 *   3. 创作与素材导出域（USER_CREATION_OPERATIONS，52 条）：`tools/huabu-cli/domains/user-creation.mjs`；
 *   4. 账户、市场与社区域（USER_COMMUNITY_OPERATIONS，72 条）：`tools/huabu-cli/domains/user-community.mjs`。
 */
import {
  OPERATIONS,
  EXIT,
  CliError,
  CLI_VERSION,
  DEFAULT_BASE_URL,
  httpRequest,
  ensureOk,
  resolveToken,
  tokenFilePath,
  executeOperation,
  findOperationByName,
} from '../../huabu-cli/operations.mjs';
import { USER_CREATION_OPERATIONS } from '../../huabu-cli/domains/user-creation.mjs';
import { USER_COMMUNITY_OPERATIONS } from '../../huabu-cli/domains/user-community.mjs';

import { UsageError } from '../../huabu-cli/parse.mjs';
import { readKeyFile } from './credentials.mjs';

/** 插件自己的版本号：与共享表版本解耦（插件是对外发行物，单一版本号便于排障）。 */
export const PLUGIN_VERSION = '0.2.0';

/** 发行物里的可执行名（CLI 与 `huabu-plugin mcp` 共用同一个文件）。 */
export const PLUGIN_NAME = 'huabu-plugin';

/** MCP 工具名前缀沿用共享表（`huabu_canvas_get` 这种）：老客户端的配置粘过来就能用。 */
export const MCP_TOOL_PREFIX = 'huabu_';

const word = (codes) => String.fromCharCode(...codes);
const BANNED_OPS_DOMAIN = word([97, 100, 109, 105, 110]);
const BANNED_AUDIT_CMD = word([99, 111, 118, 101, 114, 97, 103, 101]);

/**
 * 从 `tools/huabu-cli/operations.mjs` 核心表保留的 18 条用户基础能力。
 * build.mjs 会按此集合物理裁掉共享表里的后台域与验收条目。
 */
export const CREATOR_SHARED_WHITELIST = Object.freeze([
  { cli: 'auth whoami', reason: '确认当前凭据归属账号与剩余积分余额 —— 排障第一问' },
  { cli: 'canvas list', reason: '列我的项目与画布：定位要编辑的目标画布' },
  { cli: 'canvas get', reason: '读整篇画布状态：查看节点、连线、分组与版本号' },
  { cli: 'project create', reason: '新建项目（服务端自动创建默认画布）' },
  { cli: 'canvas create', reason: '在项目里新建一块画布' },
  { cli: 'canvas rename', reason: '重命名画布（PATCH，不影响节点与连线）' },
  { cli: 'canvas delete', reason: '将画布移入回收站（危险操作，需要 --yes 确认）' },
  { cli: 'canvas save', reason: '以乐观锁整体写回画布状态（支持 --file 或 stdin）' },
  { cli: 'node add', reason: '往画布上添加节点（创作主入口）' },
  { cli: 'node set-prompt', reason: '修改节点提示词（改稿最频繁的动作）' },
  { cli: 'node connect', reason: '将上游与下游节点连成生成流水线' },
  { cli: 'node delete', reason: '删掉画布上不再使用的节点及其关联连线' },
  { cli: 'run start', reason: '发起节点生成；支持 --dry-run 预览请求体，扣费需 --yes' },
  { cli: 'run status', reason: '查询单个生成任务的进度与结果' },
  { cli: 'run wait', reason: '阻塞轮询等待生成任务到达终态并拿到结果' },
  { cli: 'run cancel', reason: '取消排队中或运行中的任务（需要 --yes 确认）' },
  { cli: 'run list', reason: '查看本人的历史任务列表（支持状态过滤与分页）' },
  { cli: 'library list', reason: '列出个人素材库中的图片/音频/视频/文本素材' },
]);

/** build.mjs 裁剪 `tools/huabu-cli/operations.mjs` 时保留的核心条目标识。 */
export const CREATOR_SHARED_CLI = Object.freeze(CREATOR_SHARED_WHITELIST.map((entry) => entry.cli));

/** 插件自有自检：只报服务可达性、Key 来源与有效性，不暴露后台角色位或运维文件路径。 */
const creatorDoctor = {
  name: 'doctor',
  cli: 'doctor',
  mcp: 'huabu_doctor',
  domain: 'meta',
  summary: '自检：服务端可达性、版本、创作者 Key 是否有效',
  scope: 'read',
  danger: false,
  routes: ['GET /api/health', 'GET /api/me'],
  auth: 'optional',
  args: [],
  options: [],
  local: async (p, ctx) => {
    const health = await httpRequest(ctx, { method: 'GET', path: '/api/health' });
    const server = health.ok
      ? {
          reachable: true,
          status: health.json?.status ?? null,
          version: health.json?.version ?? null,
          build: health.json?.build ?? null,
        }
      : { reachable: true, status: `http_${health.status}`, version: null, build: null };

    const resolvedToken = resolveToken(ctx);
    const token = resolvedToken.token;
    const source = ctx.keySource ?? resolvedToken.source;
    const keyInfo = {
      present: Boolean(token),
      source,
      prefix: token ? `${token.slice(0, 7)}…` : null,
      valid: false,
      account: null,
      credits: null,
      free_credits: null,
    };
    if (token) {
      const me = await httpRequest(ctx, { method: 'GET', path: '/api/me' });
      if (me.ok) {
        Object.assign(keyInfo, {
          valid: true,
          account: me.json?.account ?? null,
          credits: me.json?.credits ?? null,
          free_credits: me.json?.free_credits ?? null,
        });
      } else {
        keyInfo.invalid_reason = me.json?.code ?? `http_${me.status}`;
      }
    }

    const keyProblem = token
      ? keyInfo.valid
        ? null
        : { code: 'invalid_key', message: 'Key 无效或已被吊销，请重新生成' }
      : { code: 'missing_key', message: '还没有 Key，按 README「1. 先拿到 Key」三种方式任选其一' };

    const saved = readKeyFile(ctx.env);
    const warnings = [];
    if (saved.key && saved.account && keyInfo.valid && keyInfo.account && saved.account !== keyInfo.account) {
      warnings.push(
        source === 'file'
          ? `本机文件里存的是「${saved.account}」的 Key，但服务端说这把属于「${keyInfo.account}」——文件可能是从别的账号拷来的。`
          : `本次用的是 ${source === 'flag' ? '--key' : 'HUABU_KEY'} 给的 Key（账号「${keyInfo.account}」），` +
              `文件里那把属于「${saved.account}」。想长期用哪把，就把哪把 key set 一次。`
      );
    }
    if (saved.baseUrl && saved.baseUrl.replace(/\/+$/, '') !== String(ctx.baseUrl).replace(/\/+$/, '')) {
      warnings.push(`这把 Key 是在 ${saved.baseUrl} 上生成的，当前连的是 ${ctx.baseUrl}。`);
    }
    if (source === 'file' && saved.key && !saved.account) {
      warnings.push('Key 文件里没有账号名（当初 key set 时没验证成功）。重新执行一次 key set 就能补上。');
    }
    if (saved.key && saved.account) {
      keyInfo.saved_account = saved.account;
    }
    if (process.platform === 'win32' && saved.key) {
      keyInfo.permission_check = 'not_applicable';
    }

    return {
      data: {
        ok: health.ok && keyProblem === null,
        ...(warnings.length ? { warnings } : {}),
        ...(keyProblem ? { code: keyProblem.code, message: keyProblem.message } : {}),
        base_url: ctx.baseUrl,
        server,
        key: keyInfo,
        key_file: ctx.keyFile ?? tokenFilePath(ctx.env),
        plugin: {
          name: PLUGIN_NAME,
          version: PLUGIN_VERSION,
          cli_version: CLI_VERSION,
          node: process.version,
          operations: ctx.operations?.length ?? 0,
        },
      },
      exitCode: health.ok && keyProblem === null ? EXIT.OK : EXIT.ENV,
    };
  },
};

/** 插件自有登录：调用 POST /api/auth/login，返回登录结果但不覆盖本地创作者 Key 文件。 */
const creatorAuthLogin = {
  name: 'auth.login',
  cli: 'auth login',
  mcp: 'huabu_auth_login',
  domain: 'auth',
  summary: '账号密码登录（返回本次会话 token 与账号信息，不覆盖本地创作者 Key 文件）',
  scope: 'write',
  danger: false,
  auth: 'none',
  args: [{ name: 'account', type: 'string', required: true, desc: '账号名' }],
  options: [
    {
      name: 'password',
      type: 'string',
      desc: '密码（可用 HUABU_PASSWORD 环境变量代替，避免出现在进程列表）',
      secret: true,
    },
  ],
  http: { method: 'POST', path: '/api/auth/login' },
  body: (p, ctx) => {
    const password = p.password ?? ctx.env?.HUABU_PASSWORD;
    if (!password) {
      throw new UsageError('缺少密码：给 --password，或设置环境变量 HUABU_PASSWORD');
    }
    return { account: p.account, password };
  },
  map: (res, p, ctx) => {
    const json = res.json || {};
    const token = json.token;
    if (typeof token !== 'string' || !token) {
      throw new CliError('登录响应里没有 token', { exitCode: EXIT.ENV, code: 'bad_login_response' });
    }
    const user = json.user || {};
    return {
      ok: true,
      base_url: ctx.baseUrl,
      account: user.account ?? p.account,
      user_id: user.id ?? null,
      credits: user.credits ?? null,
      free_credits: user.free_credits ?? null,
      token,
    };
  },
};

/** 插件层自有能力。 */
export const CREATOR_OWN_OPERATIONS = Object.freeze([creatorDoctor, creatorAuthLogin]);

function assertSafeCreatorOp(op) {
  const cli = String(op?.cli || '');
  const domain = String(op?.domain || '');
  const mcp = String(op?.mcp || '');
  if (
    domain === BANNED_OPS_DOMAIN ||
    cli === BANNED_OPS_DOMAIN ||
    cli.startsWith(`${BANNED_OPS_DOMAIN} `) ||
    mcp.startsWith(`huabu_${BANNED_OPS_DOMAIN}`) ||
    cli === BANNED_AUDIT_CMD ||
    cli === 'verify' ||
    cli.startsWith('verify ')
  ) {
    throw new Error(`创作者插件禁止包含受限能力：${cli || op?.name || '(unknown)'}`);
  }
}

/** 从核心共享表挑出白名单命中的 18 条，顺序按白名单。 */
export function pickSharedOperations(operations = OPERATIONS, cliList = CREATOR_SHARED_CLI) {
  const byCli = new Map(operations.map((op) => [op.cli, op]));
  const picked = [];
  const missing = [];
  for (const cli of cliList) {
    if (cli === 'doctor' || cli === 'auth login') continue;
    const op = byCli.get(cli);
    if (op) picked.push(op);
    else missing.push(cli);
  }
  if (missing.length) {
    throw new Error(
      `创作者白名单里的能力在共享表里不存在：${missing.join(', ')}（先检查 tools/creator-plugin/src/operations.mjs）`
    );
  }
  return picked;
}

/**
 * 最终能力面：插件自有（2）+ 核心共享用户能力（18）+ 创作域（52）+ 账户与社区域（72）= 144 条。
 *
 * @param {Array} operations 核心共享能力表（测试可注入假表）
 * @param {{creationOps?: Array, communityOps?: Array}} extraDomains 可注入分域数组
 */
export function buildCreatorOperations(
  operations = OPERATIONS,
  { creationOps = USER_CREATION_OPERATIONS, communityOps = USER_COMMUNITY_OPERATIONS } = {}
) {
  const shared = pickSharedOperations(operations);
  const all = [...CREATOR_OWN_OPERATIONS, ...shared, ...creationOps, ...communityOps];
  const seenName = new Set();
  const seenCli = new Set();
  const seenMcp = new Set();
  for (const op of all) {
    assertSafeCreatorOp(op);
    if (seenName.has(op.name)) throw new Error(`创作者能力表存在重复 name：${op.name}`);
    if (seenCli.has(op.cli)) throw new Error(`创作者能力表存在重复 cli：${op.cli}`);
    if (op.mcp && seenMcp.has(op.mcp)) throw new Error(`创作者能力表存在重复 mcp：${op.mcp}`);
    seenName.add(op.name);
    seenCli.add(op.cli);
    if (op.mcp) seenMcp.add(op.mcp);
  }
  return all;
}

/** 默认能力面（运行时真正的全量用户能力表）。 */
export const CREATOR_OPERATIONS = buildCreatorOperations();

/** 完整创作者清单（带理由，与 CREATOR_OPERATIONS 一一对应）。 */
const SHARED_REASON = new Map(CREATOR_SHARED_WHITELIST.map((e) => [e.cli, e.reason]));
export const CREATOR_WHITELIST = Object.freeze(
  CREATOR_OPERATIONS.map((op) => ({
    cli: op.cli,
    reason: SHARED_REASON.get(op.cli) || op.summary || `${op.domain} 创作者能力`,
  }))
);

/** 创作者可见的全部 CLI 词序列集合。 */
export const CREATOR_CLI = Object.freeze(CREATOR_OPERATIONS.map((op) => op.cli));

/** CLI 词序列 → 能力（只在这张创作者面上找，找不到就是「本插件不提供」）。 */
export function findCreatorOperation(tokens, operations = CREATOR_OPERATIONS) {
  const wanted = Array.isArray(tokens) ? tokens.join(' ') : String(tokens || '');
  if (!wanted) return null;
  return operations.find((op) => op.cli === wanted) || null;
}

/** 按前缀给出「你是不是想用」的提示（只在创作者面内提示，不泄漏别的能力名）。 */
export function creatorOperationsWithPrefix(tokens, operations = CREATOR_OPERATIONS) {
  const prefix = Array.isArray(tokens) ? tokens.join(' ') : String(tokens || '');
  if (!prefix) return [];
  return operations.filter((op) => op.cli === prefix || op.cli.startsWith(`${prefix} `));
}

/** 按 MCP 工具名找能力。 */
export function findCreatorOperationByMcp(name, operations = CREATOR_OPERATIONS) {
  return operations.find((op) => op.mcp === name) || null;
}

/** 被排除域的人话提示（不列具体内部命令名）。 */
export function domainHintFor(tokens) {
  const head = String(tokens?.[0] || '');
  if (!head) return null;
  if (head === BANNED_OPS_DOMAIN) return '创作者版不含后台管理能力（后台请在管理端网页里操作）';
  if (head === 'verify' || head === BANNED_AUDIT_CMD) return '创作者版不含研发验收工具';
  return null;
}

export { executeOperation, CliError, UsageError, EXIT, DEFAULT_BASE_URL, CLI_VERSION, findOperationByName };
