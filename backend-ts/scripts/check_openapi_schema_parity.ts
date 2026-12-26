import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../src/app.js';

const here = dirname(fileURLToPath(import.meta.url));
const python = resolve(here, '../../.venv/bin/python');
const exportScript = resolve(here, 'export_openapi_schema_contract.py');

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function normalizePath(path: string): string {
  return path.replace(/\{([^}:]+):path\}/g, '{$1}');
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

if (!existsSync(python)) throw new Error(`missing Atlas venv python: ${python}`);
const raw = execFileSync(python, [exportScript, '--stdout'], {
  encoding: 'utf8', cwd: resolve(here, '../..'), timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
});
const contract = JSON.parse(raw.trim()) as {
  components: { schemas: Record<string, unknown> };
  operations: Record<string, { parameters?: unknown; requestBody?: unknown; responses?: unknown }>;
};

const built = buildApp({ config: { databaseUrl: 'postgresql://unused', apiToken: '', metricsToken: '' } });
try {
  const doc = built.openapi.document() as {
    paths: Record<string, Record<string, Record<string, unknown>>>;
    components?: { schemas?: Record<string, unknown> };
  };
  const mismatches: string[] = [];
  let matched = 0; let bodyTotal = 0; let bodyMatched = 0; let paramsTotal = 0; let paramsMatched = 0;
  for (const [key, expected] of Object.entries(contract.operations)) {
    const [method, ...pathParts] = key.split(' ');
    const path = pathParts.join(' ');
    const actualPath = Object.keys(doc.paths).find((candidate) => normalizePath(candidate) === normalizePath(path));
    const actual = actualPath ? doc.paths[actualPath]?.[method!.toLowerCase()] : undefined;
    if (!actual) { mismatches.push(`${key}: missing in TS OpenAPI`); continue; }
    matched += 1;
    if (expected.requestBody !== undefined) {
      bodyTotal += 1;
      if (same(actual.requestBody, expected.requestBody)) bodyMatched += 1;
      else mismatches.push(`${key}: requestBody differs`);
    } else if (actual.requestBody !== undefined) {
      mismatches.push(`${key}: TS has unexpected requestBody`);
    }
    if (expected.parameters !== undefined) {
      paramsTotal += 1;
      if (same(actual.parameters, expected.parameters)) paramsMatched += 1;
      else mismatches.push(`${key}: parameters differ`);
    } else if (actual.parameters !== undefined) {
      mismatches.push(`${key}: TS has unexpected parameters`);
    }
    if (!same(actual.responses, expected.responses)) mismatches.push(`${key}: responses differ`);
  }
  const schemasSame = same(doc.components?.schemas ?? {}, contract.components.schemas);
  if (!schemasSame) mismatches.push('components.schemas differ');
  const contractKeys = new Set(Object.keys(contract.operations).map((key) => {
    const [method, ...rest] = key.split(' ');
    return `${method} ${normalizePath(rest.join(' '))}`;
  }));
  const tsOnly = Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.keys(methods).filter((method) => !contractKeys.has(`${method.toUpperCase()} ${normalizePath(path)}`))
      .map((method) => `${method.toUpperCase()} ${path}`)).sort();
  const total = Object.keys(contract.operations).length;
  const pct = ((matched / total) * 100).toFixed(2);
  console.log(`TS OpenAPI semantic schema parity: ${matched}/${total} operations (${pct}%), requestBody=${bodyMatched}/${bodyTotal}, parameters=${paramsMatched}/${paramsTotal}, components.schemas=${schemasSame ? 'match' : 'differ'}, mismatches=${mismatches.length}`);
  if (tsOnly.length) console.log(`TS-only non-schema routes: ${tsOnly.join(', ')}`);
  if (mismatches.length) {
    console.error('Schema mismatches:');
    for (const item of mismatches) console.error(`  ${item}`);
    process.exitCode = 1;
  }
} finally {
  await built.app.close();
  await built.db.destroy();
}
