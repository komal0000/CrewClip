// Routine schedules, in local time: { every: "hour" | "day" | "weekday", at: "HH:MM" } (hourly uses only the minutes).
// Loaded by the window before renderer.js, and by src/schedule.test.ts.

const weekend = (d) => d.getDay() % 6 === 0; // Sunday 0, Saturday 6

// The latest scheduled time at or before `now`.
function lastSlot({ every, at }, now) {
  const [h, m] = at.split(":").map(Number);
  const d = new Date(now);
  if (every === "hour") {
    d.setMinutes(m, 0, 0);
    if (d.getTime() > now) d.setHours(d.getHours() - 1);
    return d.getTime();
  }
  d.setHours(h, m, 0, 0);
  if (d.getTime() > now) d.setDate(d.getDate() - 1);
  while (every === "weekday" && weekend(d)) d.setDate(d.getDate() - 1);
  return d.getTime();
}

// The first scheduled time after `now`.
function nextSlot(schedule, now) {
  const d = new Date(lastSlot(schedule, now));
  do {
    if (schedule.every === "hour") d.setHours(d.getHours() + 1); else d.setDate(d.getDate() + 1);
  } while (schedule.every === "weekday" && weekend(d));
  return d.getTime();
}

if (typeof module === "object") module.exports = { lastSlot, nextSlot };
