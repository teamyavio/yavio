# Yavio Analytics: agent guidelines

## This repository is public

**Everyone can read this repository, and also its issues, pull requests, review comments, commit messages, branch names and CI logs.** Deleting something later does not undo it: GitHub keeps edit histories, and others may already have copied it.

Never put any of these in files, commits, issues, PRs or comments:

- **Customers:** names of customers or their apps, their figures (call counts, error rates, coverage), SDK versions, configuration or plans. Percentages and "anonymous" screenshots count too.
- **Data captured from end users:** intents, tool inputs or outputs, error texts, user or session ids, locations. Do not quote real samples, not even without a name.
- **Yavio's own deployment:** hosts, addresses, network layout, cloud setup, installed versions, what is or isn't configured, results of checks on production, backup state.
- **Credentials:** keys, tokens, passwords, connection strings, `.env` contents, also expired ones.
- **Unfixed vulnerabilities** in Yavio or its deployment. Follow [SECURITY.md](SECURITY.md) and do not open a public issue or PR that explains the problem.

Write this instead:

- "a customer app", "an app with input capture off", "observed in production", without numbers that identify anyone.
- Made-up examples and test data: `jane@example.com`, `example.com`, `192.0.2.1`.
- Steps that work for any self-hosted deployment, instead of notes about ours.

Before you commit or post, reread the full text and any pasted output with this list in mind. If the task needs real details, stop and ask the user where they should go. Being asked to "document the findings" or "open an issue" is not permission to publish them.

## What Yavio is

Open-source (MIT) product analytics for MCP Apps and ChatGPT Apps: tool calls, conversions, funnels, retention and errors. It runs self-hosted (Docker Compose) or as Yavio Cloud, from the same codebase.

```
Developer's MCP server (@yavio/sdk, withYavio)
  └─ POST /v1/events ─► ingest (Fastify): auth, validation, PII stripping
                          └─► ClickHouse (events, anonymous statistics)
Browser ─► dashboard (Next.js) ─► ClickHouse (analytics), PostgreSQL (app data)
```

## Packages

| Path | What it is |
|---|---|
| `packages/sdk` | `@yavio/sdk` (npm): `withYavio()` for servers, `useYavio()` for React widgets |
| `packages/cli` | `@yavio/cli` (npm) |
| `packages/ingest` | Ingestion API, plus the daily statistics job (`src/stats`) |
| `packages/dashboard` | Next.js App Router dashboard and its MCP server (`lib/mcp`) |
| `packages/db` | PostgreSQL schema and migrations (`src/schema.ts`, `drizzle/`), ClickHouse migrations (`migrations/clickhouse/`) |
| `packages/shared` | Event schemas, error codes, PII rules, validation |
| `packages/docs` | Documentation site (`content/docs`) |
| `.specs` | Technical specifications |
| `ops` | Backup scripts and host configuration examples |

## Specifications

Read the relevant spec in `.specs/` before you change a component, and update it in the same PR. If spec and code disagree, check the code and say so.

| Area | Spec |
|---|---|
| Overview | `01_executive-summary.md`, `02_package-architecture.md` |
| SDK | `sdk/architecture.md`, `sdk/server-sdk.md`, `sdk/react-widget-sdk.md` |
| Ingestion | `ingest/event-pipeline.md` |
| Dashboard | `dashboard/architecture.md`, `dashboard/design-guide.md` |
| CLI | `cli/architecture.md` |
| Storage, retention, erasure | `infrastructure/storage-layer.md` |
| Deployment, CI | `infrastructure/deployment.md`, `infrastructure/ci-cd.md` |
| Events and metrics | `metrics/events.md`, `metrics/metrics.md` |
| Errors | `07_error-catalog.md` |
| Testing | `03_testing.md` |

## Commands

```bash
pnpm install
pnpm build                                # Build all packages
pnpm lint                                 # Biome; pnpm lint:fix to fix
pnpm typecheck
pnpm test                                 # All tests
pnpm --filter @yavio/sdk test             # One package
pnpm --filter @yavio/dashboard dev        # Dev server; same for @yavio/ingest
pnpm migrate                              # PostgreSQL, then ClickHouse
```

## Conventions

- **TypeScript:** strict mode, no `any` unless there is no way around it.
- **Names:** `camelCase` for variables and functions, `PascalCase` for types and components, `SCREAMING_SNAKE_CASE` for constants.
- **Tests:** Vitest. Coverage thresholds are 80 % (70 % for branches) per package.
- **Git:** never commit directly to `main`. Create a branch (`feat/`, `fix/`, `docs/`, `refactor/`, `test/`, `chore/`) and open a PR.
- **Commits:** [Conventional Commits](https://www.conventionalcommits.org/), `type(scope): description`.

## Security patterns

**ClickHouse tenant isolation**
- Dashboard analytics go through `queryAnalytics()` in `packages/dashboard/lib/clickhouse/analytics-client.ts`. It sets `SQL_workspace_id` and `SQL_project_id`, and row policies enforce the isolation.
- A new table needs its row policies before any `SELECT` grant to `yavio_dashboard`, and it must be covered by erasure.
- Each user has only the rights it needs: `yavio_ingest`, `yavio_dashboard`, `yavio_rollup` (statistics job), `yavio_eraser`.

**PostgreSQL**
- The application connects as `yavio_api`, which bypasses row-level security, so routes must check workspace access and role themselves.
- `withRLS(userId, fn)` in `packages/db/src/rls.ts` runs queries under RLS. `yavio_service` is for migrations.

**API keys**
- Format: `yav_` plus hex characters. Only an HMAC-SHA256 hash is stored, and the full key is shown once.
- Project keys never reach the browser. Widgets get a 15-minute, write-only token for one trace.

**PII**
- The string rules live in `packages/shared/src/pii.ts` and are shared by the SDK and ingest.
- Ingest's walk and its identifier exemptions are in `packages/ingest/src/lib/pii-stripper.ts`, the SDK's walk is in `packages/sdk/src/core/pii.ts`.

## Schema changes

- Only additive changes within v1.x. Fields are never removed within a major version.
- New ClickHouse columns are `Nullable` or have a `DEFAULT`, and dashboard queries handle missing values in older rows.
- Never edit a migration that has been released. Add a new one.

## Errors

Use `YavioError` from `@yavio/shared/errors` with a code from `packages/shared/src/error-codes.ts`:

```typescript
import { ErrorCode, YavioError } from "@yavio/shared/errors";

throw new YavioError(ErrorCode.DB.PG_MIGRATION_FAILED, "PostgreSQL migration failed", 500, {
  cause: err,
});
```

| Range | Service |
|---|---|
| `YAVIO-1000` to `1999` | SDK |
| `YAVIO-2000` to `2999` | Ingest |
| `YAVIO-3000` to `3999` | Dashboard |
| `YAVIO-4000` to `4999` | Intelligence service |
| `YAVIO-5000` to `5999` | Database |
| `YAVIO-6000` to `6999` | CLI |
| `YAVIO-7000` to `7999` | Infrastructure |

To add a code, take the next free one in its range, add it to `error-codes.ts` and document it in `.specs/07_error-catalog.md`. Codes are never reused.
