export const NEVER_FIRES_HORIZON_YEARS = 5;
export const NEVER_FIRES_HORIZON_DAYS = NEVER_FIRES_HORIZON_YEARS * 366;

const ALIASES_REJECTED = (
  '不支持该取值（本子集只认数字、`*`、`a-b`、`*/n`、`a-b/n` 与逗号列表，'
  + '不支持 `?`/`L`/`W`/`#`、秒字段与月份名／星期名别名）'
);
const DAY_OF_WEEK_LABEL = '星期(0-7，0 与 7 均为周日)';

export class CronExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronExpressionError';
  }
}

export interface CronSpec {
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

function reject(expression: string, reason: string): CronExpressionError {
  return new CronExpressionError(`Cron 表达式 '${expression}' 无效：${reason}`);
}

function toInt(token: string, label: string, lo: number, hi: number): number {
  if (!/^\d+$/.test(token)) {
    throw new Error(`${label}字段的 '${token}' 非法：${ALIASES_REJECTED}`);
  }
  const value = Number.parseInt(token, 10);
  if (value < lo || value > hi) {
    throw new Error(`${label}字段取值 ${value} 超出范围 ${lo}-${hi}`);
  }
  return value;
}

function expand(start: number, end: number, step: number, label: string): Set<number> {
  if (start > end) {
    throw new Error(`${label}字段区间起点 ${start} 大于终点 ${end}（不支持回绕区间）`);
  }
  const values = new Set<number>();
  for (let value = start; value <= end; value += step) values.add(value);
  return values;
}

function parseTerm(term: string, label: string, lo: number, hi: number): Set<number> {
  const slashIndex = term.indexOf('/');
  const base = slashIndex >= 0 ? term.slice(0, slashIndex) : term;
  const hasSlash = slashIndex >= 0;
  const stepText = hasSlash ? term.slice(slashIndex + 1) : '';
  let step = 1;
  if (hasSlash) {
    if (!/^\d+$/.test(stepText) || Number.parseInt(stepText, 10) < 1) {
      throw new Error(`${label}字段步长 '${stepText}' 必须是 ≥1 的整数`);
    }
    step = Number.parseInt(stepText, 10);
  }
  if (base === '*') return expand(lo, hi, step, label);
  if (base === '') throw new Error(`${label}字段缺少取值`);
  if (base.includes('-')) {
    const dash = base.indexOf('-');
    const head = base.slice(0, dash);
    const tail = base.slice(dash + 1);
    const start = toInt(head, label, lo, hi);
    const end = toInt(tail, label, lo, hi);
    return expand(start, end, step, label);
  }
  if (hasSlash) {
    throw new Error(`${label}字段的 '${term}' 不在支持的语法内（步进需写作 \`*/n\` 或 \`a-b/n\`）`);
  }
  return new Set([toInt(base, label, lo, hi)]);
}

function parseField(
  text: string,
  label: string,
  lo: number,
  hi: number,
  expression: string,
  normalizeSundaySeven = false,
): Set<number> {
  if (!text) throw reject(expression, `${label}字段为空`);
  const values = new Set<number>();
  for (const term of text.split(',')) {
    try {
      for (const value of parseTerm(term, label, lo, hi)) values.add(value);
    } catch (error) {
      throw reject(expression, (error as Error).message);
    }
  }
  if (values.size === 0) throw reject(expression, `${label}字段没有任何取值`);
  if (normalizeSundaySeven && values.has(7)) {
    values.delete(7);
    values.add(0);
  }
  return values;
}

const FIELDS: Array<[string, number, number, boolean]> = [
  ['分钟', 0, 59, false],
  ['小时', 0, 23, false],
  ['日期', 1, 31, false],
  ['月份', 1, 12, false],
  [DAY_OF_WEEK_LABEL, 0, 7, true],
];

export function parseCron(expression: string): CronSpec {
  if (typeof expression !== 'string') throw reject(String(expression), '必须是字符串');
  const text = expression.trim();
  if (!text) throw reject(expression, '为空');
  const parts = text.split(/\s+/);
  if (parts.length !== FIELDS.length) {
    throw reject(
      expression,
      `需要 ${FIELDS.length} 个字段（分 时 日 月 周），当前 ${parts.length} 个（不支持秒字段与 @daily 等别名）`,
    );
  }
  const parsed = parts.map((part, index) => {
    const [label, lo, hi, sunday] = FIELDS[index]!;
    return parseField(part, label, lo!, hi!, expression, sunday!);
  });
  return {
    expression: text,
    minutes: parsed[0]!,
    hours: parsed[1]!,
    daysOfMonth: parsed[2]!,
    months: parsed[3]!,
    daysOfWeek: parsed[4]!,
    domRestricted: parts[2]!.trim() !== '*',
    dowRestricted: parts[4]!.trim() !== '*',
  };
}

export function resolveTimeZone(name: string): string | null {
  if (!name || name === 'UTC') return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return name;
  } catch {
    return null;
  }
}

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function zonedParts(date: Date, timeZone: string): WallParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value;
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second),
  };
}

function wallMsOf(date: Date, timeZone: string | null): number {
  if (!timeZone) return Math.floor(date.getTime() / 60000) * 60000;
  const p = zonedParts(date, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

function tzOffsetMs(instantMs: number, timeZone: string): number {
  const date = new Date(instantMs);
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

function wallToUtcMs(wallMs: number, timeZone: string | null): number {
  if (!timeZone) return wallMs;
  let offset = tzOffsetMs(wallMs, timeZone);
  let guess = wallMs - offset;
  for (let index = 0; index < 3; index += 1) {
    offset = tzOffsetMs(guess, timeZone);
    guess = wallMs - offset;
  }
  return guess;
}

function cronDow(wallMs: number): number {
  return new Date(wallMs).getUTCDay();
}

export function dayMatches(spec: CronSpec, wallMs: number): boolean {
  const day = new Date(wallMs);
  if (!spec.months.has(day.getUTCMonth() + 1)) return false;
  const byDom = spec.daysOfMonth.has(day.getUTCDate());
  const byDow = spec.daysOfWeek.has(cronDow(wallMs));
  if (spec.domRestricted && spec.dowRestricted) return byDom || byDow;
  if (spec.domRestricted) return byDom;
  if (spec.dowRestricted) return byDow;
  return true;
}

export function nextFireUtc(
  spec: CronSpec,
  after: Date,
  timeZone: string | null = null,
  horizonDays: number = NEVER_FIRES_HORIZON_DAYS,
): Date | null {
  let cursorWall = wallMsOf(after, timeZone) + 60000;
  const limitUtc = after.getTime() + horizonDays * 86400000;
  while (true) {
    const cursorUtc = wallToUtcMs(cursorWall, timeZone);
    if (cursorUtc > limitUtc) return null;
    const wall = new Date(cursorWall);
    const month = wall.getUTCMonth() + 1;
    if (!spec.months.has(month)) {
      const year = month === 12 ? wall.getUTCFullYear() + 1 : wall.getUTCFullYear();
      const nextMonth = month === 12 ? 1 : month + 1;
      cursorWall = Date.UTC(year, nextMonth - 1, 1, 0, 0, 0);
      continue;
    }
    if (!dayMatches(spec, cursorWall)) {
      cursorWall = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + 1, 0, 0, 0);
      continue;
    }
    if (!spec.hours.has(wall.getUTCHours())) {
      cursorWall = Date.UTC(
        wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate(), wall.getUTCHours() + 1, 0, 0,
      );
      continue;
    }
    if (!spec.minutes.has(wall.getUTCMinutes())) {
      cursorWall += 60000;
      continue;
    }
    return new Date(cursorUtc);
  }
}

export function validateCron(expression: string, now: Date = new Date(), timeZone: string | null = null): CronSpec {
  const spec = parseCron(expression);
  if (nextFireUtc(spec, now, timeZone) === null) {
    throw reject(expression, `未来 ${NEVER_FIRES_HORIZON_YEARS} 年内没有任何触发时刻`);
  }
  return spec;
}

export function formatUtcIso(date: Date): string {
  return `${date.toISOString().slice(0, 19)}+00:00`;
}
