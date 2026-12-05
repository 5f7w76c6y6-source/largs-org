/* Local offers: what businesses in the town directory are offering, each
 * with an end date. Page: src/offers.njk (/offers/). Started 5 Dec 2026,
 * when Largs Thai Massage sent the first one.
 *
 * THE RULES (Ian, 5 Dec 2026)
 *   - Only a business already in the town directory, and one offer each at
 *     a time. Free, and in alphabetical order by business: no position can
 *     be bought, as everywhere else on the site.
 *   - Every offer has an end date (`until`, the last day it runs). The day
 *     after, it is off the page by itself: the date is read in Largs at
 *     build time and the site is rebuilt every 15 minutes.
 *   - `offer` is the site's own plain sentence, not the business's patter.
 *   - A poster is welcome. It is shown in the same fixed square for
 *     everyone and opens full screen. It must agree with `offer`,
 *     `normally` and `until`; if it does not, ask the business which is
 *     right before it goes up. With a poster the logo is not shown.
 *   - Offers live on this page only. Directory entries do not carry them.
 *   - Nothing here appears on the council pages.
 *
 * FIELDS
 *   business   name, exactly as in the directory
 *   offer      one plain sentence                        (required)
 *   normally   "Normally £110."                          (optional)
 *   until      "YYYY-MM-DD", the last day                (required)
 *   how        how to take it up, one sentence           (optional)
 *   where, phone                                         (optional)
 *   url, urlLabel   their own link, e.g. "Book online"   (optional)
 *   dir        their directory page, "/directory/<slug>/" (required)
 *   poster     "/assets/img/offer-<name>.jpg", 1000px on the long side
 *   posterW, posterH   its size in pixels (needed with poster)
 *   logo       "/assets/img/logo-<name>.*", used only without a poster
 *   added      the day it went up, for the record
 *
 * A missing required field, a bad date or two live offers from one business
 * stops the build, so a mistake cannot reach the site.
 *
 * To see the page on another day:  OFFERS_TODAY=2027-02-01 npx @11ty/eleventy
 */
const OFFERS = [
  {
    business: "Largs Thai Massage & Wellness",
    offer: "Couples massage, 60 minutes for two, for £100.",
    normally: "Normally £110.",
    until: "2027-01-31",
    how: "Book online, or call, text or WhatsApp.",
    where: "43 Nelson Street, KA30 9AA",
    phone: "07983 730089",
    url: "https://book.heygoldie.com/LargsThaiMassage",
    urlLabel: "Book online",
    dir: "/directory/health-and-wellbeing/",
    poster: "/assets/img/offer-largs-thai-massage.jpg",
    posterW: 1000,
    posterH: 1000,
    added: "2026-12-05",
  },
];

function largsToday() {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

module.exports = function () {
  const pretend = process.env.OFFERS_TODAY;
  if (pretend && !DAY.test(pretend)) throw new Error("offers.cjs: OFFERS_TODAY must be YYYY-MM-DD.");
  const today = pretend || largsToday();

  for (const o of OFFERS) {
    const who = o.business || "(no business name)";
    for (const f of ["business", "offer", "until", "dir"]) {
      if (!o[f]) throw new Error(`offers.cjs: "${who}" has no ${f}.`);
    }
    if (!DAY.test(o.until) || isNaN(Date.parse(o.until + "T12:00:00Z"))) {
      throw new Error(`offers.cjs: "${who}" has a bad until date: ${o.until}`);
    }
    if (o.poster && !(o.posterW > 0 && o.posterH > 0)) {
      throw new Error(`offers.cjs: "${who}" has a poster but no posterW and posterH.`);
    }
  }

  const live = OFFERS.filter((o) => o.until >= today)
    .sort((a, b) => a.business.localeCompare(b.business, "en", { sensitivity: "base" }));
  const seen = new Set();
  for (const o of live) {
    if (seen.has(o.business)) throw new Error(`offers.cjs: "${o.business}" has two live offers; one each.`);
    seen.add(o.business);
  }

  return { live, today, pretend: !!pretend, anyPoster: live.some((o) => o.poster) };
};
