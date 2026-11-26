/**
 * 存储层对外的类型与错误：让 service 不关心「本地文件还是 PostgreSQL」。
 *
 * 关键语义（与 dsh storage-domain 的 KvTable 对齐）：
 * - 读是同步的（内存缓存），写是异步的（先落后端再更新缓存）；
 * - 读之前要 `sync()`，多实例场景下才能看到别的 dsh 写进来的数据；
 * - `put` 用乐观锁：携带的 updatedAt 比库里旧时抛 StaleWriteError，
 *   调用方重新 sync 后基于最新值重做，避免多实例互相覆盖。
 */

import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import type {
  MemoryAuditEntry, MemoryDatabaseHealth, MemoryEdge, MemoryEntity, MemoryEntityId, MemoryId,
  MemoryRawDocument, MemoryRawId, MemoryRecord,
} from '../types.ts'

export type StoreBackend = 'local' | 'postgres'

/** PostgreSQL 连接配置（设置面板可改；也支持环境变量覆盖，见 store/config.ts）。 */
export type StoreBackendType = StoreBackend

export interface PostgresConfig {
  readonly host: string
  readonly port: number
  readonly database: string
  readonly user: string
  readonly password: string
  readonly ssl: boolean
  /** 数据库 schema；默认 public。 */
  readonly schema: string
  /** 表名前缀；默认 dsh_memory，多个 dsh 部署共用一个库时可隔离。 */
  readonly tablePrefix: string
}

/** 健康状态与 client 共享同一定义，面板不需要第二套模型。 */
export type StoreHealth = MemoryDatabaseHealth

/** 写入时库里的值更新（另一实例刚写过）：调用方应重新 sync 后重做。 */
export class StaleWriteError extends Error {
  constructor(message = '记录已被另一个 dsh 实例更新，请重试') {
    super(message)
    this.name = 'StaleWriteError'
  }
}

/** 唯一约束冲突（同标题/同名实体被并发创建）：调用方应重查后合并。 */
export class UniqueConflictError extends Error {
  readonly constraint: string | undefined
  constructor(message: string, constraint?: string) {
    super(message)
    this.name = 'UniqueConflictError'
    this.constraint = constraint
  }
}

/**
 * 一个已打开的记忆存储：五张表 + 同步 + 健康检查。
 * 读句柄是同步的（读内存缓存），因此 service 的原有读取代码可以原样保留。
 */
export interface MemoryStore {
  readonly backend: StoreBackend
  readonly memories: KvTable<MemoryId, MemoryRecord>
  readonly rawDocs: KvTable<MemoryRawId, MemoryRawDocument>
  readonly auditRows: KvTable<string, MemoryAuditEntry>
  readonly entities: KvTable<MemoryEntityId, MemoryEntity>
  readonly edges: KvTable<string, MemoryEdge>
  /**
   * 从后端拉取增量到内存缓存。本地后端是 no-op。
   * @param force - true 时忽略节流窗口（写入前用，保证合并基于最新数据）。
   */
  sync(force?: boolean): Promise<void>
  health(): Promise<StoreHealth>
  close(): Promise<void>
}
