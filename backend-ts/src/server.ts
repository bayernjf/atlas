import { buildApp } from './app.js';

const port = Number(process.env.PORT ?? 8801);
const built = buildApp({ auditAuth: true });
const address = await built.app.listen({ port, host: '127.0.0.1' });
console.log(`atlas-backend-ts listening on ${address}`);

const shutdown = async () => {
  await built.app.close();
  await built.db.destroy();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
