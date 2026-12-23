import catalog from './catalog.json' with { type: 'json' };

export interface CatalogTemplate {
  id: string; name: string; description: string; tags: string[]; category: string;
  graph: Record<string, unknown>;
}

const EN: Record<string, { name: string; description: string }> = {
  'refund-auto': {
    name: 'Auto Refund Approval',
    description: 'E-commerce refund golden flow: AI decides by reason and amount; auto-refunds within limit, routes to human review above limit.',
  },
  'http-orders-branch': {
    name: 'HTTP Order Fetch + Conditional Branch',
    description: 'Generic HTTP fetch of demo orders; branch by HTTP status code to send a success notification or a failure alert.',
  },
  'sql-query-notify': {
    name: 'SQL Query + Conditional Notification',
    description: 'Query demo order DB by threshold (bound parameter); notify ops on large orders, else send a routine inspection message. Runtime input: min_amount.',
  },
  'sql-approval-write': {
    name: 'SQL Write After Approval',
    description: 'Write operation requires human approval first: execute UPDATE on approval; on rejection (incl. timeout) send a notification. Runtime input: order_id.',
  },
  'approval-timeout-reject': {
    name: 'Approval Timeout Auto-Reject Demo',
    description: 'Human-in-the-loop node auto-rejects if not approved within 10s, branching to approval or rejection notification paths.',
  },
};

export const CATALOG_TEMPLATES = catalog as CatalogTemplate[];

export function getCatalogTemplate(id: string): CatalogTemplate | undefined {
  return CATALOG_TEMPLATES.find((template) => template.id === id);
}

export function resolveLocale(header: unknown): 'zh-CN' | 'en-US' {
  if (typeof header !== 'string' || !header) return 'zh-CN';
  for (const part of header.split(',')) {
    const lang = part.split(';')[0]!.trim().replace(/_/g, '-').toLowerCase();
    if (lang === 'zh-cn' || lang === 'en-us') return lang === 'en-us' ? 'en-US' : 'zh-CN';
  }
  const first = header.split(',')[0]!.split(';')[0]!.trim().replace(/_/g, '-').toLowerCase();
  if (first.startsWith('zh')) return 'zh-CN';
  if (first.startsWith('en')) return 'en-US';
  return 'zh-CN';
}

export function localizeCatalog(template: CatalogTemplate, locale: string): CatalogTemplate {
  if (locale !== 'en-US') return template;
  const translated = EN[template.id];
  return translated ? { ...template, ...translated } : template;
}

const PARAM_TYPES = new Set(['string', 'number', 'boolean', 'select', 'object', 'array']);
const PARAM_KEYS = new Set(['type', 'label', 'required', 'default', 'hint', 'options', 'properties', 'items', 'minItems', 'maxItems', 'visibleWhen']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateParamDecl(name: string, raw: unknown, errors: string[], depth = 0): void {
  if (!isRecord(raw)) { errors.push(`参数 ${name} 的声明必须是对象`); return; }
  const unknown = Object.keys(raw).filter((key) => !PARAM_KEYS.has(key)).sort();
  if (unknown.length) errors.push(`参数 ${name} 含未知字段：${unknown.join(', ')}`);
  const type = raw.type === undefined ? 'string' : raw.type;
  if (typeof type !== 'string' || !PARAM_TYPES.has(type)) {
    errors.push(`参数 ${name} 的 type 必须是 string/number/boolean/select/object/array 之一`);
  }
  if (raw.label !== undefined && raw.label !== null) {
    if (typeof raw.label !== 'string') errors.push(`参数 ${name} 的 label 必须是字符串`);
    else if (raw.label.length > 40) errors.push(`参数 ${name} 的 label 长度须在 40 字符以内`);
  }
  if ('required' in raw && typeof raw.required !== 'boolean') errors.push(`参数 ${name} 的 required 必须是布尔值`);
  if (type === 'select') {
    const options = raw.options;
    if (!Array.isArray(options) || options.length === 0 || options.length > 20 || !options.every((o) => typeof o === 'string')) {
      errors.push(`参数 ${name} 的 options 必须是非空字符串列表（≤20 项）`);
    }
  }
  if (type === 'object') {
    if (!isRecord(raw.properties)) errors.push(`参数 ${name} 的 properties 必须是对象`);
    else if (depth + 1 > 4) errors.push(`参数 ${name} 的嵌套深度超过上限（4）`);
    else for (const [subname, subdecl] of Object.entries(raw.properties)) validateParamDecl(`${name}.${subname}`, subdecl, errors, depth + 1);
  }
  if (type === 'array') {
    if (!isRecord(raw.items)) errors.push(`参数 ${name} 的 items 必须是对象`);
    else if (depth + 1 > 4) errors.push(`参数 ${name} 的嵌套深度超过上限（4）`);
    else validateParamDecl(`${name}[]`, raw.items, errors, depth + 1);
    for (const key of ['minItems', 'maxItems']) {
      const value = raw[key];
      if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
        errors.push(`参数 ${name} 的 ${key} 必须是非负整数`);
      }
    }
    if (typeof raw.minItems === 'number' && typeof raw.maxItems === 'number' && raw.minItems > raw.maxItems) {
      errors.push(`参数 ${name} 的 minItems 不能大于 maxItems`);
    }
  }
  if (raw.visibleWhen !== undefined && raw.visibleWhen !== null) {
    if (!isRecord(raw.visibleWhen) || typeof raw.visibleWhen.field !== 'string') {
      errors.push(`参数 ${name} 的 visibleWhen 必须是 {field, equals} 对象`);
    } else if (!raw.visibleWhen.field) errors.push(`参数 ${name} 的 visibleWhen.field 不能为空`);
  }
}

export function validateTemplateParams(params: unknown): string[] {
  if (!isRecord(params)) return ['参数声明必须是对象'];
  const errors: string[] = [];
  for (const [name, decl] of Object.entries(params)) validateParamDecl(name, decl, errors);
  return errors;
}

function validateParamValue(name: string, decl: Record<string, unknown>, value: unknown, errors: string[]): void {
  const type = decl.type === undefined ? 'string' : decl.type;
  if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`参数 ${name} 必须是数字`);
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`参数 ${name} 必须是布尔值`);
  } else if (type === 'select') {
    const options = Array.isArray(decl.options) ? decl.options : [];
    if (!options.includes(value)) errors.push(`参数 ${name} 的值不在可选范围内`);
  } else if (type === 'object') {
    if (!isRecord(value)) { errors.push(`参数 ${name} 必须是对象`); return; }
    const properties = isRecord(decl.properties) ? decl.properties : {};
    for (const [subname, subdecl] of Object.entries(properties)) {
      const sub = isRecord(subdecl) ? subdecl : {};
      if (!(subname in value)) {
        if (sub.required) errors.push(`参数 ${name}.${subname} 为必填`);
        continue;
      }
      validateParamValue(`${name}.${subname}`, sub, value[subname], errors);
    }
    for (const subname of Object.keys(value)) {
      if (!(subname in properties)) errors.push(`参数 ${name} 含未知子字段：${subname}`);
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) { errors.push(`参数 ${name} 必须是数组`); return; }
    const items = isRecord(decl.items) ? decl.items : {};
    const minItems = decl.minItems; const maxItems = decl.maxItems;
    if (typeof minItems === 'number' && value.length < minItems) errors.push(`参数 ${name} 至少需要 ${minItems} 项`);
    if (typeof maxItems === 'number' && value.length > maxItems) errors.push(`参数 ${name} 最多允许 ${maxItems} 项`);
    value.forEach((item, index) => validateParamValue(`${name}[${index}]`, items, item, errors));
  } else if (type === 'string') {
    if (typeof value !== 'string') errors.push(`参数 ${name} 必须是字符串`);
  }
}

export function validateInstantiateValues(params: Record<string, unknown>, values: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const [name, rawDecl] of Object.entries(params)) {
    const decl = isRecord(rawDecl) ? rawDecl : {};
    const present = name in values;
    if (decl.required && !present) { errors.push(`参数 ${name} 为必填`); continue; }
    if (present) validateParamValue(name, decl, values[name], errors);
  }
  for (const name of Object.keys(values)) {
    if (!(name in params)) errors.push(`未知参数：${name}`);
  }
  return errors;
}

export function matchesTemplateQuery(template: Record<string, unknown>, query: string): boolean {
  if (!query) return true;
  const tags = Array.isArray(template.tags) ? template.tags.join(' ') : '';
  return [template.name, template.description, tags, template.category]
    .some((part) => String(part ?? '').toLowerCase().includes(query.toLowerCase()));
}

export function parseGraphForTemplate(raw: unknown): void {
  if (!isRecord(raw)) throw new Error('图定义必须是对象');
  if (!Array.isArray(raw.nodes)) throw new Error('图定义缺少 nodes 列表');
  raw.nodes.forEach((node, index) => {
    if (!isRecord(node)) throw new Error(`nodes[${index}] 必须是对象`);
    if (typeof node.id !== 'string' || !node.id) throw new Error(`nodes[${index}].id 必须是非空字符串`);
    if (typeof node.type !== 'string' || !node.type) throw new Error(`nodes[${index}].type 必须是非空字符串`);
    if (typeof node.name !== 'string' || !node.name) throw new Error(`nodes[${index}].name 必须是非空字符串`);
  });
  if (raw.edges !== undefined) {
    if (!Array.isArray(raw.edges)) throw new Error('edges 必须是数组');
    raw.edges.forEach((edge, index) => {
      if (!isRecord(edge)) throw new Error(`edges[${index}] 必须是对象`);
      for (const key of ['id', 'source', 'target']) {
        if (typeof edge[key] !== 'string' || !edge[key]) throw new Error(`edges[${index}].${key} 必须是非空字符串`);
      }
    });
  }
}
