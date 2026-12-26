import { createHash } from 'node:crypto';

export const EMBED_DIM = 256;

export function tokenize(text: string): string[] {
  const lowered = text.toLowerCase();
  const tokens: string[] = lowered.match(/[a-z0-9]+/g) ?? [];
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).join('');
  tokens.push(...Array.from(cjk));
  for (let i = 0; i < cjk.length - 1; i += 1) tokens.push(cjk.slice(i, i + 2));
  return tokens;
}

export function embedOne(text: string): number[] {
  const vector = new Array<number>(EMBED_DIM).fill(0);
  for (const token of tokenize(text)) {
    const digest = createHash('md5').update(token, 'utf8').digest();
    const bucket = digest.readUInt32BE(0) % EMBED_DIM;
    const sign = (digest[4]! & 1) ? 1 : -1;
    vector[bucket] = (vector[bucket] ?? 0) + sign;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

export function vectorLiteral(vector: number[]): string {
  return `[${vector.map((value) => value.toFixed(8)).join(',')}]`;
}
