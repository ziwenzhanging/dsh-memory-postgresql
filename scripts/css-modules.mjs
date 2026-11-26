/**
 * CSS Modules 编译插件（esbuild）：
 * 把 `styles.module.css` 编译成「类名映射 + 运行时注入 <style>」的 JS 模块。
 *
 * 原项目用 tsdown 自带的客户端预设，它会做三件事：给类名加随机前缀、把
 * `[data-dsh-memory-ui]` 作用域选择器包起来、把 CSS 内联进 bundle 并在加载时
 * 注入 <style>。这里保持同样的效果（前缀固定为 dshmpg_，便于排查），
 * 只是把前缀化改成了构建期确定性规则 —— 类名在 CSS 与 TSX 之间仍然一致。
 */

const PREFIX = 'dshmpg_'

/** 把 CSS 中所有 `.class` 选择器改名为 `.dshmpg_class`，返回改名后的 CSS 与映射。 */
function rewriteCss(source) {
  const names = new Set()
  // 先保护 url(...) / 字符串里的点（data URI 里的 www.w3.org 不能被当成类名）。
  const protectedParts = []
  let protectedSource = source.replace(/url\((?:[^)]*)\)/g, (match) => {
    protectedParts.push(match)
    return `\u0000URL${protectedParts.length - 1}\u0000`
  })
  protectedSource = protectedSource.replace(/"[^"]*"|'[^']*'/g, (match) => {
    protectedParts.push(match)
    return `\u0000URL${protectedParts.length - 1}\u0000`
  })
  protectedSource = protectedSource.replace(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g, (_match, name) => {
    names.add(name)
    return '.' + PREFIX + name
  })
  protectedSource = protectedSource.replace(/\u0000URL(\d+)\u0000/g, (_match, index) => protectedParts[Number(index)])
  return { css: protectedSource, names: [...names] }
}

export function cssModulesPlugin() {
  return {
    name: 'dsh-memory-postgresql-css-modules',
    setup(build) {
      build.onLoad({ filter: /\.module\.css$/ }, async (args) => {
        const fs = await import('node:fs/promises')
        const raw = await fs.readFile(args.path, 'utf8')
        const { css, names } = rewriteCss(raw)
        const map = Object.fromEntries(names.map((name) => [name, PREFIX + name]))
        const contents = [
          'const __css = ' + JSON.stringify(css) + ';',
          'const __map = ' + JSON.stringify(map) + ';',
          'if (typeof document !== \'undefined\') {',
          '  const key = \'data-dsh-memory-pg-style\';',
          '  if (document.querySelector(\'style[\' + key + \']\') === null) {',
          '    const el = document.createElement(\'style\');',
          '    el.setAttribute(\'data-dsh-memory-pg-style\', \'\');',
          '    el.textContent = __css;',
          '    document.head.appendChild(el);',
          '  }',
          '}',
          'module.exports = __map;',
          'module.exports.default = __map;',
        ].join('\n')
        return { contents, loader: 'js' }
      })
    },
  }
}
