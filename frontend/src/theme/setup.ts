/**
 * 把 semantic tokens 注入 :root 为 `--atlas-*` CSS 自定义属性（17 文档 §3.2）。
 * 在 main.tsx 中 import 一次；index.css 只引用变量，不再出现硬编码色值。
 */

import { cssVarName, darkSemanticTokens, semanticTokens, type SemanticTokenName } from './tokens'

function declarations(tokens: Partial<Record<SemanticTokenName, string>>): string {
  return Object.entries(tokens)
    .map(([name, value]) => `${cssVarName(name as SemanticTokenName)}:${value};`)
    .join('')
}

// 用样式表而不是内联 style，才能让 [data-theme="dark"] 覆盖同一批变量。
const style = document.createElement('style')
style.id = 'atlas-theme-tokens'
style.textContent = `:root{${declarations(semanticTokens)}}html[data-theme="dark"]{${declarations(darkSemanticTokens)}}`
document.head.appendChild(style)
