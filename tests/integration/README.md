# Live-server integration tests (Batch 1–3)

These three scripts test the REAL locally-running server
(`wrangler pages dev --local`), not the in-process handlers. They are
deliberately NOT part of `npm test`:

- they need a dev server on http://127.0.0.1:8789
- they read the local API key from `../.dev.vars` (gitignored, never committed)
- they write synthetic data (example.com) into the LOCAL dev D1/R2 only

## Run

```bash
# terminal 1 — start the local dev server (fresh local state)
npm run dev        # wrangler pages dev --local --port 8789

# terminal 2 — run the suites in order (each is standalone; exit 1 on failure)
npm run test:integration
# or individually:
node tests/integration/batch1-live.mjs
node tests/integration/batch2-live.mjs
node tests/integration/batch3-live.mjs
```

NEVER point these at the production URL: the BASE is hardcoded to
127.0.0.1:8789 and the suites assume a local database they may seed
and wipe. The default `npm test` suite (`tests/*.test.mjs`) covers the
same handlers offline with a fake D1 + mocked R2 and needs no server.

## What each file covers

- `batch1-live.mjs` — Batch 1 live checks: signed-cover 401/200, SSRF
  rejects, import Dry Run / replace gate, body limits, middleware
  exemption shape, XSS cover rejection.
- `batch2-live.mjs` — Batch 2 live checks: list query counts, sort=random
  correctness, COUNT+OFFSET random, PATCH atomicity, duplicate races.
- `batch3-live.mjs` — Batch 3 live checks: orphan report, versioned
  export, batched backfill with cursor resume.
