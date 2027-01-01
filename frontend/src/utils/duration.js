/**
 * Certificates must NEVER show "weeks" — every duration is displayed in months.
 *
 * `toMonthsDuration('12 weeks')`  -> '3 Months'
 * `toMonthsDuration('8 WEEKS')`   -> '2 Months'
 * `toMonthsDuration('12 weeks duration')` -> '3 Months duration' (inside sentences)
 * `toMonthsDuration('3 Months')`  -> '3 Months'  (untouched)
 * `toMonthsDuration(6)`           -> 6           (numbers untouched)
 *
 * Certificates must also NEVER show a *date* where a duration belongs
 * ("Jan 2025 - Mar 2025", "2025-03-20", "Sep 2019"). `toCertificateDuration`
 * turns those into the real month count ("3 Months") — see below.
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

// ---------------------------------------------------------------------------
// Date <-> months (certificates must read as "3 Months", never as a date)
// ---------------------------------------------------------------------------

const MONTHS_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const monthIndex = (name) => MONTHS_SHORT.indexOf(String(name || '').slice(0, 3).toLowerCase());

/** "6" -> "6 Months" / "1" -> "1 Month"; anything else -> '' */
export function monthsCountText(months) {
    const n = Number(months);
    if (!Number.isFinite(n) || n < 1) return '';
    const rounded = Math.round(n);
    return `${rounded} Month${rounded === 1 ? '' : 's'}`;
}

/**
 * Parse something that may be a certificate *date* rather than a duration:
 *
 *   "2025-03-20", "2025-03-20T00:00:00.000Z", "20/03/2025", "20-03-2025"
 *   "15-Oct-2026", "Oct 10, 2026", "20 October 2025", "Jan 2025"
 *
 * Returns `{ date, dayKnown }` (`dayKnown: false` for a bare month + year)
 * or `null` when the value is not a date at all.
 */
export function parseCertificateDate(value) {
    if (!value) return null;
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : { date: value, dayKnown: true };
    }
    const s = String(value).trim();
    if (!s) return null;

    // ISO: 2025-03-20 / 2025-03-20T00:00:00.000Z
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
    if (m) return { date: new Date(+m[1], +m[2] - 1, +m[3]), dayKnown: true };

    // dd/mm/yyyy | dd-mm-yyyy | dd.mm.yyyy
    m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    if (m) return { date: new Date(+m[3], +m[2] - 1, +m[1]), dayKnown: true };

    // dd-Mon-yyyy | dd Mon yyyy (fmtShort style: "25-Oct-2026")
    m = s.match(/^(\d{1,2})[-\s]([a-z]{3,})[-\s](\d{4})$/i);
    if (m && monthIndex(m[2]) >= 0) return { date: new Date(+m[3], monthIndex(m[2]), +m[1]), dayKnown: true };

    // Mon dd, yyyy | Mon dd yyyy (fmtLong style: "Oct 10, 2026")
    m = s.match(/^([a-z]{3,})\.?\s+(\d{1,2})[,.\s-]+(\d{4})$/i);
    if (m && monthIndex(m[1]) >= 0) return { date: new Date(+m[3], monthIndex(m[1]), +m[2]), dayKnown: true };

    // 20 October 2025
    m = s.match(/^(\d{1,2})\s+([a-z]{3,})\.?,?\s+(\d{4})$/i);
    if (m && monthIndex(m[2]) >= 0) return { date: new Date(+m[3], monthIndex(m[2]), +m[1]), dayKnown: true };

    // Mon yyyy — month precision only ("Jan 2025")
    m = s.match(/^([a-z]{3,})\.?\s+(\d{4})$/i);
    if (m && monthIndex(m[1]) >= 0) return { date: new Date(+m[2], monthIndex(m[1]), 1), dayKnown: false };

    // Bare year ("2019") — a year is a date, never a duration.
    m = s.match(/^(19|20)\d{2}$/);
    if (m) return { date: new Date(+s, 0, 1), dayKnown: false };

    return null;
}

/** "Jan 2025 - Mar 2025" / "01/01/2025-03/03/2025" -> [from, to] or null. */
function parseDateRange(value) {
    const s = String(value || '').trim();
    if (!s) return null;
    const candidates = [
        s.split(/\s+[-–—]\s+/), // "Jan 2025 - Mar 2025"
        s.split(/\s*[-–—]\s*/), // "01/01/2025-03/03/2025"
    ];
    for (const parts of candidates) {
        const cleaned = parts.map((p) => p.trim()).filter(Boolean);
        if (cleaned.length < 2) continue;
        const from = parseCertificateDate(cleaned[0]);
        const to = parseCertificateDate(cleaned[cleaned.length - 1]);
        if (from && to) return [from, to];
    }
    return null;
}

/** True when the value is a date / date-range instead of a duration. */
export function isDateLikeDuration(value) {
    const s = String(value ?? '').trim();
    if (!s) return false;
    // Broken legacy values ("Invalid Date - Invalid Date") are garbage too —
    // they must be recomputed, never kept as a duration.
    if (/invalid\s*date/i.test(s)) return true;
    return Boolean(parseCertificateDate(s)) || Boolean(parseDateRange(s));
}

/** Accepts a raw value ("Jan 2025") or an already parsed `{ date, dayKnown }`. */
function asParsedDate(value) {
    if (value && typeof value === 'object' && value.date instanceof Date) return value;
    return parseCertificateDate(value);
}

/**
 * "X Months" / "1 Month" between two dates.
 *
 *  - "Jan 2025 - Mar 2025" (month precision) is inclusive -> "3 Months"
 *  - "15-Jan-2025 - 20-Mar-2025" counts a part month as a whole -> "3 Months"
 *  - never below "1 Month"
 *
 * Returns `null` when either side cannot be parsed.
 */
export function monthsTextBetween(startInput, endInput) {
    const from = asParsedDate(startInput);
    const to = asParsedDate(endInput);
    if (!from || !to) return null;

    let months = (to.date.getFullYear() - from.date.getFullYear()) * 12
        + (to.date.getMonth() - from.date.getMonth());

    if (!from.dayKnown && !to.dayKnown) {
        months += 1; // "Jan 2025 - Mar 2025" covers Jan, Feb and Mar
    } else if (to.date.getDate() > from.date.getDate()) {
        months += 1; // a part of a month counts as a whole month
    }

    return monthsCountText(Math.max(1, months));
}

/**
 * Normalise a certificate duration so it ALWAYS reads as months.
 *
 *   toCertificateDuration('Jan 2025 - Mar 2025')            -> '3 Months'
 *   toCertificateDuration('2025-03-20', { end: '2025-06-20' }) -> '3 Months'
 *   toCertificateDuration('12 weeks')                       -> '3 Months'
 *   toCertificateDuration('3 Months')                       -> '3 Months'
 *   toCertificateDuration(6)                                -> '6 Months'
 *
 * `start` / `end` (enrollment + passout/issue date) give the context needed
 * when only a single date was stored, so the months the student actually
 * took can be calculated. A lone date with no context returns '' — callers
 * fall back to the course duration instead of printing a date.
 */
export function toCertificateDuration(value, { start, end } = {}) {
    const s = String(value ?? '').trim();
    if (!s) return '';
    // Broken legacy value — nothing to normalise, callers fall back.
    if (/invalid\s*date/i.test(s)) return '';

    const single = parseCertificateDate(s);
    if (single) {
        const finish = parseCertificateDate(end);
        if (finish && finish.date.getTime() > single.date.getTime()) {
            return monthsTextBetween(single, finish) || '';
        }
        const begin = parseCertificateDate(start);
        if (begin && begin.date.getTime() < single.date.getTime()) {
            return monthsTextBetween(begin, single) || '';
        }
        return '';
    }

    const range = parseDateRange(s);
    if (range) return monthsTextBetween(range[0], range[1]) || '';

    // Bare number: certificate durations are always months (never a year).
    if (/^\d+(?:\.\d+)?$/.test(s) && Number(s) <= 24) return monthsCountText(s);

    return toMonthsDuration(s);
}
