/**
 * 构建后校验：host 的 SRC 方法与 client 描述符的 wire 名必须一致。
 *
 * 背景：Typert gateway 的 SRC 模式不读类型，而是用
 * `Function.prototype.toString()` 解析方法参数名来生成 descriptor 的 wire 字段。
 * 构建期任何参数重命名（minify、打包时的同名去重，如 config → config2）都会让
 * 面板调用报 `args fields do not match the descriptor: unexpected "patch"`。
 *
 * 期望表与 src/client/core/remote.ts 的 descriptors 一一对应；新增远程方法时两边一起改。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'lib/index.js'), 'utf8')

const EXPECTED = {
  list: ['query'],
  getConfig: [],
  setConfig: ['patch'],
  models: [],
  getConflicts: [],
  dbStatus: [],
  testDatabase: ['databaseInput'],
  stats: [],
  projects: [],
  exportText: ['scope', 'projectPath'],
  exportBundle: [],
  save: ['input'],
  updateMemory: ['id', 'patch'],
  setArchived: ['id', 'archived'],
  removeMemory: ['id'],
  reset: ['scope', 'projectPath'],
  importText: ['input'],
  importBundle: ['input'],
  tidy: [],
  ingest: ['input'],
  reingest: ['rawId'],
  rawDocuments: ['query'],
  getRawDocument: ['rawId'],
  removeRawDocument: ['rawId'],
  audits: ['query'],
  listEntities: ['query'],
  upsertEntity: ['input'],
  removeEntity: ['id'],
  listEdges: ['query'],
  link: ['input'],
  unlink: ['id'],
  neighborhood: ['id'],
  rebuildEdges: [],
}

const problems = []
for (const [method, expected] of Object.entries(EXPECTED)) {
  const pattern = new RegExp('\\b' + method + '\\s*\\(([^)]*)\\)\\s*\\{', 'g')
  const matches = [...source.matchAll(pattern)]
    .filter((match) => source.slice(Math.max(0, match.index - 20), match.index).includes('async'))
  if (matches.length === 0) {
    problems.push(`${method}: 在 lib/index.js 中找不到方法定义`)
    continue
  }
  const actual = matches[matches.length - 1][1]
    .split(',')
    .map((part) => part.trim().split(':')[0].trim())
    .filter((part) => part !== '')
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    problems.push(`${method}: 期望参数 [${expected.join(', ')}]，实际 [${actual.join(', ')}]`)
  }
}

if (problems.length > 0) {
  console.error('[check] SRC 方法签名与客户端描述符不一致：')
  for (const problem of problems) console.error('  - ' + problem)
  console.error('[check] 面板调用会报 args fields do not match the descriptor。请检查是否对 host 产物做了压缩/重命名。')
  process.exit(1)
}
console.log(`[check] ${Object.keys(EXPECTED).length} 个 SRC 方法签名与客户端描述符一致`)
