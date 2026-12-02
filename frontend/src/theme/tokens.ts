/**
 * 设计 Token 单一事实源（17 文档 §3）。
 *
 * 三层模型：primitive（原始色板）→ semanticTokens（语义角色，唯一对外引用层）。
 * 消费方式：
 * - CSS：setup.ts 把 semanticTokens 注入为 `--atlas-*` 自定义属性，index.css 只引用变量；
 * - AntD：`antdTheme` 经 ConfigProvider 注入；
 * - JS/TS（React Flow 连线、节点目录色）：直接引用 semanticTokens。
 *
 * 暗色模式通过 [data-theme="dark"] 覆盖 semantic 层扩展（17 文档 §3.4，2026-12-02 落地）。
 * 2026-09-13 初版为现值 1:1 搬迁，零视觉变化。
 */

import { theme as antdThemeApi, type ThemeConfig } from 'antd'

const primitive = {
  // 2026-12-01 UI/UX 修复：AntD 默认 #1677ff 对白字仅 4.1:1，压到 #0958d9（≈5.4:1）。
  blue6: '#0958d9',
  green6: '#52c41a',
  purple6: '#722ed1',
  // AntD 默认 red5 对白底仅 3.3:1；改用 red7 级别 #cf1322（≈5.9:1）。
  red5: '#cf1322',
  gold6: '#faad14',
  gold7: '#d48806',
  cyan6: '#08979c',
  magenta6: '#c41d7f',
  orange6: '#fa8c16',
  indigo6: '#4f46e5',
  teal6: '#0d9488',
  gray800: '#1f2937',
  gray200: '#e5e7eb',
  gray100: '#f5f7fa',
  slate200: '#e2e8f0',
  slate900: '#0f172a',
  canvasGray: '#eef2f7',
  white: '#ffffff',
} as const

export const semanticTokens = {
  // 品牌与状态
  'color-primary': primitive.blue6,
  'color-success': primitive.green6,
  'color-node-ai': primitive.purple6,
  'color-node-condition': primitive.gold6,
  'color-node-loop': primitive.cyan6,
  'color-node-parallel': primitive.magenta6,
  'color-node-wait': primitive.orange6,
  'color-node-subgraph': primitive.indigo6,
  'color-node-human': primitive.slate900,
  'color-node-state-machine': primitive.teal6,
  'color-danger': primitive.red5,
  // 文字
  'color-text-primary': primitive.gray800,
  'color-text-inverse': primitive.white,
  'color-text-on-dark': primitive.slate200,
  // 背景
  'color-bg-page': primitive.gray100,
  'color-bg-canvas': primitive.canvasGray,
  'color-bg-container': primitive.white,
  'color-bg-header': primitive.slate900,
  // 边框
  'color-border': primitive.gray200,
  // 节点运行态光晕（17 文档 §3.5：原 index.css rgba 现值 1:1 搬迁）
  'color-node-ring-running': 'rgba(22, 119, 255, 0.25)',
  'color-node-pulse-soft': 'rgba(22, 119, 255, 0.18)',
  'color-node-pulse-strong': 'rgba(22, 119, 255, 0.35)',
  'color-node-ring-completed': 'rgba(82, 196, 26, 0.35)',
  'color-node-ring-paused': primitive.gold7,
  'color-status-pill-bg': 'rgba(255, 255, 255, 0.25)',
  // 阴影
  'shadow-node': 'rgba(0, 0, 0, 0.1)',
  'shadow-node-hover': 'rgba(0, 0, 0, 0.16)',
  'shadow-card': '0 1px 2px rgba(0, 0, 0, 0.04), 0 2px 8px rgba(0, 0, 0, 0.05)',
  'shadow-card-hover': '0 2px 4px rgba(0, 0, 0, 0.05), 0 8px 24px rgba(0, 0, 0, 0.1)',
} as const

/** 暗色覆盖只改语义层；primitive 与组件引用方式不变。 */
export const darkSemanticTokens: Partial<Record<SemanticTokenName, string>> = {
  // 主色在深底上提亮；按钮另用 AntD colorPrimary 保证白字对比度。
  'color-primary': '#4096ff',
  'color-success': '#52c41a',
  'color-node-human': '#cbd5e1',
  'color-danger': '#ff7875',
  'color-text-primary': '#e6edf7',
  'color-text-inverse': '#ffffff',
  'color-text-on-dark': '#cbd5e1',
  'color-bg-page': '#0b1220',
  'color-bg-canvas': '#0f172a',
  'color-bg-container': '#131c2b',
  'color-bg-header': '#060b14',
  'color-border': '#273449',
  'color-node-ring-running': 'rgba(64, 150, 255, 0.35)',
  'color-node-pulse-soft': 'rgba(64, 150, 255, 0.22)',
  'color-node-pulse-strong': 'rgba(64, 150, 255, 0.42)',
  'color-node-ring-completed': 'rgba(82, 196, 26, 0.4)',
  'color-status-pill-bg': 'rgba(255, 255, 255, 0.16)',
  'shadow-node': 'rgba(0, 0, 0, 0.45)',
  'shadow-node-hover': 'rgba(0, 0, 0, 0.6)',
  'shadow-card': '0 1px 2px rgba(0, 0, 0, 0.35), 0 2px 8px rgba(0, 0, 0, 0.3)',
  'shadow-card-hover': '0 2px 4px rgba(0, 0, 0, 0.4), 0 8px 24px rgba(0, 0, 0, 0.45)',
}

export type SemanticTokenName = keyof typeof semanticTokens

export function token(name: SemanticTokenName): string {
  return semanticTokens[name]
}

export const cssVarName = (name: SemanticTokenName): string => `--atlas-${name}`

export type ThemeMode = 'light' | 'dark'

const sharedToken: ThemeConfig['token'] = {
  // 工具型密度：统一圆角/控件高度/字号
  borderRadius: 6,
  borderRadiusLG: 10,
  fontSize: 14,
  controlHeight: 32,
  controlHeightLG: 40,
  controlHeightSM: 24,
}

const sharedComponents: ThemeConfig['components'] = {
  Modal: {
    borderRadiusLG: 12,
  },
  Button: {
    fontWeight: 500,
  },
}

export function buildAntdTheme(mode: ThemeMode): ThemeConfig {
  if (mode === 'dark') {
    return {
      algorithm: antdThemeApi.darkAlgorithm,
      token: {
        ...sharedToken,
        // #1668dc 上的白字约 5.2:1；#4096ff 留给 CSS 焦点环与节点光晕。
        colorPrimary: '#1668dc',
        colorError: '#ff7875',
        colorSuccess: '#52c41a',
        colorWarning: '#faad14',
        colorBgLayout: darkSemanticTokens['color-bg-page'],
        colorBgContainer: darkSemanticTokens['color-bg-container'],
        colorBorder: darkSemanticTokens['color-border'],
        colorText: darkSemanticTokens['color-text-primary'],
        colorTextSecondary: '#b6c2d4',
        colorTextTertiary: '#9aa8bc',
        colorLink: '#69b1ff',
      },
      components: {
        ...sharedComponents,
        Button: {
          fontWeight: 500,
          // AntD 的 ghost 默认取 colorBgContainer，深色下会变成深底深字；
          // 这里固定白字，服务深色页头/深色画布上的 ghost 按钮。
          defaultGhostColor: '#ffffff',
          defaultGhostBorderColor: 'rgba(255, 255, 255, 0.65)',
        },
        Card: {
          boxShadowTertiary: darkSemanticTokens['shadow-card'],
        },
      },
    }
  }
  return {
    token: {
      ...sharedToken,
      // 品牌主色保持现值（2026-10-10 主题打磨不换色，避免节点光晕/全仓涟漪）
      colorPrimary: semanticTokens['color-primary'],
      // AntD 默认语义色在白底上多处 <4.5:1；统一压到 AA 级别。
      colorError: semanticTokens['color-danger'],
      colorSuccess: '#237804',
      colorWarning: '#ad6800',
      // 对齐语义 token：页面底色/容器/边框/正文用同一事实源
      colorBgLayout: semanticTokens['color-bg-page'],
      colorBgContainer: semanticTokens['color-bg-container'],
      colorBorder: semanticTokens['color-border'],
      colorText: semanticTokens['color-text-primary'],
      // 辅助文本在 12–14px 下也要过 WCAG AA；AntD 默认 rgba(0,0,0,.45) 只有 3.4:1。
      colorTextSecondary: '#595959',
      colorTextTertiary: '#6b7280',
      colorLink: semanticTokens['color-primary'],
    },
    components: {
      ...sharedComponents,
      Card: {
        boxShadowTertiary: semanticTokens['shadow-card'],
      },
    },
  }
}

/** 兼容既有导入；新代码应按当前模式调用 buildAntdTheme。 */
export const antdTheme = buildAntdTheme('light')
