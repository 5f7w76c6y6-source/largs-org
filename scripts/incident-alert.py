#!/usr/bin/env python3
"""Email the maintainer when a trunk-road incident appears, changes or clears.

Run by the build workflow AFTER the deploy, so the page the email links to
already shows what the email says. It reads what this build fetched
(src/_data/today.json, `trunk`) and compares it with what it had already
told the maintainer about (.cache/incident-alerts.json, carried between
builds by the workflow's cache). One email per change, never one per build:

  new      an incident this script has not reported before
  changed  the same incident has become a closure, or stopped being one
  cleared  an incident it reported is gone from TWO builds running (one
           missing build can be the feed hiccuping, and an all-clear that
           is wrong is worse than one that is fifteen minutes late)

RULES
  - Private. One recipient, the maintainer. This is not a subscription
    service: Traffic Scotland's terms restrict passing their data on, and
    a public alert would need its own wording and their agreement.
  - A build that could not read the feed says nothing and changes nothing:
    silence from Traffic Scotland is not an all-clear.
  - With no memory (first run, or GitHub dropped the cache) it notes what
    is there and stays quiet, so nobody is told about an old incident as
    if it were new.
  - If the email cannot be sent, the incident stays unreported and the
    next build tries again.
  - It never fails the build. Every problem is a warning in the log.

SECRETS (GitHub: Settings, Secrets and variables, Actions). The repository
is public, so no address is ever written in a file:
  ALERT_SMTP_USER  the Fastmail login (the account's own address)
  ALERT_SMTP_PASS  a Fastmail APP PASSWORD limited to sending mail
  ALERT_TO         where the alerts go
  ALERT_FROM       optional: a sending address the account owns;
                   otherwise ALERT_SMTP_USER
Without the first three, the script says so and does nothing.

Try it without sending:  ALERT_DRY_RUN=1 python3 scripts/incident-alert.py
Send one test email:     Actions tab, Build and deploy, Run workflow, tick
                         the test box (sets ALERT_TEST=true for that run).
"""
import json, os, smtplib, ssl, sys
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

DATA = os.environ.get("ALERT_DATA_FILE", "src/_data/today.json")
STATE = os.environ.get("ALERT_STATE_FILE", ".cache/incident-alerts.json")
SCHEMA = 1
CLEAR_AFTER = 2          # builds in a row an incident must be missing
SMTP_HOST, SMTP_PORT = "smtp.fastmail.com", 465
PAGE = "https://largs.scot/roadworks/"
SOURCE = "https://www.traffic.gov.scot/traffic-information/incidents"
DRY = os.environ.get("ALERT_DRY_RUN") == "1"


def log(msg):
    print("incident alert: " + msg)


def warn(msg):
    print("::warning::incident alert: " + msg)


def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def save_state(seen):
    os.makedirs(os.path.dirname(STATE) or ".", exist_ok=True)
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump({"schema": SCHEMA, "seen": seen}, f, indent=2)
        f.write("\n")


def when(item):
    return ("%s %s" % (item.get("whenLabel", ""), item.get("whenValue", ""))).strip()


def compose(kind, item):
    road = item.get("road") or "Trunk road"
    closed = bool(item.get("closed"))
    text = item.get("text") or ""
    # One direction only (17 Dec 2026): say which, wherever "closed" is said.
    way = " " + item["dir"] if closed and item.get("dir") in ("northbound", "southbound", "eastbound", "westbound") else ""
    if kind == "new":
        subject = "%s %s" % (road, "CLOSED" + way if closed else "incident")
        lead = "Traffic Scotland is reporting %s on the %s." % ("a closure" + way if closed else "an incident", road)
        post = "%s: Traffic Scotland is reporting %s. Details and the latest: %s" % (
            road, "a closure" + way if closed else "an incident", PAGE)
    elif kind == "changed":
        subject = "%s now %s" % (road, "CLOSED" + way if closed else "open again, incident continues")
        lead = ("The %s incident already reported is now a closure." % road if closed else
                "The %s is no longer reported closed, but the incident is still listed." % road)
        post = ("%s: now reported closed%s. Details and the latest: %s" % (road, way, PAGE) if closed else
                "%s: no longer reported closed, though the incident is still listed. Latest: %s" % (road, PAGE))
    else:
        subject = "%s cleared" % road
        lead = ("Traffic Scotland no longer lists this %s %s. It has been absent from two checks running."
                % (road, "closure" if closed else "incident"))
        post = "%s: the earlier %s is no longer listed by Traffic Scotland. Latest: %s" % (
            road, "closure" if closed else "incident", PAGE)
    lines = [lead, ""]
    if text:
        lines += ["Their words%s:" % (" (as last seen)" if kind == "cleared" else ""), text, ""]
    if kind != "cleared" and when(item):
        lines += ["Traffic Scotland: %s" % when(item), ""]
    lines += [
        "On the site:      " + PAGE,
        "Traffic Scotland: " + SOURCE,
        "",
        "A post you could start from (your words, not theirs, with a link):",
        post,
        "",
        "--",
        "Sent by largs.scot's own build to its maintainer only. The site checks",
        "every 15 minutes, so this can be up to 20 minutes behind Traffic Scotland.",
    ]
    return "[largs.scot] " + subject, "\n".join(lines) + "\n"


def send(subject, body, cfg):
    if DRY:
        print("----- DRY RUN, not sent -----\nSubject: %s\n\n%s-----" % (subject, body))
        return True
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = "largs.scot alerts <%s>" % cfg["from"]
    msg["To"] = cfg["to"]
    msg["Date"] = formatdate(localtime=False)
    msg["Message-ID"] = make_msgid(domain="largs.scot")
    msg.set_content(body)
    try:
        with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=20, context=ssl.create_default_context()) as s:
            s.login(cfg["user"], cfg["pass"])
            s.send_message(msg)
        return True
    except Exception as err:  # never fail the build, never print a secret
        code = getattr(err, "smtp_code", None)
        warn("could not send (%s%s); it will be tried again on the next build"
             % (type(err).__name__, " %s" % code if isinstance(code, int) else ""))
        return False


def main():
    # Trimmed: a secret pasted into GitHub often carries a space or a line
    # break, and an app password is shown in groups with spaces between.
    cfg = {"user": os.environ.get("ALERT_SMTP_USER", "").strip(),
           "pass": "".join(os.environ.get("ALERT_SMTP_PASS", "").split()),
           "to": os.environ.get("ALERT_TO", "").strip()}
    cfg["from"] = os.environ.get("ALERT_FROM", "").strip() or cfg["user"]
    if not DRY and not (cfg["user"] and cfg["pass"] and cfg["to"]):
        log("not set up (ALERT_SMTP_USER, ALERT_SMTP_PASS and ALERT_TO are needed); nothing done")
        return

    # The test switch: "Run workflow" with the box ticked. One email, and
    # nothing remembered or forgotten.
    if os.environ.get("ALERT_TEST") == "true":
        ok = send("[largs.scot] Test alert", "This is a test of the incident email, sent because the\n"
                  "test box was ticked on a manual run. Nothing is wrong on the roads\n"
                  "as far as this message knows.\n\nOn the site: " + PAGE + "\n", cfg)
        log("test email " + ("sent" if ok else "NOT sent"))
        return

    today = load_json(DATA)
    trunk = (today or {}).get("trunk")
    if not isinstance(trunk, dict) or trunk.get("ok") is not True or not isinstance(trunk.get("items"), list):
        log("this build did not read Traffic Scotland; nothing sent, nothing changed")
        return
    current = {str(i["id"]): i for i in trunk["items"] if isinstance(i, dict) and i.get("id")}

    state = load_json(STATE)
    if not isinstance(state, dict) or state.get("schema") != SCHEMA or not isinstance(state.get("seen"), dict):
        seen = {k: {"road": v.get("road"), "closed": bool(v.get("closed")), "text": v.get("text"), "missing": 0}
                for k, v in current.items()}
        save_state(seen)
        log("no memory of earlier builds; noted %d current incident(s) without sending" % len(seen))
        return
    seen = state["seen"]
    sent = 0

    for key, item in current.items():
        closed = bool(item.get("closed"))
        old = seen.get(key)
        if old is None:
            kind = "new"
        elif bool(old.get("closed")) != closed:
            kind = "changed"
        else:
            old["missing"] = 0
            old["text"] = item.get("text")
            continue
        subject, body = compose(kind, item)
        if send(subject, body, cfg):
            seen[key] = {"road": item.get("road"), "closed": closed, "text": item.get("text"), "missing": 0}
            sent += 1
        elif old is not None:
            old["missing"] = 0

    for key in [k for k in seen if k not in current]:
        old = seen[key]
        old["missing"] = int(old.get("missing") or 0) + 1
        if old["missing"] < CLEAR_AFTER:
            continue
        subject, body = compose("cleared", old)
        if send(subject, body, cfg):
            del seen[key]
            sent += 1
        else:
            old["missing"] = CLEAR_AFTER - 1   # try the all-clear again next build

    save_state(seen)
    log("%d current, %d remembered, %d email(s) %s" % (len(current), len(seen), sent, "printed" if DRY else "sent"))


if __name__ == "__main__":
    try:
        main()
    except Exception as err:
        warn("stopped unexpectedly (%s); the build carries on" % type(err).__name__)
    sys.exit(0)
