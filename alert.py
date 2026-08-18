#!/usr/bin/env python3
"""Send a failure alert by email.

The workflow calls this instead of relying on GitHub's built-in notifications.
GitHub routes those to the account that created the workflow, which is not
necessarily the inbox that should receive them, and that routing silently
changes if workflow authorship changes. Sending explicitly means the
destination is configured in one place and stays put.

Delivery goes through SMTP2GO, the same service the site contact forms use, so
there is no new vendor to manage.

Configured entirely by repository secrets, nothing addressable is committed:
    ALERT_API_KEY   SMTP2GO API key
    ALERT_TO        recipient(s), comma separated
    ALERT_FROM      verified sender address on the SMTP2GO account

Exits 0 even when sending fails: a broken alert channel must never overwrite
the real failure that triggered it. It logs loudly instead.
"""
import json
import os
import sys
import urllib.request

API = "https://api.smtp2go.com/v3/email/send"


def main():
    key = os.environ.get("ALERT_API_KEY", "").strip()
    to = [t.strip() for t in os.environ.get("ALERT_TO", "").split(",") if t.strip()]
    sender = os.environ.get("ALERT_FROM", "").strip()

    if not (key and to and sender):
        print("alert: not configured (ALERT_API_KEY/ALERT_TO/ALERT_FROM), skipping")
        return 0

    run_url = os.environ.get("RUN_URL", "")
    findings = ""
    try:
        with open("monitor-output.txt", encoding="utf-8", errors="replace") as fh:
            findings = fh.read()[-4000:]  # tail: the summary lives at the end
    except OSError:
        findings = "(monitor output unavailable)"

    body = (
        "The site monitor detected a problem.\n\n"
        + findings.strip()
        + "\n\nFull run and downloadable report:\n"
        + run_url
        + "\n"
    )

    payload = {
        "sender": sender,
        "to": to,
        "subject": "Site monitor: a check is failing",
        "text_body": body,
    }

    req = urllib.request.Request(
        API,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "X-Smtp2go-Api-Key": key},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            data = json.loads(res.read().decode("utf-8", "replace"))
        succeeded = (data.get("data") or {}).get("succeeded")
        if succeeded:
            print("alert: email sent to %s" % ", ".join(to))
        else:
            # SMTP2GO answers 200 even when it rejects a recipient
            print("alert: NOT delivered, response was %s" % json.dumps(data)[:400])
    except Exception as exc:
        print("alert: send failed (%s)" % exc)

    return 0


if __name__ == "__main__":
    sys.exit(main())
