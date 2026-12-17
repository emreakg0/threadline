# Vercel + Railway hosted acceptance

This configuration preserves the existing same-origin API design and runs the extraction worker in the Railway API process. Keep existing Replit database and secrets intact until the migration has been accepted. This is a fresh acceptance database; it is not a migration of existing user data.

## Railway

- Source: repository root, Node 24, pnpm 10.26.1.
- Install: `pnpm install --frozen-lockfile --prod=false`
- Build: `pnpm build:release`
- Start: `node lib/db/scripts/migrate.mjs && pnpm start:release` (migration is transactional and takes an advisory lock; it currently applies through 0013). The combined startup is suitable for initial isolated acceptance. Separate migration and least-privilege runtime credentials before broader production use.
- Health check: `/api/readyz`; also verify `/api/healthz`.
- Runtime: one API/worker service with sleep disabled; persistent PostgreSQL.
- Set the database reference to Railway Postgres's private DATABASE_URL. Do not export the generated database password.
- Set NODE_ENV=production, PORT=8080, BASE_PATH=/ and THREADLINE_AI_ENABLED=false. Create the API's HTTPS service domain after the service is provisioned; don't expose PostgreSQL publicly.
- Configure APP_ORIGIN to the final Vercel HTTPS origin without a trailing path. Supply GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET directly in Railway's dashboard, after registering that origin plus /api/auth/google/callback in the Google OAuth client. No browser-visible API key is needed.
- For restricted hosted acceptance, keep AI off. Only after the owner approves a live pilot, add GEMINI_API_KEY on Railway using a billing-disabled key, set an explicit THREADLINE_AI_ALLOWED_EMAILS list, confirm quotas and then enable THREADLINE_AI_ENABLED. Do not set any secret in Vercel or commit it to the repository.

## Vercel

Import the deployment branch as a GitHub project using the repository root as Root Directory, Vite as the framework, Node.js 24.x, and the existing pnpm version. The `vercel.json` file sets build/install/output, same-origin API rewrites to the current public Railway HTTPS origin, and security headers. If the Railway API hostname changes, update the rewrite destination in `vercel.json`. This routing address is public and requires no secret. Use a stable Vercel hostname for the OAuth callback; arbitrary preview URLs are not authorized origins.

The root, /demo, /privacy and /terms are served by Vercel. The /api path is rewritten to Railway on the original browser origin. Existing host-only Secure/SameSite=Lax cookies and exact Origin write checks must survive the proxy. Keep the explicit page rewrites so nonexistent paths and secret-file probes return 404; routes within the workspace use hashes.

## Acceptance

Follow RELEASE.md, including its privacy and support review. Exercise public demo with synthetic data; it is a recorded mock-provider replay. Before sharing with a recruiter, verify the final URL in a signed-out browser, the API readiness and caching headers, public pages, OAuth callback URL and cookie behavior, rejection of cross-origin writes, and two-account isolation. Run `node lib/db/scripts/release-http-check.mjs https://<final-vercel-host>` after OAuth is configured, plus the manual acceptance checks. Live inference and full hosted tests are pending until credentials and deployment are available.

If existing Replit data must be preserved, arrange a private backup and a separately verified restore into an isolated database before cutting over. Don't overwrite, remove or expose existing data. Keep the original hosting configuration until rollout acceptance.
