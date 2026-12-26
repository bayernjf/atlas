import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { embedOne } from '../src/memory/embed.js';
import { applyPending } from '../src/storage/migrations.js';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../db/migrations');
const adminDsn = process.env.ATLAS_TEST_ADMIN_DSN ?? 'postgresql://loom:loom@localhost:8701/postgres';

describe('Memory and knowledge routes (real PG16)', () => {
  const suffix = `${Date.now()}_${randomBytes(3).toString('hex')}`;
  const dbName = `atlas_memory_${suffix}`;
  const admin = new Pool({ connectionString: adminDsn });
  let pool: Pool;
  let built: ReturnType<typeof buildApp>;
  let adminA: { authorization: string };
  let adminB: { authorization: string };
  let viewerA: { authorization: string };
  let operatorA: { authorization: string };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminDsn);
    url.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: url.toString() });
    await applyPending(pool, migrationsDir);
    built = buildApp({
      config: { databaseUrl: url.toString(), apiToken: 'ts-test-token', metricsToken: '' },
      pool,
    });
    const login = async (username: string, password: string) => {
      const resp = await built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
      expect(resp.statusCode).toBe(200);
      return { authorization: `Bearer ${resp.json().token as string}` };
    };
    adminA = await login('admin-a', 'admin123');
    adminB = await login('admin-b', 'admin123');
    viewerA = await login('viewer-a', 'viewer123');
    operatorA = await login('operator-a', 'operator123');
  }, 120000);

  afterAll(async () => {
    if (built) {
      await built.app.close();
      await built.db.destroy();
    }
    if (pool) await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  }, 60000);

  it('supports memory CRUD, validation, dedup and tenant isolation', async () => {
    expect((await built.app.inject({ method: 'GET', url: '/api/memories', headers: viewerA })).statusCode).toBe(200);
    expect((await built.app.inject({
      method: 'POST', url: '/api/memories', headers: viewerA, payload: { kind: 'fact', content: 'x' },
    })).statusCode).toBe(403);
    expect((await built.app.inject({
      method: 'POST', url: '/api/memories', headers: operatorA,
      payload: { kind: 'fact', content: 'x', source: 'run' },
    })).statusCode).toBe(422);
    expect((await built.app.inject({
      method: 'POST', url: '/api/memories', headers: operatorA, payload: { kind: 'fact', content: '  ' },
    })).statusCode).toBe(422);

    const created = await built.app.inject({
      method: 'POST', url: '/api/memories', headers: operatorA,
      payload: {
        kind: 'preference', content: '  喜欢喝手冲咖啡  ', scope: { user: 'michael' },
        confidence: 0.8, metadata: { note: 'daily' },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      kind: 'preference', content: '喜欢喝手冲咖啡', scope: { user: 'michael' },
      confidence: 0.8, source: 'manual', metadata: { note: 'daily' },
    });
    expect(String(created.json().id)).toMatch(/^mem-\d+$/);

    const again = await built.app.inject({
      method: 'POST', url: '/api/memories', headers: operatorA,
      payload: {
        kind: 'preference', content: '喜欢喝手冲咖啡', scope: { user: 'michael' }, confidence: 0.9,
      },
    });
    expect(again.statusCode).toBe(201);
    expect(again.json().id).toBe(created.json().id);
    expect(again.json().confidence).toBe(0.9);
    expect(again.json().created_at).toBe(created.json().created_at);

    expect((await built.app.inject({
      method: 'PUT', url: `/api/memories/${created.json().id}`, headers: operatorA, payload: {},
    })).statusCode).toBe(422);
    expect((await built.app.inject({
      method: 'PUT', url: `/api/memories/${created.json().id}`, headers: operatorA,
      payload: { content: '  改喝浅烘  ', confidence: 0.7 },
    })).json()).toMatchObject({
      id: created.json().id, content: '改喝浅烘', confidence: 0.7, source: 'manual',
    });
    expect((await built.app.inject({
      method: 'PUT', url: `/api/memories/${created.json().id}`, headers: adminB, payload: { confidence: 0.5 },
    })).statusCode).toBe(404);

    await built.app.inject({
      method: 'POST', url: '/api/memories', headers: operatorA,
      payload: { kind: 'fact', content: '项目使用 TypeScript', scope: {} },
    });
    expect((await built.app.inject({
      method: 'GET', url: '/api/memories?kind=fact', headers: viewerA,
    })).json().items).toHaveLength(1);
    expect((await built.app.inject({
      method: 'GET', url: '/api/memories?kind=bad', headers: viewerA,
    })).statusCode).toBe(422);

    expect((await built.app.inject({
      method: 'DELETE', url: `/api/memories/${created.json().id}`, headers: operatorA,
    })).statusCode).toBe(403);
    expect((await built.app.inject({
      method: 'DELETE', url: `/api/memories/${created.json().id}`, headers: adminB,
    })).statusCode).toBe(404);
    expect((await built.app.inject({
      method: 'DELETE', url: `/api/memories/${created.json().id}`, headers: adminA,
    })).json()).toEqual({ deleted: true });
  });

  it('ranks deterministic embeddings and validates search params', async () => {
    const vector = embedOne('hello 世界');
    expect(vector).toHaveLength(256);
    expect(Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))).toBeCloseTo(1, 6);

    await built.app.inject({
      method: 'POST', url: '/api/memories', headers: operatorA,
      payload: { kind: 'fact', content: 'Atlas uses TypeScript backend', scope: {} },
    });
    await built.app.inject({
      method: 'POST', url: '/api/memories', headers: operatorA,
      payload: { kind: 'fact', content: '完全无关的中文内容', scope: {} },
    });
    expect((await built.app.inject({
      method: 'GET', url: '/api/memories/search?q=', headers: viewerA,
    })).statusCode).toBe(422);
    expect((await built.app.inject({
      method: 'GET', url: '/api/memories/search?q=x&category=bad', headers: viewerA,
    })).statusCode).toBe(422);
    const search = await built.app.inject({
      method: 'GET', url: '/api/memories/search?q=TypeScript&kind=fact&min_score=0.1', headers: viewerA,
    });
    expect(search.statusCode).toBe(200);
    const results = search.json().results as Array<Record<string, unknown>>;
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(String(results[0]!.content)).toContain('TypeScript');
    expect(Number(results[0]!.score)).toBeGreaterThan(0.1);
  });

  it('imports knowledge text and base64 files with citations', async () => {
    const imported = await built.app.inject({
      method: 'POST', url: '/api/knowledge/import', headers: operatorA,
      payload: {
        category: 'faq', filename: 'FAQ.md', text: '# 退款规则\n\n第一段说明。\n\n第二段说明。',
      },
    });
    expect(imported.statusCode).toBe(201);
    expect(imported.json().imported).toBe(3);
    expect(imported.json().truncated).toBe(false);
    expect(imported.json().items[0].metadata).toMatchObject({
      category: 'faq', source: 'FAQ.md', format: 'markdown', chunk_index: '0', chunk_count: '3',
    });
    expect(imported.json().items[0].source).toBe('manual');

    const md = Buffer.from('# 手册\n\n- 步骤一\n- 步骤二\n', 'utf8').toString('base64');
    const fileImport = await built.app.inject({
      method: 'POST', url: '/api/knowledge/import', headers: operatorA,
      payload: { category: 'manual', content_base64: md, filename: 'guide.md', scope: { product: 'atlas' } },
    });
    expect(fileImport.statusCode).toBe(201);
    expect(fileImport.json().imported).toBe(3);
    expect(fileImport.json().items[0].metadata.format).toBe('markdown');
    expect(fileImport.json().items[0].metadata.doc_id).toHaveLength(64);

    const search = await built.app.inject({
      method: 'GET', url: '/api/memories/search?q=退货&kind=knowledge&category=faq', headers: viewerA,
    });
    const hit = (search.json().results as Array<Record<string, unknown>>)[0]!;
    expect(hit.citation).toMatchObject({
      source: 'FAQ.md', format: 'markdown', chunk_index: 0, chunk_count: 3,
    });

    for (const payload of [
      { category: 'faq' },
      { category: 'faq', text: 'x', content_base64: md, filename: 'a.md' },
      { category: 'faq', content_base64: md },
      { category: 'faq', text: 'x', filename: 'a.docx' },
      { category: 'bad', text: 'x' },
      { category: 'faq', content_base64: '@@@', filename: 'a.txt' },
    ]) {
      expect((await built.app.inject({
        method: 'POST', url: '/api/knowledge/import', headers: operatorA, payload,
      })).statusCode).toBe(422);
    }
  });
});
