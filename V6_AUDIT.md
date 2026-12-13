# ANILyfe v6 remaining-work audit

| Section | Status | Evidence / remaining work |
|---|---|---|
| Environment setup | Done | `.env.example`, setup script, startup validator, and private gate fields are present. |
| Local development | Partial | Local CORS, health route, dev scripts and dev banner were updated; cross-host startup still needs live process testing. |
| Routing and stay logged in | Partial | Hash routing, `/api/auth/me`, cookie sessions and role guards exist; 8-second watchdog and first-visit behavior need retest. |
| Security detection and gates | Partial | Scrypt gate cookies, SQL/XSS/honeypot middleware and security events exist; 3-attempt account/IP lockout and database gate settings need completion. |
| Password recovery and verification | Partial | Code reset and verification endpoints exist; provider adapters, support recovery, Google and 2FA-off default need completion. |
| Developer dashboard | Partial | Overview, events, maintenance and IP API exist; a richer mobile dashboard and full action set need completion. |
| Admin portal | Partial | Existing role enforcement, super-admin management and TOTP foundation exist; optional 2FA-off default and admin gate settings need completion. |
| Marketplace hardening | Partial | Paystack, R2, payouts, stock reservations and reconciliation exist; raw webhook, refunds, R2 image variants and low-network reliability need verification. |
| Smart search | Partial | Basic contains search and aliases exist; pg_trgm, fuzzy ranking, autocomplete and filters need completion. |
| Seasonal themes | Partial | Event presets and preview engine exist; `Christmas` CSS, effects toggle, and theme coverage need completion. |
| Legal and trust | Partial | Existing legal route stubs and draft exist; policies and consent/account-deletion UI need completion. |
| Full site QA | Missing | Automated route matrix and link checker are not complete. |
| Final launch checklist | Partial | Tests/backups exist locally; production deployment and provider sign-offs remain external. |
