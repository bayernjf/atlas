# atlas-backend-ts (S0 spike)

Node 22 + TypeScript strict workspace for the Atlas backend migration spike.

```bash
npm ci
npm run typecheck
npm test
npm run parity   # route-level diff vs ../tests/api_surface_snapshot.json
npm start   # listens on PORT (default 8801)
```

Covered in S0: scrypt + AES-GCM envelope parity, LangGraph JS conditional/loop/fan-out probe, Python-vs-TS migration runner 001→061 schema diff, minimal Fastify 5 + Zod + Kysely service (`/api/health`, `/api/ready`, `/metrics`, `GET/POST /api/graphs` with Bearer/role/tenant guard and audit metadata), SQLite `node:sqlite` connectivity probe.

Test env: real PG16 via `ATLAS_TEST_ADMIN_DSN` (default `postgresql://loom:loom@localhost:8701/postgres`); tests create/drop temporary databases.
