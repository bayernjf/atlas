import { useRef } from 'react'
import { Card, Tag, Typography } from 'antd'
import { NODE_CATALOG, NODE_KINDS, type NodeKind } from '../../lib/nodeCatalog'
import { useTranslation } from '../../locales'
import { useEditorStore } from '../../store/editorStore'

const DND_MIME = 'application/atlas-node'

export function NodePanel() {
  const { t } = useTranslation('editor')
  const addNodeAt = useEditorStore((state) => state.addNodeAt)
  const nodeCount = useEditorStore((state) => state.nodes.length)
  const dragRef = useRef(false)
  const onDragStart = (event: React.DragEvent, kind: NodeKind) => {
    dragRef.current = true
    event.dataTransfer.setData(DND_MIME, kind)
    event.dataTransfer.effectAllowed = 'move'
  }
  // 拖拽是增强，键盘/点击也要能添加节点：放在画布左上角并错位，避免叠在一起。
  const addFromPanel = (kind: NodeKind) => {
    if (dragRef.current) return
    const columns = 5
    addNodeAt(kind, {
      x: 96 + (nodeCount % columns) * 48,
      y: 96 + Math.floor(nodeCount / columns) * 48,
    })
  }

  return (
    <Card className="side-card" title={t('nodePanel.title')} size="small">
      {NODE_KINDS.map((kind) => {
        const meta = NODE_CATALOG[kind]
        return (
          <div
            key={kind}
            className="node-palette-item"
            role="button"
            tabIndex={0}
            aria-label={`${t(`nodeCatalog.${kind}.label`)}: ${t('nodePanel.addHint')}`}
            draggable
            onDragStart={(event) => onDragStart(event, kind)}
            onDragEnd={() => {
              window.setTimeout(() => {
                dragRef.current = false
              }, 0)
            }}
            onClick={() => addFromPanel(kind)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                addFromPanel(kind)
              }
            }}
            style={{ borderLeftColor: meta.color }}
          >
            {/* 节点色只保留在左边框色条：AntD Tag 实底 hex（*6 色板）配白字实测
                1.77–3.54:1，不达 WCAG AA（4.5:1）；默认灰 Tag 才达标。 */}
            <Tag style={{ marginInlineEnd: 6 }}>
              {t(`nodeCatalog.${kind}.label`)}
            </Tag>
            <Typography.Text type="secondary">{t(`nodeCatalog.${kind}.description`)}</Typography.Text>
          </div>
        )
      })}
    </Card>
  )
}
