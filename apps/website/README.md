# Kick website

This standalone Next.js app uses the shared `@kick/ui` package. It runs independently of the Kick workspace and its services.

## Local development

Use Bun 1.4.5 and a supported Node.js version for the Cloudflare CLI, such as Node 24.22+. From the repository root, run `bun install --frozen-lockfile` and `bun run --cwd apps/website dev`. Open [localhost:3001](http://localhost:3001).

The dev command migrates a local D1 database, then starts Next.js and the Cloudflare Vite plugin. Next.js forwards `POST /api/waitlist` to the local Worker on port 8787. The CLI and Vite share a local database under `.cloudflare/state`. To reuse an existing local database, set `WAITLIST_LOCAL_DATABASE_ID` in the ignored `apps/website/.env.local` file. Set `WAITLIST_RATE_LIMIT_NAMESPACE` to preserve an existing rate limit namespace.

Without Turnstile credentials, the local preview simulates verification on loopback. A missing-secret warning from Vite is expected in this mode. The production build excludes the simulator. Run `bun run --cwd apps/website test` for the signup and export tests.

## Production setup

Run the following commands in `apps/website` with the Cloudflare CLI authenticated to the intended account.

1. Create a D1 database with `bun run cf d1 create --name kick-waitlist` or use the existing one. Set `WAITLIST_DATABASE_ID` in the build environment to its UUID. Apply the schema with `bun run cf d1 migrations apply <database-uuid>`.
2. Create a managed Turnstile widget for the public site. Set `NEXT_PUBLIC_TURNSTILE_SITE_KEY` to the public site key and `TURNSTILE_HOSTNAMES` to the exact comma-separated public hostnames. Use lowercase names without schemes, ports or paths. Keep the matching `TURNSTILE_SECRET` in a Worker secret. Keep local domains out of the production allowlist.
3. Run `bun run build` with those three build variables set. Next.js exports to `out/`, then Vite packages that directory and the Worker in `.cloudflare/output/v1/`. The standalone static directory cannot accept signups.
4. Review the privacy policy placeholder before publishing. For the first deployment, supply a private, single-key JSON secrets file containing only `TURNSTILE_SECRET` from your secret store with `bun run cf deploy --prebuilt --secrets-file <private-file>`. Store the file outside the repository or inside the ignored `.secrets/` directory. Use `bun run cf deploy --prebuilt` for subsequent builds with the secret already configured. Never put secrets in `public/` or client variables.
5. Test a real submission and repeat it. Verify that only one row exists and that replaying a used Turnstile token is rejected.

For Cloudflare Pages, publish the static output in `out/` with the two files from `pages-deploy/` at the deployment root. Point the Pages service binding `WAITLIST` to the website Worker. Use the same public Turnstile site key for the Pages build and include your public hostname in the widget and Worker hostname allowlists.

## Signups and private export

The Worker rate-limits attempts using the connecting IP, verifies the Turnstile action and hostname, and stores only the trimmed, lowercased email. A new signup and a duplicate both return an empty 204. No email is sent.

With D1 read access and `WAITLIST_DATABASE_ID` set, run `bun run waitlist:export` from this directory. It creates a private, git-ignored `waitlist-<timestamp>.csv` outside the public assets. Formula-like addresses are prefixed with an apostrophe in the CSV for spreadsheet safety. The database retains the normalized address. There is no public read endpoint.
