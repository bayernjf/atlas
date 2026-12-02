import { describe, expect, it } from 'vitest'
import { theme as antdThemeApi } from 'antd'
import {
  buildAntdTheme,
  darkSemanticTokens,
  semanticTokens,
  type ThemeMode,
} from './tokens'

function rgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as [number, number, number]
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('dark semantic tokens', () => {
  it('only overrides keys that exist in the light semantic layer', () => {
    for (const key of Object.keys(darkSemanticTokens)) {
      expect(semanticTokens).toHaveProperty(key)
    }
  })

  it('keeps body and secondary text at WCAG AA on dark surfaces', () => {
    const page = darkSemanticTokens['color-bg-page']!
    const container = darkSemanticTokens['color-bg-container']!
    const text = darkSemanticTokens['color-text-primary']!
    const onDark = darkSemanticTokens['color-text-on-dark']!
    expect(contrast(text, page)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(text, container)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(onDark, container)).toBeGreaterThanOrEqual(4.5)
  })
})

describe('buildAntdTheme', () => {
  it('uses the light palette without an algorithm by default', () => {
    const config = buildAntdTheme('light' satisfies ThemeMode)
    expect(config.algorithm).toBeUndefined()
    expect(config.token?.colorPrimary).toBe('#0958d9')
    expect(config.token?.colorBgLayout).toBe(semanticTokens['color-bg-page'])
  })

  it('uses AntD dark algorithm and dark surfaces in dark mode', () => {
    const config = buildAntdTheme('dark')
    expect(config.algorithm).toBe(antdThemeApi.darkAlgorithm)
    expect(config.token?.colorBgLayout).toBe(darkSemanticTokens['color-bg-page'])
    expect(config.token?.colorBgContainer).toBe(darkSemanticTokens['color-bg-container'])
    expect(config.token?.colorLink).toBe('#69b1ff')
    expect(config.components?.Button?.defaultGhostColor).toBe('#ffffff')
  })
})
