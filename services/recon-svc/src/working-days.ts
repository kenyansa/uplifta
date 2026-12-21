// When a case is due (D38): working days are Monday to Friday, in UTC.
// Holidays are not known.
const DAY_MS = 86_400_000;

const isWorkingDay = (at: Date) => at.getUTCDay() !== 0 && at.getUTCDay() !== 6;

/** The same time of day, `days` working days later. */
export function addWorkingDays(from: Date, days: number): Date {
  let at = from;
  for (let left = days; left > 0;) {
    at = new Date(at.getTime() + DAY_MS);
    if (isWorkingDay(at)) left--;
  }
  return at;
}
