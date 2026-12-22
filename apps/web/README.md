# MeatFirewall Website

Static [Astro](https://astro.build) marketing and download site for MeatFirewall (`www.meatfirewall.com`), configured to deploy as a Cloudflare Worker with [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/).

The companion user manual lives in [`apps/docs`](../docs) and is published at [https://docs.meatfirewall.com](https://docs.meatfirewall.com).

## Local development

From the repository root:

```sh
bun run web
```

Or inside `apps/web`:

```sh
bun run dev
```

## Build & preview

```sh
bun run --cwd apps/web build
bun run --cwd apps/web preview
```

## Deploy to Cloudflare Workers

Sign in with the Cloudflare CLI once (`cf auth login`), then deploy:

```sh
bun run --cwd apps/web deploy
```

Worker configuration lives in [`cloudflare.config.ts`](cloudflare.config.ts) (with static assets configured in [`wrangler.config.ts`](wrangler.config.ts)) and is attached to `www.meatfirewall.com` and `meatfirewall.com`.
