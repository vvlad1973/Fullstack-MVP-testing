/**
 * @module tests/calendar-day
 *
 * A deadline picked in a date field means «through the end of that day» in the server time zone,
 * while the field itself sends the day as midnight UTC. Without the conversion «31.12» stops at
 * 03:00 of 31 December in Moscow.
 */
import { afterEach, describe, expect, it } from "vitest";
import { calendarDayOf, endOfCalendarDay, InvalidDayError, parseDay } from "../server/utils/calendar-day";

const originalZone = process.env.TZ;

afterEach(() => {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
});

describe("parseDay", () => {
  it("tells an absent value from a cleared one", () => {
    expect(parseDay(undefined)).toBeUndefined();
    expect(parseDay(null)).toBeNull();
    expect(parseDay("")).toBeNull();
    expect(parseDay("   ")).toBeNull();
  });

  it("reads a day as midnight UTC and keeps a moment as it is", () => {
    expect(parseDay("2026-12-31")?.toISOString()).toBe("2026-12-31T00:00:00.000Z");
    expect(parseDay("2026-12-31T15:30:00.000Z")?.toISOString()).toBe("2026-12-31T15:30:00.000Z");
    expect(parseDay("2026-12-31T15:30:00+03:00")?.toISOString()).toBe("2026-12-31T12:30:00.000Z");
  });

  it.each([
    "2026-02-30", "2026-13-01", "2026-00-10", "31.12.2026", "завтра", "2026-02-30T10:00:00Z",
    "12", 20261231, true, {}, ["2026-12-31"],
  ])("refuses %j", (value) => {
    expect(() => parseDay(value)).toThrow(InvalidDayError);
  });

  it("accepts 29 February of a leap year only", () => {
    expect(parseDay("2028-02-29")?.toISOString()).toBe("2028-02-29T00:00:00.000Z");
    expect(() => parseDay("2026-02-29")).toThrow(InvalidDayError);
  });
});

describe("endOfCalendarDay", () => {
  it.each([
    ["Europe/Moscow", "2026-12-31T20:59:59.999Z"],
    ["Asia/Vladivostok", "2026-12-31T13:59:59.999Z"],
    ["UTC", "2026-12-31T23:59:59.999Z"],
    ["America/New_York", "2027-01-01T04:59:59.999Z"],
  ])("ends 31 December in %s", (zone, expected) => {
    process.env.TZ = zone;
    expect(endOfCalendarDay(new Date("2026-12-31T00:00:00.000Z")).toISOString()).toBe(expected);
  });

  it("leaves a value with a time of its own untouched", () => {
    process.env.TZ = "Europe/Moscow";
    const moment = new Date("2026-12-31T15:30:00.000Z");
    expect(endOfCalendarDay(moment).getTime()).toBe(moment.getTime());
  });
});

describe("calendarDayOf", () => {
  it("names a stored day as it is, whatever the server zone", () => {
    for (const zone of ["Europe/Moscow", "America/New_York", "Asia/Vladivostok"]) {
      process.env.TZ = zone;
      expect(calendarDayOf(new Date("2026-12-31T00:00:00.000Z"))).toBe("2026-12-31");
      // There and back: the end of a day belongs to that day.
      expect(calendarDayOf(endOfCalendarDay(new Date("2026-12-31T00:00:00.000Z")))).toBe("2026-12-31");
    }
  });

  it("names a moment by the server zone", () => {
    process.env.TZ = "Europe/Moscow";
    expect(calendarDayOf(new Date("2026-12-31T21:30:00.000Z"))).toBe("2027-01-01");
  });
});
