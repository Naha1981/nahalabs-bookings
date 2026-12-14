// Wall-clock conversion has to survive a daylight-saving change: the offset a
// zone uses depends on the instant, so a booking at 01:30 on the day the clocks
// move is not the same number of hours from UTC as 13:30 that afternoon.
import test from "node:test";
import assert from "node:assert/strict";
import { startTs, offsetAt, tzOffsetMinutes, whenIn, tzOk } from "../functions/_lib.js";

const wall = (ts, tz) => {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(ts));
  const get = (t) => p.find((x) => x.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}`;
};

const at = (iso) => Date.parse(iso);

test("a wall clock round-trips through startTs in every zone tested", () => {
  const zones = ["Africa/Johannesburg", "Europe/London", "America/New_York", "Australia/Sydney", "Asia/Kolkata", "America/Santiago", "Pacific/Auckland"];
  const dates = ["2027-01-15", "2027-03-28", "2027-04-04", "2027-06-15", "2027-10-31", "2027-11-07", "2027-12-20"];
  for (const tz of zones) {
    for (const date of dates) {
      for (const minutes of [9 * 60, 9 * 60 + 30, 13 * 60, 17 * 60]) {
        const ts = startTs(date, minutes, tz);
        const expected = `${date} ${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
        assert.equal(wall(ts, tz), expected, `${tz} ${expected}`);
      }
    }
  }
});

test("New York: the hour before a spring-forward is still the old offset", () => {
  // 2027-03-14, clocks go 02:00 EST -> 03:00 EDT.
  assert.equal(startTs("2027-03-14", 60, "America/New_York"), at("2027-03-14T06:00:00Z")); // 01:00 EST
  assert.equal(startTs("2027-03-14", 9 * 60, "America/New_York"), at("2027-03-14T13:00:00Z")); // 09:00 EDT
});

test("New York: the hour before a fall-back is still the old offset", () => {
  // 2027-11-07, clocks go 02:00 EDT -> 01:00 EST.
  assert.equal(startTs("2027-11-07", 90, "America/New_York"), at("2027-11-07T05:30:00Z")); // 01:30 EDT
  assert.equal(startTs("2027-11-07", 13 * 60, "America/New_York"), at("2027-11-07T18:00:00Z")); // 13:00 EST
});

test("London and Sydney shift on their own dates", () => {
  // 2027-03-28 01:00 GMT -> 02:00 BST
  assert.equal(startTs("2027-03-28", 30, "Europe/London"), at("2027-03-28T00:30:00Z"));
  // 2027-10-31 02:00 BST -> 01:00 GMT
  assert.equal(startTs("2027-10-31", 90, "Europe/London"), at("2027-10-31T00:30:00Z"));
  // 2027-04-04 03:00 AEDT -> 02:00 AEST
  assert.equal(startTs("2027-04-04", 150, "Australia/Sydney"), at("2027-04-03T15:30:00Z"));
});

test("half-hour zones keep their half hour", () => {
  assert.equal(offsetAt("Asia/Kolkata", at("2027-06-15T00:00:00Z")), 330);
  assert.equal(startTs("2027-06-15", 9 * 60, "Asia/Kolkata"), at("2027-06-15T03:30:00Z"));
});

test("the single-offset-at-noon shortcut would have been wrong on these days", () => {
  // The old implementation read the offset at 12:00 UTC and used it for the
  // whole day. These are the cases where that gives a different instant.
  const cases = [
    ["America/New_York", "2027-03-14", 60],
    ["America/New_York", "2027-11-07", 90],
    ["Europe/London", "2027-03-28", 30],
    ["Europe/London", "2027-10-31", 90],
    ["Australia/Sydney", "2027-04-04", 150],
  ];
  let differed = 0;
  for (const [tz, date, minutes] of cases) {
    const [y, mo, da] = date.split("-").map(Number);
    const naive = Date.UTC(y, mo - 1, da, 0, 0, 0) + minutes * 60000 - tzOffsetMinutes(tz, date) * 60000;
    if (naive !== startTs(date, minutes, tz)) differed += 1;
  }
  assert.equal(differed, cases.length, "every one of these should differ from the shortcut");
});

test("whenIn prints the day and clock in the zone it is given", () => {
  const ts = startTs("2027-06-15", 9 * 60, "Africa/Johannesburg");
  assert.match(whenIn(ts, "Africa/Johannesburg"), /Tuesday,? 15 June 2027 at 09:00 \(Africa\/Johannesburg\)/);
  assert.match(whenIn(ts, "America/New_York"), /Tuesday,? 15 June 2027 at 03:00 \(America\/New York\)/);
});

test("tzOk refuses a zone name the runtime cannot read", () => {
  assert.equal(tzOk("Africa/Johannesburg"), true);
  assert.equal(tzOk("Mars/Olympus_Mons"), false);
  assert.equal(tzOk(""), false);
});
