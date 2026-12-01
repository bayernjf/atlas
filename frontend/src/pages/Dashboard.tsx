import { Button, Card, Col, Layout, Row, Typography } from 'antd'
import { UserBadge } from '../components/UserBadge'
import { roleCan, type Principal } from '../lib/auth'
import { useTranslation } from '../locales'

const { Content, Header } = Layout

type DashboardProps = {
  principal: Principal
  onLogout: () => void
  onOpenEditor: () => void
  onOpenMonitoring: () => void
  onOpenMemory: () => void
  onOpenConnections: () => void
  onOpenUsers: () => void
  onOpenApprovals: () => void
  onOpenAudit: () => void
  onOpenOpenApi: () => void
  onOpenWaits: () => void
  onOpenSchedules: () => void
  onOpenAgents: () => void
  onOpenReflection: () => void
  onOpenModels: () => void
  onOpenUsage: () => void
  onOpenTemplates: () => void
  onOpenEmbeds: () => void
  onOpenAdapterDrafts: () => void
  onOpenExperiments: () => void
}

export function Dashboard({ principal, onLogout, onOpenEditor, onOpenMonitoring, onOpenMemory, onOpenConnections, onOpenUsers, onOpenApprovals, onOpenAudit, onOpenOpenApi, onOpenWaits, onOpenSchedules, onOpenAgents, onOpenReflection, onOpenModels, onOpenUsage, onOpenTemplates, onOpenEmbeds, onOpenAdapterDrafts, onOpenExperiments }: DashboardProps) {
  // 页面专属文案走 dashboard namespace；品牌名/主导航是跨页通用文案，显式取 common: 前缀。
  const { t } = useTranslation('dashboard')
  type Entry = { key: string; label: string; onClick: () => void; primary?: boolean }
  const produce: Entry[] = [
    { key: 'editor', label: t('common:nav.openEditor'), onClick: onOpenEditor, primary: true },
    { key: 'monitoring', label: t('common:nav.monitoring'), onClick: onOpenMonitoring },
    { key: 'approvals', label: t('common:nav.approvals'), onClick: onOpenApprovals },
    ...(roleCan(principal.role, 'operate')
      ? [{ key: 'waits', label: t('common:nav.waits'), onClick: onOpenWaits }]
      : []),
  ]
  const assets: Entry[] = [
    { key: 'memory', label: t('common:nav.memory'), onClick: onOpenMemory },
    { key: 'models', label: t('common:nav.models'), onClick: onOpenModels },
    { key: 'usage', label: t('common:nav.usage'), onClick: onOpenUsage },
    { key: 'templates', label: t('common:nav.templates'), onClick: onOpenTemplates },
    { key: 'schedules', label: t('common:nav.schedules'), onClick: onOpenSchedules },
    { key: 'agents', label: t('common:nav.agents'), onClick: onOpenAgents },
    { key: 'reflection', label: t('reflection:menu.reflection'), onClick: onOpenReflection },
    ...(roleCan(principal.role, 'operate')
      ? [{ key: 'connections', label: t('common:nav.connections'), onClick: onOpenConnections }]
      : []),
  ]
  const governance: Entry[] = [
    ...(roleCan(principal.role, 'administer')
      ? [
          { key: 'users', label: t('common:nav.users'), onClick: onOpenUsers },
          { key: 'embeds', label: t('common:nav.embeds'), onClick: onOpenEmbeds },
          { key: 'audit', label: t('common:nav.audit'), onClick: onOpenAudit },
        ]
      : []),
    ...(roleCan(principal.role, 'operate')
      ? [{ key: 'openapi', label: t('common:nav.openapi'), onClick: onOpenOpenApi }]
      : []),
    { key: 'adapterDrafts', label: t('common:nav.adapterDrafts'), onClick: onOpenAdapterDrafts },
    { key: 'experiments', label: t('common:nav.experiments'), onClick: onOpenExperiments },
  ]
  const groups = [
    { key: 'produce', title: t('groups.produce'), hint: t('groups.produceHint'), entries: produce },
    { key: 'assets', title: t('groups.assets'), hint: t('groups.assetsHint'), entries: assets },
    { key: 'governance', title: t('groups.governance'), hint: t('groups.governanceHint'), entries: governance },
  ]

  return (
    <Layout className="page-layout">
      <Header className="page-header" style={{ justifyContent: 'space-between' }}>
        <Typography.Title level={3}>{t('common:brand.appName')}</Typography.Title>
        <UserBadge principal={principal} onLogout={onLogout} />
      </Header>
      <Content className="page-content">
        <Card className="dashboard-hero">
          <Typography.Title level={4}>{t('demo.title')}</Typography.Title>
          <Typography.Paragraph>{t('demo.description')}</Typography.Paragraph>
          <div className="dashboard-primary-actions">
            <Button type="primary" size="large" onClick={onOpenEditor}>
              {t('common:nav.openEditor')}
            </Button>
            <Button size="large" onClick={onOpenMonitoring}>{t('common:nav.monitoring')}</Button>
            <Button size="large" onClick={onOpenApprovals}>{t('common:nav.approvals')}</Button>
          </div>
          <Typography.Text type="secondary">{t('primaryHint')}</Typography.Text>
        </Card>
        <Row gutter={[16, 16]} className="dashboard-groups">
          {groups.map((group) => (
            <Col xs={24} lg={8} key={group.key}>
              <Card title={group.title} className="dashboard-group">
                <Typography.Text type="secondary" className="dashboard-group-hint">{group.hint}</Typography.Text>
                <div className="dashboard-link-list">
                  {group.entries.map((entry) => (
                    <Button
                      key={entry.key}
                      type={entry.primary ? 'primary' : 'text'}
                      block
                      className="dashboard-link"
                      onClick={entry.onClick}
                    >
                      {entry.label}
                      <span aria-hidden="true">→</span>
                    </Button>
                  ))}
                </div>
              </Card>
            </Col>
          ))}
        </Row>
      </Content>
    </Layout>
  )
}
