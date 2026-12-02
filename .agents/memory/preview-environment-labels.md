---
name: Runtime AI configuration
description: Environment labels, where AI settings may be stored, and the agent shell's NODE_ENV quirk.
---

Do not interpret `REPLIT_ENVIRONMENT=production` as proof that the API is deployed
production: the development workflow also carries that label. The agent shell also
has `NODE_ENV=production` from secrets, so API tests must run with
`NODE_ENV=development` (the package test script sets it) or origin checks reject
the `http://localhost` fixture origin.

**Why:** Past gates misread the platform label; tests failed with 403 on the origin check.

**How to apply:** Use one AI configuration for dev and prod (no environment-specific gates).
Never use non-secret environment-variable setters for allow-lists or keys: they write the
tracked `.replit`, and an earlier approval/fingerprint leaked into history that way
(the secret audit still flags those historical blobs).
