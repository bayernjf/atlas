import type { FastifyInstance } from 'fastify';

import { buildAgentCard } from './card.js';

export function registerA2ARoutes(app: FastifyInstance): void {
  const respond = async (_request: unknown, reply: { header(name: string, value: string): unknown }) => {
    reply.header('Cache-Control', 'public, max-age=300');
    return buildAgentCard();
  };
  app.get('/api/a2a/agent-card', respond);
  app.get('/.well-known/agent-card.json', respond);
  app.get('/.well-known/agent.json', respond);
}
