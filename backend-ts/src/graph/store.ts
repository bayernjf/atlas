import type { Pool } from 'pg';

/** 图定义（latest 草稿或发布版本快照），JSONB 原样返回。 */
export type GraphDefinition = Record<string, unknown>;

export interface GraphStore {
  /** 取 latest 草稿（releaseVersion 缺省）或指定发布版本快照；不存在/跨租户 → null（不泄漏存在性）。 */
  get(graphId: string, tenant: string, releaseVersion?: number | null): Promise<GraphDefinition | null>;
  /** 已发布版本号列表（升序；未发布过 → 空列表）。 */
  listVersions(graphId: string, tenant: string): Promise<number[]>;
}

/**
 * 对齐 Python `atlas/storage/pg.py` 的 `PgGraphStore.get` / `list_versions`：
 * - latest 草稿读 `graphs.definition`（按 id + tenant 过滤）；
 * - 发布版本读 `graph_versions.definition`（按 graph_id + release_version + tenant 过滤）；
 * - 版本号升序，租户隔离由语句级 WHERE 保证（docs/24 §1.2②，不引入 PG RLS）。
 */
export class PgGraphStore implements GraphStore {
  constructor(private readonly pool: Pool) {}

  async get(
    graphId: string,
    tenant: string,
    releaseVersion?: number | null,
  ): Promise<GraphDefinition | null> {
    if (releaseVersion === null || releaseVersion === undefined) {
      const result = await this.pool.query<{ definition: GraphDefinition }>(
        'SELECT definition FROM graphs WHERE id = $1 AND tenant_id = $2',
        [graphId, tenant],
      );
      return result.rows[0]?.definition ?? null;
    }
    const result = await this.pool.query<{ definition: GraphDefinition }>(
      'SELECT definition FROM graph_versions ' +
        'WHERE graph_id = $1 AND release_version = $2 AND tenant_id = $3',
      [graphId, releaseVersion, tenant],
    );
    return result.rows[0]?.definition ?? null;
  }

  async listVersions(graphId: string, tenant: string): Promise<number[]> {
    const result = await this.pool.query<{ release_version: string | number }>(
      'SELECT release_version FROM graph_versions ' +
        'WHERE graph_id = $1 AND tenant_id = $2 ORDER BY release_version',
      [graphId, tenant],
    );
    return result.rows.map((row) => Number(row.release_version));
  }
}
