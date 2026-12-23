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

`cf` alone deploys an Astro project without its Worker, so the script builds the pages, bundles the Worker with `cf-wrangler`, and deploys the result. Do not run a bare `cf deploy` here.

## Download counter

The download buttons link to `/get/<id>`. A small Worker ([`src/worker/index.ts`](src/worker/index.ts)) counts the click in [Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/) and redirects to the release. It stores which download it was and when: no cookies, and nothing about the visitor. Worker logs and traces are off for the same reason. Obvious crawlers are not counted.

Clicks per day, kept for three months:

```sh
cf analytics-engine sql query --body "SELECT toDate(timestamp) AS day, index1 AS download, SUM(_sample_interval) AS clicks FROM meatfirewall_downloads GROUP BY day, download ORDER BY day DESC FORMAT JSON"
```

The dataset appears with the first click. Files actually downloaded, from GitHub, for as long as the release exists:

```sh
gh api repos/reyrodrigues/MeatFirewall/releases --jq '.[] | .tag_name as $tag | .assets[] | select(.name | test("dmg$|exe$")) | "\($tag) \(.name) \(.download_count)"'
```

`astro dev` does not run the Worker, so `/get/*` is a 404 there. To try it: `bunx astro build && bunx cf-wrangler dev`.
