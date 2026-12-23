import type { Pool } from 'pg';

export interface ReleaseReportSummary {
  id: string;
  graph_id: string;
  target: string;
  trigger: string;
  total: number;
  passed: number;
  failed: number;
  skipped: boolean;
  blocked: boolean;
  pass_rate: number | null;
  created_at: string;
}

export interface ReportCaseRow {
  case_id: string;
  name: string;
  matches: boolean;
  replay_status: string;
  note: string | null;
}

export interface ReleaseReport extends ReleaseReportSummary {
  cases: ReportCaseRow[];
}

interface RawSummaryRow {
  id: string;
  graph_id: string;
  target: string;
  trigger: string;
  total: number;
  passed: number;
  failed: number;
  skipped: boolean;
  blocked: boolean;
  pass_rate: string | number | null;
  created_at: string;
}

interface RawDetailRow extends RawSummaryRow {
  cases: unknown;
}

const SUMMARY_COLS = 'id, graph_id, target, trigger, total, passed, failed, skipped, blocked, pass_rate, created_at';

function parseJsonb(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function toSummary(row: RawSummaryRow): ReleaseReportSummary {
  return {
    id: row.id,
    graph_id: row.graph_id,
    target: row.target,
    trigger: row.trigger,
    total: Number(row.total),
    passed: Number(row.passed),
    failed: Number(row.failed),
    skipped: Boolean(row.skipped),
    blocked: Boolean(row.blocked),
    pass_rate: row.pass_rate === null || row.pass_rate === undefined ? null : Number(row.pass_rate),
    created_at: row.created_at,
  };
}

function normalizeCase(item: unknown): ReportCaseRow {
  const obj = item as Record<string, unknown>;
  return {
    case_id: String(obj.case_id ?? ''),
    name: String(obj.name ?? ''),
    matches: Boolean(obj.matches),
    replay_status: String(obj.replay_status ?? ''),
    note: typeof obj.note === 'string' ? obj.note : null,
  };
}

function toDetail(row: RawDetailRow): ReleaseReport {
  const rawCases = parseJsonb(row.cases);
  const cases = Array.isArray(rawCases) ? rawCases.map(normalizeCase) : [];
  return { ...toSummary(row), cases };
}

export async function listGraphReleaseReports(
  pool: Pool,
  tenantId: string,
  graphId: string,
): Promise<ReleaseReportSummary[]> {
  const result = await pool.query<RawSummaryRow>(
    `SELECT ${SUMMARY_COLS} FROM release_reports
     WHERE tenant_id = $1 AND graph_id = $2 ORDER BY seq DESC`,
    [tenantId, graphId],
  );
  return result.rows.map(toSummary);
}

export async function listAllReleaseReports(
  pool: Pool,
  tenantId: string,
  limit = 100,
): Promise<ReleaseReportSummary[]> {
  const bounded = Math.max(1, Math.min(Math.trunc(limit), 200));
  const result = await pool.query<RawSummaryRow>(
    `SELECT ${SUMMARY_COLS} FROM release_reports
     WHERE tenant_id = $1 ORDER BY seq DESC LIMIT $2`,
    [tenantId, bounded],
  );
  return result.rows.map(toSummary);
}

export async function getReleaseReport(
  pool: Pool,
  tenantId: string,
  graphId: string,
  reportId: string,
): Promise<ReleaseReport | null> {
  const result = await pool.query<RawDetailRow>(
    `SELECT ${SUMMARY_COLS}, cases FROM release_reports
     WHERE tenant_id = $1 AND graph_id = $2 AND id = $3`,
    [tenantId, graphId, reportId],
  );
  return result.rows[0] ? toDetail(result.rows[0]) : null;
}

const TRIGGER_ZH: Record<string, string> = {
  manual: '手动门禁',
  'publish-gate': '发布门禁',
};

function boolZh(value: unknown): string {
  return value ? '是' : '否';
}

function csvField(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csvRow(values: unknown[]): string {
  return `${values.map(csvField).join(',')}\r\n`;
}

export function reportToCsv(report: ReleaseReport): string {
  const passRate = report.pass_rate;
  const passRateText = typeof passRate === 'number'
    ? `${(passRate * 100).toFixed(2)}%`
    : '未覆盖';
  let out = '';
  out += csvRow(['报告ID', report.id]);
  out += csvRow(['图ID', report.graph_id]);
  out += csvRow(['目标', report.target ?? 'draft']);
  out += csvRow(['触发方式', TRIGGER_ZH[report.trigger] ?? report.trigger ?? '']);
  out += csvRow(['生成时间(UTC)', report.created_at ?? '']);
  out += csvRow(['用例总数', report.total ?? 0]);
  out += csvRow(['通过', report.passed ?? 0]);
  out += csvRow(['失败', report.failed ?? 0]);
  out += csvRow(['无用例跳过', boolZh(report.skipped)]);
  out += csvRow(['阻塞发布', boolZh(report.blocked)]);
  out += csvRow(['通过率', passRateText]);
  out += csvRow([]);
  out += csvRow(['用例ID', '用例名', '是否匹配', '回放状态', '备注']);
  for (const row of report.cases ?? []) {
    out += csvRow([
      row.case_id ?? '',
      row.name ?? '',
      boolZh(row.matches),
      row.replay_status ?? '',
      row.note || '',
    ]);
  }
  return out;
}
