import type { Pool } from 'pg';

export interface FeedbackRecord {
  id: string;
  type: 'bug' | 'suggestion';
  content: string;
  contact: string;
  created_at: string;
}

export interface FeedbackInput {
  type: 'bug' | 'suggestion';
  content: string;
  contact: string;
}

function pythonIsoNow(): string {
  return new Date().toISOString().replace('Z', '000+00:00');
}

export async function addFeedback(pool: Pool, tenantId: string, input: FeedbackInput): Promise<FeedbackRecord> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const seqResult = await client.query<{ seq: string }>("SELECT nextval('storage_id_seq') AS seq");
    const seq = Number(seqResult.rows[0]?.seq);
    const record: FeedbackRecord = {
      id: `feedback-${seq}`,
      type: input.type,
      content: input.content,
      contact: input.contact,
      created_at: pythonIsoNow(),
    };
    await client.query(
      `INSERT INTO feedback (id, tenant_id, type, content, contact, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [record.id, tenantId, record.type, record.content, record.contact, record.created_at],
    );
    await client.query('COMMIT');
    return record;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function listFeedback(pool: Pool, tenantId: string): Promise<FeedbackRecord[]> {
  const result = await pool.query<FeedbackRecord>(
    `SELECT id, type, content, contact, created_at
     FROM feedback WHERE tenant_id = $1 ORDER BY created_at`,
    [tenantId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    type: row.type,
    content: row.content,
    contact: row.contact,
    created_at: row.created_at,
  }));
}
