// Cloudflare Pages Function for "/": writes the repository's GitHub star
// count into the landing page, at the edge. No client-side fetch, no CSP
// loosening — the browser gets the same plain static HTML, with the number
// in it.
//
// It never asks GitHub. A Worker on a timer does (infra/stars-worker) and
// saves the count in Workers KV; this reads it from there (the LIVE
// binding). With nothing saved, the namespace not bound, or KV unreachable,
// the page goes out as deployed — with the number index.html has, which is
// kept a real one.
//
// The version on the page is not live: it is part of index.html and changes
// with a release (see the version bump notes).
//
// The markup is never cached here: every request takes what is deployed
// right now from context.next().

const STARS_KEY = "stars";

// _headers rules don't apply to a Pages Function's responses, so the site's
// security headers are set here. Keep this in sync with /_headers.
const RESPONSE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "geolocation=(), camera=(), microphone=(), interest-cohort=()",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cache-Control": "public, max-age=0, must-revalidate",
};

/** The saved count as the page shows it ("1,284") — or null when there is none to show. */
async function savedStars(env) {
  try {
    const saved = await env.LIVE?.get(STARS_KEY);
    return typeof saved === "string" && /^\d{1,9}$/.test(saved) ? Number(saved).toLocaleString("en-US") : null;
  } catch (error) {
    console.error("Star count not read:", error);
    return null;
  }
}

export async function onRequest(context) {
  // Asked for whole, whatever the browser already holds: a "not modified" answer would have no page to
  // write the number into, and would tell the browser its copy, with an older count, is still good.
  const request = new Request(context.request);
  request.headers.delete("If-None-Match");
  request.headers.delete("If-Modified-Since");
  const asset = await context.next(request);
  if (!asset.ok) return asset;

  const stars = await savedStars(context.env);
  const html = await asset.text();
  const body = stars === null ? html : html.replace(/(<b id="live-stars">)[^<]*(<\/b>)/, `$1${stars}$2`);

  const response = new Response(body, asset);
  // The asset's validators describe the page without the number: with them a browser would be told
  // "not modified" for a page whose count has moved on.
  response.headers.delete("ETag");
  response.headers.delete("Last-Modified");
  for (const [name, value] of Object.entries(RESPONSE_HEADERS)) response.headers.set(name, value);
  return response;
}
