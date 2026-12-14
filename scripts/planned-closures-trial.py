#!/usr/bin/env python3
"""A SILENT TRIAL: would a "closure starts tomorrow" post have been right?

Nothing here is published anywhere. Every output is an email to the
maintainer, headed "[largs.scot] Trial". The question it answers, with
numbers, by the end of January 2027: when the roadworks register says a
road closure starts tomorrow, how often does it?

WHY A TRIAL. The register gives a booking's dates, rarely its hours, is
refreshed once a day overnight, and is not updated when a night's work is
rained off. A public post made from it could be wrong by morning. Before
the Facebook Page says "closed tomorrow", find out how often that is true.

WHICH BOOKINGS (ruling of 14 December 2026)
  - Full road closures only ("Road closure" in the register's own terms).
  - On the roads out of Largs (A78, A737, A760: the "coming up" list), or
    on a town street where the register says bus routes are affected, or
    on a trunk road through the town.
  - Every status is followed and reported, so the tally can show which
    statuses hold: "advance planning" is expected to be the weakest.

WHAT IT SENDS
  1. The day before (from 08:00): the post as it would have appeared.
  2. If an announced booking's dates change, or it leaves the register
     before it starts: what changed, as the post's edit would have said.
  3. The morning after the start date: what the register shows, and
     whether Traffic Scotland's live feed reported a closure on that road
     (trunk roads only). The maintainer's own knowledge beats both.
  Each email ends with a running tally.

WHAT IT CAN AND CANNOT SEE
  - A town street: the register's status turns to "in progress" when the
    promoter says work has begun. That is the promoter's word, not a
    camera, but it is evidence.
  - A trunk road outside the town: the site only lists these while they
    are still to come, so after the start date the register tells this
    script nothing. Traffic Scotland's live feed is the evidence there.
  - A booking is recognised by its promoter, place and wording, not its
    dates. If the promoter rewrites the wording, it looks like one booking
    withdrawn and another made.

RULES
  - A build that could not read the register says nothing and changes
    nothing.
  - A booking must be absent from the register on TWO different days'
    data before it is called withdrawn.
  - It never fails the build. Every problem is a warning in the log.
  - It uses the incident email's settings (ALERT_SMTP_USER, ALERT_SMTP_PASS,
    ALERT_TO, optional ALERT_FROM). Without them it does nothing.

Try it without sending:  TRIAL_DRY_RUN=1 python3 scripts/planned-closures-trial.py
REMOVE THIS SCRIPT and its workflow step when the trial is over.
"""
import json, os, re, smtplib, ssl, sys
from datetime import date, datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("Europe/London")
except Exception:
    TZ = timezone.utc

DATA = os.environ.get("TRIAL_DATA_FILE", "src/_data/today.json")
STATE = os.environ.get("TRIAL_STATE_FILE", ".cache/planned-closures-trial.json")
SCHEMA = 1
SEND_FROM_HOUR = 8
WITHDRAWN_AFTER = 2          # different days' data a booking must be missing from
PAGE = "https://largs.scot/roadworks/"
SMTP_HOST, SMTP_PORT = "smtp.fastmail.com", 465
DRY = os.environ.get("TRIAL_DRY_RUN") == "1"


def log(msg):
    print("closure trial: " + msg)


def warn(msg):
    print("::warning::closure trial: " + msg)


def now_local():
    fixed = os.environ.get("TRIAL_NOW")          # for testing only
    if fixed:
        return datetime.fromisoformat(fixed).astimezone(TZ)
    return datetime.now(timezone.utc).astimezone(TZ)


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


def norm(text):
    return re.sub(r"[^a-z0-9]+", " ", str(text or "").lower()).strip()


def day_words(iso):
    try:
        d = date.fromisoformat(iso)
    except (TypeError, ValueError):
        return str(iso)
    return "%s %d %s %d" % (d.strftime("%A"), d.day, d.strftime("%B"), d.year)


def trunk_road(street):
    m = re.match(r"\s*(A\d{1,4})t?\b", str(street or ""))
    return m.group(1) if m else ""


def collect(roadworks):
    """Every eligible closure in this build's data, keyed without its dates."""
    found = {}

    ahead = roadworks.get("ahead") or {}
    for i in ahead.get("items") or []:
        if not isinstance(i, dict) or i.get("what") != "Road closure" or not i.get("from"):
            continue
        title = i.get("title") or i.get("where") or i.get("road") or ""
        key = "|".join(["out", norm(i.get("promoter")), norm(title), norm(i.get("text"))])
        found[key] = {
            "source": "out", "road": i.get("road") or "", "place": title,
            "says": i.get("text") or "", "promoter": i.get("promoter") or "",
            "status": i.get("status") or "", "buses": i.get("busText") or "",
            "from": i["from"], "until": i.get("until") or i["from"], "live": None,
        }

    def town_like(items, source):
        for i in items or []:
            if not isinstance(i, dict) or i.get("what") != "Road closure" or i.get("permit") or not i.get("from"):
                continue
            street, where = i.get("street") or "", i.get("where") or ""
            road = trunk_road(street)
            buses = ", ".join(i.get("buses") or [])
            if not road and not buses:
                continue                      # a side street with no bus route
            place = where if norm(street) and norm(street) in norm(where) else ("%s: %s" % (street, where) if where else street)
            key = "|".join([source, norm(i.get("promoter")), norm(street), norm(where)])
            found[key] = {
                "source": source, "road": road, "place": place, "says": "",
                "promoter": i.get("promoter") or "", "status": "", "buses": buses,
                "from": i["from"], "until": i.get("until") or i["from"],
                "live": i.get("status") or "",            # "planned" or "active"
            }

    town_like(roadworks.get("items"), "town")
    town_like((roadworks.get("a760") or {}).get("items"), "a760")
    return found


def post_text(b):
    lines = ["ROAD CLOSURE registered to start tomorrow, %s: %s." % (day_words(b["from"]), b["place"])]
    if b["until"] != b["from"]:
        lines[0] += " Registered until %s." % day_words(b["until"])
    lines.append("")
    if b.get("says"):
        lines += ["The register says: “%s”" % b["says"], ""]
    if b.get("buses"):
        lines += ["May affect buses: %s." % b["buses"], ""]
    lines += [
        "Registered by %s. Dates in the roadworks register often move, especially in bad weather."
        % (b["promoter"] or "the promoter"),
        "",
        "Latest on largs.scot: " + PAGE,
    ]
    return "\n".join(lines)


def tally_text(state):
    t = state["tally"]
    lines = ["Tally since %s:" % day_words(state["since"]),
             "  announced the day before:            %d" % t["announced"],
             "  ... dates changed after announcing:  %d" % t["movedAfter"],
             "  ... withdrawn after announcing:      %d" % t["withdrawnAfter"],
             "  ... start confirmed by some evidence: %d" % t["confirmed"],
             "  ... no evidence either way:          %d" % t["unconfirmed"],
             "  dates changed before any announcement (all bookings followed): %d" % t["movedBefore"]]
    by = state.get("byStatus") or {}
    if by:
        lines.append("  by status when announced: " + "; ".join(
            "%s %d announced, %d held" % (k or "town street", v.get("announced", 0), v.get("held", 0))
            for k, v in sorted(by.items())))
    return "\n".join(lines)


def send(subject, body, state):
    body = body + "\n\n" + tally_text(state) + "\n\n--\nA trial. Nothing was posted anywhere. Sent by largs.scot's own build to its maintainer only.\n"
    if DRY:
        print("----- DRY RUN, not sent -----\nSubject: [largs.scot] Trial: %s\n\n%s-----" % (subject, body))
        return True
    user = os.environ.get("ALERT_SMTP_USER", "").strip()
    pw = "".join(os.environ.get("ALERT_SMTP_PASS", "").split())
    to = os.environ.get("ALERT_TO", "").strip()
    sender = os.environ.get("ALERT_FROM", "").strip() or user
    msg = EmailMessage()
    msg["Subject"] = "[largs.scot] Trial: " + subject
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


def status_note(b):
    if b["source"] == "out":
        s = b.get("status") or "not given"
        weak = " This is the weakest kind of booking." if "advance planning" in s else ""
        return "Register status: %s.%s" % (s, weak)
    return "Register status: not carried for town streets until work begins."


def main():
    if not DRY and not (os.environ.get("ALERT_SMTP_USER", "").strip()
                        and os.environ.get("ALERT_SMTP_PASS", "").strip()
                        and os.environ.get("ALERT_TO", "").strip()):
        log("not set up (the ALERT_ settings are needed); nothing done")
        return
    today_data = load_json(DATA) or {}
    rw = today_data.get("roadworks")
    if not isinstance(rw, dict) or rw.get("ok") is not True or not rw.get("dataDate"):
        log("this build did not read the roadworks register; nothing sent, nothing changed")
        return
    data_date = str(rw["dataDate"])
    now = now_local()
    today = now.date().isoformat()
    tomorrow = (now.date() + timedelta(days=1)).isoformat()
    may_send = now.hour >= SEND_FROM_HOUR
    current = collect(rw)

    state = load_json(STATE)
    if not isinstance(state, dict) or state.get("schema") != SCHEMA or not isinstance(state.get("bookings"), dict):
        state = {"schema": SCHEMA, "since": today, "bookings": {}, "byStatus": {},
                 "tally": {"announced": 0, "movedAfter": 0, "withdrawnAfter": 0,
                           "confirmed": 0, "unconfirmed": 0, "movedBefore": 0}}
        log("starting the trial: %d closure booking(s) to follow" % len(current))
    books, tally = state["bookings"], state["tally"]
    sent = 0

    # 1. Follow every booking: new ones, changed dates.
    for key, cur in current.items():
        b = books.get(key)
        if b is None:
            books[key] = dict(cur, firstSeen=today, missing=[], announced=None, result=False, liveSeen=[], history=[])
            continue
        b["missing"] = []
        b["live"], b["status"], b["buses"] = cur["live"], cur["status"] or b.get("status", ""), cur["buses"]
        if b.get("result") or (cur["from"], cur["until"]) == (b["from"], b["until"]):
            continue
        old_from, old_until = b["from"], b["until"]
        started = old_from <= today
        if started and cur["from"] == old_from:
            b["until"] = cur["until"]             # an end date moving after the start is not the question
            continue
        if b.get("announced"):
            body = "\n".join([
                "A booking this trial had announced has new dates in the register.",
                "",
                b["place"],
                "Was:    %s to %s" % (day_words(old_from), day_words(old_until)),
                "Now:    %s to %s" % (day_words(cur["from"]), day_words(cur["until"])),
                "Announced on %s. %s" % (day_words(b["announced"]), status_note(b)),
                "",
                "The post would have been edited to begin:",
                "DATES CHANGED: the register now says %s to %s." % (day_words(cur["from"]), day_words(cur["until"])),
            ])
            if not send("dates changed, " + b["place"][:60], body, dict(state, tally=dict(tally, movedAfter=tally["movedAfter"] + 1))):
                continue                           # try again next build, dates left as they were
            tally["movedAfter"] += 1
            sent += 1
            b["announced"] = None                  # the new date can be announced in its turn
        else:
            tally["movedBefore"] += 1
        b["history"].append({"on": today, "from": old_from, "until": old_until})
        b["from"], b["until"] = cur["from"], cur["until"]

    # 2. Bookings that have left the register before starting.
    for key in [k for k in books if k not in current]:
        b = books[key]
        if b.get("result") or b.get("gone") or b["from"] <= today:
            continue                               # already settled, or its start has come (see step 5)
        if data_date not in b["missing"]:
            b["missing"].append(data_date)
        if len(b["missing"]) < WITHDRAWN_AFTER:
            continue
        if b.get("announced"):
            body = "\n".join([
                "A booking this trial had announced is no longer in the register, before its start date.",
                "",
                b["place"],
                "Was registered: %s to %s" % (day_words(b["from"]), day_words(b["until"])),
                "Announced on %s. %s" % (day_words(b["announced"]), status_note(b)),
                "",
                "The post would have been edited to begin:",
                "NO LONGER REGISTERED: this closure has been removed from the roadworks register.",
            ])
            if not send("withdrawn, " + b["place"][:60], body, dict(state, tally=dict(tally, withdrawnAfter=tally["withdrawnAfter"] + 1))):
                b["missing"] = b["missing"][:WITHDRAWN_AFTER - 1]
                continue
            tally["withdrawnAfter"] += 1
            sent += 1
        b["gone"] = today

    # 3. Announce what starts tomorrow.
    if may_send:
        for key, b in books.items():
            if key not in current or b.get("announced") or b.get("result") or b["from"] != tomorrow:
                continue
            body = "\n".join([
                "If this were live, the Facebook Page would now carry this post:",
                "",
                "- - - - - - - - - - - - - - - - - - - -",
                post_text(b),
                "- - - - - - - - - - - - - - - - - - - -",
                "",
                status_note(b),
                "First seen by this trial on %s%s." % (
                    day_words(b["firstSeen"]),
                    "; its dates have changed %d time(s) since" % len(b["history"]) if b["history"] else ""),
                "",
                "Tomorrow morning you will get a second email saying what the register and",
                "Traffic Scotland's live feed show. If you know what happened on the road,",
                "that beats both.",
            ])
            bump = dict(state, tally=dict(tally, announced=tally["announced"] + 1))
            if not send("would have posted, " + b["place"][:60], body, bump):
                continue
            tally["announced"] += 1
            b["announced"] = today
            b["announcedStatus"] = b.get("status") or ""
            state["byStatus"].setdefault(b["announcedStatus"], {"announced": 0, "held": 0})["announced"] += 1
            sent += 1

    # 4. Live evidence: a closure Traffic Scotland reports on that road during the booking.
    trunk = today_data.get("trunk")
    if isinstance(trunk, dict) and trunk.get("ok") is True:
        for b in books.values():
            if not b.get("announced") or b.get("result") or not b.get("road") or not (b["from"] <= today <= b["until"]):
                continue
            for item in trunk.get("items") or []:
                if isinstance(item, dict) and item.get("closed") and item.get("road") == b["road"]:
                    text = str(item.get("text") or "")[:300]
                    if text and text not in [s["text"] for s in b["liveSeen"]]:
                        b["liveSeen"].append({"at": "%s on %s" % (now.strftime("%H:%M"), day_words(today)), "text": text})

    # 5. The morning after the start date: what does the evidence say?
    if may_send:
        for key, b in books.items():
            if not b.get("announced") or b.get("result") or not (b["from"] < today):
                continue
            listed = key in current
            lines = ["On %s this closure was registered to start:" % day_words(b["from"]), "", b["place"], ""]
            evidence = False
            if b["source"] == "out":
                lines.append("The register: no evidence. The site lists trunk-road bookings outside the town only "
                             "while they are still to come, so this one has dropped off the list either way.")
            elif listed and current[key]["live"] == "active":
                lines.append("The register: shows the work as IN PROGRESS. That is the promoter's word that it began.")
                evidence = True
            elif listed:
                lines.append("The register: still shows it as planned, with the start date now past. No sign it began.")
            else:
                lines.append("The register: the booking is no longer listed.")
            if b.get("road"):
                if b["liveSeen"]:
                    evidence = True
                    lines.append("Traffic Scotland's live feed: reported a closure on the %s while the booking ran:" % b["road"])
                    lines += ["  (first seen %s) %s" % (s["at"], s["text"]) for s in b["liveSeen"][:4]]
                    lines.append("  A closure on the same road, not necessarily at the same place: check the wording.")
                elif isinstance(trunk, dict) and trunk.get("ok") is True and b["road"] in ("A78", "A737"):
                    lines.append("Traffic Scotland's live feed: no closure reported on the %s in any build since the start date." % b["road"])
                else:
                    lines.append("Traffic Scotland's live feed: does not cover this road, or was not read.")
            lines += ["", "Announced on %s. %s" % (day_words(b["announced"]), status_note(b)), "",
                      "Did it happen? If you know, tell Claude: your knowledge beats the register's."]
            which = "confirmed" if evidence else "unconfirmed"
            held = state["byStatus"].setdefault(b.get("announcedStatus") or "", {"announced": 0, "held": 0})
            tally[which] += 1                      # counted first so the email's tally includes this one
            held["held"] += 1 if evidence else 0
            if not send("the morning after, " + b["place"][:60], "\n".join(lines), state):
                tally[which] -= 1                  # not sent: uncount, and try again next build
                held["held"] -= 1 if evidence else 0
                continue
            b["result"] = which
            sent += 1

    save_state(state)
    log("%d closure booking(s) in the register, %d followed, %d email(s) %s; register data to %s"
        % (len(current), len(books), sent, "printed" if DRY else "sent", data_date))


if __name__ == "__main__":
    try:
        main()
    except Exception as err:
        warn("stopped unexpectedly (%s); the build carries on" % type(err).__name__)
    sys.exit(0)
