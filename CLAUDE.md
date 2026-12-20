# largs.scot — working in this repo

A free, volunteer-run reference site for Largs, North Ayrshire (about 11,000 people on the Firth of Clyde). Static-first, near-zero running cost, maintained by one person, Ian. Facebook is where people hear about things; this site is where they check. It must stay accurate, neutral and cheap to run. The repo is **public**: nothing private goes in it.

Ian is a retired iOS developer (Swift/SwiftUI). Explain web-ecosystem specifics the first time they come up; skip programming basics. Plain, direct prose; lead with the answer; honest opinions, no flattery. He works one step at a time and decides by eye.

## How to work here

- **Read before changing.** Grep the actual file before proposing an edit. Handover notes describe the code; they are not the code. Never assume a path, field name or URL.
- **One job per session.** Do it, show the diff, stop.
- **Mock anything visual first**, built from the real templates, at phone width (360–390 px) before desktop. Most readers are on phones and many are older with poorer eyesight.
- **Build before committing:** `npm run build`, then check the built page in `_site/`. Local `_site/` is never cleaned and can hold stale pages; CI builds fresh.
- **Commit:** `git add` named files only, never `git add .` or `-A`. Short descriptive messages ("Buses: …", "Directory: …"). Run `git checkout src/_data/today.json` first if the build rewrote it.
- **Push only when Ian says**, and never between 1 and 5 minutes past a quarter hour (the scheduled build runs at :02, :17, :32, :47):
  `m=$((10#$(date +%M))); if (( m%15>=1 && m%15<=5 )); then echo "REFUSED: minute $m"; else git pull --rebase --autostash && git push; fi`
  `main` moves overnight (the agenda bot commits), hence the pull first.
- **Verify live after a push:** wait about three minutes, then `curl -s "https://largs.scot/<page>/?v=$(date +%s)" | grep -c "<text>"`.
- Do not commit, move or delete anything you didn't create without asking. A new workflow file runs the moment it is pushed.
- Changes to data files: write JSON with `json.dumps(d, indent=2, ensure_ascii=False) + "\n"`; if a file isn't in that layout, stop and say so. Read each data file's `_comment` first: those are the authoritative rules.
- CSS is the riskiest thing to change (a stylesheet problem caused the 31 Aug outage). Stylesheet changes in daylight, checked locally first.
- zsh: no inline `#` comments in commands Ian pastes; quote globs.

## Stack

Eleventy 3 (Nunjucks), Node 22. Cloudflare Pages (project `largs-org`, direct upload, with Pages Functions in `functions/`). Built and deployed by GitHub Actions, `.github/workflows/build-and-deploy.yml`, on push and every 15 minutes. Data in `src/_data/*.json`; `scripts/fetch-data.mjs` writes `src/_data/today.json` each build. `wrangler` is pinned at 4.125.0. A Raspberry Pi at Ian's home pushes fuel prices and aircraft to R2; it is not in this repo and is never changed from here. `DEPLOY.md` covers the machinery and the Cloudflare settings that must not change; `TODO-largs.md` holds open threads.

The build workflow also runs, each with `continue-on-error`: an incident email to Ian, automatic road-closure posts to the Largs.scot Facebook Page, a planned-closure trial and a power-cut trial (both email Ian only), and train-cancellation Page posts. A separate nightly workflow, `agenda-watch.yml`, collects council papers and runs `scripts/venue-watch.py` (Barrfields) and `scripts/bus-watch.py` (bus operators' pages).

## The site's rules

- **Nothing is a guess.** Every figure is labelled with its source and what it is (live, timetable, model, sample). Never call timetable data live.
- **Coral is for alerts only.** Gold is the accent. No motion. Layout stays stable.
- **Credit sources** wherever their data is shown (National Rail, Traffic Scotland with link and logo, Open Government Licence notices, etc.). Respect each source's licence and `robots.txt`. Don't work around a refused fetch. Fetchers identify themselves: `largs.scot board (+https://largs.scot; hello@largs.scot)`, never as a browser.
- **Stewardship commitments:** the old site's archive is preserved, the founder is credited, the council digest stays neutral. Flag anything that would break one.
- **Planning applications are out of scope.** Food hygiene ratings are never shown.
- Words: the word game is "Wee Wurd", never "Wordle". "The Happy Cafe" as written.

## Community Council register

Built by hand from **approved** minutes only. Neutral wording. Never auto-generate or auto-publish register content: draft only, and Ian approves every line. Errors of fact are corrected the same day; an accurate record does not come down because it is uncomfortable.

## What's on

- `events.json`: `items` are dated one-offs (date order); `regulars` are weekly or monthly fixtures. Read `_regularsFields` before editing.
- One box for every listing, no ranking, nothing added that the organiser didn't say.
- Blurbs name the organiser, never a councillor posting about it. Unwrap shortened links to the real destination.

## Directory

- Free, alphabetical within a category, no ranking, no ratings or reviews. Commercial categories are open: anyone who asks gets the same terms the same day.
- **Descriptions (Ian's ruling, 20 Dec 2026):** a business's own words are used as sent, unless blatantly untrue. A listing is not a recommendation. Address, phone, hours and links are still **checked live** before an entry goes up; record the date in `checked` (stored, not printed).
- No email addresses printed. Trades list the area they cover, never a home address (a business's showroom is fine).
- Main `url` must work without a login. A public Facebook **Page** is fine as `social`; a Facebook **group** is not. Never link aggregator or booking-affiliate pages as a business's site.
- Logos: square, 256 px or more, PNG or JPEG (no WebP: older iPads can't show it). Ask for the symbol on its own first; the full logo is fine if that is all they have. Every category page carries an opt-out line; a logo comes down the same day if asked.
- Business offers belong on a separate offers page, not in listings (Ian, 5 Dec 2026; page not yet built).

## Facebook Page

Automatic posts are road closures (A78/A737, Traffic Scotland credited; a one-direction closure says the direction) and train cancellations: **words only, no link card**, the URL in the text, and the same post edited when it clears. Nothing from the council register is posted automatically. The app must never be given permission to read what the public write. Power-cut posts are a trial for KA30 only, emailing Ian.

## Secrets

All secrets live only as GitHub Actions secrets or Cloudflare Pages secrets, which cannot be read back. They never appear in chat, screenshots, commits, logs or files in this repo. If a secret is needed, Ian puts it into GitHub's settings himself. Never read `.env` files, key files or credential stores on this Mac. Traffic Scotland's terms forbid sharing the login or the data beyond the site's integrated service.

## Accessibility floor

Body text 17 px or more; tap targets at least 36 px tall; motion only under `prefers-reduced-motion: no-preference`. Judge at phone width first.

## Notes and history

Decisions, rulings and session history are in the maintainer's notes, not here. A local copy of the latest handover may be in `handover/` (git-ignored, never committed): read it at the start of a session if it exists. This file holds rules, not personal names or contact details.
