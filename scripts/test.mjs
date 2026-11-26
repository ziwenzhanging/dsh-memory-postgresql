/**
 * 测试运行器：
 * 1. 用 esbuild 把 tests/bundle-entry.ts 打成 .test-build/store.mjs（外部化 pg 与 @deepseek-ai）；
 * 2. 用当前 node 跑 node --test tests/*.test.mjs。
 *
 * 测试用 PGlite（WASM 版真实 PostgreSQL），因此 SQL 语义（序列、ON CONFLICT ... WHERE、
 * 表达式唯一索引、advisory lock）都是真跑，不是模拟器。
 */
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, '.test-build')

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

await esbuild.build({
  entryPoints: [join(root, 'tests/bundle-entry.ts')],
  outfile: join(outDir, 'store.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  external: ['pg', '@deepseek-ai/*'],
  logLevel: 'warning',
})

const result = spawnSync(process.execPath, ['--test', join(root, 'tests/store.test.mjs')], {
  cwd: root,
  stdio: 'inherit',
})
process.exit(result.status ?? 1)
