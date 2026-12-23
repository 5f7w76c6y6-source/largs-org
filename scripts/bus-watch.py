#!/usr/bin/env python3
"""Bus watch: has an operator changed something the timetable data cannot say?

The Buses page shows the operators' registered timetables, from their open
data. A temporary timetable brought in at short notice never reaches that
data: on 19 December 2026 the page was still showing the 40's normal times
eight weeks after Shuttle Buses put a temporary timetable in force. Nobody
publishes a feed of such changes, so this reads the operators' own pages
once a night and says when one has changed.

WHAT IT READS
  McGill's      their service updates page. Each update has a title, dates
                and a list of affected routes. Only updates that name one of
                our routes, or a place on them, are looked at.
  Shuttle Buses the pages for the 40 and the 50. Their notices are a
                sentence on the page and the timetable is a picture, so the
                watch notes the page's own wording (the lines that are not
                also on their timetables index, which drops the menu and
                footer) and which pictures it shows. It cannot read the
                times in a picture; it can say the picture has changed.
                Also the date their open data was last issued, because a
                new issue means the times on our page have changed.

IT CHANGES NOTHING ON THE SITE. It compares tonight's reading with
data/bus-watch.json, the reading a person last looked at and accepted. If
they differ it prints what differs and exits non-zero, which turns the run
red and makes GitHub email the owner. A person then reads the operator's
page, decides whether src/_data/busnotices.json needs a notice added,
changed or ended, and accepts the new reading:

    python3 scripts/bus-watch.py --accept

and commits data/bus-watch.json. The alarm repeats nightly until then.

IT ALSO EMAILS THE REPORT (23 Dec 2026). GitHub's email says only that the
job failed, and shows the report only to someone signed in to GitHub. So
when something needs a look, or no page could be read at all, the report is
sent to the maintainer with the ALERT_ settings that scripts/incident-alert.py
uses (ALERT_SMTP_USER, ALERT_SMTP_PASS, ALERT_TO, optional ALERT_FROM).
Without them, or if sending fails, nothing else changes. BUS_WATCH_DRY=1
prints the email instead of sending it.

    python3 scripts/bus-watch.py           compare, as the nightly run does
    python3 scripts/bus-watch.py --show    print tonight's reading, compare nothing
    python3 scripts/bus-watch.py --accept  save tonight's reading as the one accepted

MANNERS. One request per page, a pause between requests, once a night, with
a User-Agent that says who we are. Each site's robots.txt is read first on
every run and obeyed: a page it disallows is not read, and the report says
so. (19 Dec 2026: Shuttle Buses' robots.txt allows these pages; McGill's
has no robots.txt.) A site that cannot be reached is weather, not an alarm.

WHAT IT DOES NOT SEE. Stagecoach's updates page shows nothing until a
visitor picks a location, so it is not read. Changes are seen within a day,
not within minutes. A notice an operator posts only on social media is not
seen at all.
"""
import datetime
import hashlib
import html
import json
import os
import re
import smtplib
import ssl
import sys
import time
import urllib.error
import urllib.request
import urllib.robotparser
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from urllib.parse import urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SEEN = os.environ.get('BUS_WATCH_FILE') or os.path.join(ROOT, 'data', 'bus-watch.json')
SCHEMA = 1

UA_NAME = 'largs.scot board'
UA = {'User-Agent': UA_NAME + ' (+https://largs.scot; hello@largs.scot)'}
PAUSE = 2.0
TIMEOUT = 40

# The maintainer's email (23 Dec 2026): the same account and app password as
# scripts/incident-alert.py.
SMTP_HOST, SMTP_PORT = 'smtp.fastmail.com', 465
WHAT_TO_DO = """What to do:
- Read the operator's page (the link under each line above).
- If the Buses page needs a notice added, changed or ended, that is src/_data/busnotices.json.
- Then accept tonight's reading, so the alarm stops: in Terminal, in the largs-org folder, python3 scripts/bus-watch.py --accept, then commit data/bus-watch.json.
Pasting this email into Claude in the largs.scot project is enough for the change to be written.

This email, and GitHub's, come every night until the new reading is accepted."""
BLIND = """None of the operators' pages could be read tonight, so nothing was checked. Usually a site was down for a while and tomorrow night's check will be normal. If this comes several nights running, a site may have changed how it is built."""

# McGill's: the routes the Buses page shows, and the places on them.
MCGILLS_UPDATES = 'https://www.mcgillsbuses.co.uk/service-updates'
MCGILLS_ROUTES = {'901', '906', '906X', '904', '905', '576', '578'}
# A place, not a street named after one: "Inverkip Road" is in Greenock.
MCGILLS_PLACES = re.compile(r'\b(Largs|Skelmorlie|Wemyss Bay|Inverkip|Fairlie|A78)\b(?!\s+(?:Road|Rd|Street|St|Avenue|Drive|Place|Terrace|Lane|Crescent)\b)', re.I)

# Shuttle Buses: the index (for the menu and footer every page shares) and
# one page per service we show.
SHUTTLE_INDEX = 'https://www.shuttlebuses.co.uk/timetables'
SHUTTLE_PAGES = {
    '40': 'https://www.shuttlebuses.co.uk/service-40',
    '50': 'https://www.shuttlebuses.co.uk/service-50',
}
SHUTTLE_PICTURE = re.compile(r'static\.wixstatic\.com/media/([A-Za-z0-9_~.\-]+?\.(?:jpe?g|png|webp|gif))', re.I)
# Their open data, the same file the build reads. Only its headers are
# asked for here: when it was last issued, and how big it is.
SHUTTLE_FEED = 'https://data.discoverpassenger.com/operator/shuttlebuses/dataset/current/download/txc'

# For tests: a folder of saved pages to read in place of the network. The
# file for a URL is its sha1; see page_file().
OFFLINE = os.environ.get('BUS_WATCH_PAGES')

_last_request = [0.0]
_robots = {}


def page_file(url):
    return os.path.join(OFFLINE, hashlib.sha1(url.encode('utf-8')).hexdigest())


def fetch(url, method='GET'):
    """Returns (status, body, headers). status 0 means no answer."""
    if OFFLINE:
        path = page_file(url) + ('.head' if method == 'HEAD' else '')
        if not os.path.isfile(path):
            return 404, '', {}
        raw = open(path, encoding='utf-8').read()
        if raw.startswith('STATUS '):
            return int(raw.split()[1]), '', {}
        if method == 'HEAD':
            return 200, '', json.loads(raw)
        return 200, raw, {}
    last = 0
    for attempt in (1, 2):
        wait = PAUSE - (time.time() - _last_request[0])
        if wait > 0:
            time.sleep(wait)
        _last_request[0] = time.time()
        try:
            req = urllib.request.Request(url, headers=UA, method=method)
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                body = '' if method == 'HEAD' else r.read().decode('utf-8', 'replace')
                return r.status, body, {k.lower(): v for k, v in r.headers.items()}
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404, 405, 410):
                return e.code, '', {}
            last = e.code
        except Exception:
            last = 0
        if attempt == 1:
            time.sleep(PAUSE * 2)
    return last, '', {}


def allowed(url):
    """True, False, or None when the site's robots.txt could not be read.

    No robots.txt (404, 410) means nothing is asked of us. 401 or 403 on
    robots.txt is taken, as is usual, to mean keep out."""
    parts = urlparse(url)
    host = parts.scheme + '://' + parts.netloc
    if host not in _robots:
        status, body, _ = fetch(host + '/robots.txt')
        if status in (404, 410):
            _robots[host] = True
        elif status in (401, 403):
            _robots[host] = False
        elif status == 200:
            rp = urllib.robotparser.RobotFileParser()
            rp.parse(body.splitlines())
            _robots[host] = rp
        else:
            _robots[host] = None
    rule = _robots[host]
    if rule is None or rule is True or rule is False:
        return rule
    return rule.can_fetch(UA_NAME, url)


def read(url, unreadable):
    """The page's HTML, or None with a line added to `unreadable`."""
    ok = allowed(url)
    if ok is None:
        unreadable.append('robots.txt for %s could not be read, so the page was left alone\n    %s' % (urlparse(url).netloc, url))
        return None
    if ok is False:
        unreadable.append('robots.txt asks programs not to read this page, so it was not read\n    %s' % url)
        return None
    status, body, _ = fetch(url)
    if status != 200 or not body:
        unreadable.append('%s\n    %s' % ('no answer' if status == 0 else 'HTTP %d' % status, url))
        return None
    return body


def words(raw):
    """The words a visitor would read, on one line."""
    raw = re.sub(r'(?is)<(script|style|noscript|svg)\b.*?</\1>', ' ', raw)
    raw = re.sub(r'(?s)<!--.*?-->', ' ', raw)
    raw = re.sub(r'(?s)<[^>]+>', ' ', raw)
    return re.sub(r'\s+', ' ', html.unescape(raw)).strip()


def lines_of(raw):
    """The same words as separate lines, one per block of the page, in order,
    each once."""
    raw = re.sub(r'(?is)<(script|style|noscript|svg)\b.*?</\1>', ' ', raw)
    raw = re.sub(r'(?s)<!--.*?-->', ' ', raw)
    raw = re.sub(r'(?i)</(p|div|h[1-6]|li|section|header|footer|nav|span|a|button|title)>|<br\s*/?>', '\n', raw)
    raw = re.sub(r'(?s)<[^>]+>', ' ', raw)
    out, had = [], set()
    for line in raw.split('\n'):
        line = re.sub(r'\s+', ' ', html.unescape(line)).strip()
        if len(line) > 1 and line not in had:
            had.add(line)
            out.append(line)
    return out


def mcgills_updates(raw):
    """{id: {title, dates, routes, text}} for the updates that touch us, or
    None if the page no longer looks like their updates page."""
    chunks = re.split(r'(?i)<div class="disruption-item\b', raw)[1:]
    if not chunks and 'disruption' not in raw.lower():
        return None
    found = {}
    for chunk in chunks:
        m = re.search(r'(?is)<h3 class="disruption-item__title"[^>]*\bid="([^"]+)"[^>]*>(.*?)</h3>', chunk)
        if not m:
            continue
        ident, title = m.group(1), words(m.group(2))
        d = re.search(r'(?is)<p class="disruption-item__meta"[^>]*>(.*?)</p>', chunk)
        dates = words(d.group(1)) if d else ''
        # The update's own words end at its closing </div>. Without that
        # cut the last update on the page swallowed the footer, which
        # lists every route McGill's run (seen 19 Dec 2026).
        if '<ul' in chunk and '</ul>' in chunk:
            head, rest = chunk.split('</ul>', 1)
        else:
            head, rest = '', chunk.split('</h3>', 1)[-1]
        rest = rest.split('</div>', 1)[0]
        routes = sorted(set(re.findall(r'data-name="([^"]+)"', head)))
        text = words(rest)
        if dates and text.startswith(dates):
            text = text[len(dates):].strip()
        ours = sorted(MCGILLS_ROUTES & set(routes))
        if not ours and not MCGILLS_PLACES.search(title + ' ' + text):
            continue
        found[ident] = {'title': title, 'dates': dates, 'routes': ours, 'text': text}
    return found


def shuttle_page(raw, index_raw):
    """What is on a service page and not on the index: its own wording and
    its own pictures."""
    common = set(lines_of(index_raw))
    index_pictures = set(SHUTTLE_PICTURE.findall(index_raw))
    own = [l for l in lines_of(raw) if l not in common]
    pictures = []
    for p in SHUTTLE_PICTURE.findall(raw):
        if p not in index_pictures and p not in pictures:
            pictures.append(p)
    return {'lines': own, 'pictures': pictures}


def reading():
    """Tonight's reading, and what could not be read."""
    unreadable = []
    now = {'mcgills': None, 'shuttle': {}, 'feed': None}

    raw = read(MCGILLS_UPDATES, unreadable)
    if raw is not None:
        found = mcgills_updates(raw)
        if found is None:
            unreadable.append("McGill's updates page no longer has the layout this reads; the script needs a look\n    " + MCGILLS_UPDATES)
        else:
            now['mcgills'] = found

    index_raw = read(SHUTTLE_INDEX, unreadable)
    for route, url in SHUTTLE_PAGES.items():
        if index_raw is None:
            break
        raw = read(url, unreadable)
        if raw is None:
            continue
        page = shuttle_page(raw, index_raw)
        if not page['lines'] and not page['pictures']:
            unreadable.append('the %s page came back with nothing of its own on it; the script needs a look\n    %s' % (route, url))
            continue
        now['shuttle'][route] = page

    if allowed(SHUTTLE_FEED):
        status, _, headers = fetch(SHUTTLE_FEED, 'HEAD')
        if status == 200:
            issued = {k: headers[k] for k in ('last-modified', 'content-length', 'etag') if headers.get(k)}
            if issued:
                now['feed'] = issued
    return now, unreadable


def compare(seen, now):
    """Lines for a person: what differs between the accepted reading and tonight's."""
    out = []
    if now['mcgills'] is not None:
        old = seen.get('mcgills') or {}
        for ident, u in now['mcgills'].items():
            what = ', '.join(u['routes']) or 'a place on our routes'
            if ident not in old:
                out.append("NEW from McGill's (%s): \"%s\", %s\n    %s\n    %s" % (what, u['title'], u['dates'] or 'no dates given', u['text'][:300], MCGILLS_UPDATES))
            else:
                changed = [k for k in ('title', 'dates', 'routes', 'text') if old[ident].get(k) != u[k]]
                if changed:
                    detail = '; '.join('%s was "%s", now "%s"' % (k, str(old[ident].get(k))[:120], str(u[k])[:120]) for k in changed)
                    out.append("CHANGED by McGill's (%s): \"%s\"\n    %s\n    %s" % (what, u['title'], detail, MCGILLS_UPDATES))
        for ident, u in old.items():
            if ident not in now['mcgills']:
                out.append("GONE from McGill's updates: \"%s\" (%s). If the Buses page carries a notice for it, it may be time to end it.\n    %s" % (u.get('title'), u.get('dates') or 'no dates', MCGILLS_UPDATES))
    for route, page in now['shuttle'].items():
        old = (seen.get('shuttle') or {}).get(route)
        url = SHUTTLE_PAGES[route]
        if old is None:
            out.append('The %s page has not been accepted before.\n    %s' % (route, url))
            continue
        added = [l for l in page['lines'] if l not in (old.get('lines') or [])]
        removed = [l for l in (old.get('lines') or []) if l not in page['lines']]
        for l in added:
            out.append('NEW WORDING on Shuttle Buses\' %s page: "%s"\n    %s' % (route, l[:300], url))
        for l in removed:
            out.append('WORDING GONE from Shuttle Buses\' %s page: "%s". If the Buses page carries a notice for it, it may be time to end it.\n    %s' % (route, l[:300], url))
        if sorted(page['pictures']) != sorted(old.get('pictures') or []):
            out.append('TIMETABLE PICTURE CHANGED on Shuttle Buses\' %s page (%d before, %d now). The times in it cannot be read by this script.\n    %s' % (route, len(old.get('pictures') or []), len(page['pictures']), url))
    if now['feed'] is not None and seen.get('feed') and now['feed'] != seen['feed']:
        out.append('Shuttle Buses have issued their open data again, so the 40 and 50 times on the Buses page may have changed. Check them against the notice there.\n    was %s\n    now %s' % (json.dumps(seen['feed'], sort_keys=True), json.dumps(now['feed'], sort_keys=True)))
    return out


def show(now):
    out = []
    if now['mcgills'] is None:
        out.append("McGill's updates: not read")
    else:
        out.append("McGill's updates that touch our routes: %d" % len(now['mcgills']))
        for u in now['mcgills'].values():
            out.append('  - "%s", %s, routes %s\n      %s' % (u['title'], u['dates'] or 'no dates', ', '.join(u['routes']) or 'none of ours named', u['text'][:200]))
    for route in SHUTTLE_PAGES:
        page = now['shuttle'].get(route)
        if page is None:
            out.append('Shuttle Buses %s page: not read' % route)
            continue
        out.append('Shuttle Buses %s page: %d line(s) of its own, %d picture(s)' % (route, len(page['lines']), len(page['pictures'])))
        for l in page['lines']:
            out.append('  - ' + l[:200])
    out.append('Shuttle Buses open data: %s' % (json.dumps(now['feed'], sort_keys=True) if now['feed'] else 'issue date not given'))
    return out


def email(subject, today, report, guide):
    """Send the night's report to the maintainer. Never raises."""
    body = ('The nightly check of the bus operators\' own pages, ' + today + ':\n\n'
            + report + '\n\n' + guide + '\n\n--\n'
            'Sent by largs.scot\'s nightly check to its maintainer only. Nothing on the site was changed.\n')
    subject = '[largs.scot] Buses: ' + subject
    if os.environ.get('BUS_WATCH_DRY'):
        print('\n----- DRY RUN, not sent -----\nSubject: %s\n\n%s-----' % (subject, body))
        return
    user = os.environ.get('ALERT_SMTP_USER', '').strip()
    pw = ''.join(os.environ.get('ALERT_SMTP_PASS', '').split())
    to = os.environ.get('ALERT_TO', '').strip()
    if not (user and pw and to):
        print('\n(no email sent: ALERT_SMTP_USER, ALERT_SMTP_PASS and ALERT_TO are not all set here)')
        return
    sender = os.environ.get('ALERT_FROM', '').strip() or user
    msg = EmailMessage()
    msg['Subject'] = subject
    msg['From'] = 'largs.scot alerts <%s>' % sender
    msg['To'] = to
    msg['Date'] = formatdate(localtime=False)
    msg['Message-ID'] = make_msgid(domain='largs.scot')
    msg.set_content(body)
    try:
        with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=20, context=ssl.create_default_context()) as s:
            s.login(user, pw)
            s.send_message(msg)
        print('\n(the report was emailed to the maintainer)')
    except Exception as err:
        code = getattr(err, 'smtp_code', None)
        print('\n(could not email the report: %s%s)' % (type(err).__name__, ' %s' % code if isinstance(code, int) else ''))


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ''
    if mode not in ('', '--show', '--accept'):
        print(__doc__)
        sys.exit(64)
    today = datetime.date.today().isoformat()
    now, unreadable = reading()
    read_any = now['mcgills'] is not None or bool(now['shuttle'])

    if mode == '--show':
        print('\n'.join(['Bus watch, %s: tonight\'s reading' % today] + show(now)))
        if unreadable:
            print('\nCould not be read:\n' + '\n'.join('  ' + u for u in unreadable))
        return

    seen = {}
    if os.path.isfile(SEEN):
        with open(SEEN, encoding='utf-8') as f:
            seen = json.load(f)

    if mode == '--accept':
        if now['mcgills'] is None or len(now['shuttle']) != len(SHUTTLE_PAGES):
            print('REFUSED: not every page could be read, so there is no complete reading to accept. Nothing was saved.')
            for u in unreadable:
                print('  ' + u)
            sys.exit(2)
        keep = {
            '_comment': 'Read by scripts/bus-watch.py, which explains it. This is the reading of the operators\' own pages that a person last looked at and accepted. Do not edit by hand: run python3 scripts/bus-watch.py --accept and commit the result.',
            'schema': SCHEMA,
            'accepted': today,
            'mcgills': now['mcgills'],
            'shuttle': now['shuttle'],
            'feed': now['feed'] if now['feed'] is not None else seen.get('feed'),
        }
        os.makedirs(os.path.dirname(SEEN), exist_ok=True)
        with open(SEEN, 'w', encoding='utf-8') as f:
            json.dump(keep, f, indent=2, ensure_ascii=False, sort_keys=True)
            f.write('\n')
        print('\n'.join(['Accepted, %s. Saved to data/bus-watch.json: commit it.' % today] + show(now)))
        return

    if not seen or seen.get('schema') != SCHEMA:
        print('No accepted reading yet (data/bus-watch.json). Run: python3 scripts/bus-watch.py --accept')
        sys.exit(2)

    attention = compare(seen, now)
    out = ['Bus watch, %s: compared with the reading accepted on %s.' % (today, seen.get('accepted') or 'an unknown date')]
    if attention:
        out += ['', 'NEEDS A LOOK:'] + ['  ' + a for a in attention]
        out += ['', 'When you have read the operator\'s page and dealt with it: python3 scripts/bus-watch.py --accept, then commit data/bus-watch.json.']
    if unreadable:
        out += ['', 'Could not be read tonight:'] + ['  ' + u for u in unreadable]
    if not attention and not unreadable:
        out.append('Nothing new, changed or gone.')
    report = '\n'.join(out)
    print(report)

    summary = os.environ.get('GITHUB_STEP_SUMMARY')
    if summary:
        with open(summary, 'a', encoding='utf-8') as f:
            f.write('```\n' + report + '\n```\n')

    if attention:
        first = attention[0].split('\n')[0]
        if len(first) > 110:
            first = first[:109].rstrip() + '…'
        more = len(attention) - 1
        email(first + (' (and %d more)' % more if more else ''), today, report, WHAT_TO_DO)
        sys.exit(1)
    # One page failing is weather; every page failing means we are blind.
    if not read_any:
        print('\nNo page could be read at all, so nothing was checked.')
        email("could not read the operators' pages tonight", today, report, BLIND)
        sys.exit(2)


if __name__ == '__main__':
    main()
