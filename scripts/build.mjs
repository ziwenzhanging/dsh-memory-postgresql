/**
 * dsh-memory-postgresql 构建脚本（不依赖原 monorepo 的 tsdown 预设）：
 *
 * 1. 清空 lib —— 已删除的源码不得留旧产物。
 * 2. esbuild 打 host 入口 lib/index.js（ESM，平台模块外部化，pg 驱动打包进来）。
 * 3. esbuild 打 client 入口 lib/client.js（CJS，外面套 dsh 的
 *    `window.__ModuleLoader__.load({ id, factory })` 包装；CSS Modules 由
 *    scripts/css-modules.mjs 编译并注入）。
 * 4. tsc 产出 lib/types/**（skip 可用 SKIP_TYPES=1；d.ts 失败不阻断可运行的产物）。
 *
 * 与原项目产物格式保持一致，因此 dsh 侧无需任何加载器改动。
 */
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { cssModulesPlugin } from './css-modules.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(join(root, 'package.json'), 'utf8'))
const bundleId = pkg.name

rmSync(join(root, 'lib'), { recursive: true, force: true })

const shared = {
  bundle: true,
  target: 'es2022',
  logLevel: 'info',
  legalComments: 'none',
  // 保留中文原样：默认 ascii 会转义成 \uXXXX，产物更大且不利排障。
  charset: 'utf8',
  define: {
    'process.env.NODE_ENV': '"production"',
    __PLUGIN_VERSION__: JSON.stringify(pkg.version),
  },
}

// pg 作为运行时依赖交给宿主（profile 的 node_modules）解析：
// 它内部有动态 require，打包进 ESM 产物会触发 "Dynamic require is not supported"。
const hostExternal = ['@deepseek-ai/*', 'pg', 'pg-native']

const clientExternal = [
  '@deepseek-ai/*',
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
]

console.log('[build] host → lib/index.js')
// 注意：host 产物不能 minify。
// Typert gateway 的 SRC 模式用 Function.prototype.toString() 解析方法参数名来生成
// descriptor 的 wire 字段（见 dsh-api-gateway 的 methodParameterNames），压缩会把
// setConfig(patch) 的参数名改成短名，导致客户端发 patch 时网关报
// `args fields do not match the descriptor: unexpected "patch"`。
await esbuild.build({
  ...shared,
  entryPoints: [join(root, 'src/index.ts')],
  outfile: join(root, 'lib/index.js'),
  format: 'esm',
  platform: 'node',
  external: hostExternal,
  minify: false,
  banner: {
    js: '// dsh-memory-postgresql — PostgreSQL-backed memory for DeepSeek Harness.\n'
      + '// Based on @zzerx/dsh-plugin-memory by 0x7A7A (MIT).',
  },
})

console.log('[build] client → lib/client.js')
const clientBuild = await esbuild.build({
  ...shared,
  entryPoints: [join(root, 'src/client/index.ts')],
  format: 'cjs',
  platform: 'browser',
  write: false,
  external: clientExternal,
  plugins: [cssModulesPlugin()],
  jsx: 'automatic',
  minify: true,
})
const clientCode = clientBuild.outputFiles[0].text
const wrapped = [
  'window.__ModuleLoader__.load({',
  '  id: ' + JSON.stringify(bundleId) + ',',
  '  factory: (e) => {',
  '    var t = { exports: {} };',
  '    (function (module, exports, require) {',
  clientCode,
  '    })(t, t.exports, e);',
  '    return t.exports;',
  '  },',
  '});',
].join('\n')
await (await import('node:fs/promises')).writeFile(join(root, 'lib/client.js'), wrapped)

if (process.env.SKIP_TYPES !== '1') {
  console.log('[build] tsc → lib/types')
  try {
    execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.json')], {
      cwd: root,
      stdio: 'inherit',
    })
  } catch {
    console.warn('[build] tsc 失败：lib/types 不完整（不影响 lib/index.js 与 lib/client.js 运行）')
  }
}

// SRC 方法签名是 Typert 的线上契约：参数名被构建改掉，面板就会报
// `args fields do not match the descriptor`。这里把它变成构建失败而不是线上故障。
execFileSync(process.execPath, [join(root, 'scripts/check-src-signatures.mjs')], { cwd: root, stdio: 'inherit' })

console.log('[build] done: lib/index.js + lib/client.js' + (process.env.SKIP_TYPES === '1' ? '' : ' + lib/types'))
