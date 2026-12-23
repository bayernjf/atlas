import type { Pool, PoolClient } from 'pg';

import { defaultRolloutConfig, validateRolloutConfig, type RolloutConfig } from './config.js';

export class RolloutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RolloutError';
  }
}

export type RolloutStatus = 'idle' | 'canary' | 'full' | 'rolled_back';

export interface RolloutTraffic {
  stable: number;
  candidate: number;
  segments: Record<string, number>;
}

export interface RolloutState {
  graphId: string;
  status: RolloutStatus;
  config: RolloutConfig | null;
  stable: number | null;
  candidate: number | null;
  startedAt: string | null;
  rolledBackAt: string | null;
  rollbackReason: string | null;
  rollbackActor: string | null;
  traffic: RolloutTraffic;
}

interface StoredRolloutState {
  graphId: string;
  status: RolloutStatus;
  config: RolloutConfig | null;
  stable: number | null;
  candidate: number | null;
  startedAt: string | null;
  rolledBackAt: string | null;
  rollbackReason: string | null;
  rollbackActor: string | null;
  traffic: RolloutTraffic;
}

interface RawRow {
  status: RolloutStatus;
  config: unknown;
  stable: number | null;
  candidate: number | null;
  started_at: string | null;
  rolled_back_at: string | null;
  rollback_reason: string | null;
  rollback_actor: string | null;
  traffic: unknown;
}

function emptyTraffic(): RolloutTraffic {
  return {
    stable: 0,
    candidate: 0,
    segments: { internal: 0, lowValueBucket: 0, canary: 0, full: 0, fallback: 0 },
  };
}

function defaultState(graphId: string): RolloutState {
  return {
    graphId,
    status: 'idle',
    config: null,
    stable: null,
    candidate: null,
    startedAt: null,
    rolledBackAt: null,
    rollbackReason: null,
    rollbackActor: null,
    traffic: emptyTraffic(),
  };
}

function nowIso(): string {
  const iso = new Date().toISOString();
  return `${iso.slice(0, -1)}000+00:00`;
}

export function rolloutProjection(state: RolloutState): Record<string, unknown> {
  return {
    graphId: state.graphId,
    status: state.status,
    config: state.config,
    stable: state.stable,
    candidate: state.candidate,
    startedAt: state.startedAt,
    rolledBackAt: state.rolledBackAt,
    rollbackReason: state.rollbackReason,
    rollbackActor: state.rollbackActor,
    traffic: state.traffic,
  };
}

function parseTraffic(raw: unknown): RolloutTraffic {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const segments = obj.segments && typeof obj.segments === 'object' && !Array.isArray(obj.segments)
      ? obj.segments as Record<string, unknown>
      : {};
    const normalizedSegments: Record<string, number> = {};
    for (const key of ['internal', 'lowValueBucket', 'canary', 'full', 'fallback']) {
      normalizedSegments[key] = Number(segments[key] ?? 0);
    }
    return {
      stable: Number(obj.stable ?? 0),
      candidate: Number(obj.candidate ?? 0),
      segments: normalizedSegments,
    };
  }
  return emptyTraffic();
}

function fromRow(row: RawRow, graphId: string): RolloutState {
  let config: RolloutConfig | null = null;
  if (row.config !== null && row.config !== undefined) {
    const raw = typeof row.config === 'string' ? JSON.parse(row.config) : row.config;
    try {
      config = validateRolloutConfig(raw);
    } catch {
      config = defaultRolloutConfig();
    }
  }
  return {
    graphId,
    status: row.status,
    config,
    stable: row.stable === null ? null : Number(row.stable),
    candidate: row.candidate === null ? null : Number(row.candidate),
    startedAt: row.started_at,
    rolledBackAt: row.rolled_back_at,
    rollbackReason: row.rollback_reason,
    rollbackActor: row.rollback_actor,
    traffic: parseTraffic(row.traffic),
  };
}

const SELECT_COLS = 'status, config, stable, candidate, started_at, rolled_back_at, rollback_reason, rollback_actor, traffic';

async function lockOrInsert(client: PoolClient, tenant: string, graphId: string): Promise<StoredRolloutState> {
  const result = await client.query<RawRow>(
    `SELECT ${SELECT_COLS} FROM rollout_states WHERE tenant_id = $1 AND graph_id = $2 FOR UPDATE`,
    [tenant, graphId],
  );
  if (result.rows[0]) {
    const state = fromRow(result.rows[0], graphId);
    return state;
  }
  const state = defaultState(graphId);
  await client.query(
    `INSERT INTO rollout_states
      (tenant_id, graph_id, status, config, stable, candidate, started_at,
       rolled_back_at, rollback_reason, rollback_actor, traffic, updated_at)
     VALUES ($1, $2, 'idle', NULL, NULL, NULL, NULL, NULL, NULL, NULL, $3::jsonb, $4)`,
    [tenant, graphId, JSON.stringify(state.traffic), nowIso()],
  );
  return state;
}

async function writeState(client: PoolClient, tenant: string, state: StoredRolloutState): Promise<void> {
  await client.query(
    `UPDATE rollout_states SET status = $1, config = $2::jsonb, stable = $3, candidate = $4,
       started_at = $5, rolled_back_at = $6, rollback_reason = $7, rollback_actor = $8,
       traffic = $9::jsonb, updated_at = $10
     WHERE tenant_id = $11 AND graph_id = $12`,
    [
      state.status,
      state.config === null ? null : JSON.stringify(state.config),
      state.stable,
      state.candidate,
      state.startedAt,
      state.rolledBackAt,
      state.rollbackReason,
      state.rollbackActor,
      JSON.stringify(state.traffic),
      nowIso(),
      tenant,
      state.graphId,
    ],
  );
}

export class PgRoutingStore {
  constructor(private readonly pool: Pool) {}

  async snapshot(graphId: string, tenant: string): Promise<RolloutState> {
    const result = await this.pool.query<RawRow>(
      `SELECT ${SELECT_COLS} FROM rollout_states WHERE tenant_id = $1 AND graph_id = $2`,
      [tenant, graphId],
    );
    if (!result.rows[0]) return defaultState(graphId);
    return fromRow(result.rows[0], graphId);
  }

  private async withState<T>(
    tenant: string,
    graphId: string,
    fn: (state: StoredRolloutState) => T | Promise<T>,
  ): Promise<{ state: RolloutState; result: T }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const state = await lockOrInsert(client, tenant, graphId);
      const result = await fn(state);
      await writeState(client, tenant, state);
      await client.query('COMMIT');
      return { state, result };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async configure(graphId: string, tenant: string, config: RolloutConfig): Promise<RolloutState> {
    const { state } = await this.withState(tenant, graphId, (current) => {
      current.config = config;
    });
    return state;
  }

  async start(graphId: string, tenant: string, versions: number[], stable?: number, candidate?: number): Promise<RolloutState> {
    const { state } = await this.withState(tenant, graphId, (current) => {
      if (current.config === null) throw new RolloutError('尚未配置灰度规则，无法启动 canary（先 PUT rollout 配置）');
      if (current.status !== 'idle') throw new RolloutError(`当前状态 ${current.status} 不可启动 canary（仅 idle 可启动）`);
      if (versions.length < 2) throw new RolloutError('发布版本不足 2 个：canary 需要 stable 与 candidate 两个发布版');
      current.stable = stable ?? versions[versions.length - 2]!;
      current.candidate = candidate ?? versions[versions.length - 1]!;
      current.status = 'canary';
      current.startedAt = nowIso();
      current.rolledBackAt = null;
      current.rollbackReason = null;
      current.rollbackActor = null;
      current.traffic = emptyTraffic();
    });
    return state;
  }

  async promote(graphId: string, tenant: string): Promise<RolloutState> {
    const { state } = await this.withState(tenant, graphId, (current) => {
      if (current.status !== 'canary') {
        throw new RolloutError(`当前状态 ${current.status} 不可放量（仅 canary 可 promote 到 full）`);
      }
      current.status = 'full';
    });
    return state;
  }

  async rollback(graphId: string, tenant: string, actor = 'manual', reason = ''): Promise<RolloutState> {
    const { state } = await this.withState(tenant, graphId, (current) => {
      if (current.candidate === null || current.status === 'idle') {
        throw new RolloutError('该图尚未启动灰度，无可回滚的 candidate');
      }
      if (current.status === 'rolled_back') return;
      current.status = 'rolled_back';
      current.rolledBackAt = nowIso();
      current.rollbackReason = reason || 'manual rollback';
      current.rollbackActor = actor;
    });
    return state;
  }

  async resetGraph(graphId: string, tenant: string): Promise<RolloutState> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<RawRow>(
        `SELECT ${SELECT_COLS} FROM rollout_states WHERE tenant_id = $1 AND graph_id = $2 FOR UPDATE`,
        [tenant, graphId],
      );
      if (!result.rows[0]) {
        await client.query('COMMIT');
        return defaultState(graphId);
      }
      const state = fromRow(result.rows[0], graphId);
      if (state.status === 'idle') {
        await client.query('COMMIT');
        return state;
      }
      state.status = 'idle';
      state.stable = null;
      state.candidate = null;
      state.startedAt = null;
      state.rolledBackAt = null;
      state.rollbackReason = null;
      state.rollbackActor = null;
      state.traffic = emptyTraffic();
      await writeState(client, tenant, state);
      await client.query('COMMIT');
      return state;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
