import { useEffect, useMemo, useState } from 'react'
import {
  Alert,
  App,
  Button,
  Card,
  Checkbox,
  Collapse,
  Drawer,
  Layout,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tabs,
  Typography,
  Input,
  Tag,
} from 'antd'
import { FlowCanvas } from '../components/canvas/FlowCanvas'
import { NodePanel } from '../components/nodePanel/NodePanel'
import { VariablesPanel } from '../components/variablePanel/VariablesPanel'
import { PropertyPanel } from '../components/propertyPanel/PropertyPanel'
import { GraphSettingsPanel } from '../components/graphSettings/GraphSettingsPanel'
import { DebugConsole } from '../components/debugConsole/DebugConsole'
import { FeedbackButton } from '../components/feedback/FeedbackButton'
import { DemoResetButton } from '../components/demo/DemoResetButton'
import { UserBadge } from '../components/UserBadge'
import { ApprovalCardGate } from '../components/approval/CardRenderer'
import { ReleaseModal } from '../components/release/ReleaseModal'
import { RolloutModal } from '../components/release/RolloutModal'
import { ShadowRunModal } from '../components/shadow/ShadowRunModal'
import { PromoteGuideModal } from '../components/promote/PromoteGuideModal'
import { roleCan, type Principal } from '../lib/auth'
import { useTranslation } from '../locales'
import { useEditorStore } from '../store/editorStore'
import { useValidationEngine } from '../lib/validation/useValidationEngine'
import { useValidationStore } from '../store/validationStore'
import { serializeGraph } from '../lib/graphSerializer'
import { toSteps } from '../lib/recordings'
import { resolveExpressionErrors } from '../lib/runtimeError'
import { RunGeneration } from '../lib/runGeneration'
import { isSubgraphInternal, subgraphPathPrefix, subgraphPathLabel } from '../lib/subgraphEvents'
import { parseGlobalsDraft } from '../lib/debugOverrides'
import {
  fieldsFromInputs,
  overrideFromFields,
  type ParamField,
} from '../lib/paramWizard'
import {
  buildInitialValues,
  buildParamFields,
  validateParamValues,
  type ParamField as TemplateParamField,
} from '../lib/templateParams'
import { FormRenderer } from '../lib/forms/FormRenderer'
import {
  templateParamsToMetaSchema,
  templateParamsToUiSchema,
} from '../lib/forms/templateParamSchema'
import {
  compileGraph,
  CompileValidationError,
  decideApproval,
  decideCardAction,
  createUserTemplate,
  deleteRecording,
  updateUserTemplate,
  deleteUserTemplate,
  exportTemplate,
  importTemplate,
  getGraph,
  getRecording,
  getTemplate,
  instantiateTemplate,
  listRecordings,
  listTemplates,
  listVersions,
  nlGenerate,
  type NLGenerateResult,
  replayRecording,
  touchTemplateUsage,
  updateRecording,
  saveGraph,
  saveGraphDraft,
  saveRecording,
  streamRun,
  resumeDebug,
  cancelActiveRun,
  DebugRunStoppedError,
  RunCancelledError,
  RunSupersededError,
  RunWaitTimeoutSuspendedError,
  type ApprovalRequest,
  type CompileResult,
  type DebugAction,
  type PausedFrame,
  type RecordingCase,
  type RecordingSummary,
  type ReplayReport,
  type ReplayRequestOptions,
  type RunEvent,
  type RunInputs,
  type RunResult,
  type TemplateDetail,
  type TemplateSummary,
  getHealth,
} from '../lib/apiClient'

const { Header, Sider, Content, Footer } = Layout
const { TextArea } = Input

/**
 * docs/28 §2.2/§2.3：把 TextArea 文本解析为顶层 JSON 对象；非法返回 ok:false 与
 * editor namespace 下的 i18n key（调用方经 t() 上屏，后端错误码 i18n 不在本批）。
 */
function parseInputsObject(
  text: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: 'error.inputsInvalidJson' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'error.inputsNotObject' }
  }
  return { ok: true, value: parsed as Record<string, unknown> }
}

const DEMO_ORDERS: Array<{ order_id: string; reason: string; amount: number }> = [
  { order_id: '12345', reason: '商品破损', amount: 299 },
  { order_id: '12346', reason: '不想要了', amount: 5000 },
  { order_id: '12347', reason: '商品有质量瑕疵', amount: 128 },
  { order_id: '12348', reason: '商家错发商品', amount: 460 },
  { order_id: '12349', reason: '尺寸不合适', amount: 899 },
]

export function Editor({
  principal,
  onLogout,
  onBack,
  initialGraphId,
  initialNodeId,
}: {
  principal: Principal
  onLogout: () => void
  /** UX 走查（2026-10-10）：编辑器此前无返回工作台入口，只能刷新页面。 */
  onBack: () => void
  /** 打包 ZS（docs/92 E-3）：反思「去修改」跳转时待打开的图 id；App 状态导航传入，无 router。 */
  initialGraphId?: string | null
  /** 打包 ZU（docs/94 E-6）：反思节点级定位，打开图后待选中并居中的 ai_decision 节点 id。 */
  initialNodeId?: string | null
}) {
  const { t } = useTranslation('editor')
  const { message } = App.useApp()
  const canOperate = roleCan(principal.role, 'operate')
  const canAdmin = roleCan(principal.role, 'administer')
  // docs/101 D59：演示面能力位——admin 且 demo_surface 开启时显示自助重置入口。
  const [demoSurface, setDemoSurface] = useState<boolean>(false)
  // docs/28 §3：调试暂停原因中文映射（含批 2 异常断点）；未知 reason 回退原值（后端枚举数据不译）。
  const reasonLabel = (reason: string): string =>
    t(`debug.reason.${reason}`, { defaultValue: reason })
  const nodes = useEditorStore((state) => state.nodes)
  const edges = useEditorStore((state) => state.edges)
  const variables = useEditorStore((state) => state.variables)
  const loadGraph = useEditorStore((state) => state.loadGraph)
  const requestFocusNode = useEditorStore((state) => state.requestFocusNode)
  const setNodeStatus = useEditorStore((state) => state.setNodeStatus)
  const resetRunStatuses = useEditorStore((state) => state.resetRunStatuses)
  const appendLog = useEditorStore((state) => state.appendLog)
  const setNlWarnings = useEditorStore((state) => state.setNlWarnings)
  const breakpoints = useEditorStore((state) => state.breakpoints)
  const graphSettings = useEditorStore((state) => state.graphSettings)

  // M4 批 2 ⑦：分层校验调度（L1 同步 / L2 防抖 / L3 idle），结果入 validationStore。
  useValidationEngine()

  // docs/101 D59：挂载时读 health 能力位，决定是否暴露「重置演示数据」入口。
  useEffect(() => {
    let cancelled = false
    getHealth()
      .then((health) => {
        if (!cancelled) setDemoSurface(health.demo_surface)
      })
      .catch(() => {
        // health 失败不阻塞编辑页；prod 档该端点可能 404，按钮自然不显示。
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 打包 ZS（docs/92 E-3）：反思「去修改」跳转时按 id 打开对应图（latest 草稿，只读）。
  // 打包 ZU（docs/94 E-6）：loadGraph 后若带节点 id，请求选中并居中（FlowCanvas 内消费）。
  useEffect(() => {
    if (!initialGraphId) return
    let cancelled = false
    getGraph(initialGraphId)
      .then((graph) => {
        if (cancelled) return
        loadGraph(graph)
        if (initialNodeId) requestFocusNode(initialNodeId)
        setDraftGraphId(initialGraphId)
        setPublishedRef(null)
        setRunTarget('draft')
      })
      .catch((error) => {
        if (!cancelled) appendLog(error instanceof Error ? error.message : String(error))
      })
    return () => {
      cancelled = true
    }
  }, [initialGraphId, initialNodeId, loadGraph, requestFocusNode, appendLog])

  // docs/61 §2.2：后端编译 422 的逐条诊断快照通道（Problems 面板消费）。
  const setServerIssues = useValidationStore((state) => state.setServerIssues)
  const clearServerIssues = useValidationStore((state) => state.clearServerIssues)

  const [exportOpen, setExportOpen] = useState(false)
  const [runOpen, setRunOpen] = useState(false)
  const [nlOpen, setNlOpen] = useState(false)
  // 侧栏在宽屏默认展开；1024–1439 只保留属性面板，窄屏改为抽屉，画布始终占满。
  const [leftSiderOpen, setLeftSiderOpen] = useState(() => window.innerWidth >= 1440)
  const [rightSiderOpen, setRightSiderOpen] = useState(() => window.innerWidth >= 1100)
  const [isMobileEditor, setIsMobileEditor] = useState(() => window.matchMedia('(max-width: 768px)').matches)
  const [templateOpen, setTemplateOpen] = useState(false)
  const [running, setRunning] = useState(false)
  const [nlLoading, setNlLoading] = useState(false)
  const [templates, setTemplates] = useState<TemplateSummary[]>([])
  const [templatesLoading, setTemplatesLoading] = useState(false)
  const [applyingTemplateId, setApplyingTemplateId] = useState<string | null>(null)
  const [templateError, setTemplateError] = useState<string | null>(null)
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false)
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null)
  const [saveTemplateName, setSaveTemplateName] = useState('')
  const [saveTemplateDescription, setSaveTemplateDescription] = useState('')
  const [saveTemplateBusy, setSaveTemplateBusy] = useState(false)
  const [saveTemplateError, setSaveTemplateError] = useState<string | null>(null)
  const [deletingTemplateId, setDeletingTemplateId] = useState<string | null>(null)
  const [templateImportOpen, setTemplateImportOpen] = useState(false)
  const [templateImportInput, setTemplateImportInput] = useState('')
  const [templateImportBusy, setTemplateImportBusy] = useState(false)
  const [templateImportError, setTemplateImportError] = useState<string | null>(null)
  const [exportingTemplateId, setExportingTemplateId] = useState<string | null>(null)
  const [templateParamOpen, setTemplateParamOpen] = useState(false)
  const [templateParamFields, setTemplateParamFields] = useState<TemplateParamField[]>([])
  const [templateParamValues, setTemplateParamValues] = useState<Record<string, unknown>>({})
  const [templateParamTemplate, setTemplateParamTemplate] = useState<TemplateDetail | null>(null)
  const [templateParamBusy, setTemplateParamBusy] = useState(false)
  // 打包 ZW：模板参数表单 Schema 驱动化（docs/105 §2.3）——schema/uiSchema 由声明派生，渲染走 FormRenderer。
  const templateParamSchema = useMemo(
    () => templateParamsToMetaSchema(templateParamTemplate?.params),
    [templateParamTemplate],
  )
  const templateParamUiSchema = useMemo(
    () => templateParamsToUiSchema(templateParamTemplate?.params),
    [templateParamTemplate],
  )
  const [runError, setRunError] = useState<string | null>(null)
  const [nlError, setNlError] = useState<string | null>(null)
  const [nlResult, setNlResult] = useState<NLGenerateResult | null>(null)
  const [compileResult, setCompileResult] = useState<CompileResult | null>(null)
  const [runResult, setRunResult] = useState<RunResult | null>(null)
  const [pendingApprovals, setPendingApprovals] = useState<
    Array<ApprovalRequest & { nodeId: string; subgraphPath?: string[] }>
  >([])
  const [approvalBusy, setApprovalBusy] = useState(false)
  const [approvalError, setApprovalError] = useState<string | null>(null)
  const [selectedOrderId, setSelectedOrderId] = useState('12345')
  const [nlPrompt, setNlPrompt] = useState(t('nl.defaultPrompt'))
  const [recordingOpen, setRecordingOpen] = useState(false)
  const [recordings, setRecordings] = useState<RecordingSummary[]>([])
  const [recordingsLoading, setRecordingsLoading] = useState(false)
  const [recordingError, setRecordingError] = useState<string | null>(null)
  const [caseName, setCaseName] = useState('')
  const [recordBusy, setRecordBusy] = useState(false)
  const [replayBusyId, setReplayBusyId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [reports, setReports] = useState<Record<string, ReplayReport>>({})
  // docs/28 §2.2：单用例回放 Mock 勾选 / 入参覆写草稿（per-case，一次性不落库）
  const [mockToolsById, setMockToolsById] = useState<Record<string, boolean>>({})
  const [overrideById, setOverrideById] = useState<Record<string, string>>({})
  // 04 §5.11 落码块：填空式参数化向导（每用例惰性拉完整 inputs，草稿仅本次会话）
  const [wizardOpenId, setWizardOpenId] = useState<string | null>(null)
  const [wizardLoadingId, setWizardLoadingId] = useState<string | null>(null)
  const [wizardFieldsById, setWizardFieldsById] = useState<
    Record<string, ParamField[]>
  >({})
  const [wizardErrorById, setWizardErrorById] = useState<
    Record<string, { errorKey: string; errorCode: 'not_a_number' | 'invalid_json' } | null>
  >({})
  // docs/28 §2.3：用例元信息编辑（仅 name/inputs）
  const [editingId, setEditingId] = useState<string | null>(null)
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editInputsText, setEditInputsText] = useState('')
  const [editError, setEditError] = useState<string | null>(null)
  const [savingEdit, setSavingEdit] = useState(false)
  // 打包 AT（docs/128）：用例 → 试教成图 / 操作指引。存成新流程后直接进画布，
  // 因为 promote 不落库（AT-D4），画布是这份草稿唯一的去处。
  const [promoteCase, setPromoteCase] = useState<{ id: string; name: string } | null>(null)
  const [pausedFrame, setPausedFrame] = useState<PausedFrame | null>(null)
  const [resumeBusy, setResumeBusy] = useState<DebugAction | null>(null)
  const [varFilter, setVarFilter] = useState('')
  // B 包（docs/27 §4.3）：暂停 Modal 内 globals 可编辑草稿，step/continue 浅合并写回。
  const [globalsDraft, setGlobalsDraft] = useState('')
  const [globalsError, setGlobalsError] = useState<string | null>(null)
  // 项目级审查发现 #6（docs/125 §3.4，U1382）：运行分代守门。发起新一运行即作废旧代
  // 并断开旧 SSE，旧运行的迟到帧/终帧/reject 一律不得写新运行状态。惰性 useState 持有
  // 每组件一个的稳定实例（ref 渲染期惰性初始化会触发 react(refs) 门）。
  const [runs] = useState(() => new RunGeneration())

  // 切换到新的暂停 token 时用最新只读快照预填草稿；编辑过程中不覆盖。
  const pausedToken = pausedFrame?.token
  useEffect(() => {
    const query = window.matchMedia('(max-width: 768px)')
    const onChange = (event: MediaQueryListEvent) => {
      setIsMobileEditor(event.matches)
      if (event.matches) {
        setLeftSiderOpen(false)
        setRightSiderOpen(false)
      }
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    if (pausedFrame) {
      setGlobalsDraft(JSON.stringify(pausedFrame.globals, null, 2))
      setGlobalsError(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pausedToken])
  const [releaseOpen, setReleaseOpen] = useState(false)
  const [rolloutOpen, setRolloutOpen] = useState(false)
  const [releaseGraphId, setReleaseGraphId] = useState<string | null>(null)
  const [rolloutGraphId, setRolloutGraphId] = useState<string | null>(null)
  const [shadowOpen, setShadowOpen] = useState(false)
  const [shadowGraphId, setShadowGraphId] = useState<string | null>(null)
  const [publishedRef, setPublishedRef] = useState<{ id: string; versions: number[] } | null>(null)
  const [draftGraphId, setDraftGraphId] = useState<string | null>(null)
  const [runTarget, setRunTarget] = useState<'draft' | number>('draft')
  const [releaseBusy, setReleaseBusy] = useState(false)

  const graphJson = JSON.stringify(serializeGraph(nodes, edges, variables, breakpoints, graphSettings), null, 2)

  async function compileAndRun(shouldRecord = false, debugMode = false) {
    // U1382：本次尝试独占当代；上一运行（含暂停中未关的 SSE）立即作废并断连，
    // 其迟到帧/终帧/reject 全部经 isCurrent 守门丢弃，不写新运行状态。
    const { generation, signal } = runs.next()
    const order = DEMO_ORDERS.find((item) => item.order_id === selectedOrderId)
    const inputs: RunInputs | undefined = order
      ? { order_id: order.order_id, reason: order.reason, amount: order.amount }
      : undefined
    const debugRequest = debugMode
      ? {
          breakpoints: Object.entries(breakpoints)
            .filter(([nodeId]) => nodes.some((node) => node.id === nodeId))
            .map(([node_id, breakpoint]) => {
              const expression = breakpoint.expression?.trim()
              const logMessage = breakpoint.logMessage?.trim()
              return {
                node_id,
                ...(expression ? { expression } : {}),
                ...(breakpoint.hitCount && breakpoint.hitCount >= 1
                  ? { hitCount: breakpoint.hitCount }
                  : {}),
                ...(logMessage ? { logMessage } : {}),
                ...(breakpoint.onException ? { onException: true } : {}),
              }
            }),
        }
      : undefined
    setRunning(true)
    // U1382：新一运行接管全部进行态；录制 spinner 按本次意图置位——普通运行取代旧录制
    // 运行时由此清掉旧 spinner，旧 run 的 finally 按分代守门不再无条件清除。
    setRecordBusy(shouldRecord)
    setRunError(null)
    setCompileResult(null)
    // 每次尝试都从零开始：上一轮的后端编译诊断不得残留（docs/61 §2.2）。
    clearServerIssues()
    setRunResult(null)
    setPendingApprovals([])
    setApprovalError(null)
    setPausedFrame(null)
    setResumeBusy(null)
    setVarFilter('')
    resetRunStatuses()
    const collected: RunEvent[] = []
    try {
      const serialized = serializeGraph(nodes, edges, variables, breakpoints, graphSettings)
      const pinnedVersion = runTarget === 'draft' ? undefined : runTarget
      let graphId: string
      if (pinnedVersion !== undefined && publishedRef) {
        graphId = publishedRef.id
        appendLog(t('log.runPublished', { graphId, version: pinnedVersion }))
      } else if (draftGraphId) {
        // 同一画布复用稳定 graph id：PUT 覆盖草稿、不新建图，录制用例与发布门禁才能匹配本图
        await saveGraphDraft(draftGraphId, serialized)
        // U1382：等待期间已被新一运行取代，旧 run 的编译/日志/SSE 全部作废（断连不取消，
        // 已发出的 HTTP 由后端自行收尾）。
        if (!runs.isCurrent(generation)) return
        graphId = draftGraphId
        appendLog(t('log.draftUpdated', { graphId }))
        const compiled = await compileGraph(graphId)
        if (!runs.isCurrent(generation)) return
        setCompileResult(compiled)
        appendLog(t('log.compileSuccess', { entrypoints: compiled.entrypoints.join(', ') }))
      } else {
        const saved = await saveGraph(serialized)
        if (!runs.isCurrent(generation)) return
        graphId = saved.id
        setDraftGraphId(graphId)
        appendLog(t('log.graphSaved', { graphId }))
        const compiled = await compileGraph(graphId)
        if (!runs.isCurrent(generation)) return
        setCompileResult(compiled)
        appendLog(t('log.compileSuccess', { entrypoints: compiled.entrypoints.join(', ')}))
      }
      const executed = await streamRun(
        graphId,
        inputs,
        (event) => {
        // U1382 分代守门：旧运行迟到帧（含终帧）直接丢弃。
        if (!runs.isCurrent(generation)) return
        collected.push(event)
        if (event.type === 'paused') {
          setNodeStatus(event.node_id, 'paused')
          setPausedFrame(event)
          setResumeBusy(null)
          setVarFilter('')
          appendLog(
            t('log.paused', {
              prefix: subgraphPathPrefix(event.subgraphPath),
              node: event.node_id,
              reason: reasonLabel(event.reason),
            }),
          )
        } else if (event.type === 'stopped') {
          setPausedFrame(null)
          setNodeStatus(event.node_id, 'idle')
        } else if (event.type === 'cancelled') {
          // 普通流急停终帧：复位暂停态；提示语在 catch RunCancelledError 统一记，避免重复。
          setPausedFrame(null)
        } else if (event.type === 'superseded') {
          // 打包 O（docs/69 §1 D-2）：本进程让位终帧；复位暂停态、提示语在 catch 统一记。
          setPausedFrame(null)
        } else if (event.type === 'debug_log') {
          const logPrefix = subgraphPathPrefix(event.subgraphPath)
          appendLog(
            t('log.logBreakpoint', {
              prefix: logPrefix,
              node: event.node_id,
              hits: event.hits,
              message: event.message,
            }),
          )
        } else if (event.type === 'node_start') {
          // A 包（docs/27 §3.3）：子图内部节点事件带 subgraphPath，日志加路径前缀，
          // 不写父图节点状态表（父 subgraph 节点由其自身无路径事件驱动高亮）。
          const startPath = event.subgraphPath ?? []
          const startInSubgraph = isSubgraphInternal(event.subgraphPath)
          const startPrefix = subgraphPathPrefix(event.subgraphPath)
          if (!startInSubgraph) setNodeStatus(event.node_id, 'running')
          appendLog(t('log.nodeStart', { prefix: startPrefix, node: event.node_id }))
          if (event.approval) {
            const approval = event.approval
            setPendingApprovals((items) => [
              ...items,
              { ...approval, nodeId: event.node_id, subgraphPath: startPath },
            ])
            appendLog(
              t('approval.waitingLog', {
                prefix: startPrefix,
                node: event.node_id,
                summary: approval.summary,
              }),
            )
          }
        } else if (event.type === 'node_end') {
          const endInSubgraph = isSubgraphInternal(event.subgraphPath)
          const endPrefix = subgraphPathPrefix(event.subgraphPath)
          if (!endInSubgraph) setNodeStatus(event.node_id, 'completed')
          const output = event.output as {
            decision?: { action?: string }
            branch?: string
            mode?: string
            iterations?: number
            exitReason?: string | null
            expression_errors?: string[]
            expressionErrorCodes?: string[]
            expressionErrorParams?: Array<Record<string, unknown>>
            target?: string
            status?: string
            durationSeconds?: number
            resolvedBy?: string
            graphId?: string
            error?: string
            branches?: Array<{ label: string; target: string; status: string; error: string }>
            action_status?: string
            result?: { status?: unknown; code?: string; message?: string }
          }
          // A 包：子图内部节点只记带路径前缀的日志，不进入父图节点的富模式渲染；
          // 子图内审批仍要消除其 pending Modal（按内部 node_id 匹配）。
          if (endInSubgraph) {
            if (output?.mode === 'human_approval') {
              const subHumanDecision = output.decision as unknown as 'approved' | 'rejected'
              const subDecisionLabel =
                subHumanDecision === 'approved'
                  ? t('approval.decisionApproved')
                  : t('approval.decisionRejected')
              const subSourceLabel =
                {
                  human: t('approval.sourceHuman'),
                  timeout: t('approval.sourceTimeout'),
                  input: t('approval.sourceInput'),
                }[output.resolvedBy ?? ''] ?? output.resolvedBy
              appendLog(
                t('approval.resultLog', {
                  prefix: endPrefix,
                  node: event.node_id,
                  decision: subDecisionLabel,
                  source: subSourceLabel,
                  target: output.target,
                }),
              )
              setPendingApprovals((items) => items.filter((item) => item.nodeId !== event.node_id))
              setApprovalError(null)
            } else {
              appendLog(t('log.nodeComplete', { prefix: endPrefix, node: event.node_id }))
            }
            return
          }
          const decision = output?.decision
          if (output?.mode === 'human_approval') {
            const humanDecision = output.decision as unknown as 'approved' | 'rejected'
            const decisionText =
              humanDecision === 'approved'
                ? t('approval.decisionApproved')
                : t('approval.decisionRejected')
            const sourceText =
              {
                human: t('approval.sourceHuman'),
                timeout: t('approval.sourceTimeout'),
                input: t('approval.sourceInput'),
              }[output.resolvedBy ?? ''] ?? output.resolvedBy
            appendLog(
              t('approval.resultLog', {
                prefix: '',
                node: event.node_id,
                decision: decisionText,
                source: sourceText,
                target: output.target,
              }),
            )
            setPendingApprovals((items) => items.filter((item) => item.nodeId !== event.node_id))
            setApprovalError(null)
          } else if (decision?.action) {
            appendLog(t('log.decision', { node: event.node_id, action: decision.action }))
          } else if (output?.branch) {
            const branchText =
              output.branch === '__default__' ? t('log.branchDefault') : output.branch
            appendLog(
              t('log.branch', { node: event.node_id, branch: branchText, target: output.target }),
            )
            // 打包 BI（docs/14 D54 闭合）：condition 的表达式诊断按三数组本地化落日志
            // （此前 condition 的 expression_errors 在任何 UI 都不可见）；分支前缀由
            // 前端组装（params.branch 是数据不是错误答案的一部分），per-code 模板不动。
            if (output.expression_errors?.length) {
              const branchParams = Array.isArray(output.expressionErrorParams)
                ? output.expressionErrorParams
                : []
              resolveExpressionErrors(
                output.expressionErrorCodes,
                output.expression_errors,
                output.expressionErrorParams,
              ).forEach((detail, index) => {
                const label = branchParams[index]?.branch
                appendLog(
                  t('log.conditionBranchError', {
                    node: event.node_id,
                    branch: typeof label === 'string' && label ? label : '—',
                    detail,
                  }),
                )
              })
            }
          } else if (output?.mode === 'parallel') {
            if (output.status === 'running') {
              appendLog(
                t('log.parallelStarted', {
                  node: event.node_id,
                  count: output.branches?.length ?? 0,
                }),
              )
            } else if (output.status === 'failed') {
              const failed = (output.branches ?? []).filter((branch) => branch.status === 'failed')
              const detail = failed.map((branch) => `${branch.label}（${branch.error}）`).join('，')
              appendLog(
                t('log.parallelFailed', {
                  node: event.node_id,
                  count: failed.length,
                  detail,
                }),
              )
            } else {
              appendLog(t('log.parallelAllOk', { node: event.node_id }))
            }
          } else if (output?.mode === 'while') {
            if (output.exitReason === null) {
              appendLog(
                t('log.loopContinue', {
                  node: event.node_id,
                  iterations: output.iterations,
                  target: output.target,
                }),
              )
            } else {
              const loopReasonText =
                {
                  condition_false: t('log.loopReasonConditionFalse'),
                  max_iterations: t('log.loopReasonMaxIterations'),
                  expression_error: t('log.loopReasonExpressionError'),
                }[output.exitReason ?? ''] ?? output.exitReason
              appendLog(
                t('log.loopExit', {
                  node: event.node_id,
                  reason: loopReasonText,
                  iterations: output.iterations,
                  target: output.target,
                }),
              )
              // docs/60 G1：表达式错误退出时，按 expressionErrorCodes 解析当前语言明细；
              // 无码条目回退后端中文 expression_errors（不泄漏 i18n key）。
              // docs/14 D53 的 ②：等长的 expressionErrorParams 带上插值所需的 params
              // （旧持久化结果没有这个键，缺位时 resolveRuntimeError 自己回退原文）。
              if (output.exitReason === 'expression_error') {
                resolveExpressionErrors(
                  output.expressionErrorCodes,
                  output.expression_errors,
                  output.expressionErrorParams,
                ).forEach((detail) => {
                  if (detail) appendLog(`  ${detail}`)
                })
              }
            }
          } else if (output?.mode === 'wait') {
            appendLog(
              t('log.waitDone', { node: event.node_id, seconds: output.durationSeconds }),
            )
          } else if (output?.mode === 'subgraph') {
            if (output.status === 'failed') {
              appendLog(
                t('log.subgraphFailed', {
                  node: event.node_id,
                  graphId: output.graphId,
                  error: output.error ?? t('log.unknownError'),
                }),
              )
            } else {
              appendLog(
                t('log.subgraphOk', { node: event.node_id, graphId: output.graphId }),
              )
            }
          } else if (output?.action_status) {
            if (output.action_status === 'SUCCESS') {
              const httpStatus =
                typeof output.result?.status === 'number'
                  ? t('log.toolHttpStatus', { status: output.result.status })
                  : ''
              appendLog(t('log.toolSuccess', { node: event.node_id, http: httpStatus }))
            } else {
              appendLog(
                t('log.toolFailed', {
                  node: event.node_id,
                  code: output.result?.code ?? 'UNKNOWN',
                  message: output.result?.message ?? '',
                }),
              )
            }
          } else {
            appendLog(t('log.rootComplete', { node: event.node_id }))
          }
        } else if (event.type === 'state_changed') {
          // 打包 AL（docs/123 §2.3）：状态机迁移日志。
          appendLog(
            t('log.stateChanged', {
              node: event.node_id,
              objectRef: event.objectRef,
              from: event.from,
              to: event.to,
              event: event.event,
            }),
          )
        } else if (event.type === 'healing') {
          // 打包 AL（docs/123 §2.2）：自愈尝试日志。
          appendLog(
            t('log.healing', {
              node: event.node_id,
              attempt: event.attempt,
              verdict: String(event.verdict),
              continue: String(event.continue),
            }),
          )
        } else if (event.type === 'global_error') {
          // 打包 AL（docs/123 §2.1）：图级异常降级日志；escalate 附带审批请求。
          appendLog(
            t('log.globalError', {
              node: event.node_id,
              code: event.code,
              detail: event.detail,
            }),
          )
          if (event.approval) {
            setPendingApprovals((items) => [
              ...items,
              { ...event.approval!, nodeId: event.node_id, subgraphPath: [] },
            ])
            appendLog(
              t('approval.waitingLog', {
                prefix: '',
                node: event.node_id,
                summary: event.approval.summary,
              }),
            )
          }
        }
      },
        debugRequest,
        pinnedVersion !== undefined ? { releaseVersion: pinnedVersion } : undefined,
        signal,
      )
      // U1382：等待期间已被新一运行取代，旧运行终帧后的一切收尾（含录制落库）作废。
      if (!runs.isCurrent(generation)) return
      const toolOutputs = Object.values(executed.outputs).filter(
        (output): output is { result?: { status?: string } } =>
          typeof output === 'object' && output !== null && 'result' in output,
      )
      const finalStatus = toolOutputs.find((output) => output.result?.status)?.result?.status
      appendLog(t('log.runComplete', { status: finalStatus ?? executed.status }))
      message.success(t('log.runComplete', { status: finalStatus ?? executed.status }))
      setRunResult(executed)
      setPausedFrame(null)
      setRunOpen(true)
      if (shouldRecord) {
        const now = new Date().toLocaleString()
        const name = caseName.trim() || t('recording.defaultName', { graphId, time: now })
        const savedCase = await saveRecording({
          name,
          graph_id: graphId,
          inputs: inputs ?? null,
          steps: toSteps(collected),
          status: executed.status,
          rng_seed: executed.rng_seed,
        })
        appendLog(
          t('recording.saved', { id: savedCase.id, steps: savedCase.steps.length }),
        )
        setRecordings(await listRecordings())
        setCaseName(t('recording.defaultNameTime', { time: now }))
      }
    } catch (error) {
      // U1382：旧运行被新一运行取代后，其 reject（fetch abort 的 AbortError 或任何迟到的
      // 业务错误）一律静默——不弹错误、不写日志、不动新运行状态。
      if (!runs.isCurrent(generation)) return
      if (error instanceof DOMException && error.name === 'AbortError') return
      if (error instanceof DebugRunStoppedError) {
        appendLog(t('log.stopped', { node: error.nodeId }))
      } else       if (error instanceof RunCancelledError) {
        appendLog(t('log.cancelled', { node: error.nodeId }))
      } else if (error instanceof RunSupersededError) {
        appendLog(t('log.superseded', { node: error.nodeId }))
      } else if (error instanceof RunWaitTimeoutSuspendedError) {
        // docs/136 打包 BS：挂起节点超时保持挂起——run 未终态，日志提示待决即可。
        appendLog(t('log.waitTimeoutSuspended', { node: error.nodeId }))
      } else {
        const message = error instanceof Error ? error.message : String(error)
        setRunError(message)
        if (shouldRecord) setRecordingError(message)
        appendLog(t('log.runFailed', { message }))
        // docs/61 §2.2：编译/保存 422 额外带逐条可定位诊断，进 Problems 面板；
        // 上方 message 仍是后端错误拼成的单串，日志与 toast 形状零变化。
        if (error instanceof CompileValidationError) setServerIssues(error.issues)
      }
    } finally {
      // U1382：旧运行收尾不得清掉新运行的进行态/暂停态；非当代一律不写状态。
      if (runs.isCurrent(generation)) {
        setRunning(false)
        setRecordBusy(false)
        setResumeBusy(null)
        setPausedFrame(null)
      }
    }
  }

  async function ensureGraphId(): Promise<string> {
    const current = serializeGraph(nodes, edges, variables, breakpoints, graphSettings)
    if (draftGraphId) {
      await saveGraphDraft(draftGraphId, current)
      appendLog(t('log.draftUpdated', { graphId: draftGraphId }))
      return draftGraphId
    }
    const saved = await saveGraph(current)
    setDraftGraphId(saved.id)
    setPublishedRef((prev) => prev ?? { id: saved.id, versions: [] })
    appendLog(t('log.graphSaved', { graphId: saved.id }))
    return saved.id
  }

  async function openRelease() {
    setReleaseBusy(true)
    try {
      setReleaseGraphId(await ensureGraphId())
      setReleaseOpen(true)
    } catch (error) {
      setRunError(error instanceof Error ? error.message : String(error))
    } finally {
      setReleaseBusy(false)
    }
  }

  async function openRollout() {
    setReleaseBusy(true)
    try {
      const id = await ensureGraphId()
      setDraftGraphId(id)
      setPublishedRef({ id, versions: await listVersions(id) })
      setRolloutGraphId(id)
      setRolloutOpen(true)
    } catch (error) {
      setRunError(error instanceof Error ? error.message : String(error))
    } finally {
      setReleaseBusy(false)
    }
  }

  async function openShadow() {
    setReleaseBusy(true)
    try {
      setShadowGraphId(await ensureGraphId())
      setShadowOpen(true)
    } catch (error) {
      setRunError(error instanceof Error ? error.message : String(error))
    } finally {
      setReleaseBusy(false)
    }
  }

  const onPublished = (version: number) => {
    const id = draftGraphId ?? publishedRef?.id
    if (!id) return
    setPublishedRef((prev) => {
      const base = prev && prev.id === id ? prev.versions : []
      return { id, versions: [...new Set([...base, version])].sort((a, b) => a - b) }
    })
  }

  async function generateDraft() {
    setNlLoading(true)
    setNlError(null)
    try {
      const result = await nlGenerate(nlPrompt)
      const { graph, paramWarnings } = result
      loadGraph(graph)
      setDraftGraphId(null)
      setPublishedRef(null)
      setRunTarget('draft')
      // loadGraph 会清空警告，故在其后写入；M3 表单化后按节点归到 params 根（04 §4.10）
      setNlWarnings(paramWarnings ?? [])
      setNlResult(result)
      paramWarnings?.forEach((warning) =>
        appendLog(t('nl.paramWarning', { warning })),
      )
    } catch (error) {
      setNlError(error instanceof Error ? error.message : String(error))
    } finally {
      setNlLoading(false)
    }
  }

  async function openTemplateBrowser() {
    setTemplateOpen(true)
    setTemplateError(null)
    setTemplatesLoading(true)
    try {
      setTemplates(await listTemplates())
    } catch (error) {
      setTemplateError(error instanceof Error ? error.message : String(error))
    } finally {
      setTemplatesLoading(false)
    }
  }

  async function exportTemplatePackage(templateId: string, name: string) {
    setExportingTemplateId(templateId)
    try {
      const { filename, packageText } = await exportTemplate(templateId)
      const blob = new Blob([packageText], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
      URL.revokeObjectURL(url)
      appendLog(t('template.exported', { name }))
    } catch (error) {
      appendLog(t('template.exportFailed', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setExportingTemplateId(null)
    }
  }

  async function importTemplatePackage() {
    const input = templateImportInput.trim()
    if (!input) {
      setTemplateImportError(t('template.nameRequired'))
      return
    }
    setTemplateImportBusy(true)
    setTemplateImportError(null)
    try {
      let payload: { package: unknown } | { url: string }
      if (input.startsWith('https://')) {
        payload = { url: input }
      } else {
        let parsed: unknown
        try {
          parsed = JSON.parse(input)
        } catch {
          setTemplateImportError(t('template.importInvalidJson'))
          return
        }
        payload = { package: parsed }
      }
      const created = await importTemplate(payload)
      appendLog(t('template.imported', { name: created.name }))
      setTemplateImportOpen(false)
      setTemplateImportInput('')
      setTemplates([])
    } catch (error) {
      setTemplateImportError(error instanceof Error ? error.message : String(error))
    } finally {
      setTemplateImportBusy(false)
    }
  }

  async function removeTemplate(templateId: string) {
    setDeletingTemplateId(templateId)
    setTemplateError(null)
    try {
      await deleteUserTemplate(templateId)
      setTemplates((current) => current.filter((template) => template.id !== templateId))
    } catch (error) {
      setTemplateError(error instanceof Error ? error.message : String(error))
    } finally {
      setDeletingTemplateId(null)
    }
  }

  function openSaveTemplate() {
    setEditingTemplateId(null)
    setSaveTemplateOpen(true)
    setSaveTemplateName('')
    setSaveTemplateDescription('')
    setSaveTemplateError(null)
  }

  function openEditTemplate(template: TemplateSummary) {
    setEditingTemplateId(template.id)
    setSaveTemplateOpen(true)
    setSaveTemplateName(template.name)
    setSaveTemplateDescription(template.description)
    setSaveTemplateError(null)
  }

  async function saveAsTemplate() {
    const name = saveTemplateName.trim()
    if (!name) {
      setSaveTemplateError(t('template.nameRequired'))
      return
    }
    setSaveTemplateBusy(true)
    setSaveTemplateError(null)
    const graph = serializeGraph(nodes, edges, variables, breakpoints, graphSettings)
    try {
      if (editingTemplateId) {
        await updateUserTemplate(editingTemplateId, {
          name,
          description: saveTemplateDescription,
          graph,
        })
        appendLog(t('template.updated', { name }))
      } else {
        await createUserTemplate({
          name,
          description: saveTemplateDescription,
          graph,
        })
        appendLog(t('template.saved', { name }))
      }
      setSaveTemplateOpen(false)
      setTemplates([])
    } catch (error) {
      setSaveTemplateError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaveTemplateBusy(false)
    }
  }

  async function applyTemplate(templateId: string) {
    setApplyingTemplateId(templateId)
    setTemplateError(null)
    try {
      const detail = await getTemplate(templateId)
      const paramEntries = Object.entries(detail.params ?? {})
      if (paramEntries.length > 0) {
        // 参数化向导（docs/97 §3.4）：先弹参数表单，instantiate 后整画布替换
        const fields = buildParamFields(detail.params ?? {})
        setTemplateParamFields(fields)
        setTemplateParamValues(buildInitialValues(fields))
        setTemplateParamTemplate(detail)
        setTemplateParamOpen(true)
      } else {
        await finishApplyTemplate(detail)
      }
    } catch (error) {
      setTemplateError(error instanceof Error ? error.message : String(error))
    } finally {
      setApplyingTemplateId(null)
    }
  }

  async function finishApplyTemplate(detail: TemplateDetail) {
    loadGraph(detail.graph)
    setDraftGraphId(null)
    setPublishedRef(null)
    setRunTarget('draft')
    appendLog(t('template.loaded', { name: detail.name, id: detail.id }))
    setTemplateOpen(false)
    if (detail.source === 'user') {
      try {
        await touchTemplateUsage(detail.id)
        setTemplates(await listTemplates())
      } catch {
        // 计数失败不阻断加载
      }
    }
  }

  async function submitTemplateParams() {
    if (!templateParamTemplate) return
    const errors = validateParamValues(templateParamFields, templateParamValues)
    if (errors.length > 0) {
      setTemplateError(errors.join('；'))
      return
    }
    setTemplateParamBusy(true)
    setTemplateError(null)
    try {
      const result = await instantiateTemplate(templateParamTemplate.id, templateParamValues)
      loadGraph(result.graph)
      setDraftGraphId(null)
      setPublishedRef(null)
      setRunTarget('draft')
      appendLog(
        t('template.paramsApplied', {
          name: templateParamTemplate.name,
          version: result.template.version,
        }),
      )
      setTemplateParamOpen(false)
      setTemplateOpen(false)
      try {
        await touchTemplateUsage(templateParamTemplate.id)
        setTemplates(await listTemplates())
      } catch {
        // 计数失败不阻断
      }
    } catch (error) {
      setTemplateError(error instanceof Error ? error.message : String(error))
    } finally {
      setTemplateParamBusy(false)
    }
  }

  async function openRecordings() {
    setRecordingOpen(true)
    setRecordingError(null)
    if (!caseName) setCaseName(t('recording.defaultNameTime', { time: new Date().toLocaleString() }))
    setRecordingsLoading(true)
    try {
      setRecordings(await listRecordings())
    } catch (error) {
      setRecordingError(error instanceof Error ? error.message : String(error))
    } finally {
      setRecordingsLoading(false)
    }
  }

  async function recordCurrentRun() {
    setRecordingError(null)
    setRecordBusy(true)
    await compileAndRun(true)
  }

  async function runReplay(
    caseId: string,
    wizardOverride?: Record<string, unknown>,
  ) {
    setRecordingError(null)
    setReplayBusyId(caseId)
    try {
      const body: ReplayRequestOptions = {}
      if (mockToolsById[caseId]) body.mock_tools = true
      let merged: Record<string, unknown> = {}
      const overrideText = (overrideById[caseId] ?? '').trim()
      if (overrideText) {
        const parsed = parseInputsObject(overrideText)
        if (!parsed.ok) {
          setRecordingError(t(parsed.error))
          return
        }
        merged = parsed.value
      }
      // 04 §5.11：向导组装值与 TextArea 手写覆写浅合并，向导值优先。
      if (wizardOverride) merged = { ...merged, ...wizardOverride }
      if (Object.keys(merged).length > 0) {
        body.inputs_override = merged as RunInputs
      }
      const report = await replayRecording(caseId, body)
      setReports((prev) => ({ ...prev, [caseId]: report }))
    } catch (error) {
      setRecordingError(error instanceof Error ? error.message : String(error))
    } finally {
      setReplayBusyId(null)
    }
  }

  async function openPromotedDraft(graphId: string) {
    try {
      const graph = await getGraph(graphId)
      loadGraph(graph)
      setDraftGraphId(graphId)
      setPublishedRef(null)
      setRunTarget('draft')
      appendLog(t('promote.saved', { graphId }))
    } catch (error) {
      appendLog(error instanceof Error ? error.message : String(error))
    }
  }

  async function toggleWizard(rec: RecordingSummary) {
    setRecordingError(null)
    if (wizardOpenId === rec.id) {
      setWizardOpenId(null)
      return
    }
    setWizardOpenId(rec.id)
    if (wizardFieldsById[rec.id]) return
    setWizardLoadingId(rec.id)
    try {
      const full: RecordingCase = await getRecording(rec.id)
      setWizardFieldsById((prev) => ({
        ...prev,
        [rec.id]: fieldsFromInputs((full.inputs ?? {}) as Record<string, unknown>),
      }))
    } catch (error) {
      setRecordingError(error instanceof Error ? error.message : String(error))
      setWizardOpenId(null)
    } finally {
      setWizardLoadingId(null)
    }
  }

  function updateWizardDraft(caseId: string, key: string, draft: string) {
    setWizardFieldsById((prev) => ({
      ...prev,
      [caseId]: (prev[caseId] ?? []).map((field) =>
        field.key === key ? { ...field, draft } : field,
      ),
    }))
    setWizardErrorById((prev) => ({ ...prev, [caseId]: null }))
  }

  async function runWizardReplay(caseId: string) {
    const result = overrideFromFields(wizardFieldsById[caseId] ?? [])
    if (!result.ok || !result.value) {
      setWizardErrorById((prev) => ({
        ...prev,
        [caseId]: { errorKey: result.errorKey ?? '', errorCode: result.errorCode ?? 'invalid_json' },
      }))
      return
    }
    await runReplay(caseId, result.value)
  }

  // docs/28 §2.3：展开编辑并拉完整用例预填 name/inputs（列表投影不含 inputs）
  async function openEdit(rec: RecordingSummary) {
    setRecordingError(null)
    setEditError(null)
    setEditingId(rec.id)
    setEditName(rec.name)
    setEditInputsText('')
    setLoadingEditId(rec.id)
    try {
      const full: RecordingCase = await getRecording(rec.id)
      setEditName(full.name)
      setEditInputsText(JSON.stringify(full.inputs ?? {}, null, 2))
    } catch (error) {
      setEditError(error instanceof Error ? error.message : String(error))
    } finally {
      setLoadingEditId(null)
    }
  }

  function cancelEdit() {
    setEditingId(null)
    setEditError(null)
  }

  async function saveEdit(caseId: string) {
    setEditError(null)
    const patch: { name?: string; inputs?: RunInputs } = {}
    const name = editName.trim()
    if (name) patch.name = name
    const inputsText = editInputsText.trim()
    if (inputsText) {
      const parsed = parseInputsObject(inputsText)
      if (!parsed.ok) {
        setEditError(t(parsed.error))
        return
      }
      patch.inputs = parsed.value as RunInputs
    }
    if (!patch.name && !patch.inputs) {
      setEditError(t('recording.editRequired'))
      return
    }
    setSavingEdit(true)
    try {
      await updateRecording(caseId, patch)
      setRecordings(await listRecordings())
      setEditingId(null)
    } catch (error) {
      setEditError(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingEdit(false)
    }
  }

  async function removeRecording(caseId: string) {
    setRecordingError(null)
    setDeletingId(caseId)
    try {
      await deleteRecording(caseId)
      setRecordings(await listRecordings())
      setReports((prev) => {
        const next = { ...prev }
        delete next[caseId]
        return next
      })
    } catch (error) {
      setRecordingError(error instanceof Error ? error.message : String(error))
    } finally {
      setDeletingId(null)
    }
  }

  const currentApproval = pendingApprovals[0] ?? null

  async function resolveCurrentApproval(decision: 'approved' | 'rejected') {
    if (!currentApproval) return
    setApprovalBusy(true)
    setApprovalError(null)
    try {
      await decideApproval(currentApproval.token, decision)
      setPendingApprovals((items) => items.filter((item) => item.token !== currentApproval.token))
    } catch (error) {
      // 409：等待期间已超时自动决策；404：已被 reset 清理——保留弹窗供确认关闭
      setApprovalError(error instanceof Error ? error.message : String(error))
    } finally {
      setApprovalBusy(false)
    }
  }

  async function resolveCurrentCard(actionId: string, form: Record<string, string>) {
    if (!currentApproval) return
    setApprovalBusy(true)
    setApprovalError(null)
    try {
      await decideCardAction(currentApproval.token, actionId, form)
      setPendingApprovals((items) => items.filter((item) => item.token !== currentApproval.token))
    } catch (error) {
      // 同 resolveCurrentApproval：409 已超时决策 / 404 已清理，保留弹窗供确认关闭
      setApprovalError(error instanceof Error ? error.message : String(error))
    } finally {
      setApprovalBusy(false)
    }
  }

  function dismissCurrentApproval() {
    if (!currentApproval) return
    setApprovalError(null)
    setPendingApprovals((items) => items.filter((item) => item.token !== currentApproval.token))
  }

  function parseGlobalsOverride(): Record<string, unknown> | null {
    const result = parseGlobalsDraft(globalsDraft)
    if (!result.ok) {
      setGlobalsError(result.error)
      return null
    }
    setGlobalsError(null)
    return result.value
  }

  async function resumeCurrentDebug(action: DebugAction) {
    const frame = pausedFrame
    if (!frame) return
    let globals: Record<string, unknown> | undefined
    if (action !== 'stop') {
      const parsed = parseGlobalsOverride()
      if (parsed === null) return // JSON/键名校验未过，不发请求（后端会再校验一次）
      globals = parsed
    }
    setResumeBusy(action)
    try {
      await resumeDebug(frame.token, action, globals)
    } catch (error) {
      appendLog(
        t('log.resumeFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      setResumeBusy(null)
    }
  }

  // B 包（docs/27 §4.1）协作式急停：调试暂停中走 stop；普通在途运行调 cancel 端点，
  // 下一节点边界生效，不在 wait/approval/tool 阻塞中点强杀。
  async function handleEmergencyStop() {
    if (pausedFrame) {
      await resumeCurrentDebug('stop')
      return
    }
    const activeGraphId = draftGraphId ?? publishedRef?.id
    if (!activeGraphId) {
      appendLog(t('log.noActiveRun'))
      return
    }
    try {
      const cancelled = await cancelActiveRun(activeGraphId)
      if (cancelled) {
        appendLog(t('log.stopRequested', { runId: cancelled.runId }))
      } else {
        appendLog(t('log.noActiveRunMaybeEnded'))
      }
    } catch (error) {
      appendLog(
        t('log.stopFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }

  const sidePanelTabs = (
    <Tabs
      defaultActiveKey="nodes"
      style={{ height: '100%' }}
      items={[
        { key: 'nodes', label: t('tabs.nodes'), children: <NodePanel /> },
        { key: 'variables', label: t('tabs.variables'), children: <VariablesPanel /> },
        { key: 'graph', label: t('tabs.graphSettings'), children: <GraphSettingsPanel /> },
      ]}
    />
  )

  return (
    <Layout className="editor-layout">
      <Header className="editor-header">
        <Space align="center" wrap className="editor-context">
          <Button onClick={onBack}>← {t('common:button.back')}</Button>
          <Typography.Title level={3} style={{ margin: 0 }}>
            {t('header.title')}
          </Typography.Title>
          <Button
            className="editor-side-toggle"
            aria-expanded={leftSiderOpen}
            aria-controls="editor-left-panel"
            onClick={() => setLeftSiderOpen((open) => !open)}
          >
            {t('tabs.nodes')}
          </Button>
          <Button
            className="editor-side-toggle"
            aria-expanded={rightSiderOpen}
            aria-controls="editor-right-panel"
            onClick={() => setRightSiderOpen((open) => !open)}
          >
            {t('property.title')}
          </Button>
          {canOperate && (
            <Button
              type="primary"
              className="editor-mobile-run"
              loading={running}
              onClick={() => compileAndRun()}
            >
              {t('header.compileAndRun')}
            </Button>
          )}
          <UserBadge principal={principal} onLogout={onLogout} />
        </Space>
        <Space wrap className="editor-actions">
          <Select
            value={selectedOrderId}
            onChange={setSelectedOrderId}
            aria-label={t('header.orderSwitcher')}
            style={{ width: 300 }}
            options={DEMO_ORDERS.map((order) => ({
              value: order.order_id,
              label: `${order.order_id}｜${order.reason}｜¥${order.amount}`,
            }))}
          />
          {canOperate && <Button onClick={() => setNlOpen(true)}>{t('header.nlGenerate')}</Button>}
          <Button onClick={openTemplateBrowser}>{t('header.newFromTemplate')}</Button>
          {canOperate && <Button onClick={openSaveTemplate}>{t('header.saveAsTemplate')}</Button>}
          {canOperate && <Button onClick={openRecordings}>{t('header.recordings')}</Button>}
          <Button onClick={() => setExportOpen(true)}>{t('header.exportJson')}</Button>
          <FeedbackButton />
          <DemoResetButton visible={canAdmin && demoSurface} />
          {canOperate && (
            <>
              <Select
                value={runTarget}
                aria-label={t('header.runTargetSwitcher')}
                style={{ width: 130 }}
                onChange={(value) => setRunTarget(value as 'draft' | number)}
                options={[
                  { value: 'draft', label: t('header.draftRun') },
                  ...(publishedRef?.versions ?? []).map((v) => ({
                    value: v,
                    label: t('header.publishedRun', { version: v }),
                  })),
                ]}
              />
              <Button loading={releaseBusy} onClick={openRelease}>
                {t('header.publish')}
              </Button>
              <Button loading={releaseBusy} onClick={openRollout}>
                {t('header.rollout')}
              </Button>
              {canOperate && (
                <Button loading={releaseBusy} onClick={openShadow}>
                  {t('header.shadowRun')}
                </Button>
              )}
              <Button
                loading={running}
                disabled={runTarget !== 'draft'}
                onClick={() => compileAndRun(false, true)}
              >
                {t('header.debug')}
              </Button>
              <Button type="primary" loading={running} onClick={() => compileAndRun()}>
                {t('header.compileAndRun')}
              </Button>
              {running && (
                <Button danger onClick={handleEmergencyStop}>
                  {t('header.emergencyStop')}
                </Button>
              )}
            </>
          )}
        </Space>
      </Header>
      <Layout>
        {!isMobileEditor && (
          <Sider
            id="editor-left-panel"
            width={280}
            theme="light"
            className={`editor-sider editor-sider-left ${leftSiderOpen ? 'is-open' : 'is-collapsed'}`}
          >
            {sidePanelTabs}
          </Sider>
        )}
        <Content className="editor-content">
          <FlowCanvas />
        </Content>
        {!isMobileEditor && (
          <Sider
            id="editor-right-panel"
            width={320}
            theme="light"
            className={`editor-sider editor-sider-right ${rightSiderOpen ? 'is-open' : 'is-collapsed'}`}
          >
            <PropertyPanel />
          </Sider>
        )}
      </Layout>
      <Drawer
        title={t('tabs.nodes')}
        placement="left"
        width={320}
        open={isMobileEditor && leftSiderOpen}
        onClose={() => setLeftSiderOpen(false)}
        className="editor-drawer"
      >
        {sidePanelTabs}
      </Drawer>
      <Drawer
        title={t('property.title')}
        placement="right"
        width={320}
        open={isMobileEditor && rightSiderOpen}
        onClose={() => setRightSiderOpen(false)}
        className="editor-drawer"
      >
        <PropertyPanel />
      </Drawer>
      <Footer className="editor-footer">
        <DebugConsole />
      </Footer>
      <Modal
        title={t('export.title')}
        open={exportOpen}
        onCancel={() => setExportOpen(false)}
        onOk={() => setExportOpen(false)}
        width={680}
      >
        <pre className="graph-json-preview">{graphJson}</pre>
      </Modal>
      <Modal
        title={t('runResult.title')}
        open={runOpen}
        onCancel={() => setRunOpen(false)}
        onOk={() => setRunOpen(false)}
        width={720}
      >
        {compileResult && (
          <div className="run-result-section">
            <Typography.Text strong>
              {t('runResult.compiled', {
                entrypoints: compileResult.entrypoints.join(', '),
                terminals: compileResult.terminals.join(', '),
              })}
            </Typography.Text>
            <pre className="graph-json-preview">{JSON.stringify(compileResult, null, 2)}</pre>
          </div>
        )}
        {runResult && (
          <div className="run-result-section">
            <Typography.Text strong>{t('runResult.status', { status: runResult.status })}</Typography.Text>
            <pre className="graph-json-preview">{JSON.stringify(runResult, null, 2)}</pre>
          </div>
        )}
      </Modal>
      <Modal
        title={t('nl.title')}
        open={nlOpen}
        onCancel={() => setNlOpen(false)}
        onOk={() => (nlResult ? setNlOpen(false) : generateDraft())}
        confirmLoading={nlLoading}
        okText={nlResult ? t('nl.close') : t('nl.submit')}
        width={720}
      >
        <TextArea
          rows={3}
          value={nlPrompt}
          onChange={(event) => {
            setNlPrompt(event.target.value)
            setNlResult(null)
          }}
          aria-label={t('nl.title')}
          placeholder={t('nl.defaultPrompt')}
        />
        {nlError && <Alert type="error" showIcon title={nlError} style={{ marginTop: 12 }} />}
        {nlResult && (
          <div style={{ marginTop: 16 }}>
            <Alert
              type={
                nlResult.generation.mode === 'llm'
                  ? nlResult.compile.ok
                    ? 'success'
                    : 'warning'
                  : 'warning'
              }
              showIcon
              title={
                nlResult.generation.mode === 'llm'
                  ? nlResult.compile.ok
                    ? t('nl.compileOk')
                    : t('nl.compileFailed', { count: nlResult.compile.errors.length })
                  : t('nl.modeTemplate')
              }
              style={{ marginBottom: 12 }}
            />
            <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
              {t('nl.generationMeta', {
                mode:
                  nlResult.generation.mode === 'llm' ? t('nl.modeLlm') : t('nl.modeTemplate'),
                model: nlResult.generation.model ?? t('nl.modelUnset'),
                attempts: nlResult.generation.attempts,
                repaired: nlResult.generation.repaired ? t('nl.repaired') : '',
              })}
            </Typography.Text>
            {nlResult.generation.mode === 'template' && (
              <Alert
                type="warning"
                showIcon
                title={t('nl.templateFallbackHint')}
                style={{ marginBottom: 12 }}
              />
            )}
            {nlResult.compile.errors.length > 0 && (
              <Alert
                type="warning"
                showIcon
                title={t('nl.compileFailed', { count: nlResult.compile.errors.length })}
                description={nlResult.compile.errors.join('；')}
                style={{ marginBottom: 12 }}
              />
            )}
            <Typography.Text strong style={{ display: 'block', marginBottom: 8 }}>
              {t('nl.skillsTitle')}
            </Typography.Text>
            <Space orientation="vertical" size={6} style={{ width: '100%' }}>
              {nlResult.skills.map((skill) => (
                <div key={skill.id}>
                  <Space size={6} wrap>
                    <Tag color={skill.score > 0 ? 'blue' : 'default'}>{skill.id}</Tag>
                    <Typography.Text strong>{skill.name}</Typography.Text>
                    <Typography.Text type="secondary">
                      {t('nl.skillScore', { score: skill.score })}
                    </Typography.Text>
                  </Space>
                  <Typography.Text type="secondary" style={{ display: 'block', marginTop: 2 }}>
                    {skill.description}
                  </Typography.Text>
                  <Typography.Text type="secondary" style={{ display: 'block' }}>
                    {t('nl.skillMatched', {
                      words: skill.matched.length
                        ? skill.matched.join('、')
                        : t('nl.skillNoMatched'),
                    })}
                  </Typography.Text>
                </div>
              ))}
            </Space>
            <Typography.Text type="secondary" style={{ display: 'block', marginTop: 12 }}>
              {t('nl.loadedHint')}
            </Typography.Text>
          </div>
        )}
      </Modal>
      <Modal
        title={t('template.title')}
        open={templateOpen}
        onCancel={() => setTemplateOpen(false)}
        footer={null}
        width={680}
      >
        <Alert
          type="warning"
          showIcon
          title={t('template.replaceWarning')}
          style={{ marginBottom: 12 }}
        />
        <Button
          type="primary"
          ghost
          onClick={() => {
            setTemplateImportInput('')
            setTemplateImportError(null)
            setTemplateImportOpen(true)
          }}
          style={{ marginBottom: 12 }}
        >
          {t('template.import')}
        </Button>
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          {templatesLoading && (
            <Typography.Text type="secondary">{t('template.loading')}</Typography.Text>
          )}
          {templates.map((template) => (
            <div
              key={template.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 12,
                padding: 12,
                border: '1px solid var(--atlas-color-border)',
                borderRadius: 8,
              }}
            >
              <div>
                <Space size={8} wrap style={{ marginBottom: 4 }}>
                  <Typography.Text strong>{template.name}</Typography.Text>
                  <Tag color={template.source === 'user' ? 'blue' : 'default'}>
                    {t(`template.source_${template.source}`)}
                  </Tag>
                  {template.category && <Tag color="green">{template.category}</Tag>}
                  {template.tags.map((tag) => (
                    <Tag key={tag}>{tag}</Tag>
                  ))}
                  <Typography.Text type="secondary">
                    {t('template.nodeCount', { count: template.node_count })}
                  </Typography.Text>
                </Space>
                <div>
                  <Typography.Text type="secondary">{template.description}</Typography.Text>
                </div>
              </div>
              <Space>
                {template.deletable && (
                  <Button type="link" onClick={() => openEditTemplate(template)}>
                    {t('template.edit')}
                  </Button>
                )}
                {template.deletable && (
                  <Popconfirm
                    title={t('template.deleteConfirm')}
                    okText={t('template.deleteOk')}
                    cancelText={t('template.deleteCancel')}
                    onConfirm={() => removeTemplate(template.id)}
                  >
                    <Button danger type="link" loading={deletingTemplateId === template.id}>
                      {t('template.delete')}
                    </Button>
                  </Popconfirm>
                )}
                <Button
                  type="link"
                  loading={exportingTemplateId === template.id}
                  disabled={exportingTemplateId !== null}
                  onClick={() => exportTemplatePackage(template.id, template.name)}
                >
                  {t('template.export')}
                </Button>
                <Button
                  type="link"
                  loading={applyingTemplateId === template.id}
                  disabled={applyingTemplateId !== null}
                  onClick={() => applyTemplate(template.id)}
                >
                  {t('template.use')}
                </Button>
              </Space>
            </div>
          ))}
        </Space>
        {templateError && <Alert type="error" showIcon title={templateError} style={{ marginTop: 12 }} />}
      </Modal>
      <Modal
        title={t('template.paramsTitle', { name: templateParamTemplate?.name ?? '' })}
        open={templateParamOpen}
        onCancel={() => setTemplateParamOpen(false)}
        onOk={submitTemplateParams}
        confirmLoading={templateParamBusy}
        okText={t('template.paramsApply')}
        cancelText={t('template.paramsCancel')}
        width={520}
      >
        <Alert
          type="info"
          showIcon
          title={t('template.paramsHint', { count: templateParamFields.length })}
          style={{ marginBottom: 12 }}
        />
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <FormRenderer
            schema={templateParamSchema}
            uiSchema={templateParamUiSchema}
            value={templateParamValues}
            onChange={(next) => setTemplateParamValues(next as Record<string, unknown>)}
            source="tool"
          />
        </Space>
      </Modal>
      <Modal
        title={t('template.importTitle')}
        open={templateImportOpen}
        onCancel={() => setTemplateImportOpen(false)}
        onOk={importTemplatePackage}
        confirmLoading={templateImportBusy}
        okText={t('template.importOk')}
        cancelText={t('template.importCancel')}
        width={560}
      >
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          <Typography.Text type="secondary">{t('template.importHint')}</Typography.Text>
          <Input.TextArea
            value={templateImportInput}
            rows={5}
            placeholder={t('template.importPlaceholder')}
            aria-label={t('template.importPlaceholder')}
            onChange={(event) => setTemplateImportInput(event.target.value)}
          />
        </Space>
        {templateImportError && (
          <Alert type="error" showIcon title={templateImportError} style={{ marginTop: 12 }} />
        )}
      </Modal>
      <Modal
        title={editingTemplateId ? t('template.editTitle') : t('template.saveTitle')}
        open={saveTemplateOpen}
        onCancel={() => setSaveTemplateOpen(false)}
        onOk={saveAsTemplate}
        confirmLoading={saveTemplateBusy}
        okText={editingTemplateId ? t('template.editOk') : t('template.saveOk')}
        cancelText={t('template.deleteCancel')}
        width={520}
      >
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          <Input
            value={saveTemplateName}
            maxLength={60}
            placeholder={t('template.namePlaceholder')}
            aria-label={t('template.namePlaceholder')}
            onChange={(event) => setSaveTemplateName(event.target.value)}
          />
          <Input.TextArea
            value={saveTemplateDescription}
            maxLength={200}
            rows={3}
            placeholder={t('template.descriptionPlaceholder')}
            aria-label={t('template.descriptionPlaceholder')}
            onChange={(event) => setSaveTemplateDescription(event.target.value)}
          />
        </Space>
        {saveTemplateError && (
          <Alert type="error" showIcon title={saveTemplateError} style={{ marginTop: 12 }} />
        )}
      </Modal>
      <Modal
        title={t('recording.title')}
        open={recordingOpen}
        onCancel={() => setRecordingOpen(false)}
        footer={null}
        width={720}
      >
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          <Space orientation="vertical" size={4} style={{ width: '100%' }}>
            <Input
              value={caseName}
              onChange={(event) => setCaseName(event.target.value)}
              placeholder={t('recording.namePlaceholder')}
              aria-label={t('recording.namePlaceholder')}
            />
            <Space size={8} wrap>
              <Button type="primary" loading={recordBusy} onClick={recordCurrentRun}>
                {t('recording.recordButton')}
              </Button>
              <Typography.Text type="secondary">
                {t('recording.recordHint')}
              </Typography.Text>
            </Space>
          </Space>
          {recordingError && <Alert type="error" showIcon title={recordingError} />}
          <Typography.Text strong>
            {t('recording.listTitle', { count: recordings.length })}
          </Typography.Text>
          {recordingsLoading && (
            <Typography.Text type="secondary">{t('common:status.loading')}</Typography.Text>
          )}
          {!recordingsLoading && recordings.length === 0 && (
            <Typography.Text type="secondary">{t('recording.empty')}</Typography.Text>
          )}
          {recordings.map((rec) => {
            const report = reports[rec.id]
            return (
              <div
                key={rec.id}
                style={{
                  padding: 12,
                  border: '1px solid var(--atlas-color-border)',
                  borderRadius: 8,
                }}
              >
                <div
                  style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}
                >
                  <div>
                    <Space size={8} wrap style={{ marginBottom: 4 }}>
                      <Typography.Text strong>{rec.name}</Typography.Text>
                      <Tag color={rec.status === 'completed' ? 'green' : 'default'}>
                        {rec.status}
                      </Tag>
                    </Space>
                    <div>
                      <Typography.Text type="secondary">
                        {t('recording.meta', {
                          nodes: rec.node_count,
                          steps: rec.step_count,
                          time: new Date(rec.created_at).toLocaleString(),
                        })}
                      </Typography.Text>
                    </div>
                  </div>
                  <Space>
                    <Button
                      type="link"
                      loading={replayBusyId === rec.id}
                      onClick={() => runReplay(rec.id)}
                    >
                      {t('recording.replay')}
                    </Button>
                    <Button
                      type="link"
                      onClick={() => setPromoteCase({ id: rec.id, name: rec.name })}
                    >
                      {t('recording.promote')}
                    </Button>
                    <Button
                      type="link"
                      loading={loadingEditId === rec.id}
                      onClick={() =>
                        editingId === rec.id ? cancelEdit() : openEdit(rec)
                      }
                    >
                      {editingId === rec.id
                        ? t('recording.collapse')
                        : t('recording.edit')}
                    </Button>
                    <Popconfirm
                      title={t('recording.deleteConfirm')}
                      okText={t('common:button.delete')}
                      okButtonProps={{ danger: true }}
                      cancelText={t('common:button.cancel')}
                      onConfirm={() => removeRecording(rec.id)}
                    >
                      <Button type="link" danger loading={deletingId === rec.id}>
                        {t('common:button.delete')}
                      </Button>
                    </Popconfirm>
                  </Space>
                </div>
                {editingId === rec.id ? (
                  <div
                    style={{
                      marginTop: 8,
                      padding: 10,
                      border: '1px dashed var(--atlas-color-border)',
                      borderRadius: 8,
                    }}
                  >
                    {loadingEditId === rec.id ? (
                      <Typography.Text type="secondary">
                        {t('recording.loadingCase')}
                      </Typography.Text>
                    ) : (
                      <Space orientation="vertical" size={8} style={{ width: '100%' }}>
                        <Input
                          value={editName}
                          onChange={(event) => setEditName(event.target.value)}
                          placeholder={t('recording.namePlaceholder')}
                          aria-label={t('recording.namePlaceholder')}
                        />
                        <TextArea
                          autoSize={{ minRows: 2, maxRows: 6 }}
                          value={editInputsText}
                          onChange={(event) => setEditInputsText(event.target.value)}
                          placeholder={t('recording.inputsPlaceholder')}
                          aria-label={t('recording.inputsPlaceholder')}
                        />
                        {editError && <Alert type="error" showIcon title={editError} />}
                        <Space size={8} wrap>
                          <Button
                            type="primary"
                            size="small"
                            loading={savingEdit}
                            onClick={() => saveEdit(rec.id)}
                          >
                            {t('common:button.save')}
                          </Button>
                          <Button size="small" onClick={cancelEdit}>
                            {t('common:button.cancel')}
                          </Button>
                          <Typography.Text type="secondary">
                            {t('recording.editHint')}
                          </Typography.Text>
                        </Space>
                      </Space>
                    )}
                  </div>
                ) : (
                  <div style={{ marginTop: 8 }}>
                    <Checkbox
                      checked={!!mockToolsById[rec.id]}
                      onChange={(event) =>
                        setMockToolsById((prev) => ({
                          ...prev,
                          [rec.id]: event.target.checked,
                        }))
                      }
                    >
                      {t('recording.mockCheckbox')}
                    </Checkbox>
                    <TextArea
                      autoSize={{ minRows: 1, maxRows: 3 }}
                      style={{ marginTop: 4 }}
                      value={overrideById[rec.id] ?? ''}
                      onChange={(event) =>
                        setOverrideById((prev) => ({
                          ...prev,
                          [rec.id]: event.target.value,
                        }))
                      }
                      placeholder={t('recording.overridePlaceholder')}
                      aria-label={t('recording.overridePlaceholder')}
                    />
                    <div>
                      <Button
                        type="link"
                        size="small"
                        loading={wizardLoadingId === rec.id}
                        onClick={() => toggleWizard(rec)}
                      >
                        {wizardOpenId === rec.id
                          ? t('recording.wizardCollapse')
                          : t('recording.wizardOpen')}
                      </Button>
                    </div>
                    {wizardOpenId === rec.id && (
                      <div
                        style={{
                          marginTop: 4,
                          padding: 10,
                          border: '1px dashed var(--atlas-color-border)',
                          borderRadius: 8,
                        }}
                      >
                        {wizardLoadingId === rec.id ? (
                          <Typography.Text type="secondary">
                            {t('recording.loadingCase')}
                          </Typography.Text>
                        ) : (wizardFieldsById[rec.id] ?? []).length === 0 ? (
                          <Typography.Text type="secondary">
                            {t('recording.wizardEmpty')}
                          </Typography.Text>
                        ) : (
                          <Space
                            orientation="vertical"
                            size={8}
                            style={{ width: '100%' }}
                          >
                            {(wizardFieldsById[rec.id] ?? []).map((field) => {
                              const fieldError =
                                wizardErrorById[rec.id]?.errorKey === field.key
                                  ? wizardErrorById[rec.id]
                                  : null
                              return (
                                <div key={field.key}>
                                  <div
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: 8,
                                    }}
                                  >
                                    <Typography.Text
                                      style={{ minWidth: 120 }}
                                      ellipsis
                                    >
                                      {field.key}
                                    </Typography.Text>
                                    {field.kind === 'boolean' ? (
                                      <Switch
                                        checked={field.draft.trim() === 'true'}
                                        aria-label={field.key}
                                        onChange={(checked) =>
                                          updateWizardDraft(
                                            rec.id,
                                            field.key,
                                            String(checked),
                                          )
                                        }
                                      />
                                    ) : field.kind === 'json' ? (
                                      <TextArea
                                        autoSize={{ minRows: 1, maxRows: 4 }}
                                        style={{ flex: 1 }}
                                        value={field.draft}
                                        status={fieldError ? 'error' : undefined}
                                        aria-label={field.key}
                                        onChange={(event) =>
                                          updateWizardDraft(
                                            rec.id,
                                            field.key,
                                            event.target.value,
                                          )
                                        }
                                      />
                                    ) : (
                                      <Input
                                        type={
                                          field.kind === 'number'
                                            ? 'number'
                                            : undefined
                                        }
                                        style={{ flex: 1 }}
                                        value={field.draft}
                                        status={fieldError ? 'error' : undefined}
                                        aria-label={field.key}
                                        onChange={(event) =>
                                          updateWizardDraft(
                                            rec.id,
                                            field.key,
                                            event.target.value,
                                          )
                                        }
                                      />
                                    )}
                                  </div>
                                  {fieldError && (
                                    <Typography.Text
                                      type="danger"
                                      style={{ fontSize: 12 }}
                                    >
                                      {fieldError.errorCode === 'not_a_number'
                                        ? t('recording.wizardNotANumber')
                                        : t('recording.wizardInvalidJson')}
                                    </Typography.Text>
                                  )}
                                </div>
                              )
                            })}
                            <Button
                              type="primary"
                              size="small"
                              loading={replayBusyId === rec.id}
                              onClick={() => runWizardReplay(rec.id)}
                            >
                              {t('recording.wizardReplay')}
                            </Button>
                          </Space>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {report && (
                  <div style={{ marginTop: 8 }}>
                    <Space size={8} wrap>
                      <Tag color={report.matches ? 'green' : 'red'}>
                        {report.matches ? t('recording.match') : t('recording.mismatch')}
                      </Tag>
                      {report.mocked_tools && report.mocked_tools.length > 0 && (
                        <Tag color="blue" title={report.mocked_tools.join(', ')}>
                          {t('recording.mockToolsTag', { count: report.mocked_tools.length })}
                        </Tag>
                      )}
                      <Typography.Text type="secondary">
                        {t('recording.baselineReplay', {
                          baseline: report.baseline_status,
                          replay: report.replay_status,
                        })}
                      </Typography.Text>
                    </Space>
                    <div style={{ marginTop: 4 }}>
                      {report.steps.map((row) => (
                        <div key={row.node_id}>
                          <Typography.Text type={row.match ? undefined : 'danger'}>
                            {row.match ? '✓' : '✗'} {row.node_id}
                            {row.note ? `：${row.note}` : ''}
                            {row.diff_keys && row.diff_keys.length > 0
                              ? t('recording.stepDiffKeys', { keys: row.diff_keys.join(', ') })
                              : ''}
                          </Typography.Text>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </Space>
      </Modal>
      <Modal
        title={t('approval.title')}
        open={currentApproval !== null}
        onCancel={dismissCurrentApproval}
        mask={{ closable: false }}
        width={520}
        footer={
          currentApproval && !currentApproval.cardTemplateId
            ? [
                <Button
                  key="reject"
                  danger
                  loading={approvalBusy}
                  onClick={() => resolveCurrentApproval('rejected')}
                >
                  {t('approval.reject')}
                </Button>,
                <Button
                  key="approve"
                  type="primary"
                  loading={approvalBusy}
                  onClick={() => resolveCurrentApproval('approved')}
                >
                  {t('approval.approve')}
                </Button>,
              ]
            : null
        }
      >
        {currentApproval && (
          <Space orientation="vertical" size={8} style={{ width: '100%' }}>
            <div>
              <Typography.Text type="secondary">{t('approval.nodeLabel')}</Typography.Text>
              <div>
                {currentApproval.subgraphPath && currentApproval.subgraphPath.length > 0
                  ? `[${subgraphPathLabel(currentApproval.subgraphPath)}] ${currentApproval.nodeId}`
                  : currentApproval.nodeId}
              </div>
              {currentApproval.subgraphPath && currentApproval.subgraphPath.length > 0 && (
                <div>
                  <Typography.Text type="secondary">
                    {t('approval.subgraphLabel', {
                      label: subgraphPathLabel(currentApproval.subgraphPath),
                    })}
                  </Typography.Text>
                </div>
              )}
            </div>
            {currentApproval.cardTemplateId ? (
              <ApprovalCardGate
                key={currentApproval.token}
                approval={currentApproval}
                busy={approvalBusy}
                onCardDecided={resolveCurrentCard}
                onLegacyDecided={resolveCurrentApproval}
              />
            ) : (
              <div>
                <Typography.Text type="secondary">{t('approval.summaryLabel')}</Typography.Text>
                <div>{currentApproval.summary}</div>
              </div>
            )}
            <div>
              <Typography.Text type="secondary">{t('approval.approverLabel')}</Typography.Text>
              <div>{currentApproval.approver || t('approval.approverUnspecified')}</div>
            </div>
            <Typography.Text type="secondary">
              {t('approval.timeoutHint', { seconds: currentApproval.timeoutSeconds })}
            </Typography.Text>
            {approvalError && <Alert type="error" showIcon title={approvalError} />}
          </Space>
        )}
      </Modal>
      {runError && (
        <Alert
          type="error"
          showIcon
          title={t('error.compileRunFailed')}
          description={runError}
          closable
          onClose={() => setRunError(null)}
          style={{ position: 'fixed', top: 72, right: 24, zIndex: 1000, width: 420 }}
        />
      )}
      {pausedFrame && (
        <Card
          size="small"
          className="debug-toolbar"
          title={
            <Space size={8} wrap>
              <span>{t('debug.pausedTitle')}</span>
              {pausedFrame.subgraphPath && pausedFrame.subgraphPath.length > 0 && (
                <Tag color="geekblue">{subgraphPathLabel(pausedFrame.subgraphPath)}</Tag>
              )}
              <Tag color="orange">{pausedFrame.node_id}</Tag>
              <Tag color={pausedFrame.reason === 'exception' ? 'red' : 'default'}>
                {reasonLabel(pausedFrame.reason)}
              </Tag>
            </Space>
          }
        >
          <Space orientation="vertical" size={8} style={{ width: '100%' }}>
            <Space size={8} wrap>
              <Button
                size="small"
                type="primary"
                loading={resumeBusy === 'step'}
                disabled={resumeBusy !== null}
                onClick={() => resumeCurrentDebug('step')}
              >
                {t('debug.step')}
              </Button>
              <Button
                size="small"
                loading={resumeBusy === 'continue'}
                disabled={resumeBusy !== null}
                onClick={() => resumeCurrentDebug('continue')}
              >
                {t('debug.continue')}
              </Button>
              <Button
                size="small"
                danger
                loading={resumeBusy === 'stop'}
                disabled={resumeBusy !== null}
                onClick={() => resumeCurrentDebug('stop')}
              >
                {t('debug.stop')}
              </Button>
            </Space>
            <Input
              size="small"
              allowClear
              placeholder={t('debug.varFilterPlaceholder')}
              aria-label={t('debug.varFilterPlaceholder')}
              value={varFilter}
              onChange={(event) => setVarFilter(event.target.value)}
            />
            <div>
              <Typography.Text type="secondary">
                {t('debug.globalsHint')}
              </Typography.Text>
              <TextArea
                size="small"
                autoSize={{ minRows: 3, maxRows: 10 }}
                value={globalsDraft}
                status={globalsError ? 'error' : undefined}
                aria-label={t('debug.globalsEditor')}
                onChange={(event) => setGlobalsDraft(event.target.value)}
              />
              {globalsError && (
                <Typography.Text type="danger">{globalsError}</Typography.Text>
              )}
              {varFilter ? (
                <pre className="debug-toolbar-json">
                  {JSON.stringify(filterSnapshot(pausedFrame.globals, varFilter), null, 2)}
                </pre>
              ) : null}
            </div>
            <div>
              <Typography.Text type="secondary">{t('debug.outputsHint')}</Typography.Text>
              <pre className="debug-toolbar-json">
                {JSON.stringify(filterSnapshot(pausedFrame.outputs, varFilter), null, 2)}
              </pre>
            </div>
            {pausedFrame.reason === 'exception' && pausedFrame.error && (
              <Alert
                type="error"
                showIcon
                message={t('debug.exceptionTitle', { type: pausedFrame.error.type })}
                description={
                  <Space direction="vertical" size={0}>
                    <Typography.Text>{pausedFrame.error.message}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t('debug.exceptionHint')}
                    </Typography.Text>
                  </Space>
                }
              />
            )}
            {pausedFrame.history && pausedFrame.history.length > 0 && (
              <Collapse
                size="small"
                items={[
                  {
                    key: 'variable-history',
                    label: t('debug.historyTitle', { count: pausedFrame.history.length }),
                    children: pausedFrame.history.map((item) => (
                      <div key={item.seq} style={{ marginBottom: 8 }}>
                        <Space size={4} wrap>
                          <Tag color="orange">{item.node_id}</Tag>
                          <Tag>{reasonLabel(item.reason)}</Tag>
                          {item.since_nodes.length > 0 && (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {t('debug.historySince', { path: item.since_nodes.join(' → ') })}
                            </Typography.Text>
                          )}
                        </Space>
                        {item.changes.length === 0 ? (
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {t('debug.historyEmpty')}
                          </Typography.Text>
                        ) : (
                          <pre className="debug-toolbar-json" style={{ marginTop: 4 }}>
                            {item.changes
                              .map(
                                (change) =>
                                  `${change.key}: ${JSON.stringify(change.old)} → ${JSON.stringify(
                                    change.new,
                                  )}`,
                              )
                              .join('\n')}
                          </pre>
                        )}
                      </div>
                    )),
                  },
                ]}
              />
            )}
          </Space>
        </Card>
      )}
      <PromoteGuideModal
        key={promoteCase?.id ?? 'closed'}
        open={promoteCase !== null}
        caseId={promoteCase?.id ?? null}
        caseName={promoteCase?.name ?? ''}
        onClose={() => setPromoteCase(null)}
        onSaved={openPromotedDraft}
      />
      <ReleaseModal
        open={releaseOpen}
        graphId={releaseGraphId}
        onClose={() => setReleaseOpen(false)}
        onPublished={onPublished}
      />
      <RolloutModal
        open={rolloutOpen}
        graphId={rolloutGraphId}
        tenant={principal.tenant_id}
        onClose={() => setRolloutOpen(false)}
      />
      <ShadowRunModal
        open={shadowOpen}
        graphId={shadowGraphId}
        onClose={() => setShadowOpen(false)}
      />
    </Layout>
  )
}

function filterSnapshot(
  snapshot: Record<string, unknown>,
  keyword: string,
): Record<string, unknown> {
  const kw = keyword.trim()
  if (!kw) return snapshot
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => key.includes(kw)))
}
