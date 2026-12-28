# ANILyfe implementation estimate

## Paystack and financial foundation
- **Current state:** Collection, webhook verification, idempotent payment settlement, withdrawal transfers, delivery clearance, disputes and reconciliation are partially implemented.
- **Remaining:** Chargeback lifecycle, reserve ledger, negative-balance recovery, full refund posting, ledger-backed commission posting and real Paystack custody approval.
- **Estimate:** 10-15 engineering days; +1 week for production sandbox and reconciliation testing.

## Announcements
- **Current state:** Data model, public APIs, tracking, admin create/update/delete, targeting, schedules and popup UI are implemented.
- **Remaining:** Admin edit/pause controls and database migration deployment.
- **Estimate:** 2-4 engineering days including QA.

## Central advertising engine
- **Current state:** Shared campaign, wallet, ledger and event models plus seller/admin API foundations are implemented. Feature flags and category conflict checks are included.
- **Remaining:** Paystack funding, CPC billing and bot filtering, fixed-duration activation, moderation workflow, banner slots, analytics dashboards and placement UI.
- **Estimate:**
  - Sponsored Products/CPC: 8-12 days
  - Featured Products: 3-5 days
  - Featured Storefronts: 4-6 days
  - Homepage banners: 6-8 days
  - Category sponsorship: 5-7 days
- **Combined with integration/QA:** 30-42 engineering days.

## Buyer and seller UI
- **Remaining:** Buyer profile privacy controls, seller-to-buyer feedback lock, buyer messaging, improved buyer profile presentation, seller account restrictions and richer admin detail views.
- **Estimate:** 8-12 engineering days.

## Paystack limitation
Standard Paystack collection and transfer APIs do not, by themselves, provide divided custody or guaranteed marketplace escrow. Delayed internal availability can protect ledger and workflow states, but provider approval is required before the system represents funds as held or protected by Paystack.

## Suggested rollout
1. Database migrations and existing financial integration testing.
2. Chargeback/refund/reserve ledger completion.
3. Announcement QA and migration deployment.
4. Advertising wallet/top-up and CPC.
5. Fixed-duration advertising and moderation.
6. Buyer/seller/admin UI refinements.
