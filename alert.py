#!/usr/bin/env python3
"""Incident alerting for the site monitor.

Behaves like proper alerting rather than a per-run notifier: you get one email
when something breaks and one when it recovers, and silence in between.

The naive version emails on every failing run. With a 15 minute schedule that
is 96 emails a day for a single ongoing outage, which would bury the signal,
and on a 1,000/month SMTP2GO plan it would also exhaust the same quota the
site contact forms depend on. Two days of unnoticed downtime would take the
forms down with it, so the alerting has to be state-aware.

State lives in a GitHub issue labelled `site-monitor`, which doubles as the
human-readable incident record:

    failing + no open issue   -> open the issue, send the alert email
    failing + issue open      -> comment on it, stay silent by email
    passing + issue open      -> close it, send a recovery email
    passing + no open issue   -> do nothing, the normal case

Environment:
    STATUS           "failed" or "ok"
    GITHUB_TOKEN     provided by Actions, needs issues: write
    GITHUB_REPOSITORY owner/repo
    RUN_URL          link back to the run
    ALERT_API_KEY    SMTP2GO API key      (optional: skips email if unset)
    ALERT_TO         recipient(s), comma separated
    ALERT_FROM       verified SMTP2GO sender

Always exits 0. A broken alert channel must never overwrite the real result of
the checks, so problems here are logged loudly and nothing more.
"""
import json
import os
import sys
import urllib.error
import urllib.request

SMTP2GO_API = "https://api.smtp2go.com/v3/email/send"
GITHUB_API = "https://api.github.com"
LABEL = "site-monitor"
TITLE = "Site monitor: checks are failing"


def gh(method, path, payload=None):
    token = os.environ.get("GITHUB_TOKEN", "")
    if not token:
        return None
    req = urllib.request.Request(
        GITHUB_API + path,
        method=method,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "site-monitor",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            body = res.read().decode("utf-8", "replace")
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        print("github api %s %s failed: %s %s" % (method, path, e.code, e.read()[:200]))
    except Exception as e:
        print("github api %s %s failed: %s" % (method, path, e))
    return None


def open_incident_issue(repo):
    found = gh("GET", "/repos/%s/issues?state=open&labels=%s" % (repo, LABEL))
    if not found:
        return None
    # the endpoint also returns PRs; issues have no pull_request key
    for item in found:
        if "pull_request" not in item:
            return item
    return None


def send_email(subject, body):
    key = os.environ.get("ALERT_API_KEY", "").strip()
    to = [t.strip() for t in os.environ.get("ALERT_TO", "").split(",") if t.strip()]
    sender = os.environ.get("ALERT_FROM", "").strip()

    if not (key and to and sender):
        print("email: not configured (ALERT_API_KEY/ALERT_TO/ALERT_FROM), skipping")
        return

    payload = {
        "sender": sender,
        "to": to,
        "subject": subject,
        "text_body": body,
    }
    req = urllib.request.Request(
        SMTP2GO_API,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "X-Smtp2go-Api-Key": key},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            data = json.loads(res.read().decode("utf-8", "replace"))
        # SMTP2GO answers 200 even when it rejects the recipient or sender,
        # so success has to be read from data.succeeded, not the status code
        if (data.get("data") or {}).get("succeeded"):
            print("email: sent to %s" % ", ".join(to))
        else:
            print("email: NOT delivered, response %s" % json.dumps(data)[:400])
    except Exception as e:
        print("email: send failed (%s)" % e)


def findings():
    try:
        with open("monitor-output.txt", encoding="utf-8", errors="replace") as fh:
            return fh.read()[-4000:].strip()
    except OSError:
        return "(monitor output unavailable)"


def main():
    status = os.environ.get("STATUS", "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    run_url = os.environ.get("RUN_URL", "")
    existing = open_incident_issue(repo) if repo else None

    if status == "failed":
        detail = findings()
        if existing:
            # already alerted for this incident: record it, but stay quiet
            print("incident already open (#%s), commenting without emailing"
                  % existing["number"])
            gh("POST", "/repos/%s/issues/%s/comments" % (repo, existing["number"]),
               {"body": "Still failing as of this run.\n\n%s\n\n```\n%s\n```"
                        % (run_url, detail[-1500:])})
            return 0

        print("new incident, opening issue and sending alert")
        gh("POST", "/repos/%s/issues" % repo, {
            "title": TITLE,
            "body": "The site monitor detected a problem.\n\nRun: %s\n\n```\n%s\n```"
                    % (run_url, detail[-3000:]),
            "labels": [LABEL],
        })
        send_email(
            "Site monitor: a check is failing",
            "The site monitor detected a problem.\n\n%s\n\nFull run:\n%s\n\n"
            "You will not get another email for this incident until it recovers."
            % (detail, run_url),
        )
        return 0

    # checks passed
    if existing:
        print("recovered, closing issue #%s and sending all-clear" % existing["number"])
        gh("POST", "/repos/%s/issues/%s/comments" % (repo, existing["number"]),
           {"body": "Recovered. All checks passing as of %s" % run_url})
        gh("PATCH", "/repos/%s/issues/%s" % (repo, existing["number"]),
           {"state": "closed"})
        send_email(
            "Site monitor: recovered",
            "All checks are passing again.\n\nRun:\n%s\n" % run_url,
        )
    else:
        print("all checks passed, no open incident, nothing to do")
    return 0


if __name__ == "__main__":
    sys.exit(main())
