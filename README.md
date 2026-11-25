# Lanka Law Solutions – Backend API

REST API for the Inventory & Repair Management System (Phase 1), built on AllFix SRM.
Maintained by Futura Solutions (PVT) LTD.

## Overview
Handles multi-branch tenancy, roles and permissions, live inventory, repair job
lifecycle, invoicing, payments and Admin analytics.

## Phase 1 Scope
**Included:** auth and roles, branch isolation, inventory and stock movements,
low-stock alerts (rule-based), repair jobs, invoices (PDF), payments, dashboard queries.
**Not included:** offline sync (PowerSync), WhatsApp Business API, AI/ML features.

## Tech Stack
- <Node.js + NestJS/Express> + TypeScript
- PostgreSQL on Supabase (row-level security)
- Supabase Auth, Storage (intake photos, signatures) and Realtime
- Resend (email), PDF generation <library>
- Hosting: Railway

## Architecture Notes
- UUID primary keys; `created_at`, `updated_at`, `deleted_at` on every table
- `branch_id` on all branch-owned records, enforced by RLS
- Stock stored as movements plus a per-branch stock level
- Status changes and stock changes logged to `audit_logs`
- Jobs store quoted and actual price and completion time
- Invoices carry a delivery-channel field (extension point for later WhatsApp)

## Getting Started
### Prerequisites
- Node.js <version>
- Supabase project (or local Supabase CLI)

### Setup
```bash
git clone <repo-url>
cd <repo-name>
cp .env.example .env
npm install
npm run migrate
npm run dev
```

### Environment Variables
| Variable | Description |
|---|---|
| `PORT` | API port |
| `DATABASE_URL` | Supabase PostgreSQL connection string |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-side key (never expose to client) |
| `JWT_SECRET` | Token signing secret |
| `RESEND_API_KEY` | Email service key |
| `CORS_ORIGINS` | Allowed frontend origins |

## Project Structure
```
src/
├── modules/
│   ├── auth/           # Login, roles, branch access
│   ├── branches/
│   ├── users/
│   ├── inventory/      # Items, stock movements, counts, alerts
│   ├── jobs/           # Repair lifecycle, assignment, parts used
│   ├── invoices/       # Numbering, PDF, payments
│   ├── portal/         # Online Request Portal
│   └── analytics/      # Staff performance, branch reports
├── common/             # Guards, middleware, filters, utils
├── database/
│   ├── migrations/
│   └── seeds/          # Test data
└── main.ts
docs/                   # ERD source, data dictionary, OpenAPI spec
tests/
```

## API Documentation
OpenAPI spec: `docs/openapi.yaml` (Swagger UI at `/api/docs`).

## Scripts
| Command | Purpose |
|---|---|
| `npm run dev` | Start in watch mode |
| `npm run build` | Compile |
| `npm run migrate` | Run DB migrations |
| `npm run seed` | Load test data |
| `npm test` | Unit and permission tests |

## Testing
- Automated permission tests per role and branch
- Concurrent stock update tests (no lost updates; stock reconciles to movements)
- Invoice numbering and PDF checks

## Deployment
Railway (staging → production after UAT). Backups and recovery steps are in the
Deployment & Operations Guide.

## Branching & Contribution
- `main` – production, `develop` – staging, `feature/<name>` – work branches
- Pull request + review required; schema changes need a migration script

## Related
- Frontend repo: `<frontend-repo-url>`
- Documentation workspace: `<link>`

## License
Proprietary © Futura Solutions (PVT) LTD
