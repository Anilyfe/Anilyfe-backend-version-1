# ANILyfe Marketplace implementation audit

**Audit date:** 2026-10-22  
**Scope:** Local working copy of `frontend` and `backend/anilyfe_backend_build`. This is a source review, not a production certification. The two nested Git repositories already contained unrelated staged and unstaged changes. No deployment, production database, provider account, or live payment was modified or verified.

## Status key

- ✅ **COMPLETED** — implementation is present in the inspected code and its local behavior is covered by automated tests or direct code-path evidence.
- ⚠️ **NEEDS FIXING / VERIFICATION** — partial, environment-dependent, or not demonstrated end to end.
- ❌ **MISSING** — no complete implementation was found.

## Executive summary

Seller application persistence, role-gated APIs, buyer address/profile APIs, catalog APIs, Paystack initialization/verification/webhook signature validation, seller product/order operations, support, notifications, R2/local upload code, admin queues, and audit-log storage exist. Recent changes add product type and backend minimum-price validation, founding-seller qualification/time-window calculations, multi-seller checkout sessions, configurable buyer/seller withdrawal fee tiers, delivery-confirmation payout holds, dispute/admin holds, and withdrawal ledger records.

The latest pass adds a payment-integrity layer (one active pending payment per order/checkout session, abandoned-payment retirement, provider-event claiming for both the payment and withdrawal webhooks, duplicate-charge anomaly detection), a durable `StockReservation` ledger with expiry, release and consumption, an opt-in reservation-expiry maintenance job, and a reconciliation/reporting surface (`/api/admin/reconciliation`) with ledger balance, platform-fee, withdrawal-exposure, order-total and anomaly summaries plus a matching admin dashboard panel.

The platform is **not ready to certify as complete**. Material gaps remain in buyer wallet credit/refund funding, digital delivery, cancellation/refunds, checkout fees, per-order payout allocation, and end-to-end flows. Paystack escrow/marketplace fund-holding approval has not been confirmed; standard Paystack payment or split-payment support must not be represented as escrow, and the marketplace copy has been corrected to stop claiming escrow. `OFFICIAL_LAUNCH_DATE` must be configured before the 10% founding commission can activate. The escrow/withdrawal and payment-integrity migrations have not been applied; generated Prisma Client compatibility and live database behavior remain unverified.

## 1. Buyer / customer pages

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Dynamic homepage, product catalog, categories, featured items, approved sellers | ⚠️ | Catalog and public seller queries filter to approved/published records. Homepage and featured sections have not been checked against a live database; some category presentation remains frontend-owned. |
| Product details, images, stock, seller information | ✅ | Product API returns images, variants/stock, and seller data; public product access requires approved seller/listing. |
| Search, category filters, price/availability filters, sorting | ⚠️ | Search/category/pagination exist. Price and availability filters and user-selectable sorting were not verified as complete API-backed behavior. |
| Cart add/update/remove | ✅ | API-backed cart endpoints and frontend bridge exist; stock is revalidated at checkout. |
| Checkout total, checkout fees and delivery charges | ⚠️ | Backend quote computes seller subtotal, delivery and commission. `buyerFees` is currently hard-coded to zero; checkout supports one seller at a time. |
| Paystack initialization, verification, webhook signature | ⚠️ | Settlement checks amount/currency and uses conditional updates. A single active pending payment is now enforced per order/checkout session via a unique `pendingKey`; abandoned attempts are retired, the stored `authorization_url` is reused on retry, provider events are claimed idempotently, and duplicate settlements raise a `PAYMENT_DUPLICATE_CHARGE_DETECTED` audit record plus buyer/admin notifications. Race scenarios against PostgreSQL and real Paystack test-mode transactions still need integration testing. |
| Order confirmation, list/detail, tracking timeline | ✅ | Order endpoints return timeline and payment state; seller status updates are transition-checked and notify buyers in-app. |
| Eligible-buyer reviews | ⚠️ | Review API exists; verify eligibility edge cases and duplicate behavior using a real database. |
| Buyer profile/auth/password reset/session security | ✅ | Registration/login, reset/change password, session versioning, and role checks exist. Email verification is intentionally paused for pre-launch signup. |
| Saved address CRUD, notifications and support | ✅ | Address and in-app notification routes exist; buyer support ticket creation is available. |

## 2. Seller registration and verification

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Seller policy gate and buyer-to-seller application | ✅ | Acceptance is required in the frontend and `hasAcceptedTerms=true` is validated/persisted. Applicants keep BUYER role pending admin review. |
| Individual/business verification fields and status page | ✅ | Application stores legal/business, tax, NIN, address and bank information; NIN/bank account values are encrypted at rest. |
| Secure upload/store verification documents | ⚠️ | R2/local upload infrastructure exists, but document-upload-to-verification-record flow and document access controls need end-to-end verification. |
| Store profile/settings and password/security controls | ✅ | Seller profile/settings and account password endpoints exist. |
| Review decisions/correction requests | ⚠️ | Approve/reject are present. A dedicated “request corrections” status/action has not been verified. |

## 3. Seller dashboard

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Real sales/orders/earnings/product statistics | ⚠️ | Analytics and order APIs exist; data joins and zero/empty states have some guards. Validate all dashboard figures against seeded-independent DB records. |
| Product create/edit/list, images, inventory, variants, approval state | ✅ | Backend CRUD and stock-reservation logic exist. Product edits to public listings reset approval. |
| Physical/digital product types and price minimums | ⚠️ | `productType` is persisted; server validates physical minimum ₦2,000 and digital minimum ₦1,000, including variants and discounts. **Digital delivery/download authorization is missing.** Apply migration before running updated API. |
| Seller order processing/delivery/tracking | ⚠️ | Seller status transitions and shipping snapshot exist. Tracking-number capture and comprehensive delivery provider integration are not verified. |
| Reviews, analytics, earnings and wallet | ⚠️ | APIs/UI exist in part. Balance and reports need reconciliation testing; not all financial events have a durable ledger. |
| Delivery-based seller payout hold and withdrawal workflow | ⚠️ | Payout availability requires delivery confirmation, configured founding/standard hold periods, and no dispute/refund/admin hold; pending/processing requests reserve balance. Tiered withdrawal quote/request, encrypted account snapshots, audit entries, and feature-gated Paystack transfer/webhook paths exist. `payoutReleasedAt` is read but never written, so there is no per-order record linking a paid withdrawal to the orders that funded it — the seller balance is an aggregate (eligible earnings minus paid and reserved withdrawals) rather than a ledger-derived balance. Needs database concurrency/reconciliation tests; buyer wallet funding and approved production fund holding are missing. |
| Storefront preview and notifications | ✅ | Public storefront and in-app notifications are implemented. |

## 4. Admin dashboard

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Secure admin login, role routing, platform statistics | ✅ | Server-side role enforcement and admin session persistence exist. |
| Users, sellers, products, orders | ✅ | Admin read/approval/suspension routes and UI are present. |
| Category management | ❌ | Category model exists, but a complete admin category management API/UI was not found. |
| Payments and refunds | ⚠️ | Payment/order visibility exists and a reconciliation report is now available at `/api/admin/reconciliation` (ledger balances, platform fee summary, withdrawal exposure, order totals, payment anomalies, integrity checks) with a matching admin dashboard panel. A complete refund request and provider refund workflow was still not found. |
| Verification approve/reject and request corrections | ⚠️ | Approve/reject queues exist. Request-corrections workflow is missing/unverified. |
| Commission and seller earnings | ⚠️ | Admin seller commission overrides persist; orders snapshot commission rate/amount. Commission is not posted to the financial ledger and there is no full ledger-backed earnings management or adjustment workflow. |
| Withdrawal approval/reject/track and payout records | ⚠️ | New withdrawal queue, fee/cost summaries, request idempotency, transfer submission, failure restoration, and reversal records exist. Transfers remain disabled unless explicitly enabled; the reconciliation report surfaces stuck transfers and reserved/payable exposure, but end-to-end provider behavior is unverified. |
| Revenue and performance reports | ⚠️ | Basic dashboard totals/analytics exist and the reconciliation report adds exportable-style financial summaries. It is not a general reporting suite, and there is no double-entry accounting behind it. |
| Support ticket management and announcements | ✅ | Support admin response/status and announcement routes are present. |
| Audit logs for administrative/financial actions | ⚠️ | AuditLog model/routes exist; payment settlement now creates an audit record in its transaction. The generic audit helper catches and logs failures, so not every admin action is guaranteed to fail atomically with its audit record. |
| Promotional management, suspensions, admin roles, founding seller controls | ⚠️ | Suspensions, admin roles, and explicit founding controls exist. Promotion rules and complete UI/actions need verification. |

## 5. Payment and financial backend

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Paystack initialization, verification, webhook signature validation | ✅ | Present; amount and currency are checked during settlement; conditional payment/order updates make repeated successful callbacks idempotent; the HMAC signature is compared with `crypto.timingSafeEqual` against the raw request body, and the provider event is claimed before processing so a redelivered callback runs once. |
| Failed/abandoned payments and reservation expiry | ⚠️ | Failed/abandoned attempts are recorded, buyers notified, and stale pending attempts are retired on the next initialization attempt. Stock now holds a durable `StockReservation` row per order line with an explicit expiry, an admin expiry endpoint, and an opt-in background job. The job is off by default (`MAINTENANCE_JOBS_ENABLED`), so without it, reservations are only released when an admin calls the endpoint. Late-success and retry lifecycles still need testing against the provider sandbox. |
| Valid buyer/seller orders and payment reconciliation | ⚠️ | One order is tied to one seller and successful payment updates order/inventory. Multi-seller allocation is implemented at the checkout-session level. A reconciliation report now summarizes ledger balances, platform fee revenue, withdrawal exposure, order totals, payment anomalies and integrity checks, but it is a read model over full-table scans rather than a double-entry accounting ledger. |
| Commission, seller net earnings, checkout fees and balances | ⚠️ | Commission is snapshotted per seller order and seller balance is derived from order eligibility and payout records. Buyer checkout fee is zero; the buyer wallet still has no funding source (`BUYER_AVAILABLE` is only credited on withdrawal-failure restoration), so buyer balances are effectively zero. Commission is not posted to the financial ledger — the reconciliation report flags this as `COMMISSION_POSTED_TO_LEDGER` = fail on purpose. |
| 24-hour founding / 48-hour standard payout eligibility | ⚠️ | Delivery confirmation timestamp, configurable periods, and order-level eligibility timestamp are implemented. Boundary behavior is covered by unit tests; database concurrency and non-confirmation policy still need verification. |
| Transaction history, refunds and durable financial audit | ⚠️ | Withdrawal fee, reservation, settlement, failure restoration, transfer-cost and reversal entries are recorded; payment events are idempotently persisted and claimed. A complete refund lifecycle (provider refund, order `REFUND_PENDING`/`REFUNDED` transitions) is still absent, and order-level double-entry accounting is not implemented. |
| Duplicate transaction protection | ✅ | Unique `pendingKey` per order/session, unique payment reference, conditional pending-to-paid settlement, provider-event claiming, and duplicate-charge anomaly detection. Integration/race tests remain necessary. |

## 6. Commission and Founding Seller

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Standard commission 15% | ✅ | Default is 15%; seller-specific admin rate overrides remain available. |
| Founding commission 10% for one year from official launch | ⚠️ | Calculation applies 10% only to active founding sellers with at least 20 listed products, inside the one-year window that starts on `OFFICIAL_LAUNCH_DATE` when configured and falls back to the approval stamp when it is unset. `OFFICIAL_LAUNCH_DATE` is currently unset. |
| Minimum 20 listed products | ✅ | Admin badge assignment now rejects sellers below 20 approved/published/out-of-stock listings; checkout re-checks current qualifying product count. |
| First 50 sellers numbered #001–#050 | ⚠️ | Admin assignment allocates the lowest unused number and clamps configured limit to 50. Concurrent assignment and historical number data require DB verification. |
| Expiry/revert to 15%, badge display, per-order commission history | ⚠️ | Checkout uses 15% after the configured year; order stores the applied rate. Badge active-state is still persisted rather than automatically deactivated/display-expired, and launch-date configuration is outstanding. |

## 7. Product and category management

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Physical and digital product types, categories | ⚠️ | Product type now persists as PHYSICAL/DIGITAL; digital fulfillment and full category-admin workflow remain missing. |
| Minimum physical ₦2,000 / digital ₦1,000 | ✅ | Enforced in backend on create/edit including variant prices and discounts. |
| Stock/oversell protection and availability | ✅ | Reservation is conditional on available stock; payment settlement decrements stock and reservations transactionally. A durable `StockReservation` row is written per order line at checkout, is consumed on settlement, and is released on expiry with the counter restored. |
| Public approval filtering and seller ownership | ✅ | Public APIs filter seller/listing status; seller edits verify ownership. |
| Authorized deactivation | ⚠️ | Archive/delete mechanisms exist, but complete role/impact behavior needs review. |

## 8. Orders, shipping and delivery

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Valid order state transitions | ✅ | Seller fulfillment transitions are validated server-side after payment. |
| Multi-seller checkout and split allocation | ⚠️ | Checkout now creates seller-specific orders linked by a CheckoutSession, with one session payment and per-order inventory/delivery/payout handling. Needs DB integration tests with multiple seller categories; no provider escrow approval is claimed. |
| Shipping methods/charges and delivery address snapshots | ⚠️ | Product/seller shipping rates and region checks exist; address validation is basic and provider integration is not verified. |
| Tracking updates | ⚠️ | Timeline exists; dedicated carrier/tracking integration is not verified. |
| Cancellations/refunds | ❌ | Complete buyer cancellation eligibility/refund lifecycle was not found. |
| Secure digital delivery/download links | ❌ | No protected download entitlement/delivery route was found. |
| Order notifications | ⚠️ | In-app order/payment notifications exist; Resend email notifications for commerce events are not implemented/verified. |

## 9. Database and backend infrastructure

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| PostgreSQL/Prisma schema and migrations | ⚠️ | Schema and migrations validate locally, and the new `20261022020000_payment_integrity` migration was verified to match the Prisma-generated schema diff exactly. Product-type, escrow/withdrawal and payment-integrity migrations have not been deployed; Prisma Client regeneration and staging DB migration testing remain. |
| JWT/RBAC, input validation, private data controls | ✅ | JWT and route role checks, Zod validation, ownership checks, and encrypted seller PII exist. |
| Environment secret management | ⚠️ | `.env.example` documents configuration. Production secrets, including `SELLER_PII_ENCRYPTION_KEY`, must be set and preserved outside source control. |
| API documentation | ✅ | [`backend/anilyfe_backend_build/API_DOCUMENTATION.md`](backend/anilyfe_backend_build/API_DOCUMENTATION.md) added; existing API contract retained. |
| File storage and local fallback | ⚠️ | R2 presigned and backend upload paths exist; image/document upload flows and production CORS/access need deployment tests. |
| Error handling/logging/monitoring | ⚠️ | Error middleware and health route exist. Production monitoring/alerting and complete structured logs were not found. |
| Database backups and restore | ⚠️ | Operational instructions added, but no backup schedule/restore drill was performed. |
| Performance/security testing | ⚠️ | Automated tests and guards exist; no production security certification or load test is claimed. |

## 10. Notifications and support

| Requirement | Status | Evidence / remaining work |
|---|---|---|
| Resend emails for account, seller verification, orders and payments | ⚠️ | Password-reset/email-change use Resend. Signup OTP is intentionally paused; seller/order/payment email delivery is not implemented/verified. |
| In-app buyer/seller/admin alerts | ✅ | Notification model/routes and current application/order/payout notification calls exist. |
| Buyer/seller support tickets and admin status tracking | ✅ | Ticket creation, messages, admin status/reply routes exist. |

## 11. Handover and ownership

| Deliverable | Status | Location |
|---|---|---|
| Audit report | ✅ | `AUDIT_REPORT.md` |
| API documentation | ✅ | `backend/anilyfe_backend_build/API_DOCUMENTATION.md` |
| Database schema overview | ✅ | `backend/anilyfe_backend_build/DATABASE_SCHEMA.md` |
| Deployment and backup/restore guide | ✅ | `backend/anilyfe_backend_build/DEPLOYMENT_GUIDE.md` |
| Environment variable template | ✅ | `backend/anilyfe_backend_build/.env.example` |

## Changes made in this audit

- Added product type persistence (`PHYSICAL`/`DIGITAL`), migration, seller wizard selection, and server-side minimum price validation (including discounts/variants).
- Added founding seller qualification checks (20 listed products, maximum 50 assigned numbers) and checkout-time one-year 10% benefit calculation tied to `OFFICIAL_LAUNCH_DATE` with an approval-date fallback.
- Added a 48-hour payout hold, reserved pending/processing payouts from available balance, and constrained payout status transitions.
- Hardened Paystack settlement with amount/currency verification, conditional idempotent state changes, and an in-transaction `PAYMENT_SETTLED` audit record.
- Added automated unit tests for the new pricing, founding-benefit, and payout-hold rules.
- Added tiered buyer/seller withdrawal quote calculations, configurable fee and release-period settings, withdrawal history/UI, transfer webhook handling, and fee/settlement ledger entries.
- Added delivery-confirmation and dispute APIs, seller-specific multi-seller checkout sessions, admin payout holds, and Paystack payment-event idempotency.
- Admin Founding Seller assignment now separately persists the permanent 24-hour payout benefit.

### Payment integrity, stock reservations and reconciliation (2026-10-22)

- Added `Payment.pendingKey` (unique) and `PaymentEvent.processingStartedAt`; one active pending payment is enforced per order and per checkout session, so a retry reuses the stored `authorization_url` instead of opening a second charge.
- Rewrote the payment initialize/verify paths: `POST /api/payments/initialize` and `POST /api/payments/initialize-session` now require the `BUYER` or `SELLER` role, retire abandoned pending attempts, and settle through one consolidated handler shared by `/verify/:reference` and `/verify-session/:reference`.
- Webhooks (payments and withdrawals) now verify the HMAC signature with `crypto.timingSafeEqual` against the raw body and claim the provider event idempotently via `PaymentEvent`, so a redelivered callback is processed once.
- Added duplicate-charge detection: a second successful settlement for the same order or session writes a `PAYMENT_DUPLICATE_CHARGE_DETECTED` audit record and notifies the buyer and admins.
- Added the `StockReservation` model, migration and reservation library: rows are created at order creation, consumed on settlement, and released on expiry with the variant stock counter restored; unpaid orders with expired reservations are cancelled and the buyer notified.
- Added an opt-in maintenance job (`MAINTENANCE_JOBS_ENABLED`, `MAINTENANCE_JOB_INTERVAL_MINUTES`) plus an admin `POST /api/admin/reconciliation/expire-reservations` endpoint. The job is **off by default**.
- Added the reconciliation library and `GET /api/admin/reconciliation`, `/anomalies`, `/withdrawals` routes, and an admin dashboard panel that renders integrity checks, payment anomalies, ledger account balances, reservation counts and withdrawal exposure.
- Added the `reservationTtlMinutes` marketplace setting (5–10,080 minutes, default 30) with backend validation and an admin settings field.
- Corrected marketplace copy that described seller payouts as being held "in platform escrow" before provider/legal approval exists.
- Added unit tests for payment integrity, reservations and reconciliation (55 tests total passing).

## Open decisions (awaiting the product owner / boss)

These four questions were raised during the 2026-10-22 pass and are deliberately **not** encoded in the code. They must be answered before the corresponding behavior is implemented, and none of them may be assumed.

1. **Buyer wallet funding source.** `BUYER_AVAILABLE` currently has no credit path other than withdrawal-failure restoration, so buyer withdrawal balances are effectively zero. Should buyers be credited on order cancellation/refund, credited from a funding wallet, or should buyer withdrawals be disabled entirely?
2. **Buyer never confirms delivery.** What is the policy when a buyer does not confirm receipt and the order sits past the payout hold window? Options include auto-release after a longer period, permanent hold pending dispute, or a scheduled escalation/notification.
3. **Paystack fund-holding approval.** Is there written confirmation from Paystack (and legal/compliance) that the account may hold marketplace funds pending delivery, or an approved alternative provider? Until then `PAYSTACK_TRANSFER_ENABLED` must stay `false` and no escrow language may be used.
4. **Staging environment.** What staging URL and test accounts should be used for the buyer/seller/admin E2E pass?

## Required before claiming production completion

1. Configure the real official launch date in `OFFICIAL_LAUNCH_DATE`; until then the approval-date fallback governs the 10% window.
2. Generate Prisma Client and apply all outstanding migrations (product type, escrow/withdrawal, payment integrity) to a verified staging database; do not apply to production without backup/approval.
3. Add DB integration tests for payment webhooks, inventory reservations, payout concurrency/24- and 48-hour boundaries, refunds, and migration compatibility.
4. Implement buyer wallet funding/refunds, payment cancellation/refund lifecycle, a full order/refund financial ledger, dispute evidence, and secure digital delivery. Post commission to the financial ledger and implement per-order payout allocation.
5. Obtain Paystack and legal/compliance confirmation for marketplace fund-holding and payouts; keep automated transfers disabled until approval.
6. Run buyer/seller/admin E2E flows with dedicated staging accounts, validate R2 and Resend, deploy frontend/backend, and verify actual deployment URLs.
7. Enable the reservation-expiry maintenance job (`MAINTENANCE_JOBS_ENABLED=true`) in the deployed environment, or schedule an equivalent external call to `POST /api/admin/reconciliation/expire-reservations`.
8. Answer the four open decisions above and record the answers here.

## Validation performed for this audit

- Backend `npm test`: **55 passed, 0 failed** after the payment-integrity, reservation and reconciliation work (29 passed at the previous pass).
- `npx prisma validate`: **passed**.
- `npx prisma migrate diff` between the pre-change and post-change schema: **matched the new `20261022020000_payment_integrity` migration exactly** (same column, index and foreign-key definitions).
- Changed backend and frontend JavaScript files: `node --check` **passed** for all 49 backend and all 30 frontend JS files. A pre-existing syntax error in `frontend/js/auth.js` (`let authMod e = ...` and a stray `--` prefix on line 1) was corrected; it had made the whole auth script unparseable.
- **Generated Prisma Client: confirmed current.** Although `npx prisma generate` still fails with `EPERM` while replacing `query_engine-windows.dll.node` (the local dev server, PID 24396, holds the file), the client JavaScript and type definitions were written successfully after the schema change. The runtime DMMF was inspected and contains `StockReservation`, `Payment.pendingKey` and `PaymentEvent.processingStartedAt`. The engine binary is version-pinned to Prisma 6.19.3 rather than to the schema, and it loads and queries successfully. The stale `.tmp*` DLL files in `node_modules/.prisma/client` are artifacts of the failed renames and can be deleted.
- **Configured database is remote, not local.** `.env` points `DATABASE_URL` at a Neon cloud database (`ep-small-scene-b46tsmfa.c-6.us-east-2.aws.neon.tech`, database `neondb`). `prisma migrate status` reports **7 unapplied migrations** — `20261016090000_security_nin`, `20261018090000_email_otp_profile_fields`, `20261018110000_bind_email_change_otp`, `20261021170000_seller_application_policy`, `20261021190000_product_type`, `20261022010000_escrow_withdrawals` and `20261022020000_payment_integrity`. Only `20261010075928_init` is recorded in `_prisma_migrations`.
- A read-only inspection of that database confirms the corresponding tables are absent (`SellerApplication`, `WithdrawalRequest`, `FinancialLedgerEntry`, `PaymentEvent`, `Dispute`, `CheckoutSession`, `StockReservation`) and the columns `Product.productType`, `Seller.foundingPayoutBenefit`, `Order.payoutReleasedAt`, `Payment.pendingKey` and `PaymentEvent.processingStartedAt` do not exist. The database holds 13 users and 0 orders, 0 products and 0 payments.
- `prisma migrate diff` between that live database and the current schema produced only additive statements (`CREATE TYPE`, `ADD COLUMN`, `CREATE TABLE`) — no destructive operation was detected.
- **No migration was applied and no database write was performed.** The withdrawal, dispute, checkout-session and payment-integrity features therefore cannot execute against the configured database until the pending migrations are applied, and that requires explicit approval because the target is a shared remote database.
- No payment, payout, upload, live deployment, or account-based E2E test was performed for the latest changes.
