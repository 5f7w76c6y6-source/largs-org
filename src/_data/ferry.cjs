/* The Cumbrae ferry tile's headline frequency, chosen by date so the
   board flips between CalMac's summer and winter timetables on its own.

   WHY A FILE AND NOT A SENTENCE IN THE TEMPLATE. The sentence was hand-
   written ("Usually every 20 min") with a comment saying RE-CHECK BEFORE
   19 OCT 2026. Nobody did until 3 November: the board told the town the
   summer frequency for two weeks of the winter timetable. A date-bounded
   table makes the switch automatic and, when the table runs out, says so
   rather than carrying the last figure forward — the same discipline as
   events' `until` and the civic band's `expires`.

   Each period is read off CalMac's published timetable PDF for the
   Largs–Cumbrae Slip route; `figure` is the headline, `detail` the
   honest qualifier, `source` the document and its date. Add next year's
   periods as CalMac publishes them (summer usually in March, winter in
   September). The route page always has the current PDF:
   https://www.calmac.co.uk/en-gb/route-information/largs-cumbrae-slip-millport/ */

const PERIODS = [
  {
    from: "2026-03-27", to: "2026-10-18",
    figure: "Usually every 20 min",
    detail: "summer timetable",
    source: "CalMac summer 2026 timetable (PDF of 26 Mar 2026): every 20 minutes 09:30–19:30 Mon–Sat, from 10:00 Sundays; sparser early and late.",
  },
  {
    from: "2026-10-19", to: "2027-03-25",
    figure: "Usually every 40 min",
    // `detail` is two or three words, no more: the tile row is as tall as
    // its tallest tile, and a long line here left Weather and Tides half
    // empty (10 Nov 2026). First and last sailings are kept in `hours`,
    // which the tile does not print; the timetable link has them.
    detail: "winter timetable",
    hours: "first 06:35, last 20:10 from Largs (Sun from 08:15)",
    source: "CalMac winter 2026/27 timetable (PDF of 2 Nov 2026): Largs departures mostly 34–40 minutes apart, one 60-minute gap after 13:40; no sailings 25 Dec and 1 Jan; Sunday timetable on 26 Dec and 2 Jan.",
    // THE FERRY PAGE (/ferry/). Every time below is read off CalMac's
    // winter 2026/27 timetable PDF ("Last Updated: 12/11/2026"), checked
    // 1 Dec 2026. Nothing is interpolated. When CalMac reissue the PDF,
    // re-read all of it and change `checked`. A period without `times`
    // makes the page say its copy has run out and link to CalMac.
    name: "Winter 2026/27",
    pdf: "https://www.calmac.co.uk/media/h4bnukbk/wtt-07-largs-cumbrae-12-11.pdf",
    pdfUpdated: "2026-11-12",
    checked: "2026-12-01",
    // Not stated by CalMac; every row of the PDF arrives ten minutes after it leaves.
    crossing: 10,
    times: {
      weekday: {
        largs: ["06:35","07:09","07:43","08:17","09:00","09:40","10:20","11:00","11:40","12:20","13:00","13:40","14:40","15:19","15:53","16:27","17:01","17:35","18:10","18:50","19:30","20:10"],
        slip:  ["06:52","07:26","08:00","08:34","09:20","10:00","10:40","11:20","12:00","12:40","13:20","14:00","15:00","15:36","16:10","16:44","17:18","17:52","18:30","19:10","19:50","20:30"],
      },
      sunday: {
        largs: ["08:15","09:00","09:40","10:20","11:00","11:40","12:20","13:00","13:40","14:40","15:19","15:53","16:27","17:01","17:35","18:10","18:50","19:30","20:10"],
        slip:  ["08:35","09:20","10:00","10:40","11:20","12:00","12:40","13:20","14:00","15:00","15:36","16:10","16:44","17:18","17:52","18:30","19:10","19:50","20:30"],
      },
    },
    noService: ["2026-12-25", "2027-01-01"],
    sundayOn: ["2026-12-26", "2027-01-02"],
    reducedVehicles: ["2026-12-03", "2027-01-15", "2027-02-04", "2027-03-09"],
    fares: {
      validUntil: "2027-03-25",
      people: [
        ["Adult", "£2.30", "£4.60"],
        ["Child", "£1.15", "£2.30"],
        ["Adult with SPT concession card", "£1.15", "£2.30"],
        ["Pedal cycle", "Free", "Free"],
      ],
      vehicles: [
        ["Car", "£8.70", "£17.40"],
        ["Motorcycle", "£4.35", "£8.70"],
        ["Motorhome or caravan under 6 m", "£8.70", "£17.40"],
      ],
    },
  },
];

module.exports = () => {
  // Largs wall-clock date, so the flip happens at local midnight and not
  // an hour out either side of the clock change.
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date()).reduce((o, x) => (o[x.type] = x.value, o), {});
  const today = `${p.year}-${p.month}-${p.day}`;
  const current = PERIODS.find((x) => x.from <= today && today <= x.to) || null;
  const last = PERIODS[PERIODS.length - 1];
  return current
    ? { ok: true, ...current, today }
    : {
        ok: false, today,
        figure: "See timetable",
        detail: `this site's copy of the timetable runs out on ${last.to} — check CalMac`,
        source: null,
      };
};
