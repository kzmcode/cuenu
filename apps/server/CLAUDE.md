# apps/server (Cloudflare Workers + D1)

```bash
pnpm --filter @cuenu/server test        # vitest on node; D1 runs on node:sqlite with the same migrations
pnpm --filter @cuenu/server typecheck
pnpm --filter @cuenu/server db:migrate:local
pnpm dev:server                         # http://localhost:8787, login password dev-password
```

- Schema changes go in a new file under `migrations/`; tests apply the same migrations.
- To trigger cron locally use `POST /api/ai/run` or wrangler's `/cdn-cgi/local/explorer/api/local/scheduled?worker=cuenu`. `/__scheduled` is swallowed by the SPA fallback.
- `deploy` and `db:migrate:remote` touch the real Cloudflare account. Don't run them unless asked.
