// The invite has to be a valid calendar file for every guest, including one who
// asked for no reminder at all.
import test from "node:test";
import assert from "node:assert/strict";
import { buildIcs } from "../functions/_lib.js";

const base = {
  uid: "b1@bookings.test",
  start: Date.parse("2027-06-15T07:00:00Z"),
  end: Date.parse("2027-06-15T07:30:00Z"),
  summary: "Intro call with Thabo",
  description: "Bring notes, please; and a pen",
  location: "https://meet.test/room",
  organizer: "host@test.co.za",
  attendee: "guest@test.co.za",
};

test("a reminder becomes one alarm inside the event", () => {
  const ics = buildIcs({ ...base, alarmMinutes: 30 });
  assert.match(ics, /BEGIN:VALARM/);
  assert.match(ics, /TRIGGER:-PT30M/);
  assert.match(ics, /END:VALARM/);
  assert.equal((ics.match(/BEGIN:VALARM/g) || []).length, 1);
});

test("no reminder chosen means no alarm, not a broken one", () => {
  for (const value of [undefined, null, 0, Infinity, -5, NaN]) {
    const ics = buildIcs({ ...base, alarmMinutes: value });
    assert.doesNotMatch(ics, /VALARM/, `alarmMinutes=${value}`);
    assert.doesNotMatch(ics, /Infinity|NaN/, `alarmMinutes=${value}`);
  }
});

test("the file is a well-formed calendar with balanced blocks", () => {
  const ics = buildIcs({ ...base, alarmMinutes: 15 });
  assert.ok(ics.startsWith("BEGIN:VCALENDAR"));
  assert.ok(ics.endsWith("END:VCALENDAR"));
  assert.ok(!ics.includes("\n\n"));
  for (const block of ["VCALENDAR", "VEVENT", "VALARM"]) {
    assert.equal((ics.match(new RegExp(`BEGIN:${block}`, "g")) || []).length, (ics.match(new RegExp(`END:${block}`, "g")) || []).length, block);
  }
  assert.match(ics, /DTSTART:20270615T070000Z/);
  assert.match(ics, /DTEND:20270615T073000Z/);
  assert.match(ics, /METHOD:REQUEST/);
  assert.match(ics, /STATUS:CONFIRMED/);
  assert.ok(ics.split("\r\n").every((line) => line.length <= 1000));
});

test("text that would break the format is escaped", () => {
  const ics = buildIcs({ ...base, summary: "Intro, part 2; follow-up" });
  assert.match(ics, /SUMMARY:Intro\\, part 2\\; follow-up/);
});

test("a cancellation withdraws the same event", () => {
  const ics = buildIcs({ ...base, method: "CANCEL", cancelled: true, sequence: 1 });
  assert.match(ics, /METHOD:CANCEL/);
  assert.match(ics, /STATUS:CANCELLED/);
  assert.match(ics, /SEQUENCE:1/);
  assert.match(ics, /UID:b1@bookings\.test/);
});

test("all selected reminder alarms are preserved and CRLF cannot inject an ICS field", () => {
  const value = buildIcs({ ...base, summary: "Intro\r\nATTENDEE:mailto:attacker@example.com", alarmMinutes: [15, 60, 1440] });
  assert.equal((value.match(/BEGIN:VALARM/g) || []).length, 3);
  assert.match(value, /TRIGGER:-PT15M/);
  assert.match(value, /TRIGGER:-PT60M/);
  assert.match(value, /TRIGGER:-PT1440M/);
  assert.doesNotMatch(value, /\r\nATTENDEE:mailto:attacker@example.com/);
});
