/**
 * 连接配置解析：设置面板字段 → PostgresConfig。
 *
 * 覆盖优先级（从高到低）：
 * 1. 环境变量 `DSH_MEMORY_DATABASE_URL`（postgres://user:pass@host:port/db?sslmode=require）
 *    —— 适合把密码放进钥匙串 / 系统环境变量，不写进 profile 的 yml；
 * 2. 配置文件里的 db* 字段。
 *
 * 注意：这不是「读配置再回写配置文件」，只是把已加载的 Config 映射成连接参数。
 */

import type { PostgresConfig } from './types.ts'
import type { MemoryConfig } from '../types.ts'

export interface PostgresConfigInput {
  readonly dbHost: string
  readonly dbPort: number
  readonly dbName: string
  readonly dbUser: string
  readonly dbPassword: string
  readonly dbSsl: boolean
  readonly dbSchema: string
  readonly dbTablePrefix: string
}

const DEFAULTS: PostgresConfig = {
  host: '127.0.0.1',
  port: 5432,
  database: 'dsh_memory',
  user: 'dsh',
  password: '',
  ssl: false,
  schema: 'public',
  tablePrefix: 'dsh_memory',
}

export function postgresConfigOf(input: Partial<PostgresConfigInput>): PostgresConfig {
  const base: PostgresConfig = {
    ...DEFAULTS,
    host: input.dbHost?.trim() || DEFAULTS.host,
    port: Number.isFinite(input.dbPort) ? Number(input.dbPort) : DEFAULTS.port,
    database: input.dbName?.trim() || DEFAULTS.database,
    user: input.dbUser?.trim() || DEFAULTS.user,
    password: input.dbPassword ?? DEFAULTS.password,
    ssl: input.dbSsl ?? DEFAULTS.ssl,
    schema: input.dbSchema?.trim() || DEFAULTS.schema,
    tablePrefix: input.dbTablePrefix?.trim() || DEFAULTS.tablePrefix,
  }
  return applyEnvironmentOverride(base)
}

/** 环境变量覆盖：整条 URL 最省事，也最不容易把密码留在 yml 里。 */
export function applyEnvironmentOverride(base: PostgresConfig): PostgresConfig {
  const url = process.env.DSH_MEMORY_DATABASE_URL?.trim()
  if (url === undefined || url === '') return base
  try {
    return { ...base, ...parseDatabaseUrl(url) }
  } catch {
    return base
  }
}

/** 解析 postgres:// / postgresql:// URL。密码里的特殊字符由调用方用 encodeURIComponent 处理。 */
export function parseDatabaseUrl(url: string): Partial<PostgresConfig> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('DSH_MEMORY_DATABASE_URL 必须是 postgres:// 或 postgresql:// 开头')
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  const sslmode = parsed.searchParams.get('sslmode') ?? parsed.searchParams.get('ssl')
  const out: { -readonly [K in keyof PostgresConfig]?: PostgresConfig[K] } = {
    host: parsed.hostname,
    port: parsed.port === '' ? 5432 : Number(parsed.port),
    database: database === '' ? DEFAULTS.database : database,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    ssl: sslmode === 'require' || sslmode === 'true' || sslmode === '1' || sslmode === 'verify-full',
  }
  const schema = parsed.searchParams.get('schema')
  if (schema !== null && schema !== '') out.schema = schema
  const prefix = parsed.searchParams.get('tablePrefix')
  if (prefix !== null && prefix !== '') out.tablePrefix = prefix
  return out
}

/** 面板展示用的连接串（密码打码）。 */
export function displayConnection(config: PostgresConfig): string {
  return `${config.user}@${config.host}:${config.port}/${config.database}`
}

/** 当前配置是否足够尝试连接。 */
export function isConnectionConfigured(config: Pick<MemoryConfig, 'dbHost' | 'dbName' | 'dbUser'>): boolean {
  return config.dbHost.trim() !== '' && config.dbName.trim() !== '' && config.dbUser.trim() !== ''
}
