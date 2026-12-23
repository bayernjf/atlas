import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { ApiError } from '../errors.js';
import {
  MessageTemplateNameConflict, PgMessageTemplateStore, messageTemplateSummary,
  validateMessageTemplate, type MessageTemplateInput,
} from '../message/templates.js';
import { validateRules } from '../monitoring/rules.js';
import {
  PgUserRuleTemplateStore, RuleTemplateNameConflict, cloneRuleTemplate,
  getRuleTemplate, listRuleTemplates,
} from '../monitoring/rule_templates.js';

export type Capability = 'read' | 'operate' | 'administer';

export interface TemplateRouteDeps {
  resolveActor(request: FastifyRequest, capability: Capability): Promise<{ tenant: string; actor: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function queryValue(request: FastifyRequest, name: string): string | undefined {
  const value = (request.query as Record<string, unknown> | undefined)?.[name];
  if (value === undefined || value === null) return undefined;
  return Array.isArray(value) ? String(value[0]) : String(value);
}

function messageTemplateInput(raw: unknown): { input: MessageTemplateInput; variables: string[] } {
  if (!isRecord(raw)) throw new ApiError(422, [{ message: '请求体必须为对象', received: raw }]);
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const kind = raw.kind === undefined ? 'approval' : raw.kind;
  const subject = typeof raw.subject === 'string' ? raw.subject : '';
  const body = typeof raw.body === 'string' ? raw.body : '';
  const variables = raw.variables === undefined ? [] : raw.variables;
  if (typeof kind === 'string' && kind !== 'approval' && kind !== 'alert' && kind.length > 0) {
    const errors = [`kind 必须是 approval 或 alert`];
    throw new ApiError(422, errors.join('；'));
  }
  if (typeof raw.name === 'string' && raw.name.length > 0 && name.length === 0) {
    throw new ApiError(422, '模板名称不能为空');
  }
  if (raw.name === undefined) {
    throw new ApiError(422, '模板名称不能为空');
  }
  if (typeof name === 'string' && name.length > 64) {
    throw new ApiError(422, '模板名称长度须在 64 字符以内');
  }
  if (typeof subject === 'string' && subject.length > 200) {
    throw new ApiError(422, '邮件主题长度须在 200 字符以内');
  }
  if (typeof body === 'string' && body.length > 4000) {
    throw new ApiError(422, '正文长度须在 4000 字符以内');
  }
  if (Array.isArray(variables) && variables.length > 20) {
    throw new ApiError(422, '模板变量声明不能超过 20 个');
  }
  const input = { name, kind: kind as string, subject, body, variables: variables as string[] };
  const errors = validateMessageTemplate(input);
  if (errors.length > 0) throw new ApiError(422, errors.join('；'));
  const uniqueVariables = [...new Set(input.variables)];
  return { input: { ...input, variables: uniqueVariables }, variables: uniqueVariables };
}

function messageConflict(error: MessageTemplateNameConflict): ApiError {
  return new ApiError(409, {
    code: 'MESSAGE_TEMPLATE_NAME_CONFLICT',
    message: `消息模板名称已存在：${error.templateName}`,
    params: { name: error.templateName },
  });
}

function ruleTemplateInput(raw: unknown): { name: string; description: string; tags: string[]; config: Record<string, unknown> } {
  if (!isRecord(raw)) throw new ApiError(422, [{ message: '请求体必须为对象', received: raw }]);
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) throw new ApiError(422, '模板名称不能为空');
  if (name.length > 64) throw new ApiError(422, '模板名称长度须在 64 字符以内');
  const description = raw.description === undefined ? '' : raw.description;
  if (typeof description !== 'string') throw new ApiError(422, [{ message: 'description 必须为字符串', received: description }]);
  if (description.length > 500) throw new ApiError(422, '模板描述长度须在 500 字符以内');
  const tags = raw.tags === undefined ? [] : raw.tags;
  if (!Array.isArray(tags)) throw new ApiError(422, [{ message: 'tags 必须为字符串列表', received: tags }]);
  if (tags.length > 10) throw new ApiError(422, '模板标签不能超过 10 个');
  for (const tag of tags) {
    if (typeof tag !== 'string' || tag.length < 1 || tag.length > 20) {
      throw new ApiError(422, '标签长度须在 1-20 字符之间');
    }
  }
  const config = raw.config;
  const errors = validateRules(config);
  if (errors.length > 0) throw new ApiError(422, errors.join('；'));
  return { name, description: description.trim(), tags: [...tags], config: config as Record<string, unknown> };
}

export function registerTemplateRoutes(app: FastifyInstance, pool: Pool, deps: TemplateRouteDeps): void {
  app.get('/api/message-templates', { schema: { operationId: 'list_message_templates' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const store = new PgMessageTemplateStore(pool, tenant);
    const kind = queryValue(request, 'kind');
    const items = await store.list(kind);
    return { items: items.map(messageTemplateSummary) };
  });

  app.get('/api/message-templates/:template_id', { schema: { operationId: 'get_message_template' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { template_id: templateId } = request.params as { template_id: string };
    const store = new PgMessageTemplateStore(pool, tenant);
    const template = await store.get(templateId);
    if (template === null) throw new ApiError(404, `消息模板不存在：${templateId}`);
    return template;
  });

  app.post('/api/message-templates', { schema: { operationId: 'create_message_template' } }, async (request, reply: FastifyReply) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { input } = messageTemplateInput(request.body);
    const store = new PgMessageTemplateStore(pool, tenant);
    try {
      const created = await store.add(input);
      return reply.code(201).send(created);
    } catch (error) {
      if (error instanceof MessageTemplateNameConflict) throw messageConflict(error);
      throw error;
    }
  });

  app.put('/api/message-templates/:template_id', { schema: { operationId: 'update_message_template' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { template_id: templateId } = request.params as { template_id: string };
    const { input } = messageTemplateInput(request.body);
    const store = new PgMessageTemplateStore(pool, tenant);
    try {
      const updated = await store.update(templateId, input);
      if (updated === null) throw new ApiError(404, `消息模板不存在：${templateId}`);
      return updated;
    } catch (error) {
      if (error instanceof MessageTemplateNameConflict) throw messageConflict(error);
      throw error;
    }
  });

  app.delete('/api/message-templates/:template_id', { schema: { operationId: 'delete_message_template' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'operate');
    const { template_id: templateId } = request.params as { template_id: string };
    const store = new PgMessageTemplateStore(pool, tenant);
    if (!(await store.delete(templateId))) throw new ApiError(404, `消息模板不存在：${templateId}`);
    return { deleted: true };
  });

  app.get('/api/alert-rule-templates', { schema: { operationId: 'list_alert_rule_templates' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const store = new PgUserRuleTemplateStore(pool, tenant);
    const user = await store.list();
    const userItems = user.map((item) => ({
      id: item.id, name: item.name, description: item.description, tags: [...item.tags], source: 'user',
    }));
    const builtinItems = listRuleTemplates().map((item) => ({
      id: item.id, name: item.name, description: item.description, tags: [...item.tags], source: 'builtin',
    }));
    return { items: [...userItems, ...builtinItems] };
  });

  app.get('/api/alert-rule-templates/:template_id', { schema: { operationId: 'get_alert_rule_template' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'read');
    const { template_id: templateId } = request.params as { template_id: string };
    const builtin = getRuleTemplate(templateId);
    if (builtin) return { ...cloneRuleTemplate(builtin), source: 'builtin' };
    const store = new PgUserRuleTemplateStore(pool, tenant);
    const user = await store.get(templateId);
    if (user) return { ...user, source: 'user' };
    throw new ApiError(404, `告警规则模板不存在：${templateId}`);
  });

  app.post('/api/alert-rule-templates', { schema: { operationId: 'create_alert_rule_template' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const input = ruleTemplateInput(request.body);
    const store = new PgUserRuleTemplateStore(pool, tenant);
    try {
      const created = await store.add(input);
      return { ...created, source: 'user' };
    } catch (error) {
      if (error instanceof RuleTemplateNameConflict) throw new ApiError(409, error.message);
      throw error;
    }
  });

  app.put('/api/alert-rule-templates/:template_id', { schema: { operationId: 'update_alert_rule_template' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { template_id: templateId } = request.params as { template_id: string };
    if (getRuleTemplate(templateId)) throw new ApiError(404, `内置告警规则模板不可修改：${templateId}`);
    const input = ruleTemplateInput(request.body);
    const store = new PgUserRuleTemplateStore(pool, tenant);
    try {
      const updated = await store.update(templateId, input);
      if (updated === null) throw new ApiError(404, `告警规则模板不存在：${templateId}`);
      return { ...updated, source: 'user' };
    } catch (error) {
      if (error instanceof RuleTemplateNameConflict) throw new ApiError(409, error.message);
      throw error;
    }
  });

  app.delete('/api/alert-rule-templates/:template_id', { schema: { operationId: 'delete_alert_rule_template' } }, async (request) => {
    const { tenant } = await deps.resolveActor(request, 'administer');
    const { template_id: templateId } = request.params as { template_id: string };
    if (getRuleTemplate(templateId)) throw new ApiError(404, `内置告警规则模板不可删除：${templateId}`);
    const store = new PgUserRuleTemplateStore(pool, tenant);
    if (!(await store.delete(templateId))) throw new ApiError(404, `告警规则模板不存在：${templateId}`);
    return { deleted: true };
  });
}
