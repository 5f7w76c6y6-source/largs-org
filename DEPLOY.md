# DEPLOY.md — how largs.scot ships

The operational runbook: how a change gets from this folder to the live
site, how the automation is wired, and how to set up a fresh machine or
recover this one. README.md covers what the site *is* and how to run it
locally; this file covers everything with a credential in it. Written
after the first deployment on 3 August 2026 — every gotcha below was
hit for real that evening.

## The shape of it

Three layers, each proven before the next was stacked on it:

1. **Laptop build** — `npm run fetch && npm run build` produces `_site/`.
2. **Manual deploy** — `npx wrangler pages deploy _site
   --project-name=largs-org` puts `_site/` on Cloudflare's edge.
3. **Automation** — `.github/workflows/build-and-deploy.yml` does both
   of the above on GitHub's machines: on every push to `main`, on a
   half-hourly schedule (`:17` and `:47`), and on demand.

The live site is **https://largs.scot** (and www.largs.scot), served by
the Pages project `largs-org` — the repo, project and deployment
hostname all keep the old name, which is only ever infrastructure.
**https://largs-org.pages.dev** also still answers — that address always
points at the newest production deployment. Every individual deployment
also gets a permanent snapshot URL (`https://<hash>.largs-org.pages.dev`,
printed by wrangler and listed in the Cloudflare dashboard). Snapshots
never change, which makes rollback simple: find the last good one,
confirm it looks right, and redeploy that commit.

## Day to day: shipping a change

```
cd ~/Developer/largs-org
# ...edit...
npm run serve          # check at http://localhost:8080, Ctrl+C to stop
git add <the files>
git commit -m "what changed and why"
git pull --rebase    # main moves overnight: the agenda watcher commits nightly
git push
```

The push triggers a build; about thirty seconds later the change is
live. `gh run list` shows recent runs, `gh run watch` follows one in
progress. Note that *any* push rebuilds the whole site, including a
fresh data fetch — so the "Updated" stamp on the Today board moves even
when the change was only to a file like this one.

## The machinery

**Triggers.** Push to `main`; cron at `:17` and `:47` (odd minutes on
purpose — jobs scheduled on the hour queue behind everyone else's); and
manual, either from the Actions tab (*Build and deploy → Run workflow*)
or `gh workflow run build-and-deploy.yml`.

**Cron is best-effort.** A few minutes of jitter is normal, more at
busy times, and GitHub occasionally skips a slot entirely — the first
night it honoured one slot in twenty, then perked up by morning. One
missed half-hour does not matter for tide times.

**Overlaps cancel.** The workflow declares a concurrency group with
`cancel-in-progress: true`: if a new run starts while an older one is
mid-flight, the older one is cancelled and the newer wins. A run marked
"cancelled" next to a green one is the system working, not failing.

**Schedules pause after 60 days of repo inactivity.** GitHub's
anti-abandonment measure. Symptom: the site's Updated stamp goes stale
and `gh run list` shows nothing recent. Fix: Actions tab → re-enable
the workflow (one click), or make any small commit.

**Secrets.** Held on the repo (Settings → Secrets and variables →
Actions): `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are
required; `ADMIRALTY_KEY` is optional — absent, the tide tile uses the
Open-Meteo ocean model; present, it uses UKHO Admiralty predictions.
Setting it is the UKHO go-live switch and waits for their written OK.
`gh secret list` shows names and dates only — safe to share anywhere.
Re-running `gh secret set NAME` overwrites cleanly.

**Roadworks come from the Scottish Road Works Register** (open data,
OGL v3, downloads.srwr.scot). Monthly archives are ~45 MB and change
once a day, so the fetch script distils "current Largs works" into
`.cache/srwr-state.json` and the workflow's actions/cache step carries
it between runs — only the first build after each overnight publication
does the heavy pull. The script asks the register's own
list API what files exist rather than computing names, so month-end
rollups need no special handling. The Largs filter is a British
National Grid bounding box plus a text match (constants at the top of
the roadworks section in `scripts/fetch-data.mjs`). Around the month-end rollup the
register briefly locks its archives; fetches skip and self-heal, per
the register's own guidance. A Getting About page (/getting-about/) maps the
works with Leaflet — grid references converted to WGS84 at build time,
planned works (register status 04) shown amber alongside active red.
The distillate carries a schema number: bump `SRWR_SCHEMA` in the fetch
script whenever its shape changes, which forces one fresh heavy pull.
Data questions: enquiries@roadworks.scot.

**The UKHO subscription lasts one year.** When it lapses, nothing
breaks loudly: the fetch quietly falls back to the ocean model and the
colophon credit switches back to Open-Meteo. Calendar the renewal, and
treat "colophon says Open-Meteo again" as the symptom.

## The pollers

Five things run on a clock outside GitHub Actions. None of them is
touched by CI: each is deployed by hand and keeps its own state, so
this is the only place their existence is written down. A sixth, the
agenda watcher, runs *inside* GitHub Actions and is listed at the end.

**Where a poller lives is decided by one question: who refuses us.**
Fuel Finder and the ADS-B aggregators block Cloudflare's egress
addresses, so those poll from the Pi over home broadband, which has
never been refused, and PUT to an ingest endpoint. SP Energy Networks
does not block anything — and a power cut in Largs takes out the Pi and
its broadband at exactly the moment that feature matters — so the power
poller runs on Cloudflare instead. The Pi is inside that failure
domain; Cloudflare is not.

**largs-metronome** (`worker/`) — nudges the site on `:03`, `:18`, `:33` and `:48`
(every 15 minutes since 19 Nov 2026),
offset from the Actions schedule so the two clocks rarely collide, and
from 05:00 UTC each tick also starts Agenda watch, the nightly North
Ayrshire collection, unless it has already run that day — its only
clock (see `worker/README.md`).

**largs-power** (`worker-power/`) — polls SP Energy Networks' National
Energy Outage dataset every ten minutes and writes `power.json` to the
`largs-power` R2 bucket. No ingest endpoint: a Worker has the bucket
bound natively. Needs three things to exist, and all three are silent
when absent — the bucket, the `SPEN_API_KEY` secret (Worker secrets,
not repo secrets), and a **Pages** binding of `POWER_BUCKET` to that
bucket, which is a separate thing from the Worker's own binding and
only takes effect on the next Pages deploy. The notice on the Today
board appears only while a KA30 fault is live AND the last successful
poll is under thirty minutes old; it is silent otherwise, which is the
honest state, because the feed omits incidents affecting fewer than
five customers and absence was never an all-clear.

**largs-overhead** (Pi, `pi/`) — the aircraft relay, every five
seconds, as a systemd service that survives reboots. The interval is a
budget decision, not a taste one: 5 s is about 518k R2 writes a month
against a million-write free allowance. The arithmetic for other
intervals is at the top of `push-overhead.sh`. Deploy is a copy to
`/opt/largs/` plus the unit file to `/etc/systemd/system/`; the shared
key lives in `/etc/largs-overhead.key`, mode 600, and never in the
repo.

**largs-fuel** (Pi) — a systemd timer polling the fuel register every
five minutes and pushing to `/api/fuel-ingest`. Its script and env file
are deliberately NOT in this repo: the credentials sit beside the code
in `/etc/largs-fuel.env`, and state in `/var/lib/largs-fuel/`. The
Cloudflare Worker that used to do this was retired after four 403
outages in twenty-six hours, always on the token mint. **Its schedule was
not really off until 24 December 2026.** Commenting `[triggers]` out of
`worker/fuel/wrangler.toml` left the deployed five-minute schedule
running (Cloudflare removes a cron only for `crons = []`, or by hand in
the dashboard), and the Worker was found still writing `corridor.json`
beside the Pi. During each of its 20-hourly full re-reads `/api/fuel`
said "rebuilding the station list" most of the time and builds listed
only the forecourts its walk had reached. The schedule was deleted in
the dashboard and the config now says `crons = []`. Two pollers must
never write `corridor.json` at once: to use the Worker as the fallback,
stop `largs-fuel.timer` on the Pi first.

**largs-ships** (Pi, `pi/ships.py`, `pi/largs-ships.service`) — vessels
in the Largs Channel, from 25 September 2026. Holds one WebSocket to
aisstream.io (free; it will not accept browser connections, so a server
must proxy) for a box from Ardrossan to Gourock, keeps a table of every
vessel heard in the last ten minutes, and PUTs it to `/api/ships-ingest`
every 20 s using the *aircraft relay's* key and bucket — same
`x-overhead-key`, same `OVERHEAD_BUCKET`, object `ships.json` — so there
was nothing to add in the dashboard. `/api/ships` serves it; the page is
`/on-the-water/`. 20 s is ~130k R2 writes a month on top of overhead's
~518k; do not go below 15 s. Secrets: `AISSTREAM_KEY` in
`/etc/largs-ships.env` (the unit's `EnvironmentFile`), the ingest key
in `/etc/largs-overhead.key`; neither in the repo. Needs
`python3-websockets` (apt). Deploy is the two files to `/opt/largs/` and
`/etc/systemd/system/`; `python3 /opt/largs/ships.py --listen` prints 40 s
of what it hears without pushing, which is the first thing to run when
the page looks wrong. Nothing is kept: the relay forgets a vessel ten
minutes after its last position and the object is overwritten every push.

**Checking a poller without touching the site.** The Worker's own view
first, then the snapshot it wrote:

```
npx wrangler@4.125.0 tail largs-power          # live; "Ok" = a clean run
npx wrangler@4.125.0 r2 object get largs-power/power.json --remote --pipe | python3 -m json.tool
curl -s https://largs.scot/api/power | python3 -m json.tool
```

Every snapshot carries `lastError` with the path, status and response
body of the last failure — read that before guessing. A poller that
cannot reach its source keeps the previous snapshot and the previous
`fetchedAt`, so staleness retires the data honestly rather than a blip
making a live fault vanish.

**agenda-watch** (`.github/workflows/agenda-watch.yml`, `scripts/agenda/`)
-- reads North Ayrshire's committee calendar, searches its papers for
Largs, and reads the agenda packs for the meetings ahead (the council's
search indexes new papers a fortnight or more late; `papers.py` counts
the word itself, once per pack, and needs `pypdf`) at 05:20 UTC nightly,
and commits `data/meetings.json`, `data/largs-agenda.json` and
`data/largs-papers.json` when they changed. The commit is made with the
workflow's own token, which never triggers a build, so the metronome
carries it onto the page within the half hour. It commits every night
(the `collected` stamp moves even when the council published nothing),
which is why the ritual above pulls before pushing. A red run means the
council's site refused us or its form changed shape -- `gh run list
--workflow agenda-watch.yml` and read the log; the page keeps the last
good data and says when it was collected, and after two days says so in
words. Run by hand: `gh workflow run agenda-watch.yml`. Added 15 September
2026; before that the two files were a one-off from 16 August.

**Wrangler is pinned to 4.125.0** for `--remote` R2 access. `npx
wrangler` without the version will offer something newer; decline it,
or lift the pin deliberately and say so here.

## Fresh machine setup

1. **Node** — installer from nodejs.org, v20 or newer (v22 matches CI).
   Check with `node --version`.
2. **GitHub CLI** — https://github.com/cli/cli/releases/latest. The
   asset labels hide file extensions: the row to take is **macOS
   universal** (~27 MB) — that is the `.pkg` installer. The "macOS
   arm64"/"amd64" rows are bare-binary zips that need PATH surgery.
   The pkg is *not notarised*, so Gatekeeper blocks it: verify the
   download first (`shasum -a 256 ~/Downloads/gh_*.pkg` must match the
   sha256 shown on the release page), then System Settings → Privacy &
   Security → **Open Anyway**.
3. **Sign in** — `gh auth login`: GitHub.com → HTTPS → **Yes** to
   authenticating Git → login with a web browser. The one-time code
   expires in minutes; click through promptly.
4. **Git identity** — commits must never carry a machine-generated
   address like `@M2-MBA.local`. Use the noreply address from GitHub →
   Settings → Emails (keep "Keep my email addresses private" **on**,
   and tick "Block command line pushes that expose my email"):

   ```
   git config --global user.name  "Ian McColm"
   git config --global user.email "307743378+5f7w76c6y6-source@users.noreply.github.com"
   ```

   `git commit --amend --reset-author --no-edit` re-stamps the latest
   commit — safe **only** before it has been pushed.
5. **Clone and install** —
   `gh repo clone 5f7w76c6y6-source/largs-org ~/Developer/largs-org`,
   then `npm install` inside it.
6. **wrangler** — `npx wrangler login`. The consent screen lists ~28
   permissions; that is the CLI's whole surface, not this project's.
   The grant lives on the laptop and is revocable (Cloudflare → My
   Profile → Access Management → Connected Applications, or
   `npx wrangler logout`). Complete the browser step promptly — the
   login times out. `npx wrangler whoami` prints the account ID.

## The Cloudflare token rules

The deploy token is minted at dash.cloudflare.com → My Profile → API
Tokens → Create Token → **Custom token**:

- **Exactly one permission: Account · Cloudflare Pages · Edit.** The
  summary page must literally read `Cloudflare Pages:Edit`. A Read
  token passes every step of the pipeline and fails only at the final
  deploy — miserable to debug — so check the summary, not the form.
- **No client IP filter.** The token's user is GitHub's build machines,
  a different address every run. "Use my IP" breaks every deploy.
- **No expiry.** An expiring token means the site silently stops
  updating on some future anniversary. The leak mitigation is the
  narrow scope, not a countdown.
- **A seen token is a burned token.** Screenshot, chat message, note —
  if the secret has existed anywhere outside its vault and the
  clipboard, Roll it (⋯ menu next to the token: same name and
  permissions, new secret) and re-run
  `gh secret set CLOUDFLARE_API_TOKEN`.
- **Never run the "Test this token" curl** offered on the reveal page —
  it embeds the secret in plain text in shell history. The pipeline is
  the test.
- Every secret's entire journey: vault → clipboard → `gh secret set`
  (or `read -s` + `export` for a session-only local test). Nowhere
  else, ever. The same rules cover the UKHO key.

## Cloudflare zone settings that must stay as they are

These live in the dashboard for the `largs.scot` zone, not in the
repository, so a fresh pair of hands cannot see them from the code.
Checked 6 September 2026.

- **Email Address Obfuscation: OFF** (Security → Settings, under
  "Client side abuse"). On, it rewrites every address into a
  `/cdn-cgi/l/email-protection#…` token and injects a script to decode
  it; anyone without JavaScript — reader mode, crawlers, some phones —
  sees `[email protected]` where the site says "Tell us". The site
  publishes deliberate role addresses with Fastmail's own filtering, so
  the protection buys nothing and breaks the corrections link. Verify
  with `curl -s https://largs.scot/ | grep -c cdn-cgi/l/email-protection`
  — must print 0.
- **Bot Fight Mode: OFF** and **Client-side security: OFF.** Bot Fight
  Mode would challenge the GitHub Actions deploy and the Facebook and
  search crawlers.
- **AI crawler block:** Cloudflare injects a managed block above the
  site's own `robots.txt`. Deliberate for now; toggleable under AI Crawl
  Control. It does not affect Google Search. Verify with
  `curl -s https://largs.scot/robots.txt | grep -c Disallow` — 9 on 6 Sep
  2026; 0 means the block has been switched off.
- **www → root redirect: ON** (Rules → Overview → Redirect Rules,
  "WWW to root", from the Cloudflare template, 301, query string
  preserved). Without it `www.largs.scot` serves a second copy of the
  site and Google indexes both. Verify with
  `curl -sI https://www.largs.scot/whats-on/ | grep -i '^HTTP\|^location'`
  — must show `301` and `location: https://largs.scot/whats-on/`.

## Renames and the long game

Renaming the GitHub account is not free: repository URLs redirect, but
`*.github.io` Pages URLs (works-chart) simply break, and the old
username becomes claimable by anyone. The better long-term move is a
community GitHub **organisation** for the town's code — transferring a
repository into an organisation preserves redirects. After any
transfer, re-enter the secrets on the repository's new home.

## When it breaks

- `gh run list` shows ✗ → `gh run view --log-failed`; the last twenty
  lines almost always say plainly what happened.
- `npm ci` fails in CI → `package-lock.json` missing from the repo.
- Deploy step fails with an authentication error → token permission
  (Read instead of Edit?) or a rolled token whose new secret was never
  re-set.
- Tides unexpectedly credited to Open-Meteo in the colophon → the UKHO
  key has lapsed or their API is down; the fetch logs say which.
- Roadworks tile stuck on an old date → check the fetch step's log for
  "roadworks:" lines; a missed overnight publication self-heals, a
  changed download URL means updating the `SRWR_API` constant in the
  fetch script.
- Site stale and no recent runs → schedule auto-disabled at the 60-day
  mark; Actions tab, one click.
- Locally, "could not read package.json" → wrong directory; `pwd`.
- Power notice never appears, and `/api/power` says "no POWER_BUCKET
  binding" → the Pages binding is missing, or was added after the last
  deploy; add it, then push anything.
- `/api/power` returns `ok:false` with a `lastError` → read the status
  and body it carries. 401 or 403 means the SPEN key was rolled or
  revoked; re-run `npx wrangler@4.125.0 secret put SPEN_API_KEY` in
  `worker-power/` and redeploy.
- Fuel page flips between prices and "Prices unavailable just now", or
  lists only a few forecourts → something other than the Pi is writing
  `corridor.json`. In the Cloudflare dashboard, Workers & Pages →
  `largs-fuel` → Settings → Trigger events must say "No cron triggers
  configured". Found and fixed 24 December 2026.
- Overhead tile stale → `systemctl status largs-overhead` on the Pi;
  the usual cause is a missing or empty `/etc/largs-overhead.key`
  after a rebuild.
- **Site renders unstyled** (plain text, no layout) → almost never the
  browser, whatever it looks like. Check the server first, from any
  machine:

  ```
  curl -s https://largs.scot | grep -o 'site\.[a-f0-9]*\.css'
  curl -sI https://largs.scot/assets/css/site.<that hash>.css | grep -i 'HTTP\|content-type\|cf-cache-status\|age'
  ```

  Correct is `200` and `text/css`. **`200` with `content-type:
  text/html` is the failure**: the stylesheet URL is serving a page of
  HTML. Cause: the HTML references a content-hashed stylesheet that the
  deploy has not published yet, so Pages answers with its 404 page, and
  `_headers` matches on PATH not content — so a long cache life gets
  stamped on the wrong response and stored at the edge for everyone. A
  single request in the deploy window, from anywhere in the world, is
  enough. Happened 31 Aug 2026: `cf-cache-status: HIT`, `age: 357`,
  whole town unstyled.

  **Recovery**: Cloudflare dashboard → largs.scot → Caching →
  Configuration → Purge Cache → Custom Purge → URL, and paste the full
  stylesheet URL. That fixes every visitor at once. Re-run the curl to
  confirm `text/css`.

  **Then, and only then, the local machine.** Browsers that fetched the
  bad response during the window keep it. ⌥⌘R (reload ignoring cache)
  usually clears it; failing that Safari → Settings → Privacy → Manage
  Website Data → remove largs.scot. Do not start here: it fixes one
  machine and hides a live outage. Everyone still stuck is rescued
  automatically by the next change to `site.css`, which gives them a URL
  they have never cached.

  **Two things prevent it, both already in place — do not undo either.**
  `src/404.njk` gives Pages a real 404 to serve, so a missing asset
  fails visibly instead of looking like a success. And `_headers`
  deliberately omits `immutable`: the year-long `max-age` gives the same
  performance, but a cache holding a wrong answer can recover on a
  reload rather than being stuck for a year. The reasoning is written
  out at the top of `src/_headers`.

  **And the practice that avoids it: after a push, wait for the Pages
  build to go green before loading the site.** Loading it mid-deploy is
  what fills the cache with the wrong answer — the dev machine is
  usually the first request a new hash ever gets.

## Safe self-checks

None of these can output a secret:

```
git log -1 --format='%an <%ae>'   # who commits are stamped as
gh secret list                    # secret names and dates only
gh run list                       # recent builds and their triggers
npx wrangler whoami               # account and (non-secret) account ID
npx wrangler@4.125.0 tail largs-power   # live Worker runs; no secrets in output
```

## Indexing, and the domain

**The site is indexable.** `src/_headers` and its `X-Robots-Tag:
noindex` were removed on 27 August 2026, along with the matching
passthrough line in the config. The two conditions that put them there
had both been met: the register had been refereed against its source
minutes (through June 2026, with July quarantined until approved), and
the "duplicate index" worry was about largs.org, which is not this
site's address and never was.

Every page carries `<link rel="canonical">` built from `site.url`, so
largs.scot is the one address search engines are told about even though
www.largs.scot and the pages.dev deployment hostname serve the same
pages. Change the canonical host in exactly one place: `url` in
`src/_data/site.json`.

To confirm indexing is on:

```
curl -sI https://largs.scot/ | grep -i x-robots-tag
```

— no output means there is no noindex header and the site is indexable.

**Two deliberate exceptions, from 24 December 2026.** `robots.txt` asks
every crawler to leave `/api/` alone. Those addresses are data for the
pages, not pages; two of them answer 503 on purpose when the Pi's feed is
stale (Google Search Console reported `/api/ships` as a server error);
and figures a search engine stored would be shown stale. And a page that
exists but is not launched sets `noindex: true` in its front matter (the
base layout then prints `<meta name="robots" content="noindex">`)
together with `excludeFromSitemap: true`. On the water is the first:
delete both lines from `src/on-the-water.njk` when it gets its tile.

**largs.org is a different site.** It is a dormant fifteen-year-old
site belonging to someone else, still live and still carrying a
Wikipedia citation as the Largs community website. If it is ever
acquired, the intent is to redirect it to largs.scot rather than move
the site to it: the branding, the canonical URL and every printed
mention stay largs.scot.
