import { randomUUID } from 'node:crypto';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import { demoSurfaceEnabled } from '../iam/accounts.js';
import type { Capability } from '../templates/routes.js';
import { executeGraph, evaluateExpression, parseGraphDefinition } from '../graph/runtime.js';
import { PgRuntimeMemoryStore } from '../graph/state-memory.js';
import { chatCompletion, extractJson, LlmError, resolveLlmConfig } from '../llm/gateway.js';

interface ActorDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

interface DemoOrder {
  order_id: string;
  reason: string;
  amount: number;
  status: 'pending' | 'refunded' | 'human_review' | 'rejected';
  history: string[];
}

const MOCK_ORDERS = [
  { order_id: '12345', reason: '商品破损', amount: 299 },
  { order_id: '12346', reason: '不想要了', amount: 5000 },
];

const CONSOLE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Atlas Demo 店铺</title></head>
<body><h1>Atlas Demo 售后工作台</h1><p>演示环境：请通过 /api/demo/shop/login 登录后查询退款订单。</p></body></html>`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function seedOrders(): DemoOrder[] {
  return [
    { order_id: '12345', reason: '商品破损', amount: 299, status: 'pending', history: [] },
    { order_id: '12346', reason: '不想要了', amount: 5000, status: 'pending', history: [] },
    { order_id: '12347', reason: '商品有质量瑕疵', amount: 128, status: 'pending', history: [] },
    { order_id: '12348', reason: '商家错发商品', amount: 460, status: 'pending', history: [] },
    { order_id: '12349', reason: '尺寸不合适', amount: 899, status: 'pending', history: [] },
  ];
}

function parsePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'string' || !/^[+-]?\d+$/.test(value.trim())) throw new ApiError(422, `${field} 必须是整数`);
  return Number.parseInt(value.trim(), 10);
}

function projectDelivery(row: Record<string, unknown>): Record<string, unknown> {
  let targets = row.to_targets;
  if (typeof targets === 'string') {
    try { targets = JSON.parse(targets); } catch { targets = []; }
  }
  const sentAt = row.sent_at instanceof Date ? row.sent_at.toISOString() : String(row.sent_at ?? '');
  return {
    seq: Number(row.seq),
    id: String(row.id),
    channel: String(row.channel),
    to: Array.isArray(targets) ? targets : [],
    subject: String(row.subject ?? ''),
    sentAt,
    status: String(row.status),
    attempts: Number(row.attempts),
    elapsedMs: Number(row.elapsed_ms),
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    body: row.body ?? '',
  };
}

const DELIVERY_COLS = 'id, seq, channel, to_targets, subject, status, attempts, elapsed_ms, error_code, error_message, sent_at, body';
const RESET_TABLES = [
  'graphs', 'graph_versions', 'runs', 'monitoring_runs', 'monitoring_alerts', 'monitoring_rules',
  'monitoring_silences', 'monitoring_oncall', 'rollout_states', 'release_reports', 'memory_items',
  'message_deliveries', 'schedules', 'schedule_fires', 'approval_history', 'shadow_runs',
  'reflection_reports', 'reflection_candidates', 'autoapply_runs', 'embed_configs', 'adapter_drafts',
  'experiments', 'evaluations', 'message_templates', 'user_templates', 'user_rule_templates',
  'interruptions',
];

export function registerDemoRoutes(app: FastifyInstance, pool: Pool, deps: ActorDeps): void {
  let orders = seedOrders();
  let loggedIn = false;
  const mockWebhooks = new Map<number, { topic: string; address: string; format: 'json' }>();
  let mockWebhookSeq = 1;
  const messages = new Map<string, Array<Record<string, unknown>>>();

  const requireDemo = (): void => {
    if (!demoSurfaceEnabled()) throw new ApiError(404, 'Not Found');
  };

  app.post('/api/demo/shop/login', { schema: { operationId: 'demo_shop_login' } }, async (request) => {
    requireDemo();
    const body = isRecord(request.body) ? request.body : {};
    if (typeof body.username !== 'string' || typeof body.password !== 'string') {
      throw new ApiError(422, 'username 与 password 必填');
    }
    if (body.username === 'demo' && body.password === 'demo') {
      loggedIn = true;
      return { logged_in: true };
    }
    throw new ApiError(401, '登录失败：用户名或密码错误（demo/demo）');
  });

  app.get('/api/demo/shop/orders', { schema: { operationId: 'demo_shop_orders' } }, async () => {
    requireDemo();
    if (!loggedIn) throw new ApiError(401, '未登录');
    const pending = orders.filter((order) => order.status === 'pending')
      .map(({ order_id, reason, amount }) => ({ order_id, reason, amount }));
    const processed = orders.filter((order) => order.status !== 'pending')
      .map((order) => ({
        order_id: order.order_id, reason: order.reason, amount: order.amount,
        status: order.status, note: order.history[order.history.length - 1] ?? '',
      }));
    return { orders: pending, processed };
  });

  app.get('/api/demo/mock/orders', { schema: { operationId: 'demo_mock_orders' } }, async (request) => {
    requireDemo();
    if (request.headers['x-demo-token'] !== 'demo-token') {
      throw new ApiError(401, '缺少或错误的 X-Demo-Token 请求头');
    }
    return { orders: MOCK_ORDERS };
  });

  app.post('/api/demo/mock/orders/:order_id/receipt', { schema: { operationId: 'demo_mock_receipt' } }, async (request) => {
    requireDemo();
    const { order_id: orderId } = request.params as { order_id: string };
    return { order_id: orderId, body: isRecord(request.body) ? request.body : {}, received: true };
  });

  app.get('/api/demo/mock/shopify-admin/webhooks.json', { schema: { operationId: 'demo_shopify_webhooks_list' } }, async () => {
    requireDemo();
    return { webhooks: [...mockWebhooks.entries()].map(([id, record]) => ({ id, ...record })) };
  });

  app.post('/api/demo/mock/shopify-admin/webhooks.json', { schema: { operationId: 'demo_shopify_webhooks_create' } }, async (request) => {
    requireDemo();
    const body = isRecord(request.body) ? request.body : {};
    const webhook = isRecord(body.webhook) ? body.webhook : null;
    if (!webhook || typeof webhook.topic !== 'string' || typeof webhook.address !== 'string' || webhook.format !== 'json') {
      throw new ApiError(422, 'webhook 必填 topic、address 且 format=json');
    }
    for (const existing of mockWebhooks.values()) {
      if (existing.topic === webhook.topic && existing.address === webhook.address) {
        throw new ApiError(422, 'Topic and address combination has already been taken');
      }
    }
    const remoteId = mockWebhookSeq;
    mockWebhookSeq += 1;
    const record = { topic: webhook.topic, address: webhook.address, format: 'json' as const };
    mockWebhooks.set(remoteId, record);
    return { webhook: { id: remoteId, ...record } };
  });

  app.delete('/api/demo/mock/shopify-admin/webhooks/:webhook_id.json', { schema: { operationId: 'demo_shopify_webhooks_delete' } }, async (request) => {
    requireDemo();
    const { webhook_id: rawId } = request.params as { webhook_id: string };
    if (!/^[+-]?\d+$/.test(rawId)) throw new ApiError(404, 'Not Found');
    const remoteId = Number.parseInt(rawId, 10);
    if (!mockWebhooks.has(remoteId)) throw new ApiError(404, 'Not Found');
    mockWebhooks.delete(remoteId);
    return {};
  });

  app.get('/api/demo/messages', { schema: { operationId: 'demo_messages' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    return { items: messages.get(tenant) ?? [] };
  });

  app.get('/api/demo/deliveries', { schema: { operationId: 'demo_deliveries' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const query = request.query as Record<string, unknown>;
    const status = typeof query.status === 'string' ? query.status : null;
    if (status !== null && status !== 'failed' && status !== 'delivered') {
      throw new ApiError(422, { code: 'DELIVERY_STATUS_INVALID', message: 'status 只接受 failed 或 delivered' });
    }
    let limit = 100;
    if (query.limit !== undefined) limit = parsePositiveInt(query.limit, 'limit');
    limit = Math.max(1, Math.min(limit, 200));
    let where = 'tenant_id = $1';
    const params: unknown[] = [tenant, limit];
    if (status === 'failed') where += " AND status = 'failed'";
    if (status === 'delivered') where += " AND status LIKE 'delivered:%'";
    const result = await pool.query(
      `SELECT ${DELIVERY_COLS} FROM message_deliveries WHERE ${where} ORDER BY seq DESC LIMIT $2`, params,
    );
    return { items: result.rows.map(projectDelivery) };
  });

  app.post('/api/demo/deliveries/:seq/replay', { schema: { operationId: 'demo_replay_delivery' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { seq: rawSeq } = request.params as { seq: string };
    const seq = parsePositiveInt(rawSeq, 'seq');
    const existing = await pool.query(
      `SELECT ${DELIVERY_COLS} FROM message_deliveries WHERE tenant_id = $1 AND seq = $2`, [tenant, seq],
    );
    const row = existing.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ApiError(404, { code: 'DELIVERY_NOT_FOUND', message: '投递记录不存在' });
    if (String(row.status) !== 'failed') {
      throw new ApiError(409, { code: 'DLQ_NOT_FAILED', message: '该投递记录不是失败状态，无需重放' });
    }
    if (typeof row.body !== 'string' || !row.body) {
      throw new ApiError(422, { code: 'DLQ_BODY_UNAVAILABLE', message: '该失败记录未保存消息正文，无法重放' });
    }
    const next = await pool.query<{ seq: string }>(`SELECT nextval('storage_id_seq') AS seq`);
    const newSeq = Number(next.rows[0]!.seq);
    const messageId = randomUUID();
    const sentAt = new Date();
    await pool.query(
      `INSERT INTO message_deliveries (tenant_id, id, seq, channel, to_targets, subject, status, attempts, elapsed_ms, error_code, error_message, sent_at, body)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'in_process', 1, 0, NULL, NULL, $7, $8)`,
      [tenant, messageId, newSeq, row.channel, JSON.stringify(row.to_targets), row.subject, sentAt, row.body],
    );
    return {
      replayOf: seq,
      deliveries: [projectDelivery({
        id: messageId, seq: newSeq, channel: row.channel, to_targets: row.to_targets, subject: row.subject,
        status: 'in_process', attempts: 1, elapsed_ms: 0, error_code: null, error_message: null,
        sent_at: sentAt, body: row.body,
      })],
    };
  });

  app.post('/api/demo/reset', { schema: { operationId: 'demo_reset' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    requireDemo();
    const existingTables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = new Set(existingTables.rows.map((row) => row.table_name));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const table of RESET_TABLES) {
        if (names.has(table)) await client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenant]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    orders = seedOrders();
    loggedIn = false;
    mockWebhooks.clear();
    mockWebhookSeq = 1;
    messages.delete(tenant);
    return { reset: true };
  });

  app.post('/api/nl/generate', { schema: { operationId: 'nl_generate' } }, async (request) => {
    await deps.resolveActor(request, 'operate');
    const body = request.body;
    if (!isRecord(body) || typeof body.prompt !== 'string') {
      throw new ApiError(422, [{ loc: ['body', 'prompt'], msg: 'Field required' }]);
    }
    if (body.prompt.length > 4000) throw new ApiError(422, 'prompt 长度不能超过 4000');
    const config = resolveLlmConfig();
    try {
      const content = await chatCompletion([
        { role: 'system', content: '你是 Atlas 工作流生成器。根据需求输出合法 JSON 图定义：{"version":1,"variables":[{"name":"...","value":...}],"nodes":[{"id":"trigger-1","type":"trigger","name":"...","config":{}}],"edges":[{"id":"e1","source":"...","target":"..."}]}。可用节点类型：trigger、ai_decision、condition、tool_call、human_approval、wait、subgraph、intent_recognition、info_extraction、content_generation。只输出 JSON。' },
        { role: 'user', content: body.prompt },
      ], { jsonMode: true });
      const parsedRaw = extractJson(content);
      const raw = isRecord(parsedRaw) && isRecord(parsedRaw.graph) ? parsedRaw.graph : parsedRaw;
      if (!isRecord(raw)) throw new LlmError('生成结果不是图对象');
      const graph = { version: 1, variables: Array.isArray(raw.variables) ? raw.variables : [], nodes: Array.isArray(raw.nodes) ? raw.nodes : [], edges: Array.isArray(raw.edges) ? raw.edges : [] };
      let compile: Record<string, unknown>;
      try {
        parseGraphDefinition(graph as never);
        const errors: string[] = [];
        if (!graph.nodes.some((n) => isRecord(n) && n.type === 'trigger')) errors.push('图缺少 trigger 节点');
        compile = { ok: errors.length === 0, errors };
      } catch (error) { compile = { ok: false, errors: [error instanceof Error ? error.message : String(error)] }; }
      return { graph, paramWarnings: [], skills: [], compile, generation: { model: config?.model ?? '', source: 'llm' } };
    } catch (error) {
      throw new ApiError(422, `自然语言生成图失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });

  app.post('/api/evaluations', { schema: { operationId: 'run_evaluation' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const body = request.body;
    if (!isRecord(body) || typeof body.graph_id !== 'string') {
      throw new ApiError(422, '评估任务形状非法（Field required）');
    }
    const task = body.task;
    if (!isRecord(task)) throw new ApiError(422, '评估任务形状非法（Field required）');
    const taskId = task.task_id;
    if (typeof taskId !== 'string' || taskId.length < 1 || taskId.length > 64) {
      throw new ApiError(422, '评估任务形状非法（String should have at least 1 character）');
    }
    const cases = task.test_cases;
    if (!Array.isArray(cases) || cases.length < 1 || cases.length > 200) {
      throw new ApiError(422, '评估任务形状非法（List should have at least 1 item after validation, not 0）');
    }
    const metrics = task.metrics === undefined ? ['task_success_rate', 'average_steps', 'decision_accuracy'] : task.metrics;
    const known = new Set(['task_success_rate', 'average_steps', 'decision_accuracy']);
    if (!Array.isArray(metrics) || metrics.some((m) => typeof m !== 'string' || !known.has(m))) {
      throw new ApiError(422, '评估任务形状非法（Input should be \'task_success_rate\', \'average_steps\' or \'decision_accuracy\'）');
    }
    if (new Set(metrics).size !== metrics.length) throw new ApiError(422, '评估任务形状非法（metrics 不能重复）');
    for (const item of cases) {
      if (!isRecord(item)) throw new ApiError(422, '评估任务形状非法（Input should be a valid dictionary or instance of TestCase）');
      if (item.inputs !== undefined && !isRecord(item.inputs)) throw new ApiError(422, '评估任务形状非法（Input should be a valid dictionary）');
      const expected = item.expected;
      if (!isRecord(expected) || (expected.action == null && expected.verify == null)) {
        throw new ApiError(422, '评估任务形状非法（每个测试用例必须声明 expected.action 或 expected.verify）');
      }
    }
    const graph = await pool.query('SELECT 1 FROM graphs WHERE tenant_id=$1 AND id=$2', [tenant, body.graph_id]);
    if (graph.rowCount === 0) {
      const version = await pool.query('SELECT 1 FROM graph_versions WHERE tenant_id=$1 AND graph_id=$2 LIMIT 1', [tenant, body.graph_id]);
      if (version.rowCount === 0) throw new ApiError(404, `Graph 不存在：${body.graph_id}`);
    }
    const draftRow = await pool.query('SELECT definition FROM graphs WHERE tenant_id=$1 AND id=$2', [tenant, body.graph_id]);
    const versionRow = draftRow.rowCount === 0
      ? await pool.query('SELECT definition FROM graph_versions WHERE tenant_id=$1 AND graph_id=$2 ORDER BY release_version DESC LIMIT 1', [tenant, body.graph_id])
      : draftRow;
    const rawDef = versionRow.rows[0]?.definition;
    const definition = typeof rawDef === 'string' ? JSON.parse(rawDef) : rawDef;
    let parsedGraph;
    try { parsedGraph = parseGraphDefinition(definition as never); } catch (error) { throw new ApiError(422, `图定义无效：${error instanceof Error ? error.message : String(error)}`); }
    // 评估语义＝遍历全图：tool_call 失败不截断（与 Python runner 一致，只在内存副本上生效）
    for (const node of parsedGraph.nodes) if (node.type === 'tool_call') node.retry.onError = 'continue';
    const metricList = metrics as string[];
    const caseResults: Array<Record<string, unknown>> = [];
    for (let idx = 0; idx < cases.length; idx += 1) {
      const item = cases[idx] as Record<string, unknown>;
      const name = typeof item.name === 'string' && item.name ? item.name : `case-${idx + 1}`;
      const caseInputs = isRecord(item.inputs) ? { ...item.inputs } : {};
      const actions: string[] = []; let steps = 0;
      // 离线确定性：预置全部 human_approval approved、wait event 空 payload，case 自带值优先
      const approvals: Record<string, string> = {}; const waitEvents: Record<string, unknown> = {};
      for (const node of parsedGraph.nodes) {
        if (node.type === 'human_approval') approvals[node.id] = 'approved';
        if (node.type === 'wait') waitEvents[node.id] = {};
      }
      caseInputs.approvals = isRecord(caseInputs.approvals) ? { ...approvals, ...caseInputs.approvals } : approvals;
      caseInputs.waitEvents = isRecord(caseInputs.waitEvents) ? { ...waitEvents, ...caseInputs.waitEvents } : waitEvents;
      let verifyOk: boolean | null = null; let verifyError: string | null = null; let runError: string | null = null;
      let res: Awaited<ReturnType<typeof executeGraph>> | null = null;
      try {
        res = await executeGraph(parsedGraph, {
          inputs: caseInputs,
          event: isRecord(caseInputs.event) ? caseInputs.event as Record<string, unknown> : {},
          memoryStore: new PgRuntimeMemoryStore(pool, tenant),
          emit: (evt) => {
            if (evt.type === 'node_start') { steps += 1; }
            if (evt.type === 'node_end' && evt.node_type === 'human_approval') actions.push('request_human_approval');
            if (evt.type === 'node_end' && evt.node_type === 'ai_decision') {
              const decision = isRecord(evt.output) && isRecord(evt.output.decision) ? evt.output.decision : null;
              if (decision && typeof decision.action === 'string') actions.push(decision.action);
            }
          },
        });
      } catch (error) { runError = error instanceof Error ? error.message : String(error); }
      const expected = isRecord(item.expected) ? item.expected : {};
      if (res && runError === null && typeof expected.verify === 'string' && expected.verify) {
        try {
          const context = { outputs: res.outputs, ...(isRecord(item.inputs) ? item.inputs : {}) };
          verifyOk = Boolean(evaluateExpression(expected.verify, context));
        } catch (error) { verifyOk = false; verifyError = error instanceof Error ? error.message : String(error); }
      }
      let decisionMatched: boolean | null = null;
      if (typeof expected.action === 'string' && expected.action) {
        decisionMatched = runError === null && actions.includes(expected.action);
      }
      const passed = runError === null && res !== null && res.status === 'completed' && (verifyOk === null ? true : verifyOk) && (decisionMatched === null ? true : decisionMatched);
      caseResults.push({ name, passed, decision_matched: decisionMatched, steps, error: runError ?? verifyError ?? (res && res.status !== 'completed' ? res.error : null) });
    }
    const n = caseResults.length || 1;
    const success = caseResults.filter((c) => c.passed === true).length;
    const decisionCases = caseResults.filter((c) => c.decision_matched !== null);
    const summary: Record<string, unknown> = {
      task_success_rate: success / n,
      average_steps: caseResults.reduce((sum, c) => sum + Number(c.steps ?? 0), 0) / n,
      decision_accuracy: decisionCases.length ? decisionCases.filter((c) => c.decision_matched === true).length / decisionCases.length : null,
    };
    if (!metricList.includes('decision_accuracy')) summary.decision_accuracy = null;
    const id = `eval-${randomUUID()}`; const createdAt = new Date().toISOString();
    try {
      await pool.query(`INSERT INTO evaluations (tenant_id, id, task_id, graph_id, summary, cases, created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)`,
        [tenant, id, taskId, String(body.graph_id), JSON.stringify(summary), JSON.stringify(caseResults), createdAt]);
    } catch { /* 观测表缺失不影响结果 */ }
    return { id, task_id: taskId, graph_id: String(body.graph_id), summary, cases: caseResults, created_at: createdAt };
  });

  app.get('/api/evaluations', { schema: { operationId: 'list_evaluations' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const raw = (request.query as { limit?: string }).limit;
    let limit = 50;
    if (raw !== undefined) {
      if (!/^-?\d+$/.test(raw)) throw new ApiError(422, [{ loc: ['query', 'limit'], msg: 'Input should be a valid integer' }]);
      limit = Number.parseInt(raw, 10);
      if (limit < 1 || limit > 200) throw new ApiError(422, [{ loc: ['query', 'limit'], msg: 'Input should be between 1 and 200' }]);
    }
    const rows = await pool.query(
      'SELECT id, task_id, graph_id, summary, cases, created_at FROM evaluations WHERE tenant_id=$1 ORDER BY created_at DESC, id DESC LIMIT $2',
      [tenant, limit]);
    return {
      items: rows.rows.map((row) => ({
        id: row.id, task_id: row.task_id, graph_id: row.graph_id,
        summary: typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary,
        cases: typeof row.cases === 'string' ? JSON.parse(row.cases) : row.cases,
        created_at: row.created_at,
      })),
    };
  });

  app.get('/demo/shop', { schema: { operationId: 'demo_shop_console' } }, async (_request, reply) => {
    requireDemo();
    return reply.code(200).type('text/html; charset=utf-8').send(CONSOLE_HTML);
  });
}
