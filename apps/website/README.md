# Kick website

This standalone Next.js app uses the shared `@kick/ui` package. It runs independently of the Kick workspace and its services.

From the repository root, run `bun install --frozen-lockfile` and `bun run --cwd apps/website dev`. Open [localhost:3001](http://localhost:3001).

Run `bun run --cwd apps/website build` to generate the static site in `apps/website/out`. Serve that directory at the root of a static host.

The form validates the address locally and shows an availability notice. It does not submit or store emails. Privacy policy, Telegram and Twitter are placeholders until their URLs are available.
