import { randomUUID } from 'node:crypto';
import { evaluateExpression, type DebugBeforeNode, type RuntimeNode } from '../graph/runtime.js';

export interface BreakpointSpec {
  nodeId: string;
  expression: string | null;
  hitCount: number | null;
  logMessage: string | null;
  onException: boolean;
}

interface PauseState {
  token: string;
  nodeId: string;
  nodeType: string;
  reason: string;
  globals: Record<string, unknown>;
  outputs: Record<string, unknown>;
  resolved: boolean;
  overrides: Record<string, unknown> | null;
  resolve: (action: 'step' | 'continue' | 'stop') => void;
}

interface HistoryEntry { seq: number; node_id: string; reason: string; since_nodes: string[]; changes: Array<{ key: string; old: unknown; new: unknown }> }

function stableJson(value: unknown): unknown {
  try { return JSON.parse(JSON.stringify(value)) as unknown; } catch { return undefined; }
}

export class DebugSession {
  readonly sessionId = `dbg-${randomUUID().replace(/-/g, '')}`;
  readonly stepModeDefault: boolean;
  stepMode = true;
  cancelled = false;
  lastConditionError: string | null = null;
  private hitCounts = new Map<string, number>();
  private variableHistory: HistoryEntry[] = [];
  private baseline: Record<string, unknown> | null = null;
  private nodesSincePause: string[] = [];
  private pause: PauseState | null = null;

  constructor(
    readonly tenant: string,
    readonly graphId: string,
    private readonly breakpoints: Map<string, BreakpointSpec>,
    private readonly emit: (event: Record<string, unknown>) => void,
  ) { this.stepModeDefault = true; }

  private markNode(nodeId: string): void { this.nodesSincePause.push(nodeId); }

  private snapshotChange(nodeId: string, reason: string, globals: Record<string, unknown>): void {
    const stable: Record<string, unknown> = {};
    const changes: Array<{ key: string; old: unknown; new: unknown }> = [];
    for (const [key, value] of Object.entries(globals)) {
      const clean = stableJson(value);
      if (clean === undefined) continue;
      stable[key] = clean;
      if (this.baseline === null) continue;
      if (!(key in this.baseline)) changes.push({ key, old: null, new: clean });
      else if (JSON.stringify(this.baseline[key]) !== JSON.stringify(clean)) changes.push({ key, old: this.baseline[key], new: clean });
    }
    this.variableHistory.push({ seq: this.variableHistory.length, node_id: nodeId, reason,
      since_nodes: [...this.nodesSincePause], changes });
    if (this.variableHistory.length > 50) this.variableHistory.splice(0, this.variableHistory.length - 50);
    this.nodesSincePause = [];
    this.baseline = stable;
  }

  private seedBaseline(globals: Record<string, unknown>): void {
    const stable: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(globals)) {
      const clean = stableJson(value);
      if (clean !== undefined) stable[key] = clean;
    }
    this.baseline = stable;
  }

  private bumpHits(nodeId: string): number {
    const next = (this.hitCounts.get(nodeId) ?? 0) + 1;
    this.hitCounts.set(nodeId, next);
    return next;
  }

  async beforeNode(node: RuntimeNode, context: Record<string, unknown>, outputs: Record<string, unknown>): Promise<DebugBeforeNode> {
    if (this.cancelled) return { action: 'stop' };
    this.markNode(node.id);
    let reason: string | null = null;
    if (this.stepMode) reason = 'step';
    else {
      const spec = this.breakpoints.get(node.id);
      if (spec) {
        const pureException = spec.onException && !spec.expression && !spec.hitCount && !spec.logMessage;
        if (!pureException) {
          let matched = true;
          if (spec.expression) {
            try {
              const ctx = { global: context.global ?? {}, ...outputs };
              matched = evaluateExpression(spec.expression, ctx) === true;
            } catch (error) { this.lastConditionError = error instanceof Error ? error.message : String(error); matched = false; }
          }
          if (matched) {
            const hits = this.bumpHits(node.id);
            if (!spec.hitCount || hits % spec.hitCount === 0) {
              if (spec.logMessage) {
                this.emit({ type: 'debug_log', node_id: node.id, hits, message: spec.logMessage });
              } else {
                reason = spec.expression ? 'condition' : 'breakpoint';
              }
            }
          }
        }
      }
    }
    if (reason === null) return { action: 'step' };
    const globalsNow = (context.global && typeof context.global === 'object' && !Array.isArray(context.global))
      ? context.global as Record<string, unknown> : {};
    this.snapshotChange(node.id, reason, globalsNow);
    const token = `dbg-${randomUUID().replace(/-/g, '')}`;
    let resolver!: (action: 'step' | 'continue' | 'stop') => void;
    const promise = new Promise<'step' | 'continue' | 'stop'>((resolve) => { resolver = resolve; });
    this.pause = {
      token, nodeId: node.id, nodeType: node.type, reason,
      globals: stableJson(globalsNow) as Record<string, unknown> ?? {}, outputs: stableJson(outputs) as Record<string, unknown> ?? {},
      resolved: false, overrides: null, resolve: resolver,
    };
    this.emit({ type: 'paused', token, node_id: node.id, node_type: node.type, reason,
      globals: this.pause.globals, outputs: this.pause.outputs, history: this.variableHistory.map((h) => ({ ...h })) });
    const action = await promise;
    const overrides = this.pause?.token === token ? this.pause.overrides : null;
    if (action === 'continue') this.stepMode = false;
    if (action === 'stop') this.cancelled = true;
    if (this.cancelled) return { action: 'stop' };
    if (overrides) this.seedBaseline({ ...globalsNow, ...overrides });
    return { action, ...(overrides ? { overrides } : {}) };
  }


  async afterException(node: RuntimeNode, context: Record<string, unknown>, outputs: Record<string, unknown>, error: string): Promise<DebugBeforeNode> {
    if (this.cancelled) return { action: 'stop' };
    const spec = this.breakpoints.get(node.id);
    if (!spec?.onException) return { action: 'continue' };
    const globalsNow = (context.global && typeof context.global === 'object' && !Array.isArray(context.global))
      ? context.global as Record<string, unknown> : {};
    this.snapshotChange(node.id, 'exception', globalsNow);
    const token = `dbg-${randomUUID().replace(/-/g, '')}`;
    let resolver!: (action: 'step' | 'continue' | 'stop') => void;
    const promise = new Promise<'step' | 'continue' | 'stop'>((resolve) => { resolver = resolve; });
    this.pause = {
      token, nodeId: node.id, nodeType: node.type, reason: 'exception',
      globals: stableJson(globalsNow) as Record<string, unknown> ?? {}, outputs: stableJson(outputs) as Record<string, unknown> ?? {},
      resolved: false, overrides: null, resolve: resolver,
    };
    this.emit({ type: 'paused', token, node_id: node.id, node_type: node.type, reason: 'exception', error,
      globals: this.pause.globals, outputs: this.pause.outputs, history: this.variableHistory.map((h) => ({ ...h })) });
    const action = await promise;
    const overrides = this.pause?.token === token ? this.pause.overrides : null;
    if (action === 'continue') this.stepMode = false;
    if (action === 'stop') this.cancelled = true;
    if (this.cancelled) return { action: 'stop' };
    if (overrides) this.seedBaseline({ ...globalsNow, ...overrides });
    return { action: action === 'step' ? 'continue' : action, ...(overrides ? { overrides } : {}) };
  }
  projection(): Record<string, unknown> | null {
    if (!this.pause || this.pause.resolved) return null;
    return { token: this.pause.token, node_id: this.pause.nodeId, node_type: this.pause.nodeType,
      graph_id: this.graphId, reason: this.pause.reason };
  }

  pauseMatches(token: string): boolean { return this.pause?.token === token; }

  resolvePause(token: string, action: 'step' | 'continue' | 'stop', globals?: Record<string, unknown>): 'ok' | 'not_found' | 'already' | 'invalid_globals' {
    const pause = this.pause;
    if (!pause || pause.token !== token) return 'not_found';
    if (pause.resolved) return 'already';
    if (globals !== undefined && action !== 'stop') {
      if (!globals || typeof globals !== 'object' || Array.isArray(globals)) return 'invalid_globals';
      const cleaned: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(globals)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return 'invalid_globals';
        try { JSON.stringify(value); } catch { return 'invalid_globals'; }
        cleaned[key] = value;
      }
      pause.overrides = cleaned;
    }
    pause.resolved = true;
    pause.resolve(action);
    return 'ok';
  }
}

class DebugBroker {
  private sessions: DebugSession[] = [];

  create(tenant: string, graphId: string, breakpoints: BreakpointSpec[], emit: (event: Record<string, unknown>) => void): DebugSession {
    const map = new Map<string, BreakpointSpec>();
    for (const bp of breakpoints) map.set(bp.nodeId, bp);
    const session = new DebugSession(tenant, graphId, map, emit);
    this.sessions.push(session);
    if (this.sessions.length > 200) this.sessions.shift();
    return session;
  }

  listPending(tenant: string): Array<Record<string, unknown>> {
    const items: Array<Record<string, unknown>> = [];
    for (const session of this.sessions) {
      if (session.tenant !== tenant) continue;
      const proj = session.projection();
      if (proj) items.push(proj);
    }
    return items;
  }

  resume(tenant: string, token: string, action: 'step' | 'continue' | 'stop', globals?: Record<string, unknown>): { status: 'ok' | 'not_found' | 'already' | 'invalid_globals'; message?: string } {
    for (const session of this.sessions) {
      if (session.tenant !== tenant) continue;
      if (!session.pauseMatches(token)) continue;
      const result = session.resolvePause(token, action, globals);
      if (result === 'invalid_globals') return { status: result, message: globals && typeof globals === 'object' && !Array.isArray(globals)
        ? 'globals 仅支持合法标识符顶层键且值必须可 JSON 序列化' : 'globals 必须为对象（仅支持 global 作用域顶层键）' };
      return { status: result };
    }
    return { status: 'not_found' };
  }
}

export const debugBroker = new DebugBroker();
