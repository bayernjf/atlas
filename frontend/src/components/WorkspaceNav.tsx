import { Button, Space, Typography } from 'antd'
import { useTranslation } from '../locales'
import type { ThemeMode } from '../theme/tokens'
import { ThemeToggle } from '../theme/ThemeToggle'

export type WorkspacePage = 'dashboard' | 'editor' | 'monitoring' | 'approvals'

type Props = {
  currentPage: string
  onNavigate: (page: WorkspacePage) => void
  themeMode: ThemeMode
  onToggleTheme: () => void
}

/** 持久主导航：高频生产面固定可达，页面本身不再只靠“返回工作台”。 */
export function WorkspaceNav({ currentPage, onNavigate, themeMode, onToggleTheme }: Props) {
  const { t } = useTranslation('common')
  const items: Array<{ page: WorkspacePage; label: string }> = [
    { page: 'dashboard', label: t('nav.dashboard') },
    { page: 'editor', label: t('nav.openEditor') },
    { page: 'monitoring', label: t('nav.monitoring') },
    { page: 'approvals', label: t('nav.approvals') },
  ]
  return (
    <nav className="workspace-nav" aria-label={t('nav.dashboard')}>
      <Typography.Text strong className="workspace-nav-brand">Atlas</Typography.Text>
      <Space size={4}>
        {items.map((item) => {
          const current = currentPage === item.page
          return (
            <Button
              key={item.page}
              type={current ? 'primary' : 'text'}
              size="small"
              aria-current={current ? 'page' : undefined}
              onClick={() => onNavigate(item.page)}
            >
              {item.label}
            </Button>
          )
        })}
      </Space>
      <ThemeToggle mode={themeMode} onToggle={onToggleTheme} />
    </nav>
  )
}
