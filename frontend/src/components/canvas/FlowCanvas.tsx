import { useCallback, useEffect, useMemo, useRef } from 'react'
import { ReactFlow, Background, Controls, MarkerType, ReactFlowProvider, useReactFlow } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useEditorStore, type EditorNode } from '../../store/editorStore'
import type { NodeKind } from '../../lib/nodeCatalog'
import { token } from '../../theme/tokens'
import { useTranslation } from '../../locales'
import { AtlasNode } from './AtlasNode'
import { ProblemsPanel } from './ProblemsPanel'

const edgeColor = token('color-primary')
const DND_MIME = 'application/atlas-node'

export function FlowCanvas() {
  return (
    <ReactFlowProvider>
      <FlowCanvasInner />
    </ReactFlowProvider>
  )
}
function FlowCanvasInner() {
  const nodes = useEditorStore((state) => state.nodes)
  const edges = useEditorStore((state) => state.edges)
  const onNodesChange = useEditorStore((state) => state.onNodesChange)
  const onEdgesChange = useEditorStore((state) => state.onEdgesChange)
  const onConnect = useEditorStore((state) => state.onConnect)
  const selectNode = useEditorStore((state) => state.selectNode)
  const addNodeAt = useEditorStore((state) => state.addNodeAt)
  // 打包 ZU（docs/94 E-6）：反思「去修改」节点级定位——provider 内消费 pending 节点并居中。
  const pendingFocusNodeId = useEditorStore((state) => state.pendingFocusNodeId)
  const clearFocusNode = useEditorStore((state) => state.clearFocusNode)
  const { screenToFlowPosition, setCenter, fitView } = useReactFlow()
  const canvasRef = useRef<HTMLDivElement>(null)

  // 画布首次出现节点时适配视图（2026-10-10 布局修复）：编辑器先挂载空图、loadGraph 异步填充，
  // ReactFlow 的 fitView prop 只在挂载时执行（空图无节点可适配、transform 留 none），
  // 节点加载后必须显式 refit，否则节点停在原始坐标、位于容器外被裁剪。
  const hasNodes = nodes.length > 0
  const prevHadNodes = useRef(false)
  useEffect(() => {
    if (hasNodes && !prevHadNodes.current) {
      // rAF + 延时双保险：等 ReactFlow 完成节点测量后再 fit（单次 rAF 可能早于测量）
      requestAnimationFrame(() => {
        void fitView({ padding: 0.2, duration: 150 })
      })
      const timer = window.setTimeout(() => {
        void fitView({ padding: 0.2, duration: 150 })
      }, 200)
      return () => window.clearTimeout(timer)
    }
    prevHadNodes.current = hasNodes
  }, [hasNodes, fitView])

  // 视口/侧栏变化后重新适配：移动端首次挂载时容器尺寸可能尚未稳定，单次 fitView 会裁掉两端节点。
  useEffect(() => {
    const el = canvasRef.current
    if (!el || !hasNodes) return
    let lastWidth = 0
    const observer = new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0)
      if (width <= 0 || Math.abs(width - lastWidth) < 24) return
      lastWidth = width
      requestAnimationFrame(() => {
        void fitView({ padding: 0.2, duration: 150 })
      })
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasNodes, fitView])
  const { t } = useTranslation('editor')

  const nodeTypes = useMemo(() => ({ atlasNode: AtlasNode }), [])

  // 待聚焦节点：选中并居中（measured 缺省 180×80、zoom 1.1、duration 300，照 ProblemsPanel）。
  // 图已加载但找不到节点时只打开图、清除请求、不报错（契约 E-6）；节点未就绪则随 nodes 变化重试。
  useEffect(() => {
    if (!pendingFocusNodeId) return
    const current = useEditorStore.getState().nodes
    const node = current.find((item) => item.id === pendingFocusNodeId)
    if (node) {
      selectNode(node.id)
      const width = node.measured?.width ?? 180
      const height = node.measured?.height ?? 80
      void setCenter(node.position.x + width / 2, node.position.y + height / 2, {
        zoom: 1.1,
        duration: 300,
      })
      clearFocusNode()
    } else if (current.length > 0) {
      clearFocusNode()
    }
  }, [pendingFocusNodeId, nodes, selectNode, setCenter, clearFocusNode])

  const routingEdgeLabels = useMemo(() => {
    const labels = new Map<string, string>()
    for (const node of nodes) {
      if (node.data.kind === 'condition') {
        for (const branch of node.data.config.branches ?? []) {
          if (branch.target) labels.set(`${node.id}->${branch.target}`, branch.label || branch.target)
        }
        if (node.data.config.defaultTarget) {
          labels.set(`${node.id}->${node.data.config.defaultTarget}`, t('canvas.branchDefault'))
        }
      } else if (node.data.kind === 'loop') {
        if (node.data.config.bodyTarget) {
          labels.set(`${node.id}->${node.data.config.bodyTarget}`, t('canvas.loopBody'))
        }
        if (node.data.config.exitTarget) {
          labels.set(`${node.id}->${node.data.config.exitTarget}`, t('canvas.loopExit'))
        }
      } else if (node.data.kind === 'parallel') {
        for (const branch of node.data.config.branches ?? []) {
          if (branch.target) labels.set(`${node.id}->${branch.target}`, branch.label || branch.target)
        }
      } else if (node.data.kind === 'human_approval') {
        if (node.data.config.approvedTarget) {
          labels.set(`${node.id}->${node.data.config.approvedTarget}`, t('canvas.approvalApproved'))
        }
        if (node.data.config.rejectedTarget) {
          labels.set(`${node.id}->${node.data.config.rejectedTarget}`, t('canvas.approvalRejected'))
        }
      }
    }
    return labels
  }, [nodes, t])

  const onDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
  }, [])

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      const kind = event.dataTransfer.getData(DND_MIME) as NodeKind
      if (!kind) return
      event.preventDefault()
      addNodeAt(kind, screenToFlowPosition({ x: event.clientX, y: event.clientY }))
    },
    [addNodeAt, screenToFlowPosition],
  )

  return (
    <div
      ref={canvasRef}
      className="canvas-panel"
      onDragOver={onDragOver}
      onDrop={onDrop}
      role="region"
      aria-label={t('canvas.regionLabel')}
    >
      <ReactFlow
        nodes={nodes.map((node: EditorNode) => ({ ...node, type: 'atlasNode' }))}
        nodeTypes={nodeTypes}
        edges={edges.map((edge) => {
          const branchLabel = routingEdgeLabels.get(`${edge.source}->${edge.target}`)
          return {
            ...edge,
            label: branchLabel,
            labelBgPadding: [6, 2] as [number, number],
            labelBgBorderRadius: 4,
            labelStyle: { fontSize: 11, fill: edgeColor },
            markerEnd: { type: MarkerType.ArrowClosed, color: edgeColor },
            style: { stroke: edgeColor },
          }
        })}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeClick={(_, node) => selectNode(node.id)}
        onPaneClick={() => selectNode(null)}
        fitView
        fitViewOptions={{ padding: 0.25 }}
        minZoom={0.2}
      >
        <Background />
        <Controls />
      </ReactFlow>
      <ProblemsPanel />
      {nodes.length === 0 && (
        <div className="canvas-empty">
          <div className="canvas-empty-icon">⊕</div>
          <div className="canvas-empty-hint">{t('canvas.emptyHint')}</div>
        </div>
      )}
    </div>
  )
}
