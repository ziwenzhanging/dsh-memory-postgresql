/**
 * 打开记忆存储：按配置选 local / postgres。
 *
 * 重要的可用性决定：PostgreSQL 连不上时**不**让插件挂载失败 ——
 * 否则设置面板也打不开，用户没有机会把配置改回去。这里降级到本地存储，
 * 把失败原因带到面板顶部提示；修好配置、插件重启后自动切回。
 */

import type { Context } from '@deepseek-ai/cordis'
import { memoryDomain } from '../domain.ts'
import type { MemoryConfig } from '../types.ts'
import { postgresConfigOf } from './config.ts'
import { createLocalStore } from './local.ts'
import { PostgresStore } from './postgres.ts'
import type { MemoryStore } from './types.ts'

export interface OpenedMemoryStore {
  readonly store: MemoryStore
  /** 配置了 PostgreSQL 但连接失败时的原因（已降级到本地）。 */
  readonly warning?: string
  close(): Promise<void>
}

export async function openMemoryStore(ctx: Context, config: MemoryConfig): Promise<OpenedMemoryStore> {
  if (config.backend === 'postgres') {
    const pgConfig = postgresConfigOf(config)
    try {
      const store = await PostgresStore.open(pgConfig)
      ctx.logger.info(
        '[plugin-memory] PostgreSQL 后端已连接：'
        + `${pgConfig.user}@${pgConfig.host}:${pgConfig.port}/${pgConfig.database} (schema ${pgConfig.schema})`,
      )
      return { store, close: () => store.close() }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      ctx.logger.warn('[plugin-memory] PostgreSQL 不可用，临时降级为本地存储：' + reason)
      const local = await openLocal(ctx)
      return {
        store: local.store,
        warning: 'PostgreSQL 连接失败，已临时使用本地存储：' + reason,
        close: local.close,
      }
    }
  }
  return openLocal(ctx)
}

async function openLocal(ctx: Context): Promise<OpenedMemoryStore> {
  const domain = await ctx.storageDomain.open(memoryDomain)
  const store = createLocalStore(domain)
  return {
    store,
    close: async () => {
      await store.close()
      await domain.close()
    },
  }
}
