/**
 * 测试打包入口：把 store 层与配置解析打成一个 ESM 模块，供 node --test 直接 import。
 * （测试不需要经过 tsc / 完整构建；这里只关心存储语义。）
 */
export { PostgresStore } from '../src/store/postgres.ts'
export { edgeKey } from '../src/storage-key.ts'
export { normalizeProjectKey, entityNameKey } from '../src/store/keys.ts'
export { postgresConfigOf, parseDatabaseUrl, displayConnection, isConnectionConfigured } from '../src/store/config.ts'
export { readablePgError } from '../src/store/postgres.ts'
