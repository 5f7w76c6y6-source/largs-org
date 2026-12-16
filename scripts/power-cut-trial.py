#!/usr/bin/env python3
"""A SILENT TRIAL: what would power-cut posts on the Facebook Page look like?

Nothing here is published anywhere. Every output is an email to the
maintainer, headed "[largs.scot] Power trial". It answers, with real
faults, the questions that decide whether power cuts should be posted
automatically:

  - How often does SP Energy Networks list a fault in Largs (KA30)?
  - What does the "voltage" field say for a big cut and for a small one?
    (The data gives no customer count, and "KA30 9" is half the town
    whether one street is off or two thousand homes.)
  - How long do they last, and how often does the estimate move?

WHERE THE DATA COMES FROM. The site's own /api/power, the same snapshot
the Today board's power-cut notice is drawn from: SP Energy Networks'
open data, polled every ten minutes by the largs-power Worker. This
script never talks to SP Energy Networks itself.

SCOPE (Ian's ruling, 15 December 2026): KA30 only, as on the Today board.
Faults in KA28 (Cumbrae) and KA29 (Fairlie) are counted in the log line
and otherwise ignored.

WHAT IT SENDS
  1. When a KA30 fault first appears: the post as it would have read, and
     everything the record says (sectors, voltage, status, times).
  2. When that fault has been off the list for TWO builds running: the
     edit the post would have received, how long the fault was listed,
     and how many times the estimate changed.
  Each email ends with a running tally.

RULES
  - A build that could not read /api/power, or read a stale snapshot,
    says nothing and changes nothing: silence is not "power back".
  - With no memory it notes the faults already listed and stays quiet.
  - SP Energy Networks' times are local clock time wrongly labelled
    +00:00 (see worker-power/power-poller.js). They are quoted exactly as
    written and never converted.
  - It never fails the build. Every problem is a warning in the log.
  - It uses the incident email's settings (ALERT_SMTP_USER, ALERT_SMTP_PASS,
    ALERT_TO, optional ALERT_FROM). Without them it does nothing.

Try it without sending:  POWER_TRIAL_DRY_RUN=1 python3 scripts/power-cut-trial.py
REMOVE THIS SCRIPT and its workflow step when the trial is over.
"""
import json, os, smtplib, ssl, sys, urllib.request
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("Europe/London")
except Exception:
    TZ = timezone.utc

API = "https://largs.scot/api/power"
FILE = os.environ.get("POWER_TRIAL_FILE")            # for testing: read this instead of the API
STATE = os.environ.get("POWER_TRIAL_STATE_FILE", ".cache/power-cut-trial.json")
SCHEMA = 1
SHOW = "KA30"
GONE_AFTER = 2            # builds in a row a fault must be off the list
SMTP_HOST, SMTP_PORT = "smtp.fastmail.com", 465
DRY = os.environ.get("POWER_TRIAL_DRY_RUN") == "1"
MONTHS = ["January", "February", "March", "April", "May", "June", "July",
          "August", "September", "October", "November", "December"]


def log(msg):
    print("power trial: " + msg)


def warn(msg):
    print("::warning::power trial: " + msg)


def now_utc():
    fixed = os.environ.get("POWER_TRIAL_NOW")         # for testing only
    return datetime.fromisoformat(fixed).astimezone(timezone.utc) if fixed else datetime.now(timezone.utc)


def read_power():
    try:
        if FILE:
            with open(FILE, encoding="utf-8") as f:
                return json.load(f)
        req = urllib.request.Request(API, headers={
            "User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)", "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=10, context=ssl.create_default_context()) as res:
            return json.loads(res.read().decode("utf-8"))
    except Exception as err:
        warn("could not read /api/power (%s)" % type(err).__name__)
        return None


def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def save_state(state):
    os.makedirs(os.path.dirname(STATE) or ".", exist_ok=True)
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=1)
        f.write("\n")


def said(raw, today):
    """SPEN's own clock time, sliced from the string and never converted."""
    if not isinstance(raw, str) or len(raw) < 16:
        return ""
    day, clock = raw[:10], raw[11:16]
    if day == today:
        return clock
    try:
        return "%s on %d %s" % (clock, int(day[8:10]), MONTHS[int(day[5:7]) - 1])
    except (ValueError, IndexError):
        return clock


def spen_page(f):
    """SP Energy Networks' own page for this fault, or "" if the id is not in
    the form their site uses. A link only: nothing is read from that page."""
    ref = str(f.get("id") or "")
    if ref.startswith("INCD-") and len(ref) < 40 and all(c.isalnum() or c == "-" for c in ref):
        return "https://powercuts.spenergynetworks.co.uk/incident?ref=" + ref + "&postcode="
    return ""


def post_text(f, today):
    area = " and ".join(f["sectors"])
    lines = ["POWER CUT in the %s area of Largs." % area, ""]
    bits = []
    if said(f.get("reported"), today):
        bits.append("reported " + said(f.get("reported"), today))
    if said(f.get("etr"), today):
        bits.append("estimated back by " + said(f.get("etr"), today))
    lines.append("SP Energy Networks: %s." % ", ".join(bits) if bits else "Listed by SP Energy Networks.")
    lines += ["", "To report a cut or check yours, call 105. Latest on largs.scot",
              "Source: SP Energy Networks"]
    return "\n".join(lines)


def span(minutes):
    minutes = int(round(minutes))
    return "%d min" % minutes if minutes < 60 else "%d h %02d min" % (minutes // 60, minutes % 60)


def tally_text(state):
    t = state["tally"]
    lines = ["Tally since %s:" % state["since"],
             "  KA30 faults seen:        %d" % t["seen"],
             "  ... now off the list:    %d" % t["ended"]]
    if t["ended"]:
        lines.append("  ... average time listed: %s" % span(t["minutes"] / t["ended"]))
        lines.append("  ... estimate changes:    %d in all" % t["etrChanges"])
    if t["byVoltage"]:
        lines.append("  by voltage: " + "; ".join("%s %d" % (k, v) for k, v in sorted(t["byVoltage"].items())))
    return "\n".join(lines)


def send(subject, body, state):
    body += "\n\n" + tally_text(state) + "\n\n--\nA trial. Nothing was posted anywhere. Sent by largs.scot's own build to its maintainer only.\n"
    if DRY:
        print("----- DRY RUN, not sent -----\nSubject: [largs.scot] Power trial: %s\n\n%s-----" % (subject, body))
        return True
    user = os.environ.get("ALERT_SMTP_USER", "").strip()
    pw = "".join(os.environ.get("ALERT_SMTP_PASS", "").split())
    to = os.environ.get("ALERT_TO", "").strip()
    sender = os.environ.get("ALERT_FROM", "").strip() or user
    msg = EmailMessage()
    msg["Subject"] = "[largs.scot] Power trial: " + subject
    msg["From"] = "largs.scot alerts <%s>" % sender
    msg["To"] = to
    msg["Date"] = formatdate(localtime=False)
    msg["Message-ID"] = make_msgid(domain="largs.scot")
    msg.set_content(body)
    try:
        with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=20, context=ssl.create_default_context()) as s:
            s.login(user, pw)
            s.send_message(msg)
        return True
    except Exception as err:
        code = getattr(err, "smtp_code", None)
        warn("could not send (%s%s); it will be tried again on the next build"
             % (type(err).__name__, " %s" % code if isinstance(code, int) else ""))
        return False


def main():
    if not DRY and not (os.environ.get("ALERT_SMTP_USER", "").strip()
                        and os.environ.get("ALERT_SMTP_PASS", "").strip()
                        and os.environ.get("ALERT_TO", "").strip()):
        log("not set up (the ALERT_ settings are needed); nothing done")
        return
    data = read_power()
    if not isinstance(data, dict) or data.get("ok") is not True or data.get("stale") or not isinstance(data.get("faults"), list):
        log("no fresh power snapshot this build; nothing sent, nothing changed")
        return
    now = now_utc()
    today = now.astimezone(TZ).strftime("%Y-%m-%d")
    clock = now.astimezone(TZ).strftime("%H:%M")

    current, elsewhere = {}, 0
    for f in data["faults"]:
        if not isinstance(f, dict):
            continue
        sectors = [s for s in (f.get("sectors") or []) if isinstance(s, str) and s.startswith(SHOW)]
        if not sectors:
            elsewhere += 1
            continue
        key = str(f.get("id") or "|".join(sectors) + "|" + str(f.get("reported")))
        current[key] = dict(f, sectors=sectors)

    state = load_json(STATE)
    if not isinstance(state, dict) or state.get("schema") != SCHEMA or not isinstance(state.get("faults"), dict):
        state = {"schema": SCHEMA, "since": "%d %s %s" % (int(today[8:10]), MONTHS[int(today[5:7]) - 1], today[:4]),
                 "faults": {k: {"quiet": True, "missing": 0} for k in current},
                 "tally": {"seen": 0, "ended": 0, "minutes": 0, "etrChanges": 0, "byVoltage": {}}}
        save_state(state)
        log("starting the trial; %d KA30 fault(s) already listed, noted without sending" % len(current))
        return
    known, tally, sent = state["faults"], state["tally"], 0

    for key, f in current.items():
        old = known.get(key)
        if old is not None:
            old["missing"] = 0
            if not old.get("quiet") and f.get("etr") != old.get("etr"):
                old["etr"] = f.get("etr")
                old["changes"] = int(old.get("changes") or 0) + 1
            continue
        voltage = str(f.get("voltage") or "not given")
        body = "\n".join([
            "If this were live, the Facebook Page would now carry this post:",
            "",
            "- - - - - - - - - - - - - - - - - - - -",
            post_text(f, today),
            "- - - - - - - - - - - - - - - - - - - -",
            "",
            "What the record says:",
            "  sectors:   %s" % ", ".join(f["sectors"]),
            "  voltage:   %s" % voltage,
            "  status:    %s" % (f.get("status") or "not given"),
            "  reported:  %s" % (f.get("reported") or "not given"),
            "  estimate:  %s" % (f.get("etr") or "not given"),
            "  fault id:  %s" % (f.get("id") or "not given"),
            "  SPEN page: %s" % (spen_page(f) or "no link: the id is not in the form their site uses"),
            "             (open it: does it show this cut, and how many postcodes?)",
            "  first seen by the site at %s" % clock,
            "",
            "If you know how big this cut is (a street, a district, the town), tell Claude:",
            "matching that against the voltage is the point of the trial.",
        ])
        tally["seen"] += 1
        tally["byVoltage"][voltage] = tally["byVoltage"].get(voltage, 0) + 1
        if not send("would have posted, %s" % " and ".join(f["sectors"]), body, state):
            tally["seen"] -= 1
            tally["byVoltage"][voltage] -= 1
            if not tally["byVoltage"][voltage]:
                del tally["byVoltage"][voltage]
            continue
        known[key] = {"sectors": f["sectors"], "voltage": voltage, "reported": f.get("reported"),
                      "etr": f.get("etr"), "firstEtr": f.get("etr"), "changes": 0,
                      "firstSeen": now.isoformat(), "missing": 0}
        sent += 1

    for key in [k for k in known if k not in current]:
        old = known[key]
        old["missing"] = int(old.get("missing") or 0) + 1
        if old["missing"] < GONE_AFTER:
            continue
        if old.get("quiet"):
            del known[key]
            continue
        try:
            listed = (now - datetime.fromisoformat(old["firstSeen"])).total_seconds() / 60
        except (KeyError, ValueError):
            listed = 0
        body = "\n".join([
            "The %s fault is no longer listed by SP Energy Networks." % " and ".join(old.get("sectors") or []),
            "It has been off the list for two checks running.",
            "",
            "The post would have been edited to begin:",
            "POWER BACK, according to SP Energy Networks (checked %s)." % clock,
            "",
            "  listed for about:   %s (as seen by the site, to the nearest build)" % span(listed),
            "  voltage:            %s" % old.get("voltage"),
            "  first estimate:     %s" % (said(old.get("firstEtr"), today) or "none given"),
            "  last estimate:      %s" % (said(old.get("etr"), today) or "none given"),
            "  estimate changed:   %d time(s)" % int(old.get("changes") or 0),
            "",
            "Did the power come back when this says? If you know, tell Claude.",
        ])
        tally["ended"] += 1
        tally["minutes"] += listed
        tally["etrChanges"] += int(old.get("changes") or 0)
        if not send("power back, %s" % " and ".join(old.get("sectors") or []), body, state):
            tally["ended"] -= 1
            tally["minutes"] -= listed
            tally["etrChanges"] -= int(old.get("changes") or 0)
            old["missing"] = GONE_AFTER - 1
            continue
        del known[key]
        sent += 1

    save_state(state)
    log("%d KA30 fault(s) listed, %d elsewhere in KA28/KA29 (not posted), %d email(s) %s"
        % (len(current), elsewhere, sent, "printed" if DRY else "sent"))


if __name__ == "__main__":
    try:
        main()
    except Exception as err:
        warn("stopped unexpectedly (%s); the build carries on" % type(err).__name__)
    sys.exit(0)
