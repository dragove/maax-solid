import type { Schedule } from "./types";

export const WEEKDAYS: ReadonlyArray<number> = [1, 2, 3, 4, 5, 6, 0];
const DEFAULT_SCHEDULE_TIME = "09:00";

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/u;

export const isValidScheduleTime = (value: string): boolean => TIME_PATTERN.test(value);

export const defaultSchedule = (deviceId: string, planId?: string): Schedule => ({
  deviceId,
  ...(planId === undefined ? {} : { planId }),
  enabled: false,
  time: DEFAULT_SCHEDULE_TIME,
  weekdays: [...WEEKDAYS],
});

/** Next local occurrence, used for the schedule summary in the Runs page. */
export function nextScheduledAt(schedule: Schedule, now: number = Date.now()): number | undefined {
  if (schedule.weekdays.length === 0) return undefined;
  const [hours = 9, minutes = 0] = schedule.time.split(":").map(Number);
  for (let offset = 0; offset < 8; offset += 1) {
    const candidate = new Date(now);
    candidate.setDate(candidate.getDate() + offset);
    candidate.setHours(hours, minutes, 0, 0);
    if (candidate.getTime() <= now) continue;
    if (schedule.weekdays.includes(candidate.getDay())) return candidate.getTime();
  }
  return undefined;
}
