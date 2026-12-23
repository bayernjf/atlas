import type { Pool } from 'pg';

export interface RuleTemplateMeta {
  id: string;
  name: string;
  description: string;
  tags: string[];
  config: Record<string, unknown>;
}

export interface UserRuleTemplate {
  id: string;
  name: string;
  description: string;
  tags: string[];
  config: Record<string, unknown>;
  created_at: string;
}

export class RuleTemplateNameConflict extends Error {
  constructor(readonly templateName: string) {
    super(`告警规则模板名称已存在：${templateName}`);
    this.name = 'RuleTemplateNameConflict';
  }
}

function ruleConfig(opts: {
  consecutiveThreshold?: number;
  failureWindow?: number;
  failureMinSamples?: number;
  failureRate?: number;
  custom?: Array<Record<string, unknown>>;
  escalationAckMinutes?: number | null;
  recoveryHealthyStreak?: number;
  recoveryCooldownMinutes?: number | null;
} = {}): Record<string, unknown> {
  return {
    run_error: { enabled: true },
    node_failed: { enabled: true },
    consecutive_failures: { enabled: true, threshold: opts.consecutiveThreshold ?? 3 },
    failure_rate: {
      enabled: true,
      window: opts.failureWindow ?? 20,
      min_samples: opts.failureMinSamples ?? 5,
      rate: opts.failureRate ?? 0.5,
    },
    custom: (opts.custom ?? []).map((item) => ({
      cid: item.cid,
      name: item.name,
      enabled: item.enabled ?? true,
      expression: item.expression,
      severity: item.severity ?? 'warning',
    })),
    escalation_ack_minutes: opts.escalationAckMinutes ?? null,
    recovery_healthy_streak: opts.recoveryHealthyStreak ?? 1,
    recovery_cooldown_minutes: opts.recoveryCooldownMinutes ?? null,
  };
}

export const RULE_TEMPLATES: RuleTemplateMeta[] = [
  {
    id: 'default-balanced',
    name: '默认均衡',
    description: '内置四规则全开：连续失败 3 次、近 20 次失败率 ≥50% 告警；不自动升级，供一键复位默认。',
    tags: ['默认', '均衡'],
    config: ruleConfig(),
  },
  {
    id: 'strict-sre',
    name: '严格 SRE',
    description: '更敏感：连续失败 2 次、近 10 次失败率 ≥30% 即告警；warning 15 分钟未确认升级 critical，连续 2 次健康才恢复、30 分钟冷却抑制抖动。',
    tags: ['严格', '升级', 'flapping'],
    config: ruleConfig({
      consecutiveThreshold: 2, failureWindow: 10, failureMinSamples: 3, failureRate: 0.3,
      escalationAckMinutes: 15, recoveryHealthyStreak: 2, recoveryCooldownMinutes: 30,
    }),
  },
  {
    id: 'demo-lenient',
    name: '演示宽松',
    description: '适合演示/沙盘：连续失败 5 次、近 20 次至少 10 次样本且失败率 ≥80% 才告警，不自动升级，减少噪音。',
    tags: ['宽松', '演示'],
    config: ruleConfig({
      consecutiveThreshold: 5, failureWindow: 20, failureMinSamples: 10, failureRate: 0.8,
    }),
  },
  {
    id: 'custom-quickstart',
    name: '自定义规则上手',
    description: '在内置四规则基础上追加两条自定义表达式示例：任一节点失败即 critical、运行超过 5 秒 warning，可在规则编辑器中再调整。',
    tags: ['自定义', '示例', 'DSL'],
    config: ruleConfig({
      custom: [
        {
          cid: 'tpl-node-failed', name: '任一节点失败即告警', enabled: true,
          expression: '{{failedCount}} > 0', severity: 'critical',
        },
        {
          cid: 'tpl-slow-run', name: '运行超过 5 秒', enabled: true,
          expression: '{{durationMs}} > 5000', severity: 'warning',
        },
      ],
    }),
  },
];

export function listRuleTemplates(): RuleTemplateMeta[] {
  return RULE_TEMPLATES;
}

export function getRuleTemplate(templateId: string): RuleTemplateMeta | null {
  return RULE_TEMPLATES.find((item) => item.id === templateId) ?? null;
}

export function cloneRuleTemplate(tpl: RuleTemplateMeta): Record<string, unknown> {
  return {
    id: tpl.id, name: tpl.name, description: tpl.description,
    tags: [...tpl.tags], config: JSON.parse(JSON.stringify(tpl.config)) as Record<string, unknown>,
  };
}

function nowIso(): string {
  return new Date().toISOString().replace('Z', '000+00:00');
}

function parseJson(value: unknown, fallback: unknown): unknown {
  if (typeof value === 'string') return JSON.parse(value);
  return value ?? fallback;
}

function toUserTemplate(row: Record<string, unknown>): UserRuleTemplate {
  const tags = parseJson(row.tags, []);
  const config = parseJson(row.config, {});
  return {
    id: String(row.id),
    name: String(row.name),
    description: row.description === null || row.description === undefined ? '' : String(row.description),
    tags: Array.isArray(tags) ? tags.map(String) : [],
    config: (config && typeof config === 'object' ? config : {}) as Record<string, unknown>,
    created_at: String(row.created_at),
  };
}

export class PgUserRuleTemplateStore {
  constructor(private readonly pool: Pool, private readonly tenantId: string) {}

  async add(input: { name: string; description: string; tags: string[]; config: Record<string, unknown> }): Promise<UserRuleTemplate> {
    const createdAt = nowIso();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const duplicate = await client.query(
        `SELECT 1 FROM user_rule_templates WHERE tenant_id = $1 AND name = $2`,
        [this.tenantId, input.name],
      );
      if (duplicate.rows[0]) throw new RuleTemplateNameConflict(input.name);
      const seqResult = await client.query<{ seq: string | null }>(
        `SELECT seq FROM user_rule_templates WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
        [this.tenantId],
      );
      const seq = (seqResult.rows[0]?.seq ? Number(seqResult.rows[0].seq) : 0) + 1;
      const id = `urt-${seq}`;
      await client.query(
        `INSERT INTO user_rule_templates (tenant_id, id, seq, name, description, tags, config, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
        [this.tenantId, id, seq, input.name, input.description, JSON.stringify(input.tags),
          JSON.stringify(input.config), createdAt],
      );
      await client.query('COMMIT');
      return {
        id, name: input.name, description: input.description, tags: [...input.tags],
        config: JSON.parse(JSON.stringify(input.config)) as Record<string, unknown>, created_at: createdAt,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async get(templateId: string): Promise<UserRuleTemplate | null> {
    const result = await this.pool.query(
      `SELECT id, name, description, tags, config, created_at
       FROM user_rule_templates WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, templateId],
    );
    return result.rows[0] ? toUserTemplate(result.rows[0]) : null;
  }

  async list(): Promise<UserRuleTemplate[]> {
    const result = await this.pool.query(
      `SELECT id, name, description, tags, config, created_at
       FROM user_rule_templates WHERE tenant_id = $1 ORDER BY seq DESC`,
      [this.tenantId],
    );
    return result.rows.map(toUserTemplate);
  }

  async update(templateId: string, input: { name: string; description: string; tags: string[]; config: Record<string, unknown> }): Promise<UserRuleTemplate | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const conflict = await client.query(
        `SELECT 1 FROM user_rule_templates WHERE tenant_id = $1 AND name = $2 AND id <> $3`,
        [this.tenantId, input.name, templateId],
      );
      if (conflict.rows[0]) throw new RuleTemplateNameConflict(input.name);
      const result = await client.query(
        `UPDATE user_rule_templates SET name = $1, description = $2, tags = $3::jsonb, config = $4::jsonb
         WHERE tenant_id = $5 AND id = $6`,
        [input.name, input.description, JSON.stringify(input.tags), JSON.stringify(input.config), this.tenantId, templateId],
      );
      await client.query('COMMIT');
      if (result.rowCount === 0) return null;
      return this.get(templateId);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async delete(templateId: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM user_rule_templates WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, templateId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
