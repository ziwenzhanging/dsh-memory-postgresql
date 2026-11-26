/**
 * PostgreSQL 后端：连接池 + 增量同步缓存 + 乐观锁写入。
 *
 * 为什么不是「每次读都查库」：
 * service 层是同步读（KvTable.entries()），改造所有读路径成本高、风险大。
 * 这里保留「内存缓存 + 显式 sync」的形态，但把正确性交给数据库：
 * - 每个公开操作前 force sync 一次（写入前必须），跨实例的写入立刻可见；
 * - 读操作前的 sync 有 400ms 节流，避免面板连续渲染打爆数据库；
 * - 写入带 `WHERE updated_at <= EXCLUDED.updated_at`，旧值覆盖新值会抛
 *   StaleWriteError，service 重新 sync 后重做，多实例不会互相吞写。
 *
 * 同步游标用共享序列 seq（不是各电脑的时钟）：一台机器时间不准也不会漏数据。
 */

import { Pool } from 'pg'
import type { QueryResultRow } from 'pg'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  MemoryAuditEntry, MemoryEdge, MemoryEntity, MemoryEntityId, MemoryId, MemoryRawDocument,
  MemoryRawId, MemoryRecord,
} from '../types.ts'
import { entityNameKey, normalizeProjectKey } from './keys.ts'
import { edgeKey } from '../storage-key.ts'
import { assertSafeIdentifier, migrationStatements, quoteIdent, schemaNames, versionUpsert } from './schema.ts'
import type { SchemaNames } from './schema.ts'
import {
  StaleWriteError, UniqueConflictError,
  type MemoryStore, type PostgresConfig, type StoreHealth,
} from './types.ts'

/** 读操作前的自动同步节流窗口。 */
const SYNC_INTERVAL_MS = 400
/** 后台轮询：别的实例的写入最多这么久之后进入本实例缓存（面板与工具读的是缓存）。 */
const POLL_INTERVAL_MS = 5000
/** 数据库错误码：唯一约束冲突。 */
const PG_UNIQUE_VIOLATION = '23505'

/** 查询接口：pg.Pool / pg.Client / PGlite 适配器都满足，便于注入测试后端。 */
export interface QueryResultLike<T> {
  readonly rows: T[]
  readonly rowCount: number | null
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResultLike<T>>
}

export interface PoolClientLike extends Queryable {
  release(): void
}

export interface PoolLike extends Queryable {
  connect(): Promise<PoolClientLike>
  end(): Promise<void>
}

interface TableSpec<V> {
  readonly name: keyof SchemaNames
  /** 缓存 key（service 侧使用的那把，边是编码后的 edgeKey）。 */
  keyOf(value: V): string
  /** 数据库主键（边是逻辑 id）。 */
  dbKeyOf(value: V): string
  /** 乐观锁用的版本列；缺省 updated_at（审计表用 at）。 */
  readonly versionColumn?: string
  readonly columns: readonly string[]
  values(value: V): readonly unknown[]
  toValue(row: QueryResultRow): V
}

function asArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (typeof value === 'string' && value !== '') {
    try {
      const parsed: unknown = JSON.parse(value)
      return Array.isArray(parsed) ? (parsed as T[]) : []
    } catch {
      return []
    }
  }
  return []
}

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function optNum(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : num(value)
}

function optString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value)
}

function memorySpec(): TableSpec<MemoryRecord> {
  return {
    name: 'memories',
    keyOf: (record) => record.id,
    dbKeyOf: (record) => record.id,
    columns: [
      'id', 'kind', 'scope', 'project_path', 'project_key', 'title', 'content', 'summary',
      'importance', 'tags', 'aliases', 'pinned', 'archived', 'created_at', 'updated_at', 'source', 'session_id',
    ],
    values: (record) => [
      record.id, record.kind, record.scope, record.projectPath, normalizeProjectKey(record.projectPath),
      record.title, record.content, record.summary, record.importance,
      JSON.stringify(record.tags), JSON.stringify(record.aliases),
      record.pinned, record.archived, record.createdAt, record.updatedAt, record.source,
      record.sessionId ?? null,
    ],
    toValue: (row) => ({
      id: brandString<MemoryId>(String(row.id)),
      kind: String(row.kind) as MemoryRecord['kind'],
      scope: String(row.scope) as MemoryRecord['scope'],
      projectPath: String(row.project_path ?? ''),
      title: String(row.title ?? ''),
      content: String(row.content ?? ''),
      summary: String(row.summary ?? ''),
      importance: num(row.importance),
      tags: asArray<string>(row.tags),
      aliases: asArray<string>(row.aliases),
      pinned: Boolean(row.pinned),
      archived: Boolean(row.archived),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
      source: String(row.source ?? 'agent'),
      ...(row.session_id === null || row.session_id === undefined ? {} : { sessionId: String(row.session_id) }),
    }),
  }
}

function rawDocumentSpec(): TableSpec<MemoryRawDocument> {
  return {
    name: 'rawDocuments',
    keyOf: (doc) => doc.id,
    dbKeyOf: (doc) => doc.id,
    columns: [
      'id', 'origin', 'scope', 'project_path', 'title', 'text', 'text_length', 'created_at',
      'updated_at', 'extracted_at', 'record_ids', 'session_id', 'note',
    ],
    values: (doc) => [
      doc.id, doc.origin, doc.scope, doc.projectPath, doc.title, doc.text, doc.textLength,
      doc.createdAt, doc.updatedAt, doc.extractedAt ?? null, JSON.stringify(doc.recordIds),
      doc.sessionId ?? null, doc.note ?? null,
    ],
    toValue: (row) => ({
      id: brandString<MemoryRawId>(String(row.id)),
      origin: String(row.origin ?? 'import'),
      scope: String(row.scope ?? 'global') as MemoryRawDocument['scope'],
      projectPath: String(row.project_path ?? ''),
      title: String(row.title ?? ''),
      text: String(row.text ?? ''),
      textLength: num(row.text_length),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
      ...(row.extracted_at === null || row.extracted_at === undefined
        ? {}
        : { extractedAt: num(row.extracted_at) }),
      recordIds: asArray<string>(row.record_ids),
      ...(row.session_id === null || row.session_id === undefined ? {} : { sessionId: String(row.session_id) }),
      ...(row.note === null || row.note === undefined ? {} : { note: String(row.note) }),
    }),
  }
}

function auditSpec(): TableSpec<MemoryAuditEntry> {
  return {
    name: 'audits',
    keyOf: (entry) => entry.id,
    dbKeyOf: (entry) => entry.id,
    versionColumn: 'at',
    columns: [
      'id', 'at', 'kind', 'provider', 'model', 'ok', 'duration_ms', 'input_chars', 'output_chars',
      'tokens_in', 'tokens_out', 'record_ids', 'raw_id', 'session_id', 'error', 'dropped',
    ],
    values: (entry) => [
      entry.id, entry.at, entry.kind, entry.provider, entry.model, entry.ok,
      entry.durationMs, entry.inputChars, entry.outputChars,
      entry.tokensIn ?? null, entry.tokensOut ?? null, JSON.stringify(entry.recordIds),
      entry.rawId ?? null, entry.sessionId ?? null, entry.error ?? null,
      entry.dropped === undefined ? null : JSON.stringify(entry.dropped),
    ],
    toValue: (row) => ({
      id: String(row.id),
      at: num(row.at),
      kind: String(row.kind ?? ''),
      provider: String(row.provider ?? ''),
      model: String(row.model ?? ''),
      ok: Boolean(row.ok),
      durationMs: num(row.duration_ms),
      inputChars: num(row.input_chars),
      outputChars: num(row.output_chars),
      ...(optNum(row.tokens_in) === undefined ? {} : { tokensIn: optNum(row.tokens_in) }),
      ...(optNum(row.tokens_out) === undefined ? {} : { tokensOut: optNum(row.tokens_out) }),
      recordIds: asArray<string>(row.record_ids),
      ...(optString(row.raw_id) === undefined ? {} : { rawId: optString(row.raw_id) }),
      ...(optString(row.session_id) === undefined ? {} : { sessionId: optString(row.session_id) }),
      ...(optString(row.error) === undefined ? {} : { error: optString(row.error) }),
      ...(row.dropped === null || row.dropped === undefined
        ? {}
        : { dropped: asArray<{ title: string; reason: string }>(row.dropped) }),
    }),
  }
}

function entitySpec(): TableSpec<MemoryEntity> {
  return {
    name: 'entities',
    keyOf: (entity) => entity.id,
    dbKeyOf: (entity) => entity.id,
    columns: ['id', 'name', 'name_key', 'kind', 'aliases', 'summary', 'archived', 'created_at', 'updated_at'],
    values: (entity) => [
      entity.id, entity.name, entityNameKey(entity.name), entity.kind,
      JSON.stringify(entity.aliases), entity.summary, entity.archived, entity.createdAt, entity.updatedAt,
    ],
    toValue: (row) => ({
      id: brandString<MemoryEntityId>(String(row.id)),
      name: String(row.name ?? ''),
      kind: String(row.kind ?? 'concept') as MemoryEntity['kind'],
      aliases: asArray<string>(row.aliases),
      summary: String(row.summary ?? ''),
      archived: Boolean(row.archived),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    }),
  }
}

function edgeSpec(): TableSpec<MemoryEdge> {
  return {
    name: 'edges',
    keyOf: (edge) => edgeKey(edge.id),
    dbKeyOf: (edge) => edge.id,
    columns: [
      'id', 'from_kind', 'from_id', 'to_kind', 'to_id', 'relation', 'note', 'weight', 'origin',
      'created_at', 'updated_at',
    ],
    values: (edge) => [
      edge.id, edge.from.kind, edge.from.id, edge.to.kind, edge.to.id, edge.relation,
      edge.note, edge.weight, edge.origin, edge.createdAt, edge.updatedAt,
    ],
    toValue: (row) => ({
      id: String(row.id),
      from: { kind: String(row.from_kind) as MemoryEdge['from']['kind'], id: String(row.from_id ?? '') },
      to: { kind: String(row.to_kind) as MemoryEdge['to']['kind'], id: String(row.to_id ?? '') },
      relation: String(row.relation ?? 'related') as MemoryEdge['relation'],
      note: String(row.note ?? ''),
      weight: num(row.weight),
      origin: String(row.origin ?? 'user') as MemoryEdge['origin'],
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    }),
  }
}

function isPgError(error: unknown): error is { code?: string; constraint?: string; message?: string } {
  return typeof error === 'object' && error !== null
}

/** 表缓存：实现 KvTable 的同步读 + 写穿。 */
class TableCache<K extends string, V> implements KvTable<K, V> {
  private readonly values = new Map<string, V>()

  constructor(
    private readonly spec: TableSpec<V>,
    private readonly store: PostgresStore,
  ) {}

  get(key: K): V | undefined {
    return this.values.get(key)
  }

  entries(): IterableIterator<[K, V]> {
    return [...this.values.entries()].map(([key, value]) => [key as K, value] as [K, V])[Symbol.iterator]()
  }

  keys(): IterableIterator<K> {
    return [...this.values.keys()].map((key) => key as K)[Symbol.iterator]()
  }

  get size(): number {
    return this.values.size
  }

  async put(key: K, value: V): Promise<void> {
    await this.store.write(this.spec, key, value)
  }

  async delete(key: K): Promise<boolean> {
    const cached = this.values.get(String(key))
    const dbKey = cached === undefined ? String(key) : this.spec.dbKeyOf(cached)
    return this.store.remove(this.spec, String(key), dbKey)
  }

  async update(key: K, fn: (current: V) => V): Promise<V> {
    const current = this.values.get(key)
    if (current === undefined) throw new Error('missing-key: ' + String(key))
    const next = fn(current)
    await this.put(key, next)
    return next
  }

  /** 同步专用：直接写入缓存（不落库）。 */
  setCached(key: string, value: V): void {
    this.values.set(key, value)
  }

  deleteCached(key: string): void {
    this.values.delete(key)
  }

  clear(): void {
    this.values.clear()
  }
}

/** 打开一个 PostgreSQL 记忆库。连接失败会抛错（由调用方决定是否降级到本地）。 */
export class PostgresStore implements MemoryStore {
  readonly backend = 'postgres' as const
  readonly memories: TableCache<MemoryId, MemoryRecord>
  readonly rawDocs: TableCache<MemoryRawId, MemoryRawDocument>
  readonly auditRows: TableCache<string, MemoryAuditEntry>
  readonly entities: TableCache<MemoryEntityId, MemoryEntity>
  readonly edges: TableCache<string, MemoryEdge>

  private readonly pool: PoolLike
  private readonly config: PostgresConfig
  private readonly names: SchemaNames
  /** 共享序列的全名（表 seq 列与墓碑都用它）。 */
  private readonly sequence: string
  private readonly tableSpecs: ReadonlyArray<TableSpec<unknown>>
  private readonly caches: Readonly<Record<string, TableCache<string, unknown>>>
  private cursor = 0
  private lastSyncAt = 0
  private syncing: Promise<void> | undefined
  private closed = false
  private pollTimer: ReturnType<typeof setInterval> | undefined

  private constructor(config: PostgresConfig, poolOverride?: PoolLike) {
    this.config = config
    this.names = schemaNames(config)
    this.pool = poolOverride ?? createPool(config)
    const schema = assertSafeIdentifier(config.schema, 'schema 名')
    this.sequence = quoteIdent(schema) + '.' + quoteIdent(config.tablePrefix + '_seq')
    const memories = memorySpec()
    const rawDocs = rawDocumentSpec()
    const audits = auditSpec()
    const entities = entitySpec()
    const edges = edgeSpec()
    this.memories = new TableCache(memories, this)
    this.rawDocs = new TableCache(rawDocs, this)
    this.auditRows = new TableCache(audits, this)
    this.entities = new TableCache(entities, this)
    this.edges = new TableCache(edges, this)
    this.tableSpecs = [memories, rawDocs, audits, entities, edges] as TableSpec<unknown>[]
    this.caches = {
      memories: this.memories as unknown as TableCache<string, unknown>,
      rawDocuments: this.rawDocs as unknown as TableCache<string, unknown>,
      audits: this.auditRows as unknown as TableCache<string, unknown>,
      entities: this.entities as unknown as TableCache<string, unknown>,
      edges: this.edges as unknown as TableCache<string, unknown>,
    }
  }

  /** 打开连接并确保表结构存在。 */
  static async open(config: PostgresConfig, pool?: PoolLike): Promise<PostgresStore> {
    const store = new PostgresStore(config, pool)
    try {
      await store.migrate()
      await store.sync(true)
      store.startPolling()
      return store
    } catch (error) {
      await store.close().catch(() => {})
      throw error
    }
  }

  /** 只测连接与表结构，不打开完整 store（面板「测试连接」用）。 */
  static async probe(config: PostgresConfig, poolOverride?: PoolLike): Promise<StoreHealth> {
    const started = Date.now()
    const pool = poolOverride ?? createPool(config)
    try {
      const names = schemaNames(config)
      const schema = assertSafeIdentifier(config.schema, 'schema 名')
      const result = await pool.query<{ version: string; now: string }>(
        'SELECT version() AS version, (extract(epoch from now()) * 1000)::bigint AS now',
      )
      const row = result.rows[0]
      const memoryTable = quoteIdent(schema) + '.' + quoteIdent(names.memories)
      const exists = await pool.query<{ exists: boolean }>(
        'SELECT to_regclass($1) IS NOT NULL AS exists',
        [memoryTable],
      )
      return {
        backend: 'postgres',
        ok: true,
        detail: exists.rows[0]?.exists === true
          ? `已连接（schema ${schema}，表已就绪）`
          : `已连接（schema ${schema}，首次使用时会自动建表）`,
        version: row?.version,
        serverTime: num(row?.now),
        latencyMs: Date.now() - started,
        checkedAt: Date.now(),
      }
    } catch (error) {
      return {
        backend: 'postgres',
        ok: false,
        detail: readablePgError(error),
        latencyMs: Date.now() - started,
        checkedAt: Date.now(),
      }
    } finally {
      if (poolOverride === undefined) await pool.end().catch(() => {})
    }
  }

  private async migrate(): Promise<void> {
    const client = await this.pool.connect()
    try {
      // 多实例同时启动：DDL 串行化，避免 CREATE TABLE 竞态。
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['dsh-memory-postgresql:migrate:' + this.names.memories])
      for (const statement of migrationStatements(this.config)) await client.query(statement)
      const upsert = versionUpsert(this.config)
      await client.query(upsert.sql, upsert.values)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw new Error('初始化 PostgreSQL 表结构失败：' + readablePgError(error))
    } finally {
      client.release()
    }
  }

  /** 后台定时增量同步：跨实例的写入与删除会自动进入本实例缓存。 */
  private startPolling(): void {
    if (this.pollTimer !== undefined) return
    this.pollTimer = setInterval(() => {
      void this.sync(true).catch(() => {
        // 网络抖动 / 数据库重启：保持现状，下一轮再试（面板的 health 会显示未连接）。
      })
    }, POLL_INTERVAL_MS)
    // 别让定时器拖住 node 进程退出（dsh 主进程关闭时也能正常结束）。
    this.pollTimer.unref?.()
  }

  async sync(force = false): Promise<void> {
    if (this.closed) throw new Error('记忆存储已关闭')
    if (!force && Date.now() - this.lastSyncAt < SYNC_INTERVAL_MS) return
    while (this.syncing !== undefined) await this.syncing
    this.syncing = this.doSync().finally(() => { this.syncing = undefined })
    await this.syncing
  }

  private async doSync(): Promise<void> {
    const client = await this.pool.connect()
    try {
      let maxSeq = this.cursor
      // 1) 删除墓碑：先处理，删除后重建的记录会由下面按表增量重新加回。
      const tombs = await client.query<{ seq: string; table_name: string; record_key: string }>(
        `SELECT seq, table_name, record_key FROM ${this.tableName('sync')} WHERE seq > $1 ORDER BY seq`,
        [this.cursor],
      )
      for (const row of tombs.rows) {
        const cache = this.caches[row.table_name]
        cache?.deleteCached(row.record_key)
        maxSeq = Math.max(maxSeq, num(row.seq))
      }
      // 2) 每张表的增量。
      for (const spec of this.tableSpecs) {
        const table = this.tableName(spec.name)
        const result = await client.query(
          `SELECT * FROM ${table} WHERE seq > $1 ORDER BY seq`,
          [this.cursor],
        )
        const cache = this.caches[spec.name]
        for (const row of result.rows) {
          const value = spec.toValue(row)
          cache.setCached(spec.keyOf(value), value as never)
          maxSeq = Math.max(maxSeq, num(row.seq))
        }
      }
      this.cursor = maxSeq
      this.lastSyncAt = Date.now()
    } catch (error) {
      throw new Error('读取 PostgreSQL 记忆失败：' + readablePgError(error))
    } finally {
      client.release()
    }
  }

  /** 写入（由 TableCache 调用）：乐观锁 + 唯一约束错误映射。 */
  async write<V>(spec: TableSpec<V>, key: string, value: V): Promise<void> {
    if (this.closed) throw new Error('记忆存储已关闭')
    const table = this.tableName(spec.name)
    const columns = spec.columns
    const params = spec.values(value)
    if (!columns.includes('id')) throw new Error('表定义缺少 id 列')
    const updates = columns.filter((column) => column !== 'id')
      .map((column) => `${quoteIdent(column)} = EXCLUDED.${quoteIdent(column)}`).join(', ')
    const version = quoteIdent(spec.versionColumn ?? 'updated_at')
    const sql = `INSERT INTO ${table} (${columns.map(quoteIdent).join(', ')})
      VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})
      ON CONFLICT (id) DO UPDATE SET ${updates},
        seq = nextval(${quoteLiteral(this.sequence)})
      WHERE ${table}.${version} <= EXCLUDED.${version}
      RETURNING seq`
    try {
      const result = await this.pool.query<{ seq: string }>(sql, params as unknown[])
      if (result.rowCount === 0) throw new StaleWriteError()
      this.cursor = Math.max(this.cursor, num(result.rows[0]?.seq))
      const cache = this.caches[spec.name]
      cache.setCached(key, value as never)
    } catch (error) {
      if (error instanceof StaleWriteError) throw error
      if (isPgError(error) && error.code === PG_UNIQUE_VIOLATION) {
        throw new UniqueConflictError(
          '唯一约束冲突：' + (error.constraint ?? 'unknown'),
          error.constraint,
        )
      }
      throw new Error('写入 PostgreSQL 失败：' + readablePgError(error))
    }
  }

  /** 删除：行 + 墓碑同一事务，别的实例才能知道这条没了。 */
  async remove<V>(spec: TableSpec<V>, cacheKey: string, dbKey: string): Promise<boolean> {
    if (this.closed) throw new Error('记忆存储已关闭')
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query(
        `DELETE FROM ${this.tableName(spec.name)} WHERE id = $1 RETURNING seq`,
        [dbKey],
      )
      if (result.rowCount === 0) {
        await client.query('COMMIT')
        this.caches[spec.name].deleteCached(cacheKey)
        return false
      }
      const tomb = await client.query<{ seq: string }>(
        `INSERT INTO ${this.tableName('sync')} (table_name, record_key, at) VALUES ($1, $2, $3) RETURNING seq`,
        [spec.name, cacheKey, Date.now()],
      )
      await client.query('COMMIT')
      this.cursor = Math.max(this.cursor, num(tomb.rows[0]?.seq))
      this.caches[spec.name].deleteCached(cacheKey)
      return true
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw new Error('删除 PostgreSQL 记录失败：' + readablePgError(error))
    } finally {
      client.release()
    }
  }

  async health(): Promise<StoreHealth> {
    const started = Date.now()
    try {
      const result = await this.pool.query<{ version: string; now: string }>(
        'SELECT version() AS version, (extract(epoch from now()) * 1000)::bigint AS now',
      )
      const row = result.rows[0]
      const tableCounts: Record<string, number> = {}
      for (const spec of this.tableSpecs) {
        const count = await this.pool.query<{ count: string }>(
          `SELECT count(*)::bigint AS count FROM ${this.tableName(spec.name)}`,
        )
        tableCounts[spec.name] = num(count.rows[0]?.count)
      }
      return {
        backend: 'postgres',
        ok: true,
        detail: `已连接 PostgreSQL（schema ${this.config.schema}）`,
        version: row?.version,
        serverTime: num(row?.now),
        latencyMs: Date.now() - started,
        tableCounts,
        checkedAt: Date.now(),
      }
    } catch (error) {
      return {
        backend: 'postgres',
        ok: false,
        detail: readablePgError(error),
        latencyMs: Date.now() - started,
        checkedAt: Date.now(),
      }
    }
  }

  /** 当前已同步到的序列（面板排障用）。 */
  get syncedSeq(): number {
    return this.cursor
  }

  /** 已打开的连接配置（脱敏）。 */
  describe(): string {
    return `${this.config.user}@${this.config.host}:${this.config.port}/${this.config.database}`
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    await this.pool.end().catch(() => {})
    for (const cache of Object.values(this.caches)) cache.clear()
  }

  private tableName(name: keyof SchemaNames): string {
    const schema = assertSafeIdentifier(this.config.schema, 'schema 名')
    return quoteIdent(schema) + '.' + quoteIdent(this.names[name])
  }
}

function quoteLiteral(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'"
}

function createPool(config: PostgresConfig): PoolLike {
  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl: config.ssl ? { rejectUnauthorized: false } : undefined,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
    application_name: 'dsh-memory-postgresql',
  })
  // pg.Pool 的结构满足 PoolLike（query / connect / end）；params 类型更宽，断言即可。
  return pool as unknown as PoolLike
}

/** 把 pg 的报错翻成用户能看懂的一句话。 */
export function readablePgError(error: unknown): string {
  if (!isPgError(error)) return String(error)
  const code = error.code
  const hints: Record<string, string> = {
    '28P01': '认证失败：检查用户名/密码',
    '3D000': '数据库不存在：检查 database 名',
    '42P01': '表不存在（通常会在首次启动时自动创建）',
    '23505': '违反唯一约束',
    ECONNREFUSED: '连接被拒绝：检查 host / port 与数据库是否启动',
    ENOTFOUND: '找不到主机：检查 host 拼写或 DNS',
    ETIMEDOUT: '连接超时：检查网络 / 防火墙 / 安全组',
  }
  const hint = code !== undefined ? hints[code] : undefined
  if (hint !== undefined) return hint + (error.message !== undefined ? `（${error.message}）` : '')
  return error.message ?? '未知数据库错误'
}

