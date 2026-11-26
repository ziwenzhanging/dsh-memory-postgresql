/**
 * 本地存储后端：沿用 dsh storage-domain（storage-json / storage-sqlite 落盘）。
 * 这是默认后端，行为与原插件完全一致；切到 PostgreSQL 后本后端不再使用。
 */

import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { memoryDomain } from '../domain.ts'
import type { MemoryStore, StoreHealth } from './types.ts'

export function createLocalStore(domain: Domain<typeof memoryDomain>): MemoryStore {
  return {
    backend: 'local',
    memories: domain.table('memories'),
    rawDocs: domain.table('raw_documents'),
    auditRows: domain.table('audits'),
    entities: domain.table('entities'),
    edges: domain.table('edges'),
    async sync(): Promise<void> {
      // 本地后端是权威内存态，不存在「别的实例」。
    },
    async health(): Promise<StoreHealth> {
      return {
        backend: 'local',
        ok: true,
        detail: '本地存储（dsh storage-domain，数据在本机 profile 目录）',
        checkedAt: Date.now(),
      }
    },
    async close(): Promise<void> {
      // 域的关闭由 index.ts 的 ctx.effect 负责。
    },
  }
}
