# Star count for the landing page

intuneatlas.com shows the repository's GitHub star count. Nothing asks GitHub
when a visitor loads the page:

- **This Worker** runs every 10 minutes, asks GitHub for the count and saves
  it in a Workers KV namespace (key `stars`) — only when it changed.
- **The landing page's Function** (`/functions/index.js`) reads that key and
  writes the number into the page. With nothing saved, or the namespace not
  bound, the page shows the number in `index.html` as it is.

No rebuilds, no commits, no secrets. If GitHub refuses a lookup, the saved
number stays and the next run asks again.

## Set up (once)

Needs a Cloudflare login with access to the account the Pages project is in,
and Node.js 22.19 or later (what the current `wrangler` asks for).

1. Create the namespace, and note the id it prints:

   ```sh
   cd infra/stars-worker
   npx wrangler login
   npx wrangler kv namespace create LIVE
   ```

2. Put that id in `wrangler.toml` (`id = "…"`), then deploy the Worker:

   ```sh
   npx wrangler deploy
   ```

3. Bind the same namespace to the Pages project: Cloudflare dashboard →
   Workers & Pages → the intuneatlas Pages project → Settings → Bindings →
   Add → KV namespace, variable name `LIVE`, the namespace from step 1.
   Then redeploy the site (Deployments → Retry deployment, or push a commit):
   a binding takes effect with the next deployment.

4. Save a first number without waiting for the timer:

   ```sh
   npx wrangler kv key put stars "$(curl -s https://api.github.com/repos/jgeselle/intuneatlas | grep -o '"stargazers_count": *[0-9]*' | grep -o '[0-9]*$')" --binding LIVE --remote
   ```

## Check it

```sh
npx wrangler kv key get stars --binding LIVE --remote   # the saved number
npx wrangler tail                                        # the Worker's runs, live
```

Optional: `npx wrangler secret put GITHUB_TOKEN` (a fine-grained token with no
permissions is enough for a public repository) lifts GitHub's limit for
lookups without a token. At one lookup every 10 minutes it isn't needed.
