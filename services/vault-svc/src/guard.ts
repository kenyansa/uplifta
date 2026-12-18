// Slows down whoever tries values out. Enrollment needs a handful of questions
// for each person, so this is far above honest use.
import { HttpProblem } from "@uplifta/service";

/** Throws 429 once `most` questions were asked within a minute. */
export function perMinute(most: number, now: () => number = Date.now): () => void {
  let left = most;
  let last = now();
  return () => {
    const at = now();
    left = Math.min(most, left + ((at - last) * most) / 60_000);
    last = at;
    if (left < 1) throw new HttpProblem(429, "too_many_questions");
    left -= 1;
  };
}
