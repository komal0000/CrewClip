import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

type Schedule = { every: string; at: string };
const { lastSlot, nextSlot }: { lastSlot(s: Schedule, now: number): number; nextSlot(s: Schedule, now: number): number } =
  require(path.join(__dirname, "..", "ui", "schedule.js"));

// Local times, so the test holds in any time zone. 2026-10-21 is a Wednesday, 10-24 a Saturday.
const at = (d: number, h: number, m = 0) => new Date(2026, 9, d, h, m).getTime();

test("daily routines run at their time, yesterday's if today's hasn't come", () => {
  const daily = { every: "day", at: "09:30" };
  assert.equal(lastSlot(daily, at(21, 10)), at(21, 9, 30));
  assert.equal(lastSlot(daily, at(21, 9, 30)), at(21, 9, 30));
  assert.equal(lastSlot(daily, at(21, 8)), at(20, 9, 30));
  assert.equal(nextSlot(daily, at(21, 10)), at(22, 9, 30));
  assert.equal(nextSlot(daily, at(21, 8)), at(21, 9, 30));
});

test("weekday routines skip the weekend", () => {
  const weekdays = { every: "weekday", at: "09:00" };
  assert.equal(lastSlot(weekdays, at(24, 12)), at(23, 9)); // Saturday noon -> Friday
  assert.equal(lastSlot(weekdays, at(26, 8)), at(23, 9)); // Monday before 9 -> Friday
  assert.equal(nextSlot(weekdays, at(23, 10)), at(26, 9)); // Friday after 9 -> Monday
  assert.equal(nextSlot(weekdays, at(21, 10)), at(22, 9));
});

test("hourly routines use only the minutes", () => {
  const hourly = { every: "hour", at: "00:15" };
  assert.equal(lastSlot(hourly, at(21, 10, 20)), at(21, 10, 15));
  assert.equal(lastSlot(hourly, at(21, 10, 10)), at(21, 9, 15));
  assert.equal(nextSlot(hourly, at(21, 10, 20)), at(21, 11, 15));
  assert.equal(lastSlot(hourly, at(21, 0, 5)), at(20, 23, 15));
});
