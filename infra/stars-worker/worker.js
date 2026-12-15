// Keeps the landing page's GitHub star count: a Cloudflare Worker on a
// timer (see wrangler.toml) that asks GitHub for the repository's stars and
// saves the number in Workers KV — where the landing page's Function
// (/functions/index.js) reads it. The page itself never asks GitHub
// anything, so a visitor's page load can't fail or wait on it.
//
// A lookup GitHub refuses (it allows 60 an hour per address without a
// token, and a Worker shares its address with others) changes nothing: the
// number saved last stays, and the next run asks again.

const REPO = "jgeselle/intuneatlas";
export const STARS_KEY = "stars";

export async function refreshStars(env, fetchImpl = fetch) {
  const response = await fetchImpl(`https://api.github.com/repos/${REPO}`, {
    headers: {
      "User-Agent": "intuneatlas-landing-page",
      Accept: "application/vnd.github+json",
      // Optional: with a token (`wrangler secret put GITHUB_TOKEN`; no permissions needed for a public
      // repository) GitHub allows far more lookups than this ever makes.
      ...(env.GITHUB_TOKEN ? { Authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  const { stargazers_count: stars } = await response.json();
  if (!Number.isInteger(stars) || stars < 0) throw new Error("GitHub's answer has no star count");

  // Written only when it changed: KV's free plan counts writes, and most runs find the same number.
  const saved = await env.LIVE.get(STARS_KEY);
  if (saved !== String(stars)) await env.LIVE.put(STARS_KEY, String(stars));
  return stars;
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refreshStars(env).catch((error) => console.error("Star count not refreshed:", error)));
  },
};
