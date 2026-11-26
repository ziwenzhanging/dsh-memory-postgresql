/**
 * 存储层集成测试：PGlite（WASM 版真实 PostgreSQL）当后端。
 *
 * 覆盖的是「多实例并发共享」真正依赖的语义：
 * - 建表迁移幂等（两个实例先后 open）；
 * - 写入 → 另一实例 sync 后可见；
 * - 删除 → 墓碑 → 另一实例 sync 后消失；
 * - 同标题 / 同名实体的唯一约束 → UniqueConflictError（上层退化成合并）；
 * - 旧 updatedAt 覆盖新值 → StaleWriteError（上层重读重做）；
 * - 边的缓存键是编码后的 edgeKey，而不是逻辑 id。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { PostgresStore, edgeKey, postgresConfigOf, parseDatabaseUrl, displayConnection } from '../.test-build/store.mjs'

const CONFIG = {
  host: '127.0.0.1',
  port: 5432,
  database: 'dsh_memory',
  user: 'dsh',
  password: '',
  ssl: false,
  schema: 'public',
  tablePrefix: 'dsh_memory',
}

function poolOf(db) {
  const query = async (sql, params) => {
    const result = await db.query(sql, params ?? [])
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length }
  }
  const client = { query, release() {} }
  return { query, connect: async () => client, end: async () => {} }
}

function recordOf(id, updatedAt, overrides = {}) {
  return {
    id,
    kind: 'fact',
    scope: 'global',
    projectPath: '',
    title: 'T-' + id,
    content: 'C',
    summary: '',
    importance: 3,
    tags: [],
    aliases: [],
    pinned: false,
    archived: false,
    createdAt: updatedAt,
    updatedAt,
    source: 'agent',
    ...overrides,
  }
}

async function openStore(db) {
  return PostgresStore.open(CONFIG, poolOf(db))
}

test('迁移幂等：两个实例先后打开同一个库', async () => {
  const db = new PGlite()
  const a = await openStore(db)
  const b = await openStore(db)
  const health = await a.health()
  assert.equal(health.ok, true, health.detail)
  assert.equal(health.backend, 'postgres')
  assert.deepEqual(Object.keys(health.tableCounts ?? {}).sort(), ['audits', 'edges', 'entities', 'memories', 'rawDocuments'])
  await b.close()
  await a.close()
})

test('写入后另一个实例 sync 可见', async () => {
  const db = new PGlite()
  const a = await openStore(db)
  const b = await openStore(db)
  await a.memories.put('m1', recordOf('m1', 1000, { title: '共享记忆' }))
  await b.sync(true)
  assert.equal(b.memories.get('m1')?.title, '共享记忆')
  await a.close()
  await b.close()
})

test('删除通过墓碑传播到另一个实例', async () => {
  const db = new PGlite()
  const a = await openStore(db)
  const b = await openStore(db)
  await a.memories.put('m9', recordOf('m9', 1000))
  await b.sync(true)
  assert.ok(b.memories.get('m9'))
  assert.equal(await a.memories.delete('m9'), true)
  await b.sync(true)
  assert.equal(b.memories.get('m9'), undefined)
  await a.close()
  await b.close()
})

test('同标题并发写入：唯一约束报 UniqueConflictError', async () => {
  const db = new PGlite()
  const a = await openStore(db)
  const b = await openStore(db)
  await a.memories.put('m1', recordOf('m1', 1000, { title: '同一个标题' }))
  await assert.rejects(
    b.memories.put('m2', recordOf('m2', 2000, { title: '同一个标题' })),
    (error) => error.name === 'UniqueConflictError',
  )
  await a.close()
  await b.close()
})

test('旧 updatedAt 覆盖新值：乐观锁报 StaleWriteError', async () => {
  const db = new PGlite()
  const a = await openStore(db)
  const b = await openStore(db)
  await a.memories.put('m1', recordOf('m1', 3000, { content: '新内容' }))
  await assert.rejects(
    b.memories.put('m1', recordOf('m1', 1000, { content: '旧内容' })),
    (error) => error.name === 'StaleWriteError',
  )
  await a.sync(true)
  assert.equal(a.memories.get('m1')?.content, '新内容')
  await a.close()
  await b.close()
})

test('实体同名（大小写不同）也受唯一约束保护', async () => {
  const db = new PGlite()
  const a = await openStore(db)
  const b = await openStore(db)
  await a.entities.put('e1', { id: 'e1', name: 'Alice', kind: 'person', aliases: [], summary: '', archived: false, createdAt: 1, updatedAt: 1 })
  await assert.rejects(
    b.entities.put('e2', { id: 'e2', name: 'alice', kind: 'person', aliases: [], summary: '', archived: false, createdAt: 2, updatedAt: 2 }),
    (error) => error.name === 'UniqueConflictError',
  )
  await a.close()
  await b.close()
})

test('边的缓存键是编码后的 edgeKey，删除按逻辑 id 落库', async () => {
  const db = new PGlite()
  const a = await openStore(db)
  const b = await openStore(db)
  const id = 'memory:a|related|memory:b'
  const key = edgeKey(id)
  const edge = {
    id,
    from: { kind: 'memory', id: 'a' },
    to: { kind: 'memory', id: 'b' },
    relation: 'related',
    note: '',
    weight: 1,
    origin: 'user',
    createdAt: 1,
    updatedAt: 1,
  }
  await a.edges.put(key, edge)
  assert.equal(a.edges.get(key)?.id, id)
  await b.sync(true)
  assert.equal(b.edges.get(key)?.id, id)
  assert.equal(await b.edges.delete(key), true)
  assert.equal(b.edges.get(key), undefined)
  await a.sync(true)
  assert.equal(a.edges.get(key), undefined)
  await a.close()
  await b.close()
})

test('原文留档与审计表往返', async () => {
  const db = new PGlite()
  const store = await openStore(db)
  await store.rawDocs.put('r1', {
    id: 'r1', origin: 'capture', scope: 'project', projectPath: '/work/x', title: '转录',
    text: 'hello', textLength: 5, createdAt: 1, updatedAt: 2, recordIds: ['m1'], sessionId: 's1',
  })
  await store.auditRows.put('a1', {
    id: 'a1', at: 10, kind: 'capture', provider: 'p', model: 'm', ok: true,
    durationMs: 12, inputChars: 3, outputChars: 4, recordIds: ['m1'],
  })
  assert.equal(store.rawDocs.get('r1')?.text, 'hello')
  assert.deepEqual(store.rawDocs.get('r1')?.recordIds, ['m1'])
  assert.equal(store.auditRows.get('a1')?.ok, true)
  const health = await store.health()
  assert.equal(health.tableCounts?.rawDocuments, 1)
  assert.equal(health.tableCounts?.audits, 1)
  await store.close()
})

test('配置解析：URL 覆盖、SSL、密码解码、显示串', () => {
  const cfg = postgresConfigOf({
    dbHost: 'db.example.com', dbPort: 5433, dbName: 'mem', dbUser: 'u',
    dbPassword: 'p', dbSsl: true, dbSchema: 'myschema', dbTablePrefix: 'tbl',
  })
  assert.equal(cfg.host, 'db.example.com')
  assert.equal(cfg.port, 5433)
  assert.equal(cfg.database, 'mem')
  assert.equal(cfg.ssl, true)
  assert.equal(displayConnection(cfg), 'u@db.example.com:5433/mem')

  const parsed = parseDatabaseUrl('postgres://u:p%40ss@h:6543/db?sslmode=require&schema=s&tablePrefix=pfx')
  assert.equal(parsed.host, 'h')
  assert.equal(parsed.port, 6543)
  assert.equal(parsed.password, 'p@ss')
  assert.equal(parsed.ssl, true)
  assert.equal(parsed.schema, 's')
  assert.equal(parsed.tablePrefix, 'pfx')
})
