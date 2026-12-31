/**
 * Certificates must NEVER show "weeks" — every duration is displayed in months.
 *
 * `toMonthsDuration('12 weeks')`  -> '3 Months'
 * `toMonthsDuration('8 WEEKS')`   -> '2 Months'
 * `toMonthsDuration('12 weeks duration')` -> '3 Months duration' (inside sentences)
 * `toMonthsDuration('3 Months')`  -> '3 Months'  (untouched)
 * `toMonthsDuration(6)`           -> 6           (numbers untouched)
 */
export function toMonthsDuration(value) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'number') return value;

    const s = String(value).trim();
    if (!s) return s;

    const toMonths = (weeks) => Math.max(1, Math.round(Number(weeks) / 4.345));

    // Standalone value like "12 weeks"
    const exact = s.match(/^(\d+(?:\.\d+)?)\s*weeks?$/i);
    if (exact) {
        const months = toMonths(exact[1]);
        return `${months} Month${months === 1 ? '' : 's'}`;
    }

    // Embedded in a longer string: "of 12 weeks duration" -> "of 3 Months duration"
    return s.replace(/(\d+(?:\.\d+)?)\s*weeks?/gi, (_, w) => {
        const months = toMonths(w);
        return `${months} Month${months === 1 ? '' : 's'}`;
    });
}
