/**
 * 运维版全量分域能力汇聚入口。
 *
 * 创作者插件构建不会加载本文件：插件只直接引用 `user-creation.mjs` 与 `user-community.mjs`。
 */
import { ADMIN_OPS_OPERATIONS } from './admin-ops.mjs';
import { ADMIN_CONTENT_OPERATIONS } from './admin-content.mjs';
import { USER_CREATION_OPERATIONS } from './user-creation.mjs';
import { USER_COMMUNITY_OPERATIONS } from './user-community.mjs';

export {
  ADMIN_OPS_OPERATIONS,
  ADMIN_CONTENT_OPERATIONS,
  USER_CREATION_OPERATIONS,
  USER_COMMUNITY_OPERATIONS,
};

export const ADMIN_DOMAIN_OPERATIONS = [...ADMIN_OPS_OPERATIONS, ...ADMIN_CONTENT_OPERATIONS];
export const USER_DOMAIN_OPERATIONS = [...USER_CREATION_OPERATIONS, ...USER_COMMUNITY_OPERATIONS];
export const DOMAIN_OPERATIONS = [...ADMIN_DOMAIN_OPERATIONS, ...USER_DOMAIN_OPERATIONS];
