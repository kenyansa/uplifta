# recon-svc

Runs on port 4007, with its own database and role, `recon_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/recon-svc   # needs `npm run infra:up`
npm test -- --project recon-svc     # needs Docker
```

| Path       | Answers                                                         |
| ---------- | --------------------------------------------------------------- |
| `/health`  | the process is up (dependencies not checked)                    |
| `/ready`   | its dependencies are usable; 503 and the failing check when not |
| `/metrics` | Prometheus metrics                                              |

- `src/app.ts`: routes. Each declares Zod schemas for its input and responses, and who may call it (`packages/auth/README.md`).
- `src/server.ts`: opens resources (database, relay, consumers) and closes them on shutdown.
- `src/main.ts`: starts telemetry before anything else is loaded; rarely changes.
- `migrations/`: `<timestamp>_<name>.sql`, applied on start.
