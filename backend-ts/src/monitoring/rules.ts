function isBool(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 200;
}

/** 轻量安全表达式校验：支持 {{var}}、数字/字符串/布尔/null、常见运算符、括号与函数调用。 */
export function validateExpression(expression: string): string[] {
  if (!expression || !expression.trim()) return ['表达式不能为空'];
  const text = expression.trim();
  let index = 0;
  let depth = 0;
  let sawOperand = false;
  const isDigit = (ch: string) => ch >= '0' && ch <= '9';
  while (index < text.length) {
    const ch = text[index]!;
    if (/\s/.test(ch)) { index += 1; continue; }
    if (ch === '{' && text[index + 1] === '{') {
      const end = text.indexOf('}}', index + 2);
      if (end < 0) return ['占位符未闭合：缺少 }}'];
      const name = text.slice(index + 2, end).trim();
      if (!name) return ['占位符不能为空'];
      if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*$/.test(name)) {
        return [`占位符变量名不合法：${name}`];
      }
      index = end + 2;
      sawOperand = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let cursor = index + 1;
      let closed = false;
      while (cursor < text.length) {
        if (text[cursor] === '\\') { cursor += 2; continue; }
        if (text[cursor] === ch) { closed = true; cursor += 1; break; }
        cursor += 1;
      }
      if (!closed) return ['字符串字面量未闭合'];
      index = cursor;
      sawOperand = true;
      continue;
    }
    if (isDigit(ch) || (ch === '.' && isDigit(text[index + 1] ?? ''))) {
      const match = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(text.slice(index));
      if (!match) return [`非法数字：${text.slice(index)}`];
      index += match[0].length;
      sawOperand = true;
      continue;
    }
    const two = text.slice(index, index + 2);
    if (['&&', '||', '==', '!=', '>=', '<='].includes(two)) {
      if ((two === '&&' || two === '||') && !sawOperand) return [`运算符 ${two} 缺少左操作数`];
      index += 2;
      sawOperand = false;
      continue;
    }
    if ('+-*/%><!'.includes(ch)) {
      index += 1;
      sawOperand = false;
      continue;
    }
    if (ch === '(') {
      const before = text.slice(0, index).trimEnd();
      if (!/[A-Za-z_][A-Za-z0-9_]*$/.test(before) && !/[)\]\d"']$/.test(before)) {
        // 分组括号：前面不能直接跟操作数（函数名允许）
      }
      depth += 1;
      index += 1;
      sawOperand = false;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth < 0) return ['括号不匹配：多余的右括号'];
      index += 1;
      sawOperand = true;
      continue;
    }
    if (ch === ',') {
      if (depth === 0) return ['逗号只能出现在函数参数中'];
      index += 1;
      sawOperand = false;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(index));
      const word = match![0];
      index += word.length;
      if (['true', 'false', 'null'].includes(word)) sawOperand = true;
      else if (text[index] === '(') sawOperand = true;
      else return [`未知标识符：${word}（变量须写作 {{${word}}}）`];
      continue;
    }
    return [`表达式包含非法字符：${ch}`];
  }
  if (depth !== 0) return ['括号不匹配：缺少右括号'];
  if (!sawOperand) return ['表达式不完整'];
  return [];
}

export function validateRules(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(raw)) return ['规则配置必须是对象'];
  for (const name of ['run_error', 'node_failed', 'consecutive_failures', 'failure_rate']) {
    if (!(name in raw)) errors.push(`缺少规则段：${name}`);
  }
  for (const name of ['run_error', 'node_failed']) {
    const section = raw[name];
    if (name in raw) {
      if (!isPlainObject(section) || !('enabled' in section) || !isBool(section.enabled)) {
        errors.push(`${name}.enabled 必须是布尔值`);
      }
    }
  }
  const consecutive = raw.consecutive_failures;
  if (isPlainObject(consecutive)) {
    if ('enabled' in consecutive && !isBool(consecutive.enabled)) {
      errors.push('consecutive_failures.enabled 必须是布尔值');
    }
    if (!boundedInt(consecutive.threshold)) {
      errors.push('consecutive_failures.threshold 必须是 1-200 的整数');
    }
  } else if ('consecutive_failures' in raw) {
    errors.push('consecutive_failures 必须是对象');
  }
  const rateRule = raw.failure_rate;
  if (isPlainObject(rateRule)) {
    if ('enabled' in rateRule && !isBool(rateRule.enabled)) {
      errors.push('failure_rate.enabled 必须是布尔值');
    }
    if (!boundedInt(rateRule.window)) errors.push('failure_rate.window 必须是 1-200 的整数');
    if (!boundedInt(rateRule.min_samples)) errors.push('failure_rate.min_samples 必须是 1-200 的整数');
    const rate = rateRule.rate;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) {
      errors.push('failure_rate.rate 必须是 0-1 之间的数值');
    }
  } else if ('failure_rate' in raw) {
    errors.push('failure_rate 必须是对象');
  }
  if ('escalation_ack_minutes' in raw) {
    const value = raw.escalation_ack_minutes;
    if (value !== null && !(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10080)) {
      errors.push('escalation_ack_minutes 必须是 1-10080 的整数或 null');
    }
  }
  if ('recovery_healthy_streak' in raw) {
    const value = raw.recovery_healthy_streak;
    if (!(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 20)) {
      errors.push('recovery_healthy_streak 必须是 1-20 的整数');
    }
  }
  if ('recovery_cooldown_minutes' in raw) {
    const value = raw.recovery_cooldown_minutes;
    if (value !== null && !(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10080)) {
      errors.push('recovery_cooldown_minutes 必须是 1-10080 的整数或 null');
    }
  }
  if ('custom' in raw) {
    const custom = raw.custom;
    if (!Array.isArray(custom)) {
      errors.push('custom 必须是规则数组');
    } else {
      const seenCids = new Set<string>();
      custom.forEach((rule, index) => {
        const prefix = `custom[${index}]`;
        if (!isPlainObject(rule)) {
          errors.push(`${prefix} 必须是对象`);
          return;
        }
        const cid = String(rule.cid ?? '').trim();
        if (!cid) errors.push(`${prefix}.cid 不能为空`);
        else if (cid.length > 64) errors.push(`${prefix}.cid 长度不能超过 64`);
        else if (seenCids.has(cid)) errors.push(`${prefix}.cid 重复：${cid}`);
        else seenCids.add(cid);
        const name = String(rule.name ?? '').trim();
        if (!name) errors.push(`${prefix}.name 不能为空`);
        else if (name.length > 50) errors.push(`${prefix}.name 长度不能超过 50`);
        if ('enabled' in rule && !isBool(rule.enabled)) errors.push(`${prefix}.enabled 必须是布尔值`);
        const severity = rule.severity === undefined ? 'warning' : rule.severity;
        if (severity !== 'critical' && severity !== 'warning') {
          errors.push(`${prefix}.severity 必须是 critical 或 warning`);
        }
        const expression = rule.expression === undefined ? '' : rule.expression;
        if (typeof expression !== 'string') {
          errors.push(`${prefix}.expression 必须是字符串`);
        } else {
          for (const err of validateExpression(expression)) errors.push(`${prefix}.expression：${err}`);
        }
      });
    }
  }
  return errors;
}
