# MeatFirewall Manual

Static [Astro](https://astro.build) documentation site for MeatFirewall, configured to deploy as a Cloudflare Worker with [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/).

## Local development

From the repository root:

```sh
bun run docs
```

Or inside `apps/docs`:

```sh
bun run dev
```

## Build & preview

```sh
bun run --cwd apps/docs build
bun run --cwd apps/docs preview
```

## Deploy to Cloudflare Workers

Sign in with Wrangler once (`bunx wrangler login`), then deploy:

```sh
bun run --cwd apps/docs deploy
```

Worker configuration lives in [`wrangler.jsonc`](wrangler.jsonc) (`assets.directory: "./dist"`).
