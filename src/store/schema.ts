/**
 * PostgreSQL 表结构（幂等 DDL）。
 *
 * 设计要点：
 * - 每张表都有 `seq bigserial`：跨实例同步按 seq 增量拉取，不依赖各电脑的时钟；
 * - `tombstones` 记录删除：别的实例靠它知道某行已被删掉（物理删除后无从查询）；
 * - `memories` 上建 (scope, project_key, kind, lower(title)) 唯一索引，
 *   `entities` 上建 lower(name) 唯一索引 —— 多实例并发写同标题/同名实体时，
 *   数据库替我们保证「不重复」，冲突的一方退化为合并；
 * - DDL 在 advisory lock 内执行，多个 dsh 同时启动也不会互相打架。
 */

import type { PostgresConfig } from './types.ts'

/** 标识符白名单：schema / 表前缀会拼进 SQL，不能只靠参数化。 */
export function assertSafeIdentifier(name: string, what: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`${what} 只能包含字母、数字、下划线，且不能以数字开头（收到：${JSON.stringify(name)}）`)
  }
  return name
}

export function quoteIdent(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"'
}

export const MAGIC_DOMAIN = 'dsh-memory-postgresql'

/** 本次迁移版本：加字段 / 加表时 +1，并补一段 ALTER。 */
export const SCHEMA_VERSION = 1

export interface SchemaNames {
  readonly memories: string
  readonly rawDocuments: string
  readonly audits: string
  readonly entities: string
  readonly edges: string
  readonly sync: string
  readonly meta: string
}

/** 由表前缀算出实际表名。 */
export function schemaNames(config: Pick<PostgresConfig, 'tablePrefix'>): SchemaNames {
  const prefix = assertSafeIdentifier(config.tablePrefix, '表前缀')
  return {
    memories: `${prefix}_memories`,
    rawDocuments: `${prefix}_raw_documents`,
    audits: `${prefix}_audits`,
    entities: `${prefix}_entities`,
    edges: `${prefix}_edges`,
    sync: `${prefix}_tombstones`,
    meta: `${prefix}_meta`,
  }
}

/** 迁移 DDL：顺序执行，全部幂等。 */
export function migrationStatements(config: PostgresConfig): string[] {
  const schema = assertSafeIdentifier(config.schema, 'schema 名')
  const t = schemaNames(config)
  const q = (name: string): string => quoteIdent(schema) + '.' + quoteIdent(name)

  return [
    `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`,
    `CREATE TABLE IF NOT EXISTS ${q(t.meta)} (
      key text PRIMARY KEY,
      value text NOT NULL,
      updated_at bigint NOT NULL
    )`,
    `CREATE SEQUENCE IF NOT EXISTS ${quoteIdent(schema)}.${quoteIdent(config.tablePrefix + '_seq')}`,
    `CREATE TABLE IF NOT EXISTS ${q(t.sync)} (
      seq bigint PRIMARY KEY DEFAULT nextval('${quoteIdent(schema)}.${quoteIdent(config.tablePrefix + '_seq')}'),
      table_name text NOT NULL,
      record_key text NOT NULL,
      at bigint NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${q(t.memories)} (
      id text PRIMARY KEY,
      kind text NOT NULL,
      scope text NOT NULL,
      project_path text NOT NULL DEFAULT '',
      project_key text NOT NULL DEFAULT '',
      title text NOT NULL,
      content text NOT NULL,
      summary text NOT NULL DEFAULT '',
      importance integer NOT NULL DEFAULT 3,
      tags jsonb NOT NULL DEFAULT '[]'::jsonb,
      aliases jsonb NOT NULL DEFAULT '[]'::jsonb,
      pinned boolean NOT NULL DEFAULT false,
      archived boolean NOT NULL DEFAULT false,
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL,
      source text NOT NULL DEFAULT 'agent',
      session_id text,
      seq bigint NOT NULL DEFAULT nextval('${quoteIdent(schema)}.${quoteIdent(config.tablePrefix + '_seq')}')
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdent(t.memories + '_title_uniq')}
      ON ${q(t.memories)} (scope, project_key, kind, lower(title))`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.memories + '_seq_idx')} ON ${q(t.memories)} (seq)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.memories + '_scope_idx')} ON ${q(t.memories)} (scope, project_key)`,
    `CREATE TABLE IF NOT EXISTS ${q(t.rawDocuments)} (
      id text PRIMARY KEY,
      origin text NOT NULL DEFAULT 'import',
      scope text NOT NULL DEFAULT 'global',
      project_path text NOT NULL DEFAULT '',
      title text NOT NULL DEFAULT '',
      text text NOT NULL DEFAULT '',
      text_length integer NOT NULL DEFAULT 0,
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL DEFAULT 0,
      extracted_at bigint,
      record_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
      session_id text,
      note text,
      seq bigint NOT NULL DEFAULT nextval('${quoteIdent(schema)}.${quoteIdent(config.tablePrefix + '_seq')}')
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.rawDocuments + '_seq_idx')} ON ${q(t.rawDocuments)} (seq)`,
    `CREATE TABLE IF NOT EXISTS ${q(t.audits)} (
      id text PRIMARY KEY,
      at bigint NOT NULL,
      kind text NOT NULL,
      provider text NOT NULL DEFAULT '',
      model text NOT NULL DEFAULT '',
      ok boolean NOT NULL DEFAULT true,
      duration_ms integer NOT NULL DEFAULT 0,
      input_chars integer NOT NULL DEFAULT 0,
      output_chars integer NOT NULL DEFAULT 0,
      tokens_in bigint,
      tokens_out bigint,
      record_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
      raw_id text,
      session_id text,
      error text,
      dropped jsonb,
      seq bigint NOT NULL DEFAULT nextval('${quoteIdent(schema)}.${quoteIdent(config.tablePrefix + '_seq')}')
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.audits + '_seq_idx')} ON ${q(t.audits)} (seq)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.audits + '_at_idx')} ON ${q(t.audits)} (at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${q(t.entities)} (
      id text PRIMARY KEY,
      name text NOT NULL,
      name_key text NOT NULL,
      kind text NOT NULL DEFAULT 'concept',
      aliases jsonb NOT NULL DEFAULT '[]'::jsonb,
      summary text NOT NULL DEFAULT '',
      archived boolean NOT NULL DEFAULT false,
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL DEFAULT 0,
      seq bigint NOT NULL DEFAULT nextval('${quoteIdent(schema)}.${quoteIdent(config.tablePrefix + '_seq')}')
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdent(t.entities + '_name_uniq')} ON ${q(t.entities)} (name_key)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.entities + '_seq_idx')} ON ${q(t.entities)} (seq)`,
    `CREATE TABLE IF NOT EXISTS ${q(t.edges)} (
      id text PRIMARY KEY,
      from_kind text NOT NULL,
      from_id text NOT NULL,
      to_kind text NOT NULL,
      to_id text NOT NULL,
      relation text NOT NULL DEFAULT 'related',
      note text NOT NULL DEFAULT '',
      weight double precision NOT NULL DEFAULT 1,
      origin text NOT NULL DEFAULT 'user',
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL DEFAULT 0,
      seq bigint NOT NULL DEFAULT nextval('${quoteIdent(schema)}.${quoteIdent(config.tablePrefix + '_seq')}')
    )`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.edges + '_seq_idx')} ON ${q(t.edges)} (seq)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.edges + '_from_idx')} ON ${q(t.edges)} (from_kind, from_id)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.edges + '_to_idx')} ON ${q(t.edges)} (to_kind, to_id)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.sync + '_seq_idx')} ON ${q(t.sync)} (seq)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(t.sync + '_table_idx')} ON ${q(t.sync)} (table_name)`,
  ]
}

/** 记录当前 schema 版本（幂等 upsert）。 */
export function versionUpsert(config: PostgresConfig): { sql: string; values: unknown[] } {
  const schema = assertSafeIdentifier(config.schema, 'schema 名')
  const t = schemaNames(config)
  return {
    sql: `INSERT INTO ${quoteIdent(schema)}.${quoteIdent(t.meta)} (key, value, updated_at)
      VALUES ($1, $2, $3)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    values: [MAGIC_DOMAIN, String(SCHEMA_VERSION), Date.now()],
  }
}
