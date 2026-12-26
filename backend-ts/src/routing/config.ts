export class RolloutConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RolloutConfigError';
  }
}

export interface GateMetric {
  id: 'run_error_rate' | 'manual_escalation_rate' | 'refund_amount_diff_rate';
  threshold: number;
  compareWith: number | null;
  minSamples: number | null;
}

export interface GateConfig {
  observeMinutes: number;
  autoRollback: boolean;
  minSamples: number;
  metrics: GateMetric[];
}

export type RolloutRule =
  | { to: 'internal'; tenants: string[] }
  | { to: 'lowValueBucket'; field: string; op: '<='; value: number; percent: number }
  | { to: 'canary'; percent: number }
  | { to: 'full' };

export interface RolloutConfig {
  strategy: 'progressive';
  rules: RolloutRule[];
  gate: GateConfig;
  inFlightPolicy: 'pin-to-version';
}

const SEGMENT_ORDER = ['internal', 'lowValueBucket', 'canary', 'full'] as const;
const METRIC_IDS = new Set(['run_error_rate', 'manual_escalation_rate', 'refund_amount_diff_rate']);
const SEGMENTS = new Set(['internal', 'lowValueBucket', 'canary', 'full']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fieldError(loc: string, message: string): string {
  return loc ? `${loc}：${message}` : message;
}

function parseInteger(value: unknown, loc: string, opts: { ge?: number; le?: number } = {}): { value?: number; error?: string } {
  if (typeof value === 'boolean' || typeof value !== 'number' || !Number.isFinite(value)) {
    return { error: fieldError(loc, 'Input should be a valid integer') };
  }
  if (!Number.isInteger(value)) return { error: fieldError(loc, 'Input should be a valid integer') };
  if (opts.ge !== undefined && value < opts.ge) {
    return { error: fieldError(loc, `Input should be greater than or equal to ${opts.ge}`) };
  }
  if (opts.le !== undefined && value > opts.le) {
    return { error: fieldError(loc, `Input should be less than or equal to ${opts.le}`) };
  }
  return { value };
}

function parseNumber(value: unknown, loc: string, opts: { ge?: number; le?: number } = {}): { value?: number; error?: string } {
  if (typeof value === 'boolean' || typeof value !== 'number' || !Number.isFinite(value)) {
    return { error: fieldError(loc, 'Input should be a valid number') };
  }
  if (opts.ge !== undefined && value < opts.ge) {
    return { error: fieldError(loc, `Input should be greater than or equal to ${opts.ge}`) };
  }
  if (opts.le !== undefined && value > opts.le) {
    return { error: fieldError(loc, `Input should be less than or equal to ${opts.le}`) };
  }
  return { value };
}

function parseGate(raw: unknown, errors: string[]): GateConfig {
  const gate: GateConfig = { observeMinutes: 60, autoRollback: true, minSamples: 3, metrics: [] };
  if (raw === undefined) return gate;
  if (!isRecord(raw)) {
    errors.push(fieldError('gate', 'Input should be a valid dictionary or instance of GateConfig'));
    return gate;
  }
  if (raw.observeMinutes !== undefined) {
    const parsed = parseInteger(raw.observeMinutes, 'gate.observeMinutes', { ge: 1 });
    if (parsed.error) errors.push(parsed.error); else gate.observeMinutes = parsed.value!;
  }
  if (raw.autoRollback !== undefined) {
    if (typeof raw.autoRollback !== 'boolean') errors.push(fieldError('gate.autoRollback', 'Input should be a valid boolean'));
    else gate.autoRollback = raw.autoRollback;
  }
  if (raw.minSamples !== undefined) {
    const parsed = parseInteger(raw.minSamples, 'gate.minSamples', { ge: 1 });
    if (parsed.error) errors.push(parsed.error); else gate.minSamples = parsed.value!;
  }
  if (raw.metrics !== undefined) {
    if (!Array.isArray(raw.metrics)) {
      errors.push(fieldError('gate.metrics', 'Input should be a valid list'));
    } else {
      raw.metrics.forEach((item, index) => {
        const loc = `gate.metrics.${index}`;
        if (!isRecord(item)) {
          errors.push(fieldError(loc, 'Input should be a valid dictionary'));
          return;
        }
        const id = typeof item.id === 'string' && METRIC_IDS.has(item.id) ? item.id as GateMetric['id'] : null;
        if (!id) errors.push(fieldError(`${loc}.id`, "Input should be 'run_error_rate', 'manual_escalation_rate' or 'refund_amount_diff_rate'"));
        const threshold = parseNumber(item.threshold, `${loc}.threshold`, { ge: 0, le: 1 });
        if (threshold.error) errors.push(threshold.error);
        let compareWith: number | null = null;
        if (item.compareWith !== undefined && item.compareWith !== null) {
          const parsed = parseInteger(item.compareWith, `${loc}.compareWith`);
          if (parsed.error) errors.push(parsed.error); else compareWith = parsed.value!;
        }
        let minSamples: number | null = null;
        if (item.minSamples !== undefined && item.minSamples !== null) {
          const parsed = parseInteger(item.minSamples, `${loc}.minSamples`, { ge: 1 });
          if (parsed.error) errors.push(parsed.error); else minSamples = parsed.value!;
        }
        if (id && !threshold.error) {
          gate.metrics.push({ id, threshold: threshold.value!, compareWith, minSamples });
        }
      });
    }
  }
  const ids = gate.metrics.map((metric) => metric.id);
  if (new Set(ids).size !== ids.length) errors.push('gate.metrics 指标 id 不可重复');
  return gate;
}

function parseRule(raw: unknown, index: number, errors: string[]): RolloutRule | null {
  const loc = `rules.${index}`;
  if (!isRecord(raw)) {
    errors.push(fieldError(loc, 'Input should be a valid dictionary'));
    return null;
  }
  const to = raw.to;
  if (typeof to !== 'string' || !SEGMENTS.has(to)) {
    errors.push(fieldError(`${loc}.to`, "Input should be 'internal', 'lowValueBucket', 'canary' or 'full'"));
    return null;
  }
  if (to === 'internal') {
    let tenants: string[] = [];
    if (raw.tenants !== undefined) {
      if (!Array.isArray(raw.tenants) || !raw.tenants.every((v) => typeof v === 'string')) {
        errors.push(fieldError(`${loc}.tenants`, 'Input should be a valid list of strings'));
      } else {
        tenants = [...raw.tenants];
      }
    }
    return { to: 'internal', tenants };
  }
  if (to === 'lowValueBucket') {
    const field = raw.field === undefined ? 'payload.amount' : raw.field;
    if (typeof field !== 'string') {
      errors.push(fieldError(`${loc}.field`, 'Input should be a valid string'));
    } else if (!field.startsWith('payload.')) {
      errors.push('低金额桶 field 必须是 payload.<键> 路径（v1 固定 payload.amount）');
    }
    const op = raw.op === undefined ? '<=' : raw.op;
    if (op !== '<=') errors.push(fieldError(`${loc}.op`, "Input should be '<='"));
    const value = parseNumber(raw.value, `${loc}.value`);
    if (value.error) errors.push(value.error);
    let percent = 100;
    if (raw.percent !== undefined) {
      const parsed = parseInteger(raw.percent, `${loc}.percent`, { ge: 1, le: 100 });
      if (parsed.error) errors.push(parsed.error); else percent = parsed.value!;
    }
    if (typeof field === 'string' && field.startsWith('payload.') && op === '<=' && !value.error) {
      return { to: 'lowValueBucket', field, op: '<=', value: value.value!, percent };
    }
    return null;
  }
  if (to === 'canary') {
    const percent = parseInteger(raw.percent, `${loc}.percent`, { ge: 1, le: 100 });
    if (percent.error) {
      errors.push(percent.error);
      return null;
    }
    return { to: 'canary', percent: percent.value! };
  }
  return { to: 'full' };
}

export function validateRolloutConfig(raw: unknown): RolloutConfig {
  if (!isRecord(raw)) {
    throw new RolloutConfigError('rollout 配置必须是 JSON 对象');
  }
  const errors: string[] = [];
  let strategy: 'progressive' = 'progressive';
  if (raw.strategy !== undefined) {
    if (raw.strategy !== 'progressive') errors.push(fieldError('strategy', "Input should be 'progressive'"));
    else strategy = 'progressive';
  }
  const rules: RolloutRule[] = [];
  if (raw.rules !== undefined) {
    if (!Array.isArray(raw.rules)) {
      errors.push(fieldError('rules', 'Input should be a valid list'));
    } else {
      raw.rules.forEach((item, index) => {
        const rule = parseRule(item, index, errors);
        if (rule) rules.push(rule);
      });
    }
  }
  const gate = parseGate(raw.gate, errors);
  let inFlightPolicy: 'pin-to-version' = 'pin-to-version';
  if (raw.inFlightPolicy !== undefined) {
    if (raw.inFlightPolicy !== 'pin-to-version') {
      errors.push(fieldError('inFlightPolicy', "Input should be 'pin-to-version'"));
    } else {
      inFlightPolicy = 'pin-to-version';
    }
  }
  // 规则段固定序校验（仅在规则本身可解析且无重复时报告与 Python 相同的语义错误）
  const seen: string[] = [];
  for (const rule of rules) {
    if (seen.includes(rule.to)) {
      errors.push(`灰度规则段 ${rule.to} 重复，每段至多一条`);
    }
    seen.push(rule.to);
  }
  const sorted = [...seen].sort((a, b) => SEGMENT_ORDER.indexOf(a as typeof SEGMENT_ORDER[number]) - SEGMENT_ORDER.indexOf(b as typeof SEGMENT_ORDER[number]));
  if (new Set(seen).size === seen.length && seen.join(',') !== sorted.join(',')) {
    errors.push('灰度规则段顺序必须为 internal→lowValueBucket→canary→full（固定序，不可重排）');
  }
  if (errors.length > 0) {
    throw new RolloutConfigError(`灰度配置非法：${errors.join('；')}`);
  }
  return { strategy, rules, gate, inFlightPolicy };
}

export function defaultRolloutConfig(): RolloutConfig {
  return {
    strategy: 'progressive',
    rules: [],
    gate: { observeMinutes: 60, autoRollback: true, minSamples: 3, metrics: [] },
    inFlightPolicy: 'pin-to-version',
  };
}
