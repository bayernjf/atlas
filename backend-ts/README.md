# atlas-backend-ts (S0 spike)

Node 22 + TypeScript strict workspace for the Atlas backend migration spike.

```bash
npm ci
npm run typecheck
npm test
npm run parity   # route-level diff vs ../tests/api_surface_snapshot.json
npm start   # listens on PORT (default 8801)
npm run verify:t0b1  # 隔离 PG 临时库：login -> refund-auto -> compile/publish -> run auto refund + health/metrics/hub checks
```

Tier 0 cutover: bind `PORT=3021` with `ATLAS_STORAGE_BACKEND=pg`, `ATLAS_TS_DATABASE_URL=postgresql://loom:loom@localhost:8701/<db>`; `verify:t0b1` defaults to admin DSN `postgresql://loom:loom@localhost:8701/postgres` (override `T0B1_ADMIN_DSN`), port `3021` (`T0B1_PORT`).

Covered in S0: scrypt + AES-GCM envelope parity, LangGraph JS conditional/loop/fan-out probe, Python-vs-TS migration runner 001→061 schema diff, minimal Fastify 5 + Zod + Kysely service (`/api/health`, `/api/ready`, `/metrics`, `GET/POST /api/graphs` with Bearer/role/tenant guard and audit metadata), SQLite `node:sqlite` connectivity probe.

Test env: real PG16 via `ATLAS_TEST_ADMIN_DSN` (default `postgresql://loom:loom@localhost:8701/postgres`); tests create/drop temporary databases.
