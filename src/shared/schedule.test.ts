import { describe, expect, it } from "vitest";
import { defaultSchedule, isValidScheduleTime, nextScheduledAt } from "./schedule";

const monday = (hours: number, minutes: number): number => new Date(2026, 0, 12, hours, minutes, 0, 0).getTime();

describe("scheduled runs", () => {
  it("rejects invalid clock values while editing", () => {
    expect(isValidScheduleTime("09:05")).toBe(true);
    expect(isValidScheduleTime("24:00")).toBe(false);
    expect(isValidScheduleTime("09:60")).toBe(false);
    expect(isValidScheduleTime("9:5")).toBe(false);
  });

  it("shows no next run for an empty weekday selection", () => {
    expect(nextScheduledAt({ ...defaultSchedule("d"), weekdays: [] }, monday(8, 0))).toBeUndefined();
  });

  it("reports the next matching occurrence", () => {
    const schedule = { ...defaultSchedule("d"), enabled: true, time: "09:00", weekdays: [1] };
    expect(nextScheduledAt(schedule, monday(10, 0))).toBe(new Date(2026, 0, 19, 9, 0, 0, 0).getTime());
  });
});
