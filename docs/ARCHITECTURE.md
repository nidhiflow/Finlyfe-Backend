# Finly architecture and cross-repository development contract

## System boundaries

```mermaid
flowchart TD
  U[Browser / PWA / Android TWA] --> F[Finlyfd: React + TypeScript + Vite]
  F -->|REST JSON / JWT| B[Finlyfe-Backend: Node + Express]
  B -->|Parameterized SQL| D[(Neon PostgreSQL)]
  M[finly-db: bootstrap + migrations] --> D
  B --> G[Google OAuth, Drive, WebAuthn]
  B --> P[Razorpay]
  B --> A[Groq / Gemini]
  B --> E[Brevo / Cloudinary]
  B --> W[Recurring and backup workers]
  W --> D
```

Production web app: https://nidhiflow.in. Production API: https://api.nidhiflow.in.
Render hosts the frontend and backend from their main branches. Neon hosts PostgreSQL.
GitHub main is the production source of truth; a local checkout with uncommitted changes is not.
The backend is a modular monolith, not separate microservices.

## Source map

| User flow | Frontend (src/app/) | Backend | PostgreSQL tables |
|---|---|---|---|
| Sign in, OTP, Google, passkeys | screens/auth/, services/authLocal.ts | routes/auth.js, routes/passkeys.js, middleware/auth.js | users, otp_codes, login_devices, login_events, passkey_credentials, passkey_challenges |
| Accounts and payment methods | screens/AccountsScreen.tsx, services/paymentMethods.ts | routes/accounts.js, services/paymentMethods.js | accounts, transactions |
| Ledger, transfers and split receipts | screens/AddTransactionScreen.tsx, TransactionsScreen.tsx | routes/transactions.js, services/transactionValidation.js | transactions, accounts, categories, deleted_transactions |
| Recurring transactions | screens/RecurringTransactionsScreen.tsx | workers/recurrenceCron.js, services/recurrence.js | transactions |
| Month carry-forward | components/MonthlyBalancePanel.tsx, screens/DashboardScreen.tsx | routes/stats.js, services/monthlyBalance.js, services/financialCalendar.js | settings, accounts, transactions |
| Categories | screens/CategoriesScreen.tsx, context/CategoryContext.tsx | routes/categories.js, services/categoryCatalog.js | categories |
| Budgets and goals | screens/BudgetScreen.tsx, GoalsScreen.tsx | routes/budgets.js, routes/savings-goals.js | budgets, savings_goals, goal_contributions |
| Analytics | screens/ReportsScreen.tsx, DashboardScreen.tsx | routes/stats.js | transactions, accounts, categories |
| Launch access and subscriptions | context/AccessContext.tsx, screens/SubscriptionsScreen.tsx, services/razorpay.ts | services/tier.js, routes/coupons.js, routes/payments.js, services/paymentIntegrity.js | users, coupon_redemptions, payments |
| Admin and support | screens/AdminScreen.tsx, SupportScreen.tsx | routes/admin.js | users, login_events, payments, support_tickets, admin_audit_log, page_analytics |
| AI and backups | screens/AIAgentScreen.tsx, SettingsScreen.tsx | routes/ai.js, routes/backup.js, workers/backupCron.js | ai_chat_messages, settings, drive_oauth_states |

The frontend REST client is src/app/services/api.ts; backend mounts are index.js and routes/*.js.
The generated [OpenAPI inventory](openapi.json) covers declared method/path operations and source filenames; it is not a complete typed request/response SDK specification. Current response/request semantics live in route implementations and integration tests.

## Change and test workflow

1. Fetch current main for all three repositories. Never overwrite dirty local files; create a new checkout/worktree.
2. In Graphify, verify indexed commit SHAs match GitHub main before relying on graph evidence. Map callers/tests in each repository; use the table above to follow cross-repo HTTP/SQL edges manually. Graphify Free indexes only repository README for documentation.
3. For schema changes, add an idempotent SQL migration in finly-db and keep backend db/schema.js aligned. Avoid deleting or rewriting customer records. Run the catalog check against isolated databases.
4. For API changes, update frontend callers and backend routes together, regenerate the OpenAPI inventory and run the API contract check. Add runtime tests for payloads, status, auth and financial integrity.
5. Run existing frontend QA (typecheck, tests, build), backend QA (integration and unit tests), DB migration CI and cross-repository checks before merging. Merge DB-compatible additions first, then backend, then frontend. Verify Render deploy commit and read-only health endpoint.

Local example (sibling clones named frontend, backend, db):
```bash
cd frontend && npm ci && npm run typecheck && npm test && npm run build
cd ../backend && npm ci && npm test
node scripts/check-schema.mjs ../db
node scripts/check-api-contract.mjs ../frontend
# after intentional route changes:
node scripts/check-api-contract.mjs ../frontend --write
```

The static API check verifies API client call sites against mounted Express routes including method and path; it does not prove full E2E behavior. The schema check compares actual PostgreSQL catalog metadata and migration replay in isolated PGlite instances, not production data. CI additionally runs the existing PostgreSQL 16 SQL validation and backend integration tests.

## Security and operations

No production secrets, tokens, or personal transactions in Graphify, documentation or CI fixtures. Admin access is verified server-side and should expose user/subscription/support metadata, not private ledger balances or entries. Keep payment verification server-side. Read-only health checks must not create test users or transactions in production. Graphify provides code navigation and change impact evidence, not a deployment or runtime database monitor.
