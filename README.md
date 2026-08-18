# Site Monitor

Automated uptime, broken-link and navigation monitoring for all four brand
sites. Runs on a schedule and only makes noise when something is actually
wrong.

Currently watching:

| Site | URL |
|---|---|
| Awad Academy | https://www.awadacademy.com/ |
| Magistrate Court Mastermind | https://www.magistratecourtmastermind.com/ |
| Palistory | https://palistory.com/ |
| Karate Attorney | https://www.karateattorney.com/ |

## What it checks

1. **Uptime** — is each site reachable, and how fast did the homepage answer.
2. **Key pages** — every path in `criticalPaths` must resolve. This is the
   check that catches a page being renamed or a nav link being deleted, which
   a crawl alone can miss, because nothing links to the page any more so
   nothing notices it is gone.
3. **Broken links** — crawls internal pages and checks every link it finds.
4. **Missing assets** — images, CSS, JS and fonts referenced by each page,
   including `srcset` candidates.

## Severity, and why it matters

| Severity | Means | Fails the run |
|---|---|---|
| `CRITICAL` | The site itself is unreachable | Yes |
| `ERROR` | Broken internal link, missing asset, key page unreachable | Yes |
| `WARN` | External link failed, slow response | No |

External links are deliberately only warnings. Other people's servers
rate-limit, block bots, and go down, and none of that means your site is
broken. If external failures failed the build, the monitor would go red for
reasons you cannot fix, and then everyone would start ignoring it.

For the same reason every failed request is retried before it is believed,
`HEAD` falls back to `GET` (many CDNs answer `HEAD` with 403/405 even when
the resource is fine), and social domains are skipped entirely.

## Running it locally

Needs Node 18+. There are no dependencies to install.

```bash
node monitor.mjs                  # full crawl of every site
node monitor.mjs --quick          # uptime + key pages only, a few seconds
node monitor.mjs --site=Palistory # just one site
node monitor.mjs --json=out.json  # machine-readable report
```

Exit code is 0 when nothing is wrong (warnings allowed) and 1 on any
`CRITICAL` or `ERROR`, so it slots into any scheduler that understands exit
codes.

## Running it on a schedule (GitHub Actions)

`.github/workflows/monitor.yml` runs a full crawl of every link and asset
once a day, at 06:23 UTC. You can also run it on demand from the Actions tab,
in either `full` or `quick` mode.

A daily check means an outage can go unnoticed for up to 24 hours. Increasing
the frequency is a one-line cron change and does **not** increase email volume,
because alerting is per incident rather than per run (see below), so the choice
is purely about how quickly you want to find out.

### How you get told

1. **Email** — sent directly via SMTP2GO to the address in the `ALERT_TO`
   secret. Alerting is **per incident, not per run**: one email when something
   breaks, one when it recovers, silence in between. State is tracked using the
   `site-monitor` issue, so a long outage cannot flood the inbox or burn
   through the SMTP2GO sending quota.
2. **A GitHub issue** — a failing scheduled run opens an issue labelled
   `site-monitor`, and *comments on the existing one* rather than opening a
   new issue every 15 minutes while a site is down.
3. **Slack/Discord/Teams (optional)** — add a repository secret named
   `MONITOR_WEBHOOK` containing an incoming-webhook URL. The step is skipped
   silently when the secret is absent, so it is safe to leave in place.

Every run uploads `report.json` as an artifact, kept 14 days.

### Setting it up

The workflow needs to live in a GitHub repo to run. Any repo will do, it
checks the sites over the public internet and does not need their source:

```bash
cd c:/Projects/SiteMonitor
git init && git add -A && git commit -m "Add site monitor"
git branch -M main
git remote add origin https://github.com/tashajulia-magistrate/site-monitor.git
git push -u origin main
```

Then in the repo: **Settings → Actions → General → Workflow permissions**, set
*Read and write*, so the issue-opening step can file issues.

> GitHub note: scheduled workflows are disabled automatically in repos with no
> activity for 60 days, and cron timing is best-effort under load, a `*/15`
> schedule can drift by several minutes. If you need guaranteed sub-minute
> uptime alerting, pair this with a dedicated uptime service and let this tool
> own the link/navigation checking, which is the part off-the-shelf uptime
> services do not do.

## Adding or changing a site

Edit `sites.json`. Per-site values override `defaults`:

```json
{
  "name": "New Site",
  "url": "https://example.com/",
  "maxPages": 60,
  "criticalPaths": ["/", "/about", "/contact"]
}
```

Useful knobs: `maxPages` (crawl budget), `timeoutMs`, `concurrency`,
`retries`, `slowMs` (slow-response warning threshold), `checkExternal`, and
`ignore` (regex patterns to skip).

Keep `criticalPaths` to pages that genuinely must work, they are the ones that
page you.
