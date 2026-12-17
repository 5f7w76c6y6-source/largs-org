#!/usr/bin/env python3
"""Post trunk-road CLOSURES to the Largs.scot Facebook Page, and mark them
open again by editing the same post.

Run by the build workflow AFTER the deploy and after the incident email, so
the page the post links to already shows the closure. It reads what this
build fetched (src/_data/today.json, `trunk`) and keeps its own memory in
.cache/facebook-posts.json, carried between builds by the workflow's cache.

WHAT IT POSTS (rulings of 14 December 2026)
  - Closures only, on the A78 and A737. An incident that is not a closure
    is never posted.
  - Our own short sentence, never Traffic Scotland's: the road, the word
    CLOSED, and the place or places their first sentence names, if this
    script knows them. No place is ever guessed: an unrecognised sentence
    gives "A78 CLOSED." and the link.
  - Traffic Scotland is credited and linked in every post.
  - When Traffic Scotland stops reporting the closure, the SAME post is
    edited to begin "NOW OPEN". A post shared into a group shows the edit,
    so nothing stale is left behind. Meta only lets an app edit posts that
    app made, which is exactly these.

RULES (the same caution as scripts/incident-alert.py)
  - A build that could not read the feed says nothing and changes nothing:
    silence from Traffic Scotland is not an all-clear.
  - A closure must be missing from TWO builds running before the post is
    edited. An all-clear that is wrong is worse than one that is late.
  - With no memory (first run, or GitHub dropped the cache) it notes the
    closures already there and stays quiet, so an old closure is never
    announced as new. The cost: a post made before the memory was lost is
    not edited when the road reopens, and the log says so.
  - Never twice: before posting it reads the Page's last few posts, and a
    post from the last twelve hours with the same first line is adopted
    rather than repeated (a build can be cut short after it has posted).
  - If Facebook refuses, the closure stays unposted and the next build
    tries again. The maintainer is emailed about a failure, at most once
    every six hours, using the incident email's settings.
  - Once a day it checks that the token still works, with one small read
    of the Page's own posts. If Facebook refuses the token the maintainer
    is emailed, once that day, so a dead token is found before a closure
    and not during one. A network fault is not a refusal: it tries again
    on the next build.
  - It never fails the build. Every problem is a warning in the log.
  - The token is sent in the request body or a header, never in an
    address, and is never printed.

SECRETS (GitHub: Settings, Secrets and variables, Actions)
  FB_PAGE_ID     the Page's numeric ID
  FB_PAGE_TOKEN  a Page access token for the app "Largs.scot site posts"
                 with pages_manage_posts and pages_read_engagement
Without both, the script says so and does nothing.

Try it without posting:  FB_DRY_RUN=1 python3 scripts/facebook-post.py
Test the token:          Actions tab, Build and deploy, Run workflow, tick
                         "Test the Facebook token". It reads the Page,
                         makes a post that is NOT published, edits it
                         and deletes it, so nothing appears on the Page.
"""
import json, os, re, smtplib, ssl, sys, urllib.error, urllib.parse, urllib.request
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formatdate, make_msgid

try:
    from zoneinfo import ZoneInfo
    TZ = ZoneInfo("Europe/London")
except Exception:  # no time zone data: say so in the times rather than guess
    TZ = None

DATA = os.environ.get("FB_DATA_FILE", "src/_data/today.json")
STATE = os.environ.get("FB_STATE_FILE", ".cache/facebook-posts.json")
TOKEN_STATE = os.environ.get("FB_TOKEN_STATE_FILE", ".cache/facebook-token-check.json")
SCHEMA = 1
CLEAR_AFTER = 2            # builds in a row a closure must be missing
FAIL_EMAIL_HOURS = 6
DUPLICATE_HOURS = 12        # how far back a matching post counts as the same closure
GRAPH = "https://graph.facebook.com/v27.0/"
PAGE = "https://largs.scot/roadworks/"
CREDIT = "Source: Traffic Scotland, traffic.gov.scot"
SMTP_HOST, SMTP_PORT = "smtp.fastmail.com", 465
DRY = os.environ.get("FB_DRY_RUN") == "1"

# The places Traffic Scotland names on our two roads, as they should be
# printed. KEEP IN STEP with TS_PLACES in scripts/fetch-data.mjs: a name
# missing here only means the post says less, never something wrong.
PLACES = {
    "A78": {
        "ardrossan": "Ardrossan", "seamill": "Seamill", "west kilbride": "West Kilbride",
        "hunterston": "Hunterston", "fairlie": "Fairlie", "kelburn": "Kelburn",
        "haylie": "Haylie", "largs": "Largs", "routenburn": "Routenburn",
        "st fillans": "St Fillans", "st phillians": "St Fillans", "ashcraig": "Ashcraig",
        "meigle": "Meigle", "skelmorlie": "Skelmorlie", "wemyss bay": "Wemyss Bay",
        "inverkip": "Inverkip", "greenock": "Greenock",
    },
    "A737": {
        "dalry": "Dalry", "beith": "Beith", "roadhead": "Roadhead", "lochwinnoch": "Lochwinnoch",
        "howwood": "Howwood", "kilbarchan": "Kilbarchan", "johnstone": "Johnstone",
        "linwood": "Linwood",
    },
}
ROAD_NOTE = {"A737": "the Glasgow road beyond Kilbirnie"}


def log(msg):
    print("facebook post: " + msg)


def warn(msg):
    print("::warning::facebook post: " + msg)


def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def save_state(state):
    os.makedirs(os.path.dirname(STATE) or ".", exist_ok=True)
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
        f.write("\n")


def clock(dt):
    """'14:05 on Monday 14 December', in UK time."""
    if TZ is not None:
        local = dt.astimezone(TZ)
        return "%s on %s %d %s" % (local.strftime("%H:%M"), local.strftime("%A"), local.day, local.strftime("%B"))
    utc = dt.astimezone(timezone.utc)
    return "%s UTC on %s %d %s" % (utc.strftime("%H:%M"), utc.strftime("%A"), utc.day, utc.strftime("%B"))


def place_phrase(road, text):
    """'between Meigle and Routenburn', 'at Skelmorlie', or '' when unsure."""
    table = PLACES.get(road)
    if not table or not text:
        return ""
    first = re.split(r"\.\s", text.strip())[0].lower()
    found = []
    for name, shown in table.items():
        m = re.search(r"\b%s\b" % re.escape(name), first)
        if m and shown not in [s for _, s in found]:
            found.append((m.start(), shown))
    found.sort()
    names = [s for _, s in found]
    if len(names) == 1:
        return "at " + names[0]
    if len(names) == 2 and re.search(r"\bbetween\b", first):
        return "between %s and %s" % (names[0], names[1])
    return ""


def headline(road, phrase, word):
    note = ROAD_NOTE.get(road)
    line = "%s %s" % (road, word)
    if phrase:
        line += " " + phrase
    if note:
        line += " (%s)" % note
    return line + "."


def reported_line(created):
    try:
        dt = datetime.fromisoformat(str(created).replace("Z", "+00:00"))
        return "Traffic Scotland reported this at %s." % clock(dt)
    except (TypeError, ValueError):
        return "Reported by Traffic Scotland."


def way(entry):
    """' southbound' when the closure is worded for one direction, else ''.
    The direction comes from the build (fetch-data.mjs, `dir`); 17 Dec 2026."""
    d = str(entry.get("dir") or "")
    return " " + d if d in ("northbound", "southbound", "eastbound", "westbound") else ""


def closure_message(entry):
    return "\n".join([
        headline(entry["road"], entry.get("phrase") or "", "CLOSED" + way(entry)),
        "",
        entry["reported"],
        "",
        "Latest on largs.scot: " + PAGE,
        CREDIT,
    ])


def open_message(entry, now, still_listed):
    first = ("NO LONGER CLOSED, according to Traffic Scotland (checked %s). An incident is still listed there."
             if still_listed else "NOW OPEN, according to Traffic Scotland (checked %s).") % clock(now)
    return "\n".join([
        first,
        "",
        "Earlier: " + headline(entry["road"], entry.get("phrase") or "", "closed" + way(entry)) + " " + entry["reported"],
        "",
        "Latest on largs.scot: " + PAGE,
        CREDIT,
    ])


class GraphError(Exception):
    def __init__(self, summary):
        Exception.__init__(self, summary)
        self.summary = summary


def graph(method, path, fields, token):
    """One call to Meta. Returns the decoded reply; raises GraphError with a
    summary that is safe to print (Meta's own message never holds the token)."""
    headers = {"User-Agent": "largs.scot board (+https://largs.scot; hello@largs.scot)"}
    if method == "GET":
        # A read: the token goes in a header, so it is never in an address.
        headers["Authorization"] = "Bearer " + token
        req = urllib.request.Request(GRAPH + path + "?" + urllib.parse.urlencode(fields), method="GET", headers=headers)
    else:
        body = dict(fields)
        body["access_token"] = token
        req = urllib.request.Request(GRAPH + path, data=urllib.parse.urlencode(body).encode("utf-8"),
                                     method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20, context=ssl.create_default_context()) as res:
            return json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = ""
        try:
            e = json.loads(err.read().decode("utf-8")).get("error", {})
            detail = "code %s: %s" % (e.get("code"), str(e.get("message", ""))[:200])
        except Exception:
            pass
        raise GraphError("HTTP %s %s" % (err.code, detail))
    except Exception as err:
        raise GraphError(type(err).__name__)


def email_failure(state, what, summary, now):
    """Tell the maintainer, at most once every FAIL_EMAIL_HOURS."""
    last = state.get("failEmailAt")
    try:
        if last and (now - datetime.fromisoformat(last)).total_seconds() < FAIL_EMAIL_HOURS * 3600:
            return
    except (TypeError, ValueError):
        pass
    user = os.environ.get("ALERT_SMTP_USER", "").strip()
    pw = "".join(os.environ.get("ALERT_SMTP_PASS", "").split())
    to = os.environ.get("ALERT_TO", "").strip()
    sender = os.environ.get("ALERT_FROM", "").strip() or user
    body = ("The site could not %s on the Largs.scot Facebook Page.\n\n"
            "Facebook said: %s\n\n"
            "It will try again on every build. If the message mentions an access\n"
            "token or a session, the token in the FB_PAGE_TOKEN secret needs to be\n"
            "made again. The website itself is not affected.\n\n"
            "On the site: %s\n" % (what, summary, PAGE))
    if DRY:
        print("----- DRY RUN, failure email not sent -----\n%s-----" % body)
        state["failEmailAt"] = now.isoformat()
        return
    if not (user and pw and to):
        return
    msg = EmailMessage()
    msg["Subject"] = "[largs.scot] Facebook post failed"
    msg["From"] = "largs.scot alerts <%s>" % sender
    msg["To"] = to
    msg["Date"] = formatdate(localtime=False)
    msg["Message-ID"] = make_msgid(domain="largs.scot")
    msg.set_content(body)
    try:
        with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=20, context=ssl.create_default_context()) as s:
            s.login(user, pw)
            s.send_message(msg)
        state["failEmailAt"] = now.isoformat()
    except Exception as err:
        warn("could not email the maintainer about the failure (%s)" % type(err).__name__)


def already_posted(entry, cfg, now):
    """The id of a post on the Page that already says this, or None.

    A build can be cancelled after it has posted and before its memory is
    saved (a push arriving, GitHub dropping the cache). The next build would
    then post the same closure a second time. So before posting, look at the
    Page's last few posts: one made in the last DUPLICATE_HOURS that opens
    with the same headline is adopted instead. The read is of
    published_posts, the Page's own posts only: reading the whole feed
    would need pages_read_user_content, a permission to read what the
    public write there, which this app does not hold and should not. If the Page cannot be read,
    carry on and post: a closure missing is worse than a closure twice."""
    first = closure_message(entry).split("\n")[0]
    try:
        reply = graph("GET", "%s/published_posts" % cfg["page"], {"fields": "id,message,created_time", "limit": "10"}, cfg["token"])
    except GraphError as err:
        warn("could not read the Page to check for an earlier post (%s); posting anyway" % err.summary)
        return None
    for post in reply.get("data") or []:
        message = str(post.get("message") or "")
        try:
            made = datetime.strptime(str(post.get("created_time")), "%Y-%m-%dT%H:%M:%S%z")
        except ValueError:
            continue
        if message.split("\n")[0] == first and (now - made).total_seconds() < DUPLICATE_HOURS * 3600:
            return str(post.get("id") or "") or None
    return None


def publish(entry, cfg, now):
    message = closure_message(entry)
    if DRY:
        print("----- DRY RUN, not posted -----\n%s\n-----" % message)
        return "dry-run"
    earlier = already_posted(entry, cfg, now)
    if earlier:
        log("this closure is already on the Page (a build was cut short after posting); using that post")
        return earlier
    # Words only, no link card (ruling of 17 Dec 2026: the card is too big and
    # reads as selling). The link is in the message text.
    reply = graph("POST", "%s/feed" % cfg["page"], {"message": message}, cfg["token"])
    return str(reply.get("id") or "") or None


def edit(post_id, message, cfg):
    if DRY:
        print("----- DRY RUN, post %s not edited -----\n%s\n-----" % (post_id, message))
        return
    graph("POST", post_id, {"message": message}, cfg["token"])


def token_test(cfg):
    """Make, edit and delete a post that is never published."""
    try:
        graph("GET", "%s/published_posts" % cfg["page"], {"fields": "id", "limit": "1"}, cfg["token"])
        log("token test: Page read")
        made = graph("POST", "%s/feed" % cfg["page"],
                     {"message": "Token test from the largs.scot build. Not published.", "published": "false"},
                     cfg["token"])
        post_id = str(made.get("id") or "")
        if not post_id:
            warn("token test: Facebook gave no post id")
            return
        log("token test: unpublished post made")
        try:
            graph("POST", post_id, {"message": "Token test from the largs.scot build, edited. Not published."}, cfg["token"])
            log("token test: edited")
        finally:
            # Meta's own override: a POST carrying method=delete. The token
            # then travels in the body like every other call here.
            graph("POST", post_id, {"method": "delete"}, cfg["token"])
            log("token test: deleted. Nothing was shown on the Page.")
    except GraphError as err:
        warn("token test FAILED (%s)" % err.summary)


def daily_token_check(cfg, now):
    """On the first build of each day (UTC), make sure the token still works."""
    if DRY:
        return
    day = now.strftime("%Y-%m-%d")
    seen = load_json(TOKEN_STATE)
    if isinstance(seen, dict) and seen.get("day") == day:
        return
    ok = True
    try:
        graph("GET", "%s/published_posts" % cfg["page"], {"fields": "id", "limit": "1"}, cfg["token"])
    except GraphError as err:
        parts = err.summary.split()
        refused = len(parts) > 1 and parts[0] == "HTTP" and parts[1].isdigit() and 400 <= int(parts[1]) < 500
        if not refused:
            warn("daily token check could not get an answer from Facebook (%s); it will be tried on the next build"
                 % err.summary)
            return
        ok = False
        warn("daily token check FAILED (%s)" % err.summary)
        email_failure({}, "use its access token", err.summary, now)
    else:
        log("daily token check passed")
    try:
        os.makedirs(os.path.dirname(TOKEN_STATE) or ".", exist_ok=True)
        with open(TOKEN_STATE, "w", encoding="utf-8") as f:
            json.dump({"day": day, "ok": ok}, f)
            f.write("\n")
    except OSError:
        warn("could not remember today's token check; it will run again on the next build")


def main():
    cfg = {"page": os.environ.get("FB_PAGE_ID", "").strip(),
           "token": "".join(os.environ.get("FB_PAGE_TOKEN", "").split())}
    if not DRY and not (cfg["page"] and cfg["token"]):
        log("not set up (FB_PAGE_ID and FB_PAGE_TOKEN are needed); nothing done")
        return
    if not DRY and not cfg["page"].isdigit():
        warn("FB_PAGE_ID is not a number; nothing done")
        return

    if os.environ.get("FB_TEST") == "true":
        if DRY:
            log("token test skipped in a dry run")
        else:
            token_test(cfg)
        return

    daily_token_check(cfg, datetime.now(timezone.utc))

    today = load_json(DATA)
    trunk = (today or {}).get("trunk")
    if not isinstance(trunk, dict) or trunk.get("ok") is not True or not isinstance(trunk.get("items"), list):
        log("this build did not read Traffic Scotland; nothing posted, nothing changed")
        return
    current = {str(i["id"]): i for i in trunk["items"] if isinstance(i, dict) and i.get("id")}
    closed_now = {k: v for k, v in current.items() if v.get("closed")}
    now = datetime.now(timezone.utc)

    state = load_json(STATE)
    if not isinstance(state, dict) or state.get("schema") != SCHEMA or not isinstance(state.get("closures"), dict):
        closures = {k: {"road": v.get("road"), "post": None, "missing": 0} for k, v in closed_now.items()}
        save_state({"schema": SCHEMA, "closures": closures})
        log("no memory of earlier builds; noted %d current closure(s) without posting. "
            "A post made before the memory was lost will not be edited when its road reopens." % len(closures))
        return
    closures = state["closures"]
    posted = edited = 0

    # New closures: post them.
    for key, item in closed_now.items():
        old = closures.get(key)
        if old is not None:
            old["missing"] = 0
            if old.get("post") or old.get("post") is None and not old.get("retry"):
                continue  # already posted, or noted quietly on a first run
        road = item.get("road") or "Trunk road"
        entry = {"road": road, "phrase": place_phrase(road, item.get("text") or ""), "dir": str(item.get("dir") or ""),
                 "reported": reported_line(item.get("created")), "post": None, "missing": 0, "retry": True}
        try:
            post_id = publish(entry, cfg, now)
        except GraphError as err:
            warn("could not post the %s closure (%s); it will be tried again" % (road, err.summary))
            email_failure(state, "post a closure", err.summary, now)
            closures[key] = entry
            continue
        if not post_id:
            warn("Facebook accepted the %s closure but gave no post id; it will be tried again" % road)
            closures[key] = entry
            continue
        entry["post"] = post_id
        entry.pop("retry", None)
        closures[key] = entry
        posted += 1
        if not entry["phrase"]:
            log("the %s closure was posted without a place: its sentence names none this script knows" % road)

    # Closures we know about that are no longer closures.
    for key in [k for k in closures if k not in closed_now]:
        old = closures[key]
        still_listed = key in current           # listed, but no longer closed
        if not still_listed:
            old["missing"] = int(old.get("missing") or 0) + 1
            if old["missing"] < CLEAR_AFTER:
                continue
        if not old.get("post"):
            del closures[key]                    # never posted: nothing to correct
            continue
        try:
            edit(old["post"], open_message(old, now, still_listed), cfg)
        except GraphError as err:
            warn("could not mark the %s post as open (%s); it will be tried again" % (old.get("road"), err.summary))
            email_failure(state, "mark a closure as open again", err.summary, now)
            old["missing"] = CLEAR_AFTER - 1
            continue
        del closures[key]
        edited += 1

    save_state(state)
    log("%d closure(s) now, %d remembered, %d posted, %d marked open%s"
        % (len(closed_now), len(closures), posted, edited, " (dry run)" if DRY else ""))


if __name__ == "__main__":
    try:
        main()
    except Exception as err:
        warn("stopped unexpectedly (%s); the build carries on" % type(err).__name__)
    sys.exit(0)
