import { buildApp } from './app.js';
import { PgUserStore } from './iam/pg_accounts.js';

const port = Number(process.env.PORT ?? 8801);
const built = buildApp({ auditAuth: true });
if (built.auth.users instanceof PgUserStore) {
  const seeded = await built.auth.users.ensureSeeded();
  if (seeded > 0) console.log(`seeded ${seeded} iam users`);
}
const address = await built.app.listen({ port, host: '127.0.0.1' });
console.log(`atlas-backend-ts listening on ${address}`);

const shutdown = async () => {
  await built.app.close();
  await built.db.destroy();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
