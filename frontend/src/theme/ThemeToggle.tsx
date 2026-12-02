import { Button } from 'antd'
import { useTranslation } from '../locales'
import type { ThemeMode } from './tokens'

type Props = {
  mode: ThemeMode
  onToggle: () => void
  floating?: boolean
}

/** 主题开关：图标只做视觉，可访问名说明将切换到哪种模式。 */
export function ThemeToggle({ mode, onToggle, floating = false }: Props) {
  const { t } = useTranslation('common')
  const label = mode === 'dark' ? t('nav.themeToLight') : t('nav.themeToDark')
  return (
    <Button
      type="text"
      size="small"
      className={floating ? 'theme-toggle theme-toggle-floating' : 'theme-toggle'}
      aria-label={label}
      title={label}
      onClick={onToggle}
    >
      <span aria-hidden="true">{mode === 'dark' ? '☀' : '☾'}</span>
    </Button>
  )
}
