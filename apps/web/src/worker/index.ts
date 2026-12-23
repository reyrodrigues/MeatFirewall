/**
 * Counts clicks on the download buttons, then sends the visitor on to the file's page.
 *
 * A click is stored as which download it was and when, nothing else. No cookie is set, and nothing about
 * the visitor (address, browser, country, referring page) is written down. Keep it that way: it is why the
 * site needs no consent banner. Only /get/* runs this; every other page is a static file.
 */
import { DOWNLOAD_TARGETS, downloadPath } from "../data/site"

/** Crawlers follow the links too. The browser's name is looked at here and never stored. */
const CRAWLER = /bot|crawl|spider|slurp|preview|facebookexternalhit/i

function isClick(request: Request): boolean {
  if (request.method !== "GET") return false
  if (/prefetch|prerender/.test(request.headers.get("sec-purpose") ?? "")) return false
  return !CRAWLER.test(request.headers.get("user-agent") ?? "")
}

export default {
  fetch(request: Request, env) {
    const url = new URL(request.url)
    const target = DOWNLOAD_TARGETS.find(({ id }) => downloadPath(id) === url.pathname)
    if (!target) return Response.redirect(new URL("/download/", url).href, 302)

    if (isClick(request)) {
      try {
        env.DOWNLOADS.writeDataPoint({ indexes: [target.id] })
      } catch {
        // a click that could not be counted must still download
      }
    }
    // no-store, so a second click is counted too
    return new Response(null, { status: 302, headers: { Location: target.href, "Cache-Control": "no-store" } })
  },
} satisfies ExportedHandler<Pick<Env, "DOWNLOADS">>
