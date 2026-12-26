import type { Pool, PoolClient } from 'pg';

export class MessageTemplateNameConflict extends Error {
  constructor(readonly templateName: string) {
    super(`消息模板名称已存在：${templateName}`);
    this.name = 'MessageTemplateNameConflict';
  }
}

export interface MessageTemplate {
  id: string;
  name: string;
  kind: string;
  subject: string;
  body: string;
  variables: string[];
  created_at: string;
  updated_at: string;
}

export interface MessageTemplateSummary {
  id: string;
  name: string;
  kind: string;
  subject: string;
  variables: string[];
  updated_at: string;
}

const TEMPLATE_VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KINDS = new Set(['approval', 'alert']);

export function extractPlaceholders(text: string): string[] {
  const seen: string[] = [];
  for (const match of text.matchAll(TEMPLATE_VAR_RE)) {
    const name = (match[1] ?? '').trim();
    if (name && !seen.includes(name)) seen.push(name);
  }
  return seen;
}

export interface MessageTemplateInput {
  name: string;
  kind: string;
  subject: string;
  body: string;
  variables: string[];
}

export function validateMessageTemplate(input: MessageTemplateInput): string[] {
  const errors: string[] = [];
  const { name, kind, subject, body, variables } = input;
  if (typeof kind !== 'string' || !KINDS.has(kind)) errors.push('kind 必须是 approval 或 alert');
  if (typeof name !== 'string' || !name.trim()) {
    errors.push('模板名称不能为空');
  } else if (name.trim().length > 64) {
    errors.push('模板名称长度须在 64 字符以内');
  }
  if (typeof subject !== 'string' || !subject.trim()) {
    errors.push('邮件主题不能为空');
  } else if (subject.length > 200) {
    errors.push('邮件主题长度须在 200 字符以内');
  }
  if (typeof body !== 'string' || !body.trim()) {
    errors.push('正文不能为空');
  } else if (body.length > 4000) {
    errors.push('正文长度须在 4000 字符以内');
  }
  if (!Array.isArray(variables)) {
    errors.push('variables 必须是字符串列表');
  } else {
    if (variables.length > 20) errors.push('模板变量声明不能超过 20 个');
    const seen = new Set<string>();
    for (const value of variables) {
      if (typeof value !== 'string' || !VAR_NAME_RE.test(value)) {
        errors.push(`变量名 ${JSON.stringify(value)} 不合法（须 [A-Za-z_][A-Za-z0-9_]*）`);
      } else if (seen.has(value)) {
        errors.push(`变量名重复：${value}`);
      } else {
        seen.add(value);
      }
    }
  }
  const declared = new Set(Array.isArray(variables) ? variables.filter((value) => typeof value === 'string') : []);
  for (const [partName, part] of [['邮件主题', subject], ['正文', body]] as const) {
    if (typeof part !== 'string') continue;
    for (const placeholder of extractPlaceholders(part)) {
      if (!declared.has(placeholder)) {
        errors.push(`${partName} 含未声明变量 ${placeholder}（须在 variables 中声明）`);
      }
    }
  }
  return errors;
}

function nowIso(): string {
  return new Date().toISOString().replace('Z', '000+00:00');
}

function toModel(row: Record<string, unknown>): MessageTemplate {
  let variables = row.variables;
  if (typeof variables === 'string') variables = JSON.parse(variables);
  return {
    id: String(row.id),
    name: String(row.name),
    kind: String(row.kind),
    subject: String(row.subject),
    body: String(row.body),
    variables: Array.isArray(variables) ? variables.map(String) : [],
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function messageTemplateSummary(tpl: MessageTemplate): MessageTemplateSummary {
  return {
    id: tpl.id, name: tpl.name, kind: tpl.kind, subject: tpl.subject,
    variables: [...tpl.variables], updated_at: tpl.updated_at,
  };
}

export class PgMessageTemplateStore {
  constructor(private readonly pool: Pool, private readonly tenantId: string) {}

  async add(input: MessageTemplateInput): Promise<MessageTemplate> {
    const createdAt = nowIso();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const seqResult = await client.query<{ seq: string | null }>(
        `SELECT seq FROM message_templates WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
        [this.tenantId],
      );
      const seq = (seqResult.rows[0]?.seq ? Number(seqResult.rows[0].seq) : 0) + 1;
      const id = `mtpl-${seq}`;
      try {
        await client.query(
          `INSERT INTO message_templates
            (tenant_id, id, seq, name, kind, subject, body, variables, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $9)`,
          [this.tenantId, id, seq, input.name, input.kind, input.subject, input.body,
            JSON.stringify(input.variables), createdAt],
        );
      } catch (error) {
        if ((error as { code?: string }).code === '23505') throw new MessageTemplateNameConflict(input.name);
        throw error;
      }
      await client.query('COMMIT');
      return {
        id, name: input.name, kind: input.kind, subject: input.subject, body: input.body,
        variables: [...input.variables], created_at: createdAt, updated_at: createdAt,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async get(templateId: string): Promise<MessageTemplate | null> {
    const result = await this.pool.query(
      `SELECT id, name, kind, subject, body, variables, created_at, updated_at
       FROM message_templates WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, templateId],
    );
    return result.rows[0] ? toModel(result.rows[0]) : null;
  }

  async list(kind?: string | null): Promise<MessageTemplate[]> {
    const result = kind !== undefined && kind !== null
      ? await this.pool.query(
        `SELECT id, name, kind, subject, body, variables, created_at, updated_at
         FROM message_templates WHERE tenant_id = $1 AND kind = $2 ORDER BY seq DESC`,
        [this.tenantId, kind],
      )
      : await this.pool.query(
        `SELECT id, name, kind, subject, body, variables, created_at, updated_at
         FROM message_templates WHERE tenant_id = $1 ORDER BY seq DESC`,
        [this.tenantId],
      );
    return result.rows.map((row) => toModel(row));
  }

  async update(templateId: string, input: MessageTemplateInput): Promise<MessageTemplate | null> {
    const existing = await this.get(templateId);
    if (existing === null) return null;
    let updatedAt = nowIso();
    if (updatedAt === existing.updated_at) {
      updatedAt = new Date(Date.now() + 1).toISOString().replace('Z', '000+00:00');
    }
    try {
      const result = await this.pool.query(
        `UPDATE message_templates SET name = $1, kind = $2, subject = $3, body = $4,
           variables = $5::jsonb, updated_at = $6
         WHERE tenant_id = $7 AND id = $8`,
        [input.name, input.kind, input.subject, input.body, JSON.stringify(input.variables),
          updatedAt, this.tenantId, templateId],
      );
      if (result.rowCount === 0) return null;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new MessageTemplateNameConflict(input.name);
      throw error;
    }
    return this.get(templateId);
  }

  async delete(templateId: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM message_templates WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, templateId],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
