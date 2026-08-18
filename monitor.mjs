#!/usr/bin/env node
/**
 * Uptime, broken-link and navigation monitor.
 *
 * Crawls each configured site, follows internal links, and checks that every
 * link and asset it finds actually resolves. Designed to run unattended on a
 * schedule (see .github/workflows/monitor.yml) and only make noise when
 * something is genuinely wrong.
 *
 * The hardest part of monitoring is not detecting failures, it is NOT
 * producing false alarms - a checker that cries wolf gets muted, and then it
 * is worse than having nothing. So:
 *
 *   - every failing request is retried before it is believed
 *   - timeouts and network blips are retried, not reported
 *   - external links are WARN, never ERROR: other people's servers rate-limit,
 *     block bots, and go down, and none of that is your site being broken
 *   - social/tracking domains are skipped entirely, they block automated
 *     requests as a matter of course
 *
 * Severity decides the exit code, which is what turns into an alert:
 *   CRITICAL - the site itself is unreachable
 *   ERROR    - a broken internal link, missing asset, or unreachable key page
 *   WARN     - external link problems, slow responses, redirect chains
 *
 * Exit 1 on CRITICAL/ERROR, exit 0 if only warnings.
 *
 *   node monitor.mjs                 # check everything in sites.json
 *   node monitor.mjs --site=Palistory
 *   node monitor.mjs --quick         # uptime + critical paths only, no crawl
 *   node monitor.mjs --json=out.json
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UA = "SiteMonitor/1.0 (+automated availability check)";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  })
);

/* ------------------------------------------------------------------ config */

function loadConfig() {
  const file = path.join(HERE, args.config || "sites.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const defaults = raw.defaults || {};
  const sites = raw.sites
    .map((s) => ({ ...defaults, ...s }))
    .filter((s) =>
      !args.site || s.name.toLowerCase().includes(String(args.site).toLowerCase())
    );
  if (!sites.length) throw new Error("no sites matched --site=" + args.site);
  return sites;
}

/* ------------------------------------------------------------- http helper */

/**
 * Fetch a URL, retrying transient failures so a blip is never reported as an
 * outage. Tries HEAD first (cheap) and falls back to GET, because plenty of
 * servers and CDNs answer HEAD with 403/405 even when the resource is fine.
 */
async function probe(url, { timeoutMs, retries }, wantBody = false) {
  let last = { ok: false, status: 0, error: "not attempted" };

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(400 * attempt); // back off a little between tries

    for (const method of wantBody ? ["GET"] : ["HEAD", "GET"]) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      const started = Date.now();
      try {
        const res = await fetch(url, {
          method,
          redirect: "follow",
          signal: ctl.signal,
          headers: { "user-agent": UA, accept: "*/*" },
        });
        clearTimeout(timer);
        const ms = Date.now() - started;

        // HEAD refused: fall through and try GET before believing it
        if (!res.ok && (res.status === 403 || res.status === 405) && method === "HEAD") {
          last = { ok: false, status: res.status, ms, url: res.url };
          continue;
        }

        const body = wantBody && res.ok ? await res.text() : null;
        return { ok: res.ok, status: res.status, ms, url: res.url, body, redirected: res.redirected };
      } catch (err) {
        clearTimeout(timer);
        last = {
          ok: false,
          status: 0,
          ms: Date.now() - started,
          error: err.name === "AbortError" ? `timeout after ${timeoutMs}ms` : err.message,
        };
      }
    }
  }
  return last;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run tasks with a concurrency cap so we never hammer a site. */
async function pool(items, limit, worker) {
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await worker(items[idx]);
      }
    })
  );
  return out;
}

/* ---------------------------------------------------------------- crawling */

const LINK_RE = /<a\b[^>]*?href\s*=\s*["']([^"']+)["']/gi;
const ASSET_RE = /<(?:img|script|link)\b[^>]*?(?:src|href)\s*=\s*["']([^"']+)["']/gi;
const SRCSET_RE = /srcset\s*=\s*["']([^"']+)["']/gi;

function extract(html, baseUrl) {
  const links = new Set();
  const assets = new Set();

  const add = (set, raw) => {
    if (!raw) return;
    const v = raw.trim();
    // skip template placeholders built by inline JS, they are not real URLs
    if (!v || /[\s'"+${}\\]/.test(v) || v.startsWith("data:")) return;
    try {
      set.add(new URL(v, baseUrl).href.split("#")[0]);
    } catch {
      /* unparseable href, ignore */
    }
  };

  let m;
  while ((m = LINK_RE.exec(html))) add(links, m[1]);
  while ((m = ASSET_RE.exec(html))) add(assets, m[1]);
  while ((m = SRCSET_RE.exec(html))) {
    for (const part of m[1].split(",")) add(assets, part.trim().split(/\s+/)[0]);
  }
  return { links: [...links], assets: [...assets] };
}

const isInternal = (url, origin) => {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
};

const isIgnored = (url, patterns) => patterns.some((p) => new RegExp(p, "i").test(url));

const looksLikePage = (url) =>
  !/\.(?:png|jpe?g|gif|webp|svg|ico|css|js|mjs|woff2?|ttf|eot|pdf|zip|mp4|webm|xml|txt|json)(?:$|\?)/i.test(url);

/* ------------------------------------------------------------ per-site run */

async function checkSite(site) {
  const findings = [];
  const origin = new URL(site.url).origin;
  const report = {
    name: site.name,
    url: site.url,
    findings,
    stats: { pagesCrawled: 0, linksChecked: 0, assetsChecked: 0 },
  };

  const add = (severity, kind, message, detail) =>
    findings.push({ severity, kind, message, detail });

  // 1. is the site up at all? everything else is meaningless if not.
  const home = await probe(site.url, site, true);
  report.homeMs = home.ms;
  if (!home.ok) {
    add(
      "CRITICAL",
      "down",
      `${site.name} is unreachable`,
      home.error ? `${home.error}` : `HTTP ${home.status}`
    );
    return report; // no point crawling a site that is down
  }
  if (home.ms > site.slowMs) {
    add("WARN", "slow", `Homepage took ${home.ms}ms`, `threshold ${site.slowMs}ms`);
  }

  // 2. key pages must resolve, this catches a nav link or route disappearing
  //    even when nothing links to it any more.
  const critical = (site.criticalPaths || []).map((p) => new URL(p, site.url).href);
  await pool(critical, site.concurrency, async (url) => {
    const r = await probe(url, site);
    if (!r.ok) {
      add("ERROR", "critical-path", `Key page not reachable: ${new URL(url).pathname}`,
          r.error || `HTTP ${r.status}`);
    }
  });

  if (args.quick) return report;

  // 3. crawl internal pages breadth-first, collecting links and assets
  const seenPages = new Set([site.url]);
  const queue = [site.url];
  const allLinks = new Set();
  const allAssets = new Set();

  while (queue.length && seenPages.size <= site.maxPages) {
    const batch = queue.splice(0, site.concurrency);
    await pool(batch, site.concurrency, async (pageUrl) => {
      const res = await probe(pageUrl, site, true);
      report.stats.pagesCrawled++;
      if (!res.ok || !res.body) return;

      const { links, assets } = extract(res.body, pageUrl);
      links.forEach((l) => allLinks.add(l));
      assets.forEach((a) => allAssets.add(a));

      for (const link of links) {
        if (
          isInternal(link, origin) &&
          looksLikePage(link) &&
          !seenPages.has(link) &&
          seenPages.size < site.maxPages &&
          !isIgnored(link, site.ignore)
        ) {
          seenPages.add(link);
          queue.push(link);
        }
      }
    });
  }

  // 4. verify every distinct link and asset actually resolves
  const linkTargets = [...allLinks].filter((u) => !isIgnored(u, site.ignore));
  const assetTargets = [...allAssets].filter(
    (u) => isInternal(u, origin) && !isIgnored(u, site.ignore)
  );

  await pool(linkTargets, site.concurrency, async (url) => {
    const internal = isInternal(url, origin);
    if (!internal && !site.checkExternal) return;
    const r = await probe(url, site);
    report.stats.linksChecked++;
    if (r.ok) return;
    // other people's servers failing is not your site being broken
    add(
      internal ? "ERROR" : "WARN",
      internal ? "broken-link" : "broken-external",
      `${internal ? "Broken link" : "External link failed"}: ${url}`,
      r.error || `HTTP ${r.status}`
    );
  });

  await pool(assetTargets, site.concurrency, async (url) => {
    const r = await probe(url, site);
    report.stats.assetsChecked++;
    if (!r.ok) {
      add("ERROR", "missing-asset", `Missing asset: ${url}`, r.error || `HTTP ${r.status}`);
    }
  });

  return report;
}

/* ------------------------------------------------------------------ output */

const ICON = { CRITICAL: "!!", ERROR: "X ", WARN: "~ " };

function render(reports) {
  const counts = { CRITICAL: 0, ERROR: 0, WARN: 0 };
  const lines = [];

  for (const r of reports) {
    const bySeverity = { CRITICAL: [], ERROR: [], WARN: [] };
    r.findings.forEach((f) => bySeverity[f.severity].push(f));
    Object.keys(counts).forEach((k) => (counts[k] += bySeverity[k].length));

    const status = bySeverity.CRITICAL.length
      ? "DOWN"
      : bySeverity.ERROR.length
      ? "PROBLEMS"
      : bySeverity.WARN.length
      ? "OK (warnings)"
      : "OK";

    lines.push("");
    lines.push(`${r.name} - ${status}`);
    lines.push(
      `  ${r.url}   ${r.homeMs != null ? r.homeMs + "ms" : ""}   ` +
        `pages:${r.stats.pagesCrawled} links:${r.stats.linksChecked} assets:${r.stats.assetsChecked}`
    );

    for (const sev of ["CRITICAL", "ERROR", "WARN"]) {
      // cap warning noise, the detail is in the JSON report
      const items = sev === "WARN" ? bySeverity[sev].slice(0, 10) : bySeverity[sev];
      for (const f of items) {
        lines.push(`  ${ICON[sev]} ${f.message}${f.detail ? "  (" + f.detail + ")" : ""}`);
      }
      const hidden = bySeverity[sev].length - items.length;
      if (hidden > 0) lines.push(`  ${ICON[sev]} ...and ${hidden} more ${sev.toLowerCase()}s`);
    }
    if (!r.findings.length) lines.push("  no problems found");
  }

  lines.push("");
  lines.push(
    `TOTAL  critical:${counts.CRITICAL}  errors:${counts.ERROR}  warnings:${counts.WARN}`
  );
  return { text: lines.join("\n"), counts };
}

/** GitHub renders this in the run summary, so failures are readable at a glance. */
function writeStepSummary(reports, counts) {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (!f) return;
  const md = [`## Site monitor`, ""];
  md.push(`| Site | Status | Response | Critical | Errors | Warnings |`);
  md.push(`|---|---|---|---|---|---|`);
  for (const r of reports) {
    const c = r.findings.filter((x) => x.severity === "CRITICAL").length;
    const e = r.findings.filter((x) => x.severity === "ERROR").length;
    const w = r.findings.filter((x) => x.severity === "WARN").length;
    md.push(
      `| ${r.name} | ${c ? "DOWN" : e ? "Problems" : "OK"} | ${r.homeMs ?? "-"}ms | ${c} | ${e} | ${w} |`
    );
  }
  const bad = reports.flatMap((r) =>
    r.findings.filter((x) => x.severity !== "WARN").map((x) => `- **${r.name}**: ${x.message} (${x.detail || ""})`)
  );
  if (bad.length) md.push("", "### Needs attention", ...bad.slice(0, 50));
  fs.appendFileSync(f, md.join("\n") + "\n");
}

/* -------------------------------------------------------------------- main */

const started = Date.now();
const sites = loadConfig();
console.log(`Checking ${sites.length} site(s)${args.quick ? " (quick mode)" : ""}...`);

const reports = [];
for (const site of sites) reports.push(await checkSite(site)); // sequential: one site at a time is gentler

const { text, counts } = render(reports);
console.log(text);
console.log(`\nfinished in ${((Date.now() - started) / 1000).toFixed(1)}s`);

writeStepSummary(reports, counts);

if (args.json) {
  fs.writeFileSync(String(args.json), JSON.stringify({ at: new Date().toISOString(), reports }, null, 2));
  console.log(`report written to ${args.json}`);
}

process.exit(counts.CRITICAL || counts.ERROR ? 1 : 0);
