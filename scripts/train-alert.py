#!/usr/bin/env python3
"""Trains from Largs being cancelled: post it on the Largs.scot Facebook
Page, keep that post true, and email the maintainer each time.

WHY. On 17 December 2026 severe weather stopped every evening train from
Largs. The site showed it at once, but the maintainer found out by chance,
and a post to the town's Facebook groups went out later than it could
have; eighty minutes on, three of the trains were reinstated and the
screenshot he had shared was wrong. So this script posts the facts on the
Page itself, EDITS THAT SAME POST whenever the board changes (a share into
a group shows the edit), and emails him each time with the link to share.

WHERE THE DATA COMES FROM. The site's own /api/trains, the same copy of
National Rail's departure board for Largs that the Trains page and the
front-page tile are drawn from. This script never talks to the Rail Data
Marketplace itself.

THE PAGE POST (Ian's go-ahead, 17 December 2026)
  - Only when TRAIN_POST is "on" and the Page's ID and token are present
    (the closure post's secrets). Otherwise this is an email alert only.
  - One post for one disruption. It is made when the disruption begins and
    edited at every step below; when it is over it is edited to begin
    "TRAINS RUNNING AGAIN". Before posting, the Page's last few posts are
    read and a train post from the last twelve hours is adopted, so a
    build cut short can never post twice.
  - The words are National Rail's own reason and notice, quoted, with the
    time they were read, "check before you travel", the live board and
    the credit. Nothing of ours is added.
  - Meta is reached with the same code as the closure post
    (scripts/facebook-post.py), so the token is handled in one place.
  - If Facebook refuses, the email says so and the next build tries again.

WHEN IT WRITES (the email, and the post if it is on)
  1. Disruption begins: two or more listed trains are cancelled, or one is
     and nothing else is listed as running.
  2. A train it told him was cancelled is now listed as running. Sent at
     once, because this is the change that makes an earlier post WRONG.
     (It happened on the first night: the 21:07, 22:07 and 22:53 were
     reinstated eighty minutes after being cancelled, with a screenshot of
     them already shared to three groups.)
  3. While it lasts, at most once an hour: more trains have been
     cancelled, the station notice has changed, or a replacement bus has
     appeared on the board.
  4. It is over: for TWO builds running the board has listed at least one
     train and none cancelled.
  A single cancelled train with others still running is not a disruption
  and is never posted. Since 21 December 2026 (Ian's ruling) it is EMAILED,
  once per train, marked "not posted", so he can see how often it happens
  and get an early warning of more. The site and the Page are unchanged.

RULES
  - A build that could not read /api/trains changes nothing: silence is
    not "running again". An empty board overnight changes nothing either.
  - Times are the station's own clock strings, quoted as written.
  - The licence for the board asks that what is passed on says how far it
    can be relied on and is not left to go out of date. So the facts carry
    the time they were read and "check before you travel", and the email
    tells the maintainer to post words with a time, not a picture.
  - Every email credits National Rail, as every page that shows trains does.
  - It never fails the build. Every problem is a warning in the log.
  - It uses the incident email's settings (ALERT_SMTP_USER, ALERT_SMTP_PASS,
    ALERT_TO, optional ALERT_FROM). Without them it does nothing.

Try it without sending or posting:  TRAIN_ALERT_DRY_RUN=1 TRAIN_POST=on python3 scripts/train-alert.py
"""
import importlib.util, json, os, smtplib, ssl, urllib.request
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("Europe/London")
except Exception:
    TZ = timezone.utc

API = "https://largs.scot/api/trains"
FILE = os.environ.get("TRAIN_ALERT_FILE")            # for testing: read this instead of the API
STATE = os.environ.get("TRAIN_ALERT_STATE_FILE", ".cache/train-alert.json")
SCHEMA = 3
CLEAR_AFTER = 2            # builds in a row with trains listed and none cancelled
UPDATE_EVERY_MIN = 60      # at most one "update" email in this many minutes
SMTP_HOST, SMTP_PORT = "smtp.fastmail.com", 465
DRY = os.environ.get("TRAIN_ALERT_DRY_RUN") == "1"
POSTING = os.environ.get("TRAIN_POST", "").strip().lower() == "on"
BOARD = "https://largs.scot/trains/"
ADOPT_HOURS = 12           # how far back a train post on the Page counts as this disruption's
DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
MONTHS = ["January", "February", "March", "April", "May", "June", "July",
          "August", "September", "October", "November", "December"]


def log(msg):
    print("train alert: " + msg)


def warn(msg):
    print("::warning::train alert: " + msg)


def now_utc():
    fixed = os.environ.get("TRAIN_ALERT_NOW")         # for testing only
    return datetime.fromisoformat(fixed).astimezone(timezone.utc) if fixed else datetime.now(timezone.utc)


def read_board():
    try:
        if FILE:
            with open(FILE, encoding="utf-8") as f:
                return json.load(f)
        req = urllib.request.Request(API, headers={
            "User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)", "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=10, context=ssl.create_default_context()) as res:
            return json.loads(res.read().decode("utf-8"))
    except Exception as err:
        warn("could not read /api/trains (%s)" % type(err).__name__)
        return None


def load_state():
    try:
        with open(STATE, encoding="utf-8") as f:
            s = json.load(f)
        if isinstance(s, dict) and s.get("schema") == SCHEMA:
            return s
    except (OSError, ValueError):
        pass
    return None


def save_state(state):
    os.makedirs(os.path.dirname(STATE) or ".", exist_ok=True)
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=1)
        f.write("\n")


def text(v):
    return v.strip() if isinstance(v, str) else ""


def and_list(items):
    items = list(items)
    if len(items) <= 1:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


def stamp(now):
    local = now.astimezone(TZ)
    return "%s on %s %d %s" % (local.strftime("%H:%M"), DAYS[local.weekday()], local.day, MONTHS[local.month - 1])


def key(t, now):
    """A listed train, told apart from tomorrow's at the same time. A time
    more than an hour behind the clock is taken as after midnight."""
    local = now.astimezone(TZ)
    tm = text(t.get("time"))
    try:
        mins = int(tm[:2]) * 60 + int(tm[3:5])
    except ValueError:
        return tm
    day = local.date()
    if mins < local.hour * 60 + local.minute - 60:
        day = day.fromordinal(day.toordinal() + 1)
    return "%s %s" % (day.isoformat(), tm)


def picture(data):
    """What the board says, in the few facts the emails need."""
    trains = [t for t in data.get("trains") or [] if isinstance(t, dict) and text(t.get("time"))]
    cancelled = [t for t in trains if t.get("cancelled") is True]
    running = [t for t in trains if t.get("cancelled") is not True]
    buses = [b for b in data.get("buses") or [] if isinstance(b, dict) and text(b.get("time"))]
    messages = [m for m in (text(m) for m in data.get("messages") or []) if m]
    return {"trains": trains, "cancelled": cancelled, "running": running, "buses": buses, "messages": messages,
            "hours": data.get("hours") if isinstance(data.get("hours"), int) else 0}


def is_disrupted(p):
    return len(p["cancelled"]) >= 2 or (len(p["cancelled"]) >= 1 and not p["running"])


def facts(p, now):
    """The facts, laid out as a post could carry them. For the maintainer to reword."""
    c = p["cancelled"]
    dests = sorted({text(t.get("to")) for t in c if text(t.get("to"))})
    lines = []
    if not c:
        lines.append("No train from Largs is listed as cancelled now.")
    elif len(dests) == 1:
        lines.append("TRAINS CANCELLED from Largs: the %s to %s." % (and_list(text(t["time"]) for t in c), dests[0]))
    else:
        lines.append("TRAINS CANCELLED from Largs: " + and_list(
            "the %s%s" % (text(t["time"]), " to " + text(t.get("to")) if text(t.get("to")) else "") for t in c) + ".")
    reasons = []
    for t in c:
        r = text(t.get("reason"))
        if r and r not in reasons:
            reasons.append(r)
    for r in reasons:
        lines.append('National Rail says: "%s"' % r.rstrip("."))
    for m in p["messages"]:
        lines.append('Station notice: "%s"' % m)
    if p["running"]:
        lines.append("Still listed as running: " + and_list(
            "the %s (%s)" % (text(t["time"]), text(t.get("expected")) or "no word") for t in p["running"]) + ".")
    elif p["hours"]:
        lines.append("No train is listed as running in the next %d hours." % p["hours"])
    else:
        lines.append("No train is listed as running.")
    if p["buses"]:
        lines.append("Replacement buses on the board: " + and_list(
            "%s%s" % (text(b["time"]), " to " + text(b.get("to")) if text(b.get("to")) else "") for b in p["buses"]) + ".")
    else:
        lines.append("No replacement bus is listed on the board.")
    lines += ["", "As at %s. This can change: check before you travel." % stamp(now),
              "Live board: https://largs.scot/trains/", "Source: National Rail Enquiries"]
    return "\n".join(lines)


def send(subject, body, on_page=False):
    if not on_page:
        body += ("\n\nIF YOU POST THIS: use words with the time on them and the link, not a screenshot of the board.\n"
                 "A picture cannot be corrected when a train is reinstated; words can be edited, and every share follows the edit.")
    body += ("\n\n--\n" + ("Sent" if on_page else "Nothing was posted anywhere. Sent")
             + " by largs.scot's own build to its maintainer only.\n"
             "Train times are National Rail's, read from the site's own copy of the Largs departure board.\n")
    if DRY:
        print("----- DRY RUN, not sent -----\nSubject: [largs.scot] Trains: %s\n\n%s-----" % (subject, body))
        return True
    user = os.environ.get("ALERT_SMTP_USER", "").strip()
    pw = "".join(os.environ.get("ALERT_SMTP_PASS", "").split())
    to = os.environ.get("ALERT_TO", "").strip()
    sender = os.environ.get("ALERT_FROM", "").strip() or user
    msg = EmailMessage()
    msg["Subject"] = "[largs.scot] Trains: " + subject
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


# ---------------------------------------------------------------- the Page
def page_setup():
    """What is needed to post, or None for an email alert only."""
    if not POSTING:
        return None
    cfg = {"page": os.environ.get("FB_PAGE_ID", "").strip(),
           "token": "".join(os.environ.get("FB_PAGE_TOKEN", "").split())}
    if DRY:
        return dict(cfg, fb=None)
    if not (cfg["page"].isdigit() and cfg["token"]):
        log("the Page is not set up here (FB_PAGE_ID and FB_PAGE_TOKEN); email only")
        return None
    try:
        here = os.path.dirname(os.path.abspath(__file__))
        spec = importlib.util.spec_from_file_location("largs_fb", os.path.join(here, "facebook-post.py"))
        fb = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(fb)
        cfg["fb"] = fb
        return cfg
    except Exception as err:
        warn("could not load scripts/facebook-post.py (%s); email only" % type(err).__name__)
        return None


def page_url(post_id):
    return "https://www.facebook.com/" + post_id


def page_adopt(cfg, now):
    """A train post already on the Page from this disruption, or None."""
    fb = cfg["fb"]
    try:
        reply = fb.graph("GET", "%s/published_posts" % cfg["page"],
                         {"fields": "id,message,created_time", "limit": "10"}, cfg["token"])
    except fb.GraphError as err:
        warn("could not read the Page to check for an earlier post (%s); posting anyway" % err.summary)
        return None
    for post in reply.get("data") or []:
        message = str(post.get("message") or "")
        try:
            made = datetime.strptime(str(post.get("created_time")), "%Y-%m-%dT%H:%M:%S%z")
        except ValueError:
            continue
        if (BOARD in message and not message.startswith("TRAINS RUNNING AGAIN")
                and (now - made).total_seconds() < ADOPT_HOURS * 3600):
            return str(post.get("id") or "") or None
    return None


def page_put(cfg, post_id, message, now):
    """Make the post, or edit it. Returns (post id or None, a line for the email)."""
    if not cfg:
        return post_id, ""
    if DRY:
        print("----- DRY RUN, Page post %s -----\n%s\n-----" % ("not edited" if post_id else "not made", message))
        return post_id or "dry-run", "\n\nON THE PAGE (dry run): " + ("the post would be edited." if post_id else "a post would be made.")
    fb = cfg["fb"]
    try:
        if not post_id:
            post_id = page_adopt(cfg, now)
            if post_id:
                log("a train post from this disruption is already on the Page; using that one")
        if post_id:
            fb.graph("POST", post_id, {"message": message}, cfg["token"])
            did = "The Page's post has been edited to say this."
        else:
            # Words only, no link card (ruling of 17 Dec 2026). The link is in the text.
            reply = fb.graph("POST", "%s/feed" % cfg["page"], {"message": message}, cfg["token"])
            post_id = str(reply.get("id") or "") or None
            if not post_id:
                return None, "\n\nON THE PAGE: Facebook gave no post back. Nothing may be there; the next build tries again."
            did = "This has been posted on the Largs.scot Page."
        return post_id, ("\n\nON THE PAGE: %s\n%s\nShare THAT post into the groups: when it is edited, every share shows the edit."
                         % (did, page_url(post_id)))
    except fb.GraphError as err:
        warn("the Page could not be %s (%s)" % ("edited" if post_id else "posted to", err.summary))
        return post_id, ("\n\nON THE PAGE: FAILED. Facebook said: %s\n%s"
                         % (err.summary, "The post there still shows the EARLIER facts and needs editing by hand:\n%s" % page_url(post_id)
                            if post_id else "Nothing is on the Page. The next build tries again."))


def over_message(p, now, began):
    nxt = p["running"][0]
    lines = ["TRAINS RUNNING AGAIN from Largs, according to National Rail (checked %s)." % stamp(now),
             "Next listed: the %s%s (%s)." % (text(nxt["time"]), " to " + text(nxt.get("to")) if text(nxt.get("to")) else "",
                                             text(nxt.get("expected")) or "no word")]
    lines += ['Station notice: "%s"' % m for m in p["messages"]]
    if began:
        lines += ["", "Earlier: trains from Largs were cancelled, first seen at %s." % stamp(datetime.fromisoformat(began))]
    lines += ["", "This can change: check before you travel.", "Live board: " + BOARD, "Source: National Rail Enquiries"]
    return "\n".join(lines)


RULE = "- - - - - - - - - - - - - - - - - - - -"


def main():
    if not DRY and not (os.environ.get("ALERT_SMTP_USER", "").strip()
                        and os.environ.get("ALERT_SMTP_PASS", "").strip()
                        and os.environ.get("ALERT_TO", "").strip()):
        log("not set up (the ALERT_ settings are needed); nothing done")
        return
    data = read_board()
    if not isinstance(data, dict) or data.get("ok") is not True or not isinstance(data.get("trains"), list):
        log("the board could not be read this build; nothing changed")
        return
    now = now_utc()
    p = picture(data)
    cfg = page_setup()
    state = load_state() or {"schema": SCHEMA, "disrupted": False, "clearRuns": 0, "since": None, "messages": [],
                             "hadBuses": False, "lastUpdate": None, "announced": [], "postId": None}
    summary = "%d listed, %d cancelled, %d bus(es), %d notice(s)%s" % (
        len(p["trains"]), len(p["cancelled"]), len(p["buses"]), len(p["messages"]), "" if cfg else "; Page posting off")
    hhmm = now.astimezone(TZ).strftime("%H:%M")

    if not state["disrupted"]:
        if is_disrupted(p):
            n = len(p["cancelled"])
            message = facts(p, now)
            post_id, note = page_put(cfg, None, message, now)
            body = ("National Rail's board for Largs is showing cancellations.%s\n\n" % (
                        "" if post_id else " The facts, ready to put in your own words:")
                    + RULE + "\n" + message + "\n" + RULE + note + "\n\n"
                    "You will get another email AT ONCE if any of these trains is reinstated, one (at most hourly) if more\n"
                    "are cancelled, the station notice changes or a replacement bus appears, and one when it is over."
                    + ("\nThe Page's post is edited each time." if post_id else ""))
            sent = send("%d cancelled from Largs%s" % (n, "" if p["running"] else ", none running"), body, bool(post_id))
            if sent or post_id:
                state.update({"disrupted": True, "clearRuns": 0, "since": now.isoformat(),
                              "messages": p["messages"], "hadBuses": bool(p["buses"]), "lastUpdate": now.isoformat(),
                              "announced": [key(t, now) for t in p["cancelled"]], "postId": post_id})
                save_state(state)
                log("disruption begun (%s)%s" % (summary, "" if sent else "; the email could not be sent"))
            return
        # One cancelled train among running ones: an email only, once per train.
        today = now.astimezone(TZ).date().isoformat()
        singles = [k for k in state.get("singles") or [] if isinstance(k, str) and k[:10] >= today]
        new = [t for t in p["cancelled"] if key(t, now) not in singles]
        if new:
            body = ("One train from Largs is listed as cancelled, with others still running.\n"
                    "Nothing has been posted: one cancellation is not a disruption. This email is so you can\n"
                    "see how often it happens, and as an early warning in case more follow.\n\n"
                    + RULE + "\n" + facts(p, now) + "\n" + RULE)
            if send("1 cancelled from Largs, others running (not posted)", body):
                singles += [key(t, now) for t in new]
                log("single cancellation emailed (%s)" % summary)
        state["singles"] = singles
        save_state(state)
        log("no disruption (%s)" % summary)
        return

    # A disruption is in the memory.
    post_id = state.get("postId")
    announced = [k for k in state.get("announced") or [] if isinstance(k, str)]
    back = [t for t in p["running"] if key(t, now) in announced]
    if back:
        message = ("UPDATE %s: %s now listed as running, according to National Rail.\n\n" % (
                       hhmm, "the " + and_list(text(t["time"]) for t in back) + (" is" if len(back) == 1 else " are"))
                   + facts(p, now))
        post_id, note = page_put(cfg, post_id, message, now) if (cfg and post_id) else (post_id, "")
        body = ("TRAINS YOU WERE TOLD WERE CANCELLED ARE NOW LISTED AS RUNNING.%s\n\n" % (
                    "" if note and "FAILED" not in note else " If you posted the earlier list, it is now wrong.")
                + RULE + "\n" + message + "\n" + RULE + note)
        if send("CHANGE, %d reinstated from Largs" % len(back), body, bool(note) and "FAILED" not in note):
            gone = {key(t, now) for t in back}
            state["announced"] = [k for k in announced if k not in gone]
            state["lastUpdate"] = now.isoformat()
            state["messages"] = p["messages"]
            log("reinstatement dealt with (%s)" % summary)
    today = now.astimezone(TZ).date().isoformat()
    state["announced"] = [k for k in (state.get("announced") or []) if k[:10] >= today]

    if is_disrupted(p):
        state["clearRuns"] = 0
        if cfg and not post_id:
            # The post could not be made earlier: try again with the facts as they are now.
            late = facts(p, now)
            post_id, note = page_put(cfg, None, late, now)
            state["postId"] = post_id
            if post_id:
                log("the Page post was made on a later try")
                send("now on the Page", "The post that could not be made earlier is now on the Page.\n\n"
                     + RULE + "\n" + late + "\n" + RULE + note, True)
        changed = []
        more = [t for t in p["cancelled"] if key(t, now) not in state["announced"]]
        if more:
            changed.append("more trains have been cancelled (%s)" % and_list(text(t["time"]) for t in more))
        if p["messages"] != state.get("messages"):
            changed.append("the station notice has changed")
        if p["buses"] and not state.get("hadBuses"):
            changed.append("a replacement bus is now on the board")
        last = state.get("lastUpdate")
        mins = (now - datetime.fromisoformat(last)).total_seconds() / 60 if last else 1e9
        if changed and mins >= UPDATE_EVERY_MIN:
            message = "UPDATE %s: %s.\n\n" % (hhmm, and_list(changed)) + facts(p, now)
            post_id, note = page_put(cfg, post_id, message, now) if (cfg and post_id) else (post_id, "")
            body = "Since the last email, " + and_list(changed) + ".\n\n" + RULE + "\n" + message + "\n" + RULE + note
            if send("update, %d cancelled from Largs" % len(p["cancelled"]), body, bool(note) and "FAILED" not in note):
                state.update({"messages": p["messages"], "hadBuses": bool(p["buses"]) or state.get("hadBuses", False),
                              "lastUpdate": now.isoformat(),
                              "announced": state["announced"] + [key(t, now) for t in more]})
                log("update dealt with (%s)" % summary)
        else:
            log("disruption continues (%s)" % summary)
        state["postId"] = post_id
        save_state(state)
        return

    if p["trains"] and not p["cancelled"]:
        state["clearRuns"] = state.get("clearRuns", 0) + 1
        if state["clearRuns"] >= CLEAR_AFTER:
            message = over_message(p, now, state.get("since"))
            post_id, note = page_put(cfg, post_id, message, now) if (cfg and post_id) else (post_id, "")
            body = ("National Rail's board for Largs has listed trains with none cancelled for two builds running.\n\n"
                    + RULE + "\n" + message + "\n" + RULE + note)
            failed = "FAILED" in note
            # If the edit failed the email says so, with the post's address, and the
            # memory is cleared all the same: one email, not one every build.
            if send("running again from Largs" + (" (PAGE NOT UPDATED)" if failed else ""), body, bool(note) and not failed):
                state.update({"disrupted": False, "clearRuns": 0, "since": None, "messages": [], "hadBuses": False,
                              "lastUpdate": None, "announced": [], "postId": None})
                log("over (%s)%s" % (summary, "; the Page post could not be edited" if failed else ""))
        else:
            log("looks clear, waiting for one more build (%s)" % summary)
    else:
        # An empty board (overnight), or one cancelled train among running ones: not over, not news.
        log("disruption in memory, board not conclusive (%s)" % summary)
    state["postId"] = post_id if state.get("disrupted") else None
    save_state(state)


if __name__ == "__main__":
    try:
        main()
    except Exception as err:                      # never fail the build
        warn("stopped (%s: %s)" % (type(err).__name__, err))
