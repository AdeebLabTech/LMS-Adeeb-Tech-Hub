/**
 * Supabase-backed implementation of the `certificateAPI` contract
 * (frontend/src/services/api.js) → backend/routes/certificates.js
 * (+ backend/utils/enrollmentStatusSync.js, backend/models/Counter.js).
 *
 * Every method keeps the exact name/signature of the axios client and returns
 * the exact `res.data` payload the old Express route returned (via ok()), or
 * throws an axios-like error (`err.response.data.message`) built with fail().
 *
 * Server-side concerns reproduced client-side:
 *   - `protect`                                → requireUser()
 *   - `authorize('teacher')`                   → requireRole(user, 'teacher')
 *   - `requireScreenAccess('certificate_management')` → teacherscreenassignments lookup
 *   - mongoose `.populate()`                   → batched ref fetches (attachPicked)
 *   - `Counter.getNextRollNo()` / teacherId    → `counters` table read/increment/upsert
 *   - passoutDate <-> enrollment status sync   → ported from utils/enrollmentStatusSync.js
 *   - marks verification aggregations          → batched client-side aggregation
 *
 * NOT reproducible from the browser (silently skipped, old server only):
 *   - socket.io emits, web-push notifications, SMTP email sending
 *   - daily cron job `syncAllCertificateEnrollments` (status sync runs lazily on
 *     read/write in getMy/issue/approveRequest/update)
 */

import { supabase } from '../../utils/supabase';
import { extractSkillsFromDescription } from '../../components/certificates/renderCustomCertificate';
import {
    toCertificateDuration,
    isDateLikeDuration,
    monthsTextBetween,
    monthsCountText,
} from '../../utils/duration';
import {
    ok,
    fail,
    run,
    runOne,
    runCount,
    requireUser,
    newId,
    nowISO,
    str,
} from './_client';

// ---------------------------------------------------------------------------
// Auth / Role / Screen guards (backend/middleware/auth.js + screenAccess.js)
// ---------------------------------------------------------------------------

function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(
            `Role '${user.role}' is not authorized to access this resource`,
            403
        );
    }
    return user;
}

/** backend/middleware/screenAccess.js requireScreenAccess(screenId) */
async function requireScreenAccess(user, screenId) {
    if (user.role === 'admin') return;
    if (user.role !== 'teacher') throw fail('Access denied.', 403);
    const { data, error } = await supabase
        .from('teacherscreenassignments')
        .select('_id')
        .eq('teacher', str(user._id))
        .eq('screenId', screenId)
        .limit(1);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, {
            code: error.code,
            details: error.details,
            hint: error.hint,
        });
    }
    if (!data || !data.length) {
        throw fail('You do not have access to this screen. Contact admin.', 403);
    }
}

// ---------------------------------------------------------------------------
// Populate & ref helpers (mongoose .populate() replicas)
// ---------------------------------------------------------------------------

const pick = (obj, fields) => {
    const out = {};
    if (!obj) return out;
    for (const f of fields) {
        if (obj[f] !== undefined) out[f] = obj[f];
    }
    return out;
};

const refId = (v) => {
    if (v === undefined || v === null || v === '') return '';
    if (typeof v === 'object') return v._id ? String(v._id) : '';
    return String(v);
};

/**
 * Batch-populate a single ref field across `rows`, picking only `fields`
 * (always including `_id`). Mutates and returns `rows`.
 */
async function attachPicked(rows, field, table, fields) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length) return rows;

    const ids = [...new Set(list.map((r) => refId(r?.[field])).filter(Boolean))];
    if (!ids.length) {
        for (const r of list) if (r) r[field] = null;
        return rows;
    }

    const selectCols = [...new Set(['_id', ...fields])].join(', ');
    const { data, error } = await supabase
        .from(table)
        .select(selectCols)
        .in('_id', ids);
    if (error) {
        throw fail(error.message || 'populate failed', 400, { code: error.code });
    }

    const byId = new Map((data || []).map((d) => [String(d._id), d]));
    for (const r of list) {
        if (!r) continue;
        const id = refId(r[field]);
        const found = id ? byId.get(id) : null;
        r[field] = found ? { _id: found._id, ...pick(found, fields) } : null;
    }
    return rows;
}

// ---------------------------------------------------------------------------
// Counter helpers (port of backend/models/Counter.js)
// ---------------------------------------------------------------------------

async function setCounterValue(name, value) {
    const { data, error } = await supabase
        .from('counters')
        .select('_id')
        .eq('name', name)
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    const current = data?.[0];
    if (current) {
        const { error: updErr } = await supabase
            .from('counters')
            .update({ value })
            .eq('_id', current._id);
        if (updErr) throw fail(updErr.message || 'Database request failed', updErr.status || 400, { code: updErr.code });
    } else {
        const { error: insErr } = await supabase
            .from('counters')
            .insert({ _id: newId(), name, value });
        if (insErr) throw fail(insErr.message || 'Database request failed', insErr.status || 400, { code: insErr.code });
    }
}

/**
 * Counter.getNextRollNo(): increment `counters` where name = 'rollNo'
 * (upsert when missing) and pad to 4 digits.
 */
async function getNextRollNo() {
    const { data, error } = await supabase
        .from('counters')
        .select('*')
        .eq('name', 'rollNo')
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    const current = data?.[0];
    const next = (current?.value || 0) + 1;

    if (current) {
        const { error: updErr } = await supabase
            .from('counters')
            .update({ value: next })
            .eq('_id', current._id);
        if (updErr) throw fail(updErr.message || 'Database request failed', updErr.status || 400, { code: updErr.code });
    } else {
        const { error: insErr } = await supabase
            .from('counters')
            .insert({ _id: newId(), name: 'rollNo', value: next });
        if (insErr) throw fail(insErr.message || 'Database request failed', insErr.status || 400, { code: insErr.code });
    }

    return String(next).padStart(4, '0');
}

// ---------------------------------------------------------------------------
// Enrollment <-> Certificate passoutDate sync
// (port of backend/utils/enrollmentStatusSync.js)
// ---------------------------------------------------------------------------

function parsePassoutDay(passoutDate) {
    if (!passoutDate) return null;
    const raw = String(passoutDate).trim();
    if (!raw) return null;

    const dateOnly = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (dateOnly) {
        return new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

/**
 * Certificate stays hidden until passoutDate arrives.
 * Empty/missing passoutDate = visible immediately (backward compatible).
 */
function isPassoutDateReached(passoutDate) {
    const day = parsePassoutDay(passoutDate);
    if (!day) return true;
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return day.getTime() <= startOfToday.getTime();
}

/**
 * An Offer Letter is handed out at the START of an internship; the completion
 * certificate at the END. Offer letters are their own document: they never
 * carry a completion date and never touch enrollment status / fees.
 */
function isOfferLetterTemplate(template) {
    return template === 'internship-offer-letter';
}

function isOfferLetterLink(link) {
    return typeof link === 'string' && /\/offer[-_]?letter/i.test(link);
}

/**
 * Identify an offer letter row even when the `template` column has not been
 * migrated yet (falls back to the uploaded PDF path `/offer-letter-*.pdf`, or
 * an unmigrated course row with no passoutDate that is not a student/internship
 * completion PDF — e.g. if an offer letter was previously regenerated while
 * misclassified as `teacher`).
 */
function isJobOfferLetterRow(row) {
    return Boolean(row) && (
        row.template === 'job-offer-letter' ||
        (typeof row.certificateLink === 'string' && /\/job-offer-letter-/i.test(row.certificateLink))
    );
}

function isOfferLetterRow(row) {
    if (!row) return false;
    if (isOfferLetterTemplate(row.template)) return true;
    if (isOfferLetterLink(row.certificateLink)) return true;
    const hasCompletionLink =
        typeof row.certificateLink === 'string' &&
        /\/(student|internship|custom)-/i.test(row.certificateLink);
    if (row.course && !row.template && !row.passoutDate && !hasCompletionLink) {
        return true;
    }
    return false;
}

function isMissingColumnError(error, columnName) {
    if (!error) return false;
    const text = `${error.message || ''} ${error.details || ''} ${error.hint || ''}`.toLowerCase();
    const isColError = error.code === '42703' || error.code === 'PGRST204' || /column|schema cache/.test(text);
    return isColError && text.includes(columnName.toLowerCase());
}

/**
 * Fetch existing certificates for a (user, course) pair without failing if the
 * `template` column (migration 0004) has not been added to Supabase yet.
 */
async function fetchCourseCertificates(userId, courseId) {
    const first = await supabase
        .from('certificates')
        .select('_id, course, passoutDate, template, certificateLink')
        .eq('user', str(userId))
        .eq('course', str(courseId))
        .limit(20);

    if (!first.error) return first.data || [];

    if (isMissingColumnError(first.error, 'template')) {
        const { data: fallbackRows } = await run(
            supabase
                .from('certificates')
                .select('_id, course, passoutDate, certificateLink')
                .eq('user', str(userId))
                .eq('course', str(courseId))
                .limit(20)
        );
        return fallbackRows || [];
    }

    throw fail(first.error.message || 'Database error', first.error.status || 400, {
        code: first.error.code,
        details: first.error.details,
        hint: first.error.hint,
    });
}

/**
 * Sync linked enrollment statuses for the provided certificates:
 *   - passoutDate reached → 'completed'
 *   - passoutDate still in future & enrollment 'completed' → revert to 'enrolled'
 */
async function syncEnrollmentStatusesForCertificates(certificates) {
    const results = [];

    for (const cert of certificates || []) {
        // Offer letters never mark an enrollment as completed.
        if (isOfferLetterRow(cert)) continue;

        const courseId = refId(cert?.course);
        const userId = refId(cert?.user);
        if (!courseId || !userId) continue;

        const { data: rows } = await run(
            supabase
                .from('enrollments')
                .select('_id, status, completedAt')
                .eq('user', userId)
                .eq('course', courseId)
                .limit(1)
        );
        const enrollment = rows?.[0];
        if (!enrollment) continue;

        const released = isPassoutDateReached(cert.passoutDate);

        if (released && enrollment.status !== 'completed') {
            let completedAt = enrollment.completedAt;
            if (!completedAt) {
                const day = parsePassoutDay(cert.passoutDate);
                const issued = cert.issuedAt ? new Date(cert.issuedAt) : null;
                completedAt = (day && (!issued || day > issued))
                    ? day.toISOString()
                    : (issued ? issued.toISOString() : nowISO());
            }
            await run(
                supabase
                    .from('enrollments')
                    .update({ status: 'completed', completedAt, updatedAt: nowISO() })
                    .eq('_id', enrollment._id)
            );
            results.push({ enrollmentId: enrollment._id, action: 'completed' });
        } else if (!released && enrollment.status === 'completed') {
            await run(
                supabase
                    .from('enrollments')
                    .update({ status: 'enrolled', completedAt: null, updatedAt: nowISO() })
                    .eq('_id', enrollment._id)
            );
            results.push({ enrollmentId: enrollment._id, action: 'reopened' });
        }
    }

    return results;
}

// ---------------------------------------------------------------------------
// Shared formatting / calculation helpers
// ---------------------------------------------------------------------------

function normalizeSearchRollNo(rollNo) {
    let searchRollNo = str(rollNo).trim();
    if (searchRollNo.toUpperCase().startsWith('ATL-')) {
        searchRollNo = searchRollNo.substring(4);
    }
    return searchRollNo;
}

function calcMonthsBetween(startInput, endInput = new Date()) {
    const start = new Date(startInput);
    const end = new Date(endInput);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
    let months = (end.getFullYear() - start.getFullYear()) * 12;
    months += end.getMonth() - start.getMonth();
    months = Math.max(1, months);
    return `${months} Month${months > 1 ? 's' : ''}`;
}

function parseValidDate(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Months for a certificate = number of VERIFIED fee challans
 * (one verified monthly challan = one month). Fee and enrollment both
 * carry an installments list — the larger verified count wins.
 */
function verifiedChallanMonthsFrom(feeInstallments, enrollmentInstallments) {
    const count = (list) => (Array.isArray(list)
        ? list.filter((i) => i?.status === 'verified').length
        : 0);
    return Math.max(count(feeInstallments), count(enrollmentInstallments));
}

/**
 * Duration for a certificate — ALWAYS months ("3 Months"), never a date.
 *
 * Order:
 *  1. THE rule: one month per VERIFIED fee challan ("3 verified challans"
 *     -> "3 Months"), no matter what was stored before.
 *  2. An explicit month value typed by the admin.
 *  3. The real span (earliest known start -> passout / issue date).
 *  4. The configured (internship) course duration.
 *  5. "3 Months".
 */
async function computeCompletionDuration({
    userId,
    courseId,
    course = null,
    passoutDate = null,
    issuedAt = null,
    preferred = '',
    useVerifiedChallans = true,
}) {
    const end = parseValidDate(passoutDate || issuedAt || new Date());

    const starts = [];
    const pushStart = (value) => {
        const d = parseValidDate(value);
        if (d && (!end || d.getTime() <= end.getTime())) starts.push(d);
    };

    pushStart(course?.startDate);

    let enrollment = null;
    let feeInstallments = null;
    if (userId && courseId) {
        try {
            const { data: feeRows } = await run(
                supabase
                    .from('fees')
                    .select('installments')
                    .eq('user', userId)
                    .eq('course', courseId)
                    .limit(1)
            );
            feeInstallments = feeRows?.[0]?.installments || [];
            const first = feeInstallments[0];
            pushStart(first?.dueDate || first?.date);
        } catch { /* fee record is optional */ }

        try {
            const { data: rows } = await run(
                supabase
                    .from('enrollments')
                    .select('enrollmentDate, registrationDate, createdAt, internshipDurationMonths, installments')
                    .eq('user', userId)
                    .eq('course', courseId)
                    .limit(1)
            );
            enrollment = rows?.[0] || null;
            pushStart(enrollment?.enrollmentDate);
            pushStart(enrollment?.registrationDate);
            pushStart(enrollment?.createdAt);
        } catch { /* enrollment is optional */ }
    }

    // 1. One month per verified fee challan (offer letters show the planned
    //    course duration instead, so they skip this rule).
    if (useVerifiedChallans) {
        const verified = verifiedChallanMonthsFrom(feeInstallments, enrollment?.installments);
        if (verified > 0) return monthsCountText(verified);
    }

    // 2. Explicit months typed by the admin.
    const explicit = str(preferred || '').trim();
    if (explicit && !isDateLikeDuration(explicit)) {
        return toCertificateDuration(explicit) || explicit;
    }

    // 3. Real span from the first known start up to the passout date.
    if (end && starts.length > 0) {
        const start = new Date(Math.min(...starts.map((d) => d.getTime())));
        // Only trust the span when a full calendar month really passed:
        // enrollments auto-created from a certificate start at `issuedAt`
        // and would otherwise always read "1 Month".
        const rawMonths = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
        if (rawMonths > 0) {
            const text = monthsTextBetween(start, end);
            if (text) return text;
        }
    }

    // 4-5. Configured duration, then the default.
    return monthsCountText(enrollment?.internshipDurationMonths)
        || monthsCountText(course?.durationMonths)
        || '3 Months';
}

/** Months text for a stored duration, with the passout/issue date as context. */
function certificateDurationText(duration, end) {
    return toCertificateDuration(duration, { end: end || null }) || '';
}

function gradeFromPercentage(pct) {
    if (pct >= 90) return 'A+';
    if (pct >= 85) return 'A';
    if (pct >= 80) return 'B+';
    if (pct >= 75) return 'B';
    if (pct >= 70) return 'C+';
    if (pct >= 65) return 'C';
    if (pct >= 60) return 'D';
    return 'F';
}

// ---------------------------------------------------------------------------
// Schema-tolerant writes
// ---------------------------------------------------------------------------

/**
 * Run a Supabase insert/update, dropping optional columns the database has
 * not been migrated for yet (`type` / `template` → migrations 0003 / 0004).
 *
 * Keeps certificate issuing alive on a stale schema instead of failing with
 * PGRST204 "Could not find the 'x' column ... in the schema cache".
 *
 * @param {(payload: object) => PromiseLike<{data: any, error: any}>} runFn
 * @param {object} payload          row / patch to write
 * @param {string[]} optionalKeys   columns that may be missing from the schema
 * @param {string} message          error message when the write really failed
 * @returns {Promise<any>}          the written row(s)
 */
async function writeTolerant(runFn, payload, optionalKeys, message) {
    let current = payload;
    const maxAttempts = optionalKeys.length + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const { data, error } = await runFn(current);
        if (!error) return data;

        const text = `${error.message || ''} ${error.details || ''} ${error.hint || ''}`.toLowerCase();
        const missing = optionalKeys.filter((key) => key in current && text.includes(key.toLowerCase()));
        const schemaIssue = error.code === '42703' || error.code === 'PGRST204' || /column|schema cache/.test(text);

        if (attempt < optionalKeys.length && schemaIssue && missing.length) {
            current = { ...current };
            missing.forEach((key) => {
                delete current[key];
                droppedColumns.add(key);
            });
            console.warn('[certificates] column(s) missing from the DB — value(s) NOT saved:', missing.join(', '));
            continue;
        }

        if (error.code === '23505' && text.includes('idx_certificates_user_course')) {
            throw fail(
                'Supabase mein purana unique index (idx_certificates_user_course) laga hua hai. Offer Letter aur Certificate dono ek saath save karne ke liye Supabase SQL Editor mein migration 0005_offer_letter_documents.sql ek dafa run karein.',
                409,
                { code: error.code, details: error.details, hint: error.hint }
            );
        }

        throw fail(message, error.status || 400, {
            code: error.code,
            details: error.details,
            hint: error.hint,
        });
    }
}

// ---------------------------------------------------------------------------
// Optional teacher-letter columns (`certificates`) — probed once so the admin
// UI can warn that edits to those fields will not survive a reload.
// ---------------------------------------------------------------------------

const LETTER_OPTIONAL_COLUMNS = [
    'type', 'template', 'letterTitle', 'responsibilities', 'startDate', 'endDate',
    'company', 'letterDate', 'acceptBy', 'workArrangement',
];

// Columns writeTolerant had to drop from a real write.
const droppedColumns = new Set();

// Columns confirmed to exist (probed once, kept for the session). Missing ones
// are re-checked on every call so the warning clears right after the SQL runs.
const existingLetterColumns = new Set();

async function letterColumnExists(col) {
    if (existingLetterColumns.has(col)) return true;
    try {
        const { error } = await supabase.from('certificates').select(col).limit(1);
        if (!error) {
            existingLetterColumns.add(col);
            return true;
        }
        const text = `${error.message || ''} ${error.details || ''} ${error.hint || ''}`.toLowerCase();
        const k = col.toLowerCase();
        const notFound =
            error.code === '42703' ||
            error.code === 'PGRST204' ||
            text.includes(`'${k}'`) ||
            text.includes(`certificates.${k}`);
        // Unknown failure (auth, network, RLS) — never claim a column is missing.
        return !notFound;
    } catch {
        return true;
    }
}

let letterColumnsProbe = null;
async function probeLetterColumns() {
    if (!letterColumnsProbe) {
        letterColumnsProbe = Promise.all(LETTER_OPTIONAL_COLUMNS.map(letterColumnExists))
            .then((results) => LETTER_OPTIONAL_COLUMNS.filter((_, i) => !results[i]))
            .catch(() => []);
    }
    const probed = await letterColumnsProbe;
    const recheck = [...new Set([...probed, ...droppedColumns])];
    const stillMissing = await Promise.all(
        recheck.map(async (col) => ((await letterColumnExists(col)) ? null : col))
    );
    return stillMissing.filter(Boolean);
}

// ---------------------------------------------------------------------------
// certificateAPI
// ---------------------------------------------------------------------------

export const certificateAPI = {

    /**
     * Letter columns missing from the `certificates` table (empty = all good).
     */
    checkLetterColumns: () => probeLetterColumns(),
    /**
     * GET /api/certificates/my
     * Get logged-in user's certificates (hidden until passoutDate arrives).
     * Lazily creates/syncs corresponding enrollments.
     */
    getMy: async () => {
        const user = requireUser();
        const userId = str(user._id);

        const { data: certificates } = await run(
            supabase
                .from('certificates')
                .select('*')
                .eq('user', userId)
                .order('issuedAt', { ascending: false })
        );
        const list = certificates || [];
        await attachPicked(list, 'course', 'courses', ['title', 'description', 'location']);

        const courseIds = [...new Set(list.map((c) => refId(c.course)).filter(Boolean))];
        const enrollmentMap = new Map();
        if (courseIds.length > 0) {
            const { data: existingEnrollments } = await run(
                supabase
                    .from('enrollments')
                    .select('_id, course, status, completedAt')
                    .eq('user', userId)
                    .in('course', courseIds)
            );
            for (const e of existingEnrollments || []) {
                enrollmentMap.set(str(e.course), e);
            }
        }

        for (const cert of list) {
            const courseId = refId(cert.course);
            if (!courseId) continue;
            // Offer letters are assigned at the start of the internship — they
            // must never create an enrollment or complete one.
            if (isOfferLetterRow(cert)) continue;

            if (!enrollmentMap.has(courseId)) {
                const released = isPassoutDateReached(cert.passoutDate);
                const ts = nowISO();
                const regDate = cert.issuedAt || ts;
                const newEnrollment = {
                    _id: newId(),
                    user: userId,
                    course: courseId,
                    status: released ? 'completed' : 'enrolled',
                    enrollmentDate: regDate,
                    registrationDate: regDate,
                    enrolledAt: regDate,
                    completedAt: released ? regDate : null,
                    feeStatus: 'pending',
                    installments: [],
                    isActive: true,
                    isPaused: false,
                    pausedPeriods: [],
                    createdAt: ts,
                    updatedAt: ts,
                };
                await run(supabase.from('enrollments').insert(newEnrollment));
                enrollmentMap.set(courseId, newEnrollment);
            } else {
                await syncEnrollmentStatusesForCertificates([cert]);
            }
        }

        // Released = passoutDate arrived. `certificates` stays release-gated
        // (completion certificates stay hidden), while `allCertificates` also
        // carries the not-yet-released rows so the portal can still surface an
        // assigned offer letter straight away.
        const allCertificates = list.map((cert) => {
            const offer = isOfferLetterRow(cert);
            return {
                ...cert,
                isOfferLetter: offer,
                // Offer letters are visible the moment the admin assigns them
                // (start of the internship); completion certificates stay gated.
                released: offer || isPassoutDateReached(cert.passoutDate),
            };
        });
        const visibleCertificates = allCertificates.filter((cert) => cert.released);
        return ok({ success: true, certificates: visibleCertificates, allCertificates });
    },

    /**
     * GET /api/certificates/requests
     * Get all pending certificate requests (admin or authorized teacher).
     */
    getRequests: async () => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const { data: requests } = await run(
            supabase
                .from('certificaterequests')
                .select('*')
                .eq('status', 'pending')
                .order('createdAt', { ascending: false })
        );
        const list = requests || [];

        await Promise.all([
            attachPicked(list, 'user', 'users', ['name', 'email', 'rollNo', 'photo', 'role', 'cnic', 'gender']),
            attachPicked(list, 'course', 'courses', ['title', 'description', 'location']),
            attachPicked(list, 'teacher', 'users', ['name', 'email']),
        ]);

        const validRequests = list.filter((r) => r.user && r.course);
        return ok({ success: true, requests: validRequests });
    },

    /**
     * POST /api/certificates/request
     * Teacher requests a certificate for an enrolled student.
     */
    request: async (data = {}) => {
        const user = requireUser();
        requireRole(user, 'teacher');

        const { userId, courseId, skills, duration, notes } = data;
        const uid = str(userId);
        const cid = str(courseId);

        const { data: enrollments } = await run(
            supabase
                .from('enrollments')
                .select('_id')
                .eq('user', uid)
                .eq('course', cid)
                .limit(1)
        );
        if (!enrollments || !enrollments.length) {
            throw fail('Student is not enrolled in this course', 404);
        }

        const { data: existingCerts } = await run(
            supabase
                .from('certificates')
                .select('_id')
                .eq('user', uid)
                .eq('course', cid)
                .limit(1)
        );
        if (existingCerts && existingCerts.length) {
            throw fail('Certificate already issued for this student', 400);
        }

        const { data: existingReqs } = await run(
            supabase
                .from('certificaterequests')
                .select('_id')
                .eq('user', uid)
                .eq('course', cid)
                .eq('status', 'pending')
                .limit(1)
        );
        if (existingReqs && existingReqs.length) {
            throw fail('A pending request already exists for this student', 400);
        }

        const ts = nowISO();
        const row = {
            _id: newId(),
            user: uid,
            course: cid,
            teacher: str(user._id),
            status: 'pending',
            skills: skills ?? null,
            duration: duration ?? null,
            notes: notes ?? null,
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: created } = await runOne(
            supabase.from('certificaterequests').insert(row).select(),
            'Failed to create certificate request'
        );
        return ok({ success: true, request: created }, 201);
    },

    /**
     * PUT /api/certificates/requests/:id/approve
     * Approve a pending request and issue the certificate.
     */
    approveRequest: async (id, data = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const { rollNo, skills, duration, passoutDate, certificateLink, type, template } = data;
        const { data: reqDoc } = await runOne(
            supabase.from('certificaterequests').select('*').eq('_id', str(id)).limit(1),
            'Request not found'
        );

        if (reqDoc.status !== 'pending') {
            throw fail('Request is already processed', 400);
        }

        const { data: targetUser } = await runOne(
            supabase.from('users').select('_id, rollNo').eq('_id', str(reqDoc.user)).limit(1),
            'User not found'
        );

        const normalizedRollNo = rollNo ? rollNo.toString().trim() : '';
        const existingRollNo = targetUser.rollNo ? targetUser.rollNo.toString().trim() : '';

        if (normalizedRollNo && existingRollNo !== normalizedRollNo) {
            await run(
                supabase
                    .from('users')
                    .update({ rollNo: normalizedRollNo, updatedAt: nowISO() })
                    .eq('_id', targetUser._id)
            );
        }

        const ts = nowISO();
        const isOfferLetter = isOfferLetterTemplate(template);

        // Save admin-entered duration verbatim when provided; only auto-compute
        // from verified fee challans when no duration was passed.
        const requestedDuration = str(duration || '').trim();
        const finalDuration = requestedDuration || await computeCompletionDuration({
            userId: reqDoc.user,
            courseId: reqDoc.course,
            passoutDate: isOfferLetter ? null : (passoutDate || reqDoc.passoutDate || null),
            preferred: str(reqDoc.duration || '').trim(),
            useVerifiedChallans: !isOfferLetter,
        });

        // Which documents already exist for this intern + course?
        const rows = await fetchCourseCertificates(reqDoc.user, reqDoc.course);
        const existingOffer = rows.find((r) => isOfferLetterRow(r));
        const existingCert = rows.find((r) => !isOfferLetterRow(r));
        if (!isOfferLetter && existingCert) {
            throw fail('Certificate already issued for this student', 400);
        }

        // Re-issuing an offer letter refreshes the existing row (no duplicate).
        if (isOfferLetter && existingOffer) {
            const offerPatch = {
                rollNo: rollNo || targetUser.rollNo,
                skills: skills || reqDoc.skills,
                duration: finalDuration,
                certificateLink: certificateLink ?? null,
                type: type ?? null,
                template,
                passoutDate: null, // never a completion date
                updatedAt: ts,
            };
            const [updated] = (await writeTolerant(
                (p) => supabase.from('certificates').update(p).eq('_id', existingOffer._id).select(),
                offerPatch,
                ['type', 'template'],
                'Failed to issue offer letter'
            )) || [];
            // Keep the request pending: the completion certificate still has to
            // be approved separately once the internship is over.
            return ok({ success: true, certificate: updated, reissued: true });
        }

        const certRow = {
            _id: newId(),
            user: reqDoc.user,
            course: reqDoc.course,
            rollNo: rollNo || targetUser.rollNo,
            skills: skills || reqDoc.skills,
            duration: finalDuration,
            // Offer letters are start-of-internship documents: no completion date.
            passoutDate: isOfferLetter ? null : (passoutDate || reqDoc.passoutDate || null),
            certificateLink: certificateLink ?? null,
            type: type ?? null,
            template: template ?? null,
            selectedCourses: !isOfferLetter && data.customData && typeof data.customData === 'object'
                ? { __certMeta: true, ...data.customData }
                : [],
            issuedAt: ts,
            issuedBy: str(user._id),
            createdAt: ts,
            updatedAt: ts,
        };

        const [certificate] = (await writeTolerant(
            (patch) => supabase.from('certificates').insert(patch).select(),
            certRow,
            ['type', 'template'],
            isOfferLetter ? 'Failed to issue offer letter' : 'Failed to issue certificate'
        )) || [];

        // The request stays `pending` for offer letters so the completion
        // certificate can still be approved from it after the internship.
        if (!isOfferLetter) {
            await run(
                supabase
                    .from('certificaterequests')
                    .update({ status: 'issued', updatedAt: nowISO() })
                    .eq('_id', reqDoc._id)
            );

            await syncEnrollmentStatusesForCertificates([{
                user: reqDoc.user,
                course: reqDoc.course,
                passoutDate: certificate?.passoutDate,
                issuedAt: certificate?.issuedAt,
            }]);
        }

        return ok({ success: true, certificate });
    },

    /**
     * PUT /api/certificates/requests/:id/reject
     * Reject a certificate request.
     */
    rejectRequest: async (id) => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const { data: reqDoc } = await runOne(
            supabase.from('certificaterequests').select('_id').eq('_id', str(id)).limit(1),
            'Request not found'
        );

        await run(
            supabase
                .from('certificaterequests')
                .update({ status: 'rejected', updatedAt: nowISO() })
                .eq('_id', reqDoc._id)
        );

        return ok({ success: true, message: 'Request rejected' });
    },

    /**
     * GET /api/certificates/courses
     * Get courses with enrolled students, certificate status, and verified challans.
     * Batched client-side to avoid N+1 queries.
     */
    getCourses: async () => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const [
            coursesRes,
            enrollmentsRes,
            certificatesRes,
            feesRes,
            studentCountRes,
            teacherCountRes,
        ] = await Promise.all([
            run(supabase.from('courses').select('*').order('createdAt', { ascending: false })),
            run(supabase.from('enrollments').select('_id, user, course, status, installments')),
            run(
                supabase
                    .from('certificates')
                    .select('*')
            ),
            run(supabase.from('fees').select('user, course, installments')),
            runCount(
                supabase
                    .from('users')
                    .select('_id', { count: 'exact', head: true })
                    .in('role', ['student', 'intern'])
            ),
            runCount(
                supabase
                    .from('users')
                    .select('_id', { count: 'exact', head: true })
                    .eq('role', 'teacher')
            ),
        ]);

        const courses = coursesRes.data || [];
        const enrollments = enrollmentsRes.data || [];
        const certificates = certificatesRes.data || [];
        const fees = feesRes.data || [];

        const userIds = [...new Set(enrollments.map((e) => refId(e.user)).filter(Boolean))];
        const userMap = new Map();
        if (userIds.length > 0) {
            const { data: users } = await run(
                supabase
                    .from('users')
                    .select('_id, name, email, phone, photo, rollNo, role, cnic, gender')
                    .in('_id', userIds)
            );
            for (const u of users || []) userMap.set(str(u._id), u);
        }

        // Index enrollments by course, certs by course->user, fees by user_course
        const enrollmentsByCourse = new Map();
        for (const e of enrollments) {
            const cid = refId(e.course);
            if (!cid) continue;
            if (!enrollmentsByCourse.has(cid)) enrollmentsByCourse.set(cid, []);
            enrollmentsByCourse.get(cid).push(e);
        }

        const certByCourseUser = new Map();
        const offerByCourseUser = new Map();
        for (const c of certificates) {
            const cid = refId(c.course);
            const uid = refId(c.user);
            if (!cid || !uid) continue;
            const offer = isOfferLetterRow(c);
            const mapped = {
                _id: c._id,
                user: c.user,
                course: c.course,
                passoutDate: c.passoutDate,
                skills: c.skills,
                duration: c.duration,
                rollNo: c.rollNo,
                certificateLink: c.certificateLink,
                type: c.type ?? null,
                template: c.template ?? null,
                isOfferLetter: offer,
                customData: c.selectedCourses && typeof c.selectedCourses === 'object' && !Array.isArray(c.selectedCourses) && c.selectedCourses.__certMeta
                    ? (() => { const { __certMeta, ...rest } = c.selectedCourses; return rest; })()
                    : null,
                issuedAt: c.issuedAt,
            };
            if (offer) {
                offerByCourseUser.set(`${cid}:${uid}`, mapped);
            } else {
                certByCourseUser.set(`${cid}:${uid}`, mapped);
            }
        }

        const feeByUserCourse = new Map();
        for (const f of fees) {
            const uid = refId(f.user);
            const cid = refId(f.course);
            if (!uid || !cid) continue;
            const key = `${uid}:${cid}`;
            if (!feeByUserCourse.has(key)) feeByUserCourse.set(key, f);
        }

        const coursesWithStudents = courses.map((course) => {
            const cid = str(course._id);
            const courseEnrollments = enrollmentsByCourse.get(cid) || [];

            const students = courseEnrollments
                .map((e) => {
                    const uid = refId(e.user);
                    const student = userMap.get(uid);
                    if (!student) return null;

                    const fee = feeByUserCourse.get(`${uid}:${cid}`);
                    const feeVerifiedChallans = Array.isArray(fee?.installments)
                        ? fee.installments.filter((i) => i?.status === 'verified').length
                        : 0;
                    const enrollmentVerifiedChallans = Array.isArray(e.installments)
                        ? e.installments.filter((i) => i?.status === 'verified').length
                        : 0;
                    const verifiedChallans = Math.max(feeVerifiedChallans, enrollmentVerifiedChallans);

                    const cert = certByCourseUser.get(`${cid}:${uid}`) || null;
                    const offerLetter = offerByCourseUser.get(`${cid}:${uid}`) || null;

                    return {
                        ...student,
                        enrollmentStatus: e.status,
                        certificateIssued: !!cert,
                        certificate: cert,
                        offerLetterIssued: !!offerLetter,
                        offerLetter,
                        verifiedChallans,
                    };
                })
                .filter(Boolean);

            return {
                ...course,
                students,
            };
        });

        return ok({
            success: true,
            courses: coursesWithStudents,
            totalPlatformStudents: studentCountRes.data,
            totalPlatformTeachers: teacherCountRes.data,
        });
    },

    /**
     * Duration a certificate must store / print: always months
     * ("3 Months"), never a date like "Jan 2025 - Mar 2025".
     *
     * Months a certificate must store / print:
     *  1. one month per VERIFIED fee challan (the certificate rule)
     *  2. an explicit month value typed by the admin
     *  3. the real span / configured course duration ("3 Months" default)
     *
     * Never a date like "Jan 2025 - Mar 2025".
     */
    resolveDuration: async (data = {}) => {
        const { userId, courseId, passoutDate, preferred, useVerifiedChallans } = data;

        let course = null;
        if (courseId) {
            try {
                const { data: rows } = await run(
                    supabase.from('courses').select('*').eq('_id', str(courseId)).limit(1)
                );
                course = rows?.[0] || null;
            } catch { /* course row is optional */ }
        }

        return computeCompletionDuration({
            userId: userId ? str(userId) : null,
            courseId: courseId ? str(courseId) : null,
            course,
            passoutDate: passoutDate || null,
            preferred: str(preferred || '').trim(),
            useVerifiedChallans: useVerifiedChallans !== false,
        });
    },

    /**
     * POST /api/certificates/issue
     * Issue a course certificate to a student.
     */
    issue: async (data = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const { userId, courseId, skills, passoutDate, certificateLink, rollNo, type, template } = data;
        const uid = str(userId);
        const cid = str(courseId);

        const isOfferLetter = isOfferLetterTemplate(template);
        const rows = await fetchCourseCertificates(uid, cid);
        const existingOffer = rows.find((r) => isOfferLetterRow(r));
        const existingCert = rows.find((r) => !isOfferLetterRow(r));

        // Offer letters are their own document: neither a completion certificate
        // nor an earlier offer letter may block assigning one. The completion
        // certificate itself stays one-per-(user, course).
        if (!isOfferLetter && existingCert) {
            throw fail('Certificate already issued', 400);
        }

        const [userRes, courseRes] = await Promise.all([
            run(supabase.from('users').select('_id, rollNo').eq('_id', uid).limit(1)),
            run(supabase.from('courses').select('*').eq('_id', cid).limit(1)),
        ]);

        const targetUser = userRes.data?.[0];
        const course = courseRes.data?.[0];
        if (!targetUser || !course) {
            throw fail('User or course not found', 404);
        }

        const normalizedRollNo = rollNo ? rollNo.toString().trim() : '';
        const existingRollNo = targetUser.rollNo ? targetUser.rollNo.toString().trim() : '';
        const finalRollNo = normalizedRollNo || existingRollNo;

        if (!finalRollNo) {
            throw fail('Please provide a roll number', 400);
        }

        if (normalizedRollNo && existingRollNo !== normalizedRollNo) {
            await run(
                supabase
                    .from('users')
                    .update({ rollNo: normalizedRollNo, updatedAt: nowISO() })
                    .eq('_id', targetUser._id)
            );
        }

        // Save admin-entered duration verbatim when provided; only auto-compute
        // from verified fee challans / course duration when empty.
        const explicitDuration = str(data.duration || '').trim();
        const duration = explicitDuration || await computeCompletionDuration({
            userId: uid,
            courseId: cid,
            course,
            passoutDate,
            preferred: '',
            useVerifiedChallans: !isOfferLetter,
        });

        const ts = nowISO();

        // Re-issuing an offer letter refreshes the existing row instead of
        // inserting a duplicate (the portal only ever needs one per course).
        if (isOfferLetter && existingOffer) {
            const offerPatch = {
                rollNo: finalRollNo,
                skills: skills || course.title,
                duration,
                certificateLink: certificateLink ?? null,
                type: type ?? null,
                template,
                passoutDate: null, // never a completion date
                updatedAt: ts,
            };
            const [updated] = (await writeTolerant(
                (p) => supabase.from('certificates').update(p).eq('_id', existingOffer._id).select(),
                offerPatch,
                ['type', 'template'],
                'Failed to issue offer letter'
            )) || [];
            return ok({ success: true, certificate: updated, reissued: true });
        }

        const certRow = {
            _id: newId(),
            user: uid,
            course: cid,
            rollNo: finalRollNo,
            skills: skills || course.title,
            duration,
            // Offer letters have no completion date — they must not gate or
            // complete the enrollment / fee lifecycle in any way.
            passoutDate: isOfferLetter ? null : (passoutDate ?? null),
            certificateLink: certificateLink ?? null,
            type: type ?? null,
            template: template ?? null,
            selectedCourses: !isOfferLetter && data.customData && typeof data.customData === 'object'
                ? { __certMeta: true, ...data.customData }
                : [],
            issuedAt: ts,
            issuedBy: str(user._id),
            createdAt: ts,
            updatedAt: ts,
        };

        const [certificate] = (await writeTolerant(
            (patch) => supabase.from('certificates').insert(patch).select(),
            certRow,
            ['type', 'template'],
            isOfferLetter ? 'Failed to issue offer letter' : 'Failed to issue certificate'
        )) || [];

        if (!isOfferLetter) {
            await syncEnrollmentStatusesForCertificates([{
                user: uid,
                course: cid,
                passoutDate: certificate?.passoutDate,
                issuedAt: certificate?.issuedAt,
            }]);
        }

        return ok({ success: true, certificate }, 201);
    },

    /**
     * PUT /api/certificates/:id
     * Update certificate details (passoutDate, skills, certificateLink, rollNo, duration).
     */
    update: async (id, data = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const {
            passoutDate,
            skills,
            certificateLink,
            rollNo,
            duration,
            type,
            template,
            customData,
            letterTitle,
            responsibilities,
            startDate,
            endDate,
            company,
            letterDate,
            acceptBy,
            workArrangement,
            selectedCourses,
        } = data;
        const { data: existing } = await runOne(
            supabase.from('certificates').select('*').eq('_id', str(id)).limit(1),
            'Certificate not found'
        );

        const patch = { updatedAt: nowISO() };
        if (passoutDate !== undefined) patch.passoutDate = passoutDate;
        if (skills !== undefined) patch.skills = skills;
        if (rollNo !== undefined && str(rollNo).trim()) patch.rollNo = str(rollNo).trim();
        if (duration !== undefined) patch.duration = duration;
        if (certificateLink !== undefined) patch.certificateLink = certificateLink;
        if (type !== undefined) patch.type = type;
        if (template !== undefined) patch.template = template;
        if (letterTitle !== undefined) patch.letterTitle = letterTitle;
        if (responsibilities !== undefined) patch.responsibilities = responsibilities;
        if (startDate !== undefined) patch.startDate = startDate;
        if (endDate !== undefined) patch.endDate = endDate;
        if (company !== undefined) patch.company = company;
        if (letterDate !== undefined) patch.letterDate = letterDate;
        if (acceptBy !== undefined) patch.acceptBy = acceptBy;
        if (workArrangement !== undefined) patch.workArrangement = workArrangement;
        // Teacher letters store their course list directly; course certificates
        // reuse the same jsonb column as custom-certificate metadata.
        if (!existing.course && Array.isArray(selectedCourses)) patch.selectedCourses = selectedCourses;
        if (existing.course && customData && typeof customData === 'object') {
            patch.selectedCourses = { __certMeta: true, ...customData };
        }

        const [certificate] = (await writeTolerant(
            (patch) => supabase.from('certificates').update(patch).eq('_id', existing._id).select(),
            patch,
            ['type', 'template', 'letterTitle', 'responsibilities', 'startDate', 'endDate',
                'company', 'letterDate', 'acceptBy', 'workArrangement'],
            'Failed to update certificate'
        )) || [];

        if (certificate?.course && !isOfferLetterRow(existing)) {
            await syncEnrollmentStatusesForCertificates([{
                user: certificate.user,
                course: certificate.course,
                passoutDate: certificate.passoutDate,
                issuedAt: certificate.issuedAt,
            }]);
        }

        return ok({ success: true, certificate });
    },

    /**
     * DELETE /api/certificates/:id
     * Delete a certificate and revert any associated course enrollment to 'enrolled'.
     */
    delete: async (id) => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const { data: certificate } = await runOne(
            supabase.from('certificates').select('*').eq('_id', str(id)).limit(1),
            'Certificate not found'
        );

        if (certificate?.course && !isOfferLetterRow(certificate)) {
            await run(
                supabase
                    .from('enrollments')
                    .update({ status: 'enrolled', completedAt: null, updatedAt: nowISO() })
                    .eq('user', str(certificate.user))
                    .eq('course', str(certificate.course))
            );
        }

        await run(supabase.from('certificates').delete().eq('_id', certificate._id));
        return ok({ success: true, message: 'Certificate deleted successfully' });
    },

    /**
     * GET /api/certificates/verify/:rollNo
     * Public verification by roll number (strips leading 'ATL-').
     */
    verify: async (rollNo) => {
        const searchRollNo = normalizeSearchRollNo(rollNo);

        const { data: users } = await run(
            supabase
                .from('users')
                .select('_id, name, photo, role, rollNo')
                .eq('rollNo', searchRollNo)
                .in('role', ['student', 'intern', 'teacher'])
        );

        if (!users || users.length === 0) {
            throw fail('No record found for this roll number', 404);
        }

        const userIds = users.map((u) => str(u._id));
        const teacherIds = users.filter((u) => u.role === 'teacher').map((u) => str(u._id));

        const [certsRes, enrollmentsRes, coursesRes] = await Promise.all([
            run(supabase.from('certificates').select('*').in('user', userIds)),
            run(supabase.from('enrollments').select('*').in('user', userIds)),
            teacherIds.length > 0
                ? run(
                    supabase
                        .from('courses')
                        .select('_id, title, location, teachers, createdAt')
                        .order('createdAt', { ascending: true })
                )
                : Promise.resolve(ok([])),
        ]);

        const certificates = certsRes.data || [];
        const enrollments = enrollmentsRes.data || [];
        const allCourses = coursesRes.data || [];

        const teacherIdSet = new Set(teacherIds);
        const assignedTeacherCourses = teacherIds.length > 0
            ? allCourses.filter((c) =>
                Array.isArray(c.teachers) && c.teachers.some((tid) => teacherIdSet.has(str(tid)))
            )
            : [];

        await Promise.all([
            attachPicked(certificates, 'user', 'users', ['name', 'photo', 'role', 'rollNo']),
            // `description` is needed so the verify pages can show the LIVE
            // course skills list instead of the value saved at issue time.
            attachPicked(certificates, 'course', 'courses', ['title', 'location', 'description', 'durationMonths']),
            attachPicked(enrollments, 'course', 'courses', ['title', 'location']),
        ]);

        // Fees are needed for every non-teacher certificate: the duration is
        // the number of VERIFIED fee challans (one verified challan = 1 Month).
        const needFeeUserIds = [...new Set(
            certificates
                .filter((c) => {
                    const u = users.find((x) => str(x._id) === refId(c.user));
                    return Boolean(u) && u.role !== 'teacher' && Boolean(refId(c.course));
                })
                .map((c) => refId(c.user))
                .filter(Boolean)
        )];
        const feeByUserCourse = new Map();
        if (needFeeUserIds.length > 0) {
            const { data: feeRows } = await run(
                supabase
                    .from('fees')
                    .select('user, course, installments')
                    .in('user', needFeeUserIds)
            );
            for (const f of feeRows || []) {
                const key = `${refId(f.user)}:${refId(f.course)}`;
                if (!feeByUserCourse.has(key)) feeByUserCourse.set(key, f);
            }
        }

        // Enrollments (already fetched) also carry an installments list.
        const enrollmentByUserCourse = new Map();
        for (const e of enrollments) {
            const key = `${refId(e.user)}:${refId(e.course)}`;
            if (key !== 'null:null' && !enrollmentByUserCourse.has(key)) {
                enrollmentByUserCourse.set(key, e);
            }
        }

        const result = [];

        for (const u of users) {
            const uid = str(u._id);
            const userCerts = certificates.filter((c) => c.user && refId(c.user) === uid);
            const userEnrollments = enrollments.filter((e) => refId(e.user) === uid);
            const userAssignedCourses = u.role === 'teacher'
                ? assignedTeacherCourses.filter((course) =>
                    Array.isArray(course.teachers) && course.teachers.some((tid) => str(tid) === uid)
                )
                : [];

            const position = u.role === 'teacher' ? 'Teacher' : u.role === 'intern' ? 'Intern' : 'Student';

            // Teachers always appear as one consolidated card containing every course.
            if (u.role === 'teacher') {
                const assignedCourseNames = userAssignedCourses
                    .map((course) => course.title)
                    .filter(Boolean);

                if (userCerts.length > 0) {
                    const certifiedCourseNames = userCerts.flatMap((cert) => {
                        if (Array.isArray(cert.selectedCourses) && cert.selectedCourses.length > 0) {
                            return cert.selectedCourses;
                        }
                        if (cert.course?.title) return [cert.course.title];
                        if (cert.skills) return [cert.skills];
                        return [];
                    });
                    const allTeacherCourses = [...new Set([
                        ...assignedCourseNames,
                        ...certifiedCourseNames,
                    ])];
                    const latestCertificate = [...userCerts].sort(
                        (a, b) => new Date(b.issuedAt || 0) - new Date(a.issuedAt || 0)
                    )[0];
                    const firstTeacherCourse = assignedCourseNames[0] || allTeacherCourses[0];

                    result.push({
                        rollNo: u.rollNo,
                        name: u.name,
                        photo: u.photo,
                        position,
                        course: firstTeacherCourse || 'Teaching Certificate',
                        selectedCourses: firstTeacherCourse ? [firstTeacherCourse] : [],
                        hasMoreCourses: allTeacherCourses.length > 1,
                        hiddenCourses: allTeacherCourses.slice(1),
                        skills: latestCertificate.skills,
                        duration: latestCertificate.duration,
                        passoutDate: latestCertificate.passoutDate,
                        certificateLink: latestCertificate.certificateLink,
                        location: userAssignedCourses.find((course) => course.location)?.location || null,
                        issuedAt: latestCertificate.issuedAt,
                        statusLevel: 3,
                    });
                } else if (userAssignedCourses.length > 0) {
                    const firstAssignedCourse = assignedCourseNames[0];
                    result.push({
                        rollNo: u.rollNo,
                        name: u.name,
                        photo: u.photo,
                        position,
                        course: firstAssignedCourse,
                        selectedCourses: firstAssignedCourse ? [firstAssignedCourse] : [],
                        hasMoreCourses: assignedCourseNames.length > 1,
                        hiddenCourses: assignedCourseNames.slice(1),
                        skills: '',
                        duration: '',
                        passoutDate: null,
                        certificateLink: null,
                        location: userAssignedCourses.find((course) => course.location)?.location || null,
                        issuedAt: null,
                        statusLevel: 2,
                    });
                } else {
                    result.push({
                        rollNo: u.rollNo,
                        name: u.name,
                        photo: u.photo,
                        position,
                        course: 'Not Assigned',
                        selectedCourses: [],
                        skills: '',
                        duration: '',
                        passoutDate: null,
                        certificateLink: null,
                        location: null,
                        issuedAt: null,
                        statusLevel: 1,
                    });
                }
                continue;
            }

            if (userCerts.length > 0) {
                for (const cert of userCerts) {
                    if (!cert.user) continue;

                    // Months = VERIFIED fee challans (one verified challan =
                    // one month). Stored value / date span only as fallback —
                    // never print a date ("Jan 2025 - Mar 2025" -> "3 Months").
                    const certEnd = cert.passoutDate || cert.issuedAt || null;
                    const courseKey = `${uid}:${refId(cert.course)}`;
                    const customMeta = cert.selectedCourses && typeof cert.selectedCourses === 'object' && !Array.isArray(cert.selectedCourses) && cert.selectedCourses.__certMeta
                        ? cert.selectedCourses
                        : null;
                    let displayDuration = str(customMeta?.duration || cert.duration || '').trim();
                    if (!displayDuration && !isOfferLetterRow(cert)) {
                        const verified = verifiedChallanMonthsFrom(
                            feeByUserCourse.get(courseKey)?.installments,
                            enrollmentByUserCourse.get(courseKey)?.installments
                        );
                        if (verified > 0) displayDuration = monthsCountText(verified);
                    }
                    if (!displayDuration) {
                        const feeRecord = feeByUserCourse.get(courseKey);
                        if (Array.isArray(feeRecord?.installments) && feeRecord.installments.length > 0) {
                            const computed = calcMonthsBetween(feeRecord.installments[0].dueDate, cert.issuedAt);
                            if (computed) displayDuration = computed;
                        }
                    }
                    if (!displayDuration) {
                        displayDuration = monthsCountText(cert.course?.durationMonths) || '3 Months';
                    }

                    const safeSelectedCourses = Array.isArray(cert.selectedCourses) ? cert.selectedCourses : [];
                    result.push({
                        rollNo: customMeta?.serialNumber || cert.rollNo || u.rollNo,
                        name: customMeta?.studentName || u.name,
                        photo: u.photo,
                        position,
                        course: customMeta?.course || cert.course?.title || (safeSelectedCourses.length > 0 ? safeSelectedCourses.join(', ') : (cert.skills || 'Teaching Certificate')),
                        selectedCourses: safeSelectedCourses,
                        skills: (customMeta && Object.prototype.hasOwnProperty.call(customMeta, 'skills')
                            ? customMeta.skills
                            : (cert.skills || (!isOfferLetterRow(cert) && cert.course?.description
                                ? extractSkillsFromDescription(cert.course.description)
                                : ''))),
                        duration: displayDuration,
                        passoutDate: cert.passoutDate,
                        certificateLink: cert.certificateLink,
                        location: cert.course?.location || null,
                        issuedAt: cert.issuedAt,
                        statusLevel: 3,
                    });
                }
            } else if (userEnrollments.length > 0) {
                for (const enrollment of userEnrollments) {
                    result.push({
                        rollNo: u.rollNo,
                        name: u.name,
                        photo: u.photo,
                        position,
                        course: enrollment.course?.title || 'Course',
                        selectedCourses: [],
                        skills: '',
                        duration: '',
                        passoutDate: null,
                        certificateLink: null,
                        location: enrollment.course?.location || null,
                        issuedAt: null,
                        statusLevel: 2,
                    });
                }
            } else {
                result.push({
                    rollNo: u.rollNo,
                    name: u.name,
                    photo: u.photo,
                    position,
                    course: 'Not Enrolled',
                    selectedCourses: [],
                    skills: '',
                    duration: '',
                    passoutDate: null,
                    certificateLink: null,
                    location: null,
                    issuedAt: null,
                    statusLevel: 1,
                });
            }
        }

        if (result.length === 0) {
            throw fail('No valid records found', 404);
        }

        return ok({ success: true, certificates: result });
    },

    /**
     * GET /api/certificates/verify/:rollNo/marks
     * Public compact marks summary by roll number (strips leading 'ATL-').
     */
    verifyMarks: async (rollNo) => {
        const searchRollNo = normalizeSearchRollNo(rollNo);

        const { data: users } = await run(
            supabase
                .from('users')
                .select('_id, role')
                .eq('rollNo', searchRollNo)
                .in('role', ['student', 'intern', 'teacher'])
        );

        if (!users || users.length === 0) {
            throw fail('No record found', 404);
        }

        const userIds = users.map((u) => str(u._id));
        const userRoleById = new Map(users.map((u) => [str(u._id), u.role]));

        const { data: enrollments } = await run(
            supabase.from('enrollments').select('*').in('user', userIds)
        );
        const enrollmentList = enrollments || [];
        await attachPicked(enrollmentList, 'course', 'courses', ['title', 'location']);

        const courseIds = [...new Set(enrollmentList.map((e) => refId(e.course)).filter(Boolean))];

        const [assignmentsRes, dailyTasksRes, testsRes] = courseIds.length > 0
            ? await Promise.all([
                run(supabase.from('assignments').select('*').in('course', courseIds)),
                run(
                    supabase
                        .from('dailytasks')
                        .select('*')
                        .in('user', userIds)
                        .in('course', courseIds)
                ),
                run(supabase.from('tests').select('*').in('course', courseIds)),
            ])
            : [ok([]), ok([]), ok([])];

        const assignments = assignmentsRes.data || [];
        const dailyTasks = dailyTasksRes.data || [];
        const tests = testsRes.data || [];

        const result = [];

        for (const enrollment of enrollmentList) {
            const courseId = refId(enrollment.course);
            const courseTitle = enrollment.course?.title || 'Course';
            const userId = refId(enrollment.user);

            // Assignment marks for this user + course
            const courseAssignments = assignments
                .filter((a) => {
                    if (refId(a.course) !== courseId) return false;
                    if (a.assignTo === 'all') return true;
                    if (
                        a.assignTo === 'selected' &&
                        Array.isArray(a.assignedUsers) &&
                        a.assignedUsers.some((u) => str(u) === userId)
                    ) {
                        return true;
                    }
                    return false;
                })
                .sort((a, b) => new Date(a.dueDate || a.createdAt) - new Date(b.dueDate || b.createdAt))
                .map((a, index) => {
                    const mySub = Array.isArray(a.submissions)
                        ? a.submissions.find((s) => refId(s?.user) === userId)
                        : null;
                    const marks = mySub?.marks;
                    const total = a.totalMarks || 100;

                    if (marks !== undefined && marks !== null) {
                        const pct = (marks / total) * 100;
                        return {
                            number: index + 1,
                            name: a.title || 'Assignment',
                            marks,
                            total,
                            grade: gradeFromPercentage(pct),
                            status: mySub.status || 'graded',
                            type: 'Assignment',
                        };
                    }
                    const submitted = Boolean(mySub && mySub.submittedAt);
                    return {
                        number: index + 1,
                        name: a.title || 'Assignment',
                        marks: null,
                        total,
                        grade: null,
                        status: submitted ? 'submitted' : 'pending',
                        type: 'Assignment',
                    };
                });

            // Daily tasks for this user + course
            const courseTasks = dailyTasks
                .filter((t) => refId(t.user) === userId && refId(t.course) === courseId)
                .sort((a, b) => new Date(a.date || a.createdAt) - new Date(b.date || b.createdAt))
                .filter((t) => (t.marks !== undefined && t.marks !== null && t.marks > 0) || t.status === 'graded' || t.status === 'verified')
                .map((t, index) => ({
                    number: index + 1,
                    name: t.content || 'Project',
                    date: t.date || t.createdAt,
                    marks: t.marks,
                    total: 10,
                    type: 'Daily Task',
                    grade: t.marks >= 9 ? 'A+'
                        : t.marks >= 8 ? 'A'
                            : t.marks >= 7 ? 'B+'
                                : t.marks >= 6 ? 'B'
                                    : t.marks >= 5 ? 'C+'
                                        : t.marks >= 4 ? 'C'
                                            : t.marks >= 3 ? 'D'
                                                : 'F',
                }));

            // Test marks for this user + course
            const courseTests = tests
                .filter((t) => refId(t.course) === courseId)
                .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
                .map((t, index) => {
                    const mySub = Array.isArray(t.submissions)
                        ? t.submissions.find((s) => refId(s?.user) === userId)
                        : null;
                    if (!mySub) return null;
                    return {
                        number: index + 1,
                        marks: mySub.score || 0,
                        total: mySub.totalPossibleScore || t.totalMarks || 100,
                        type: 'Test',
                    };
                })
                .filter(Boolean);

            const gradedItems = [
                ...courseAssignments.filter((a) => a.marks !== null),
                ...courseTasks,
                ...courseTests,
            ];
            const allGrades = [...courseAssignments, ...courseTasks, ...courseTests];
            const average = gradedItems.length > 0
                ? parseFloat((gradedItems.reduce((sum, g) => sum + (g.marks / g.total) * 100, 0) / gradedItems.length).toFixed(1))
                : 0;

            let grade = 'N/A';
            if (average >= 90) grade = 'A+';
            else if (average >= 85) grade = 'A';
            else if (average >= 80) grade = 'B+';
            else if (average >= 75) grade = 'B';
            else if (average >= 70) grade = 'C+';
            else if (average >= 65) grade = 'C';
            else if (average >= 60) grade = 'D';
            else if (average > 0) grade = 'F';

            const calcAvg = (items) => (
                items.length > 0
                    ? parseFloat((items.reduce((s, g) => s + (g.marks / g.total) * 100, 0) / items.length).toFixed(1))
                    : null
            );

            result.push({
                courseTitle,
                courseLocation: enrollment.course?.location || null,
                enrollmentStatus: enrollment.status || 'enrolled',
                enrolledAt: enrollment.enrolledAt,
                completedAt: enrollment.completedAt,
                role: userRoleById.get(userId) || 'student',
                assignments: { count: courseAssignments.length, avg: calcAvg(courseAssignments) },
                assignmentsList: courseAssignments.map((a) => ({
                    name: a.name,
                    grade: a.grade,
                    marks: a.marks,
                    total: a.total,
                    status: a.status,
                })),
                dailyTasks: { count: courseTasks.length, avg: calcAvg(courseTasks) },
                projects: courseTasks.map((t) => ({
                    name: t.name,
                    grade: t.grade,
                    marks: t.marks,
                    total: t.total,
                })),
                tests: { count: courseTests.length, avg: calcAvg(courseTests) },
                average,
                grade,
                totalGraded: allGrades.length,
            });
        }

        if (result.length === 0) {
            throw fail('No marks data found', 404);
        }

        return ok({ success: true, marks: result });
    },

    /**
     * GET /api/certificates/teachers
     * Get all teachers with their Job Offer Letter, Experience Letter and assigned courses.
     */
    getTeachers: async () => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const { data: teachers } = await run(
            supabase
                .from('users')
                .select('_id, name, email, photo, rollNo, specialization, qualification, isVerified')
                .eq('role', 'teacher')
                .order('name', { ascending: true })
        );
        const teacherList = teachers || [];
        const teacherIds = teacherList.map((t) => str(t._id));

        const [certsRes, coursesRes] = await Promise.all([
            teacherIds.length > 0
                ? run(
                    supabase
                        .from('certificates')
                        .select('*')
                        .in('user', teacherIds)
                        .is('course', null)
                )
                : Promise.resolve(ok([])),
            run(supabase.from('courses').select('_id, title, teachers')),
        ]);

        const certMap = {};
        const offerMap = {};
        for (const c of certsRes.data || []) {
            const uid = refId(c.user);
            const isJobOffer = isJobOfferLetterRow(c);
            const mapped = {
                _id: c._id,
                user: c.user,
                rollNo: c.rollNo,
                skills: c.skills,
                duration: c.duration,
                passoutDate: c.passoutDate,
                certificateLink: c.certificateLink,
                selectedCourses: Array.isArray(c.selectedCourses) ? c.selectedCourses : [],
                template: c.template ?? null,
                type: c.type ?? 'teacher',
                letterTitle: c.letterTitle ?? null,
                responsibilities: c.responsibilities ?? null,
                startDate: c.startDate ?? null,
                endDate: c.endDate ?? null,
                company: c.company ?? null,
                letterDate: c.letterDate ?? null,
                acceptBy: c.acceptBy ?? null,
                workArrangement: c.workArrangement ?? null,
                isJobOfferLetter: isJobOffer,
                issuedAt: c.issuedAt,
            };
            if (isJobOffer) {
                offerMap[uid] = mapped;
            } else {
                certMap[uid] = mapped;
            }
        }

        const teacherCoursesMap = {};
        for (const tid of teacherIds) teacherCoursesMap[tid] = [];

        for (const course of coursesRes.data || []) {
            for (const tid of Array.isArray(course.teachers) ? course.teachers : []) {
                const key = str(tid);
                if (teacherCoursesMap[key]) {
                    teacherCoursesMap[key].push({ _id: course._id, title: course.title });
                }
            }
        }

        const result = teacherList.map((t) => {
            const tid = str(t._id);
            return {
                _id: t._id,
                id: t._id,
                name: t.name,
                email: t.email,
                photo: t.photo,
                rollNo: t.rollNo,
                specialization: t.specialization,
                qualification: t.qualification,
                isVerified: t.isVerified,
                offerLetterIssued: !!offerMap[tid],
                offerLetter: offerMap[tid] || null,
                certificateIssued: !!certMap[tid],
                certificate: certMap[tid] || null,
                assignedCourses: teacherCoursesMap[tid] || [],
            };
        });

        return ok({ success: true, teachers: result });
    },

    /**
     * POST /api/certificates/issue-teacher
     * Issue a certificate to a teacher (not tied to a course, course = null).
     */
    issueTeacher: async (data = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const {
            userId,
            skills,
            passoutDate,
            certificateLink,
            rollNo,
            duration,
            selectedCourses,
            type,
            template,
            letterTitle,
            responsibilities,
            startDate,
            endDate,
            company,
            letterDate,
            acceptBy,
            workArrangement,
        } = data;
        const uid = str(userId);
        const isJobOffer = template === 'job-offer-letter';

        const { data: userRows } = await run(
            supabase.from('users').select('_id, role, rollNo').eq('_id', uid).limit(1)
        );
        const targetUser = userRows?.[0];
        if (!targetUser || targetUser.role !== 'teacher') {
            throw fail('Teacher not found', 404);
        }

        const { data: existingRows } = await run(
            supabase
                .from('certificates')
                .select('*')
                .eq('user', uid)
                .is('course', null)
        );
        const existingOffer = (existingRows || []).find((r) => isJobOfferLetterRow(r));
        const existingCert = (existingRows || []).find((r) => !isJobOfferLetterRow(r));
        if (!isJobOffer && existingCert) {
            throw fail('Experience Letter already issued for this teacher', 400);
        }

        const normalizedRollNo = rollNo ? rollNo.toString().trim() : (targetUser.rollNo || '');
        if (!normalizedRollNo) {
            throw fail('Please provide a roll number / teacher ID', 400);
        }

        if (targetUser.rollNo !== normalizedRollNo) {
            await run(
                supabase
                    .from('users')
                    .update({ rollNo: normalizedRollNo, updatedAt: nowISO() })
                    .eq('_id', targetUser._id)
            );
        }

        const ts = nowISO();
        const letterFields = {
            letterTitle: letterTitle ?? null,
            responsibilities: responsibilities ?? null,
            startDate: startDate ?? null,
            endDate: endDate ?? null,
            company: company ?? null,
            letterDate: letterDate ?? null,
            acceptBy: acceptBy ?? null,
            workArrangement: workArrangement ?? null,
        };
        if (isJobOffer && existingOffer) {
            const offerPatch = {
                rollNo: normalizedRollNo,
                skills: skills || 'Instructor',
                duration: duration || '',
                passoutDate: passoutDate ?? null,
                certificateLink: certificateLink ?? null,
                type: type ?? 'teacher',
                template: 'job-offer-letter',
                selectedCourses: Array.isArray(selectedCourses) ? selectedCourses : [],
                ...letterFields,
                updatedAt: ts,
            };
            const [updated] = (await writeTolerant(
                (p) => supabase.from('certificates').update(p).eq('_id', existingOffer._id).select(),
                offerPatch,
                ['type', 'template', 'letterTitle', 'responsibilities', 'startDate', 'endDate',
                    'company', 'letterDate', 'acceptBy', 'workArrangement'],
                'Failed to update job offer letter'
            )) || [];
            return ok({ success: true, certificate: updated, reissued: true });
        }

        const certRow = {
            _id: newId(),
            user: uid,
            course: null,
            rollNo: normalizedRollNo,
            skills: skills || (isJobOffer ? 'Instructor' : 'Teaching'),
            duration: duration || '',
            passoutDate: passoutDate ?? null,
            certificateLink: certificateLink ?? null,
            type: type ?? 'teacher',
            template: template ?? 'techer-experience-letter',
            selectedCourses: Array.isArray(selectedCourses) ? selectedCourses : [],
            ...letterFields,
            issuedAt: ts,
            issuedBy: str(user._id),
            createdAt: ts,
            updatedAt: ts,
        };

        const [certificate] = (await writeTolerant(
            (patch) => supabase.from('certificates').insert(patch).select(),
            certRow,
            ['type', 'template', 'letterTitle', 'responsibilities', 'startDate', 'endDate',
                'company', 'letterDate', 'acceptBy', 'workArrangement'],
            isJobOffer ? 'Failed to issue job offer letter' : 'Failed to issue experience letter'
        )) || [];

        return ok({ success: true, certificate }, 201);
    },

    /**
     * POST /api/certificates/backfill-teacher-ids
     * Assign IDs to existing teachers without valid `t<digits>` IDs.
     * Mirrors original backend behavior: updates `teacherId` counter to maxNum,
     * then assigns sequential unified IDs via `getNextRollNo()`.
     */
    backfillTeacherIds: async () => {
        const user = requireUser();
        await requireScreenAccess(user, 'certificate_management');

        const { data: allTeachers } = await run(
            supabase
                .from('users')
                .select('_id, rollNo, createdAt')
                .eq('role', 'teacher')
                .order('createdAt', { ascending: true })
        );

        const teacherList = allTeachers || [];
        const teacherIdPattern = /^t\d+$/;
        const teachersNeedingId = teacherList.filter(
            (t) => !t.rollNo || !teacherIdPattern.test(String(t.rollNo))
        );

        if (teachersNeedingId.length === 0) {
            return ok({ success: true, message: 'All teachers already have IDs', count: 0 });
        }

        let maxNum = 0;
        for (const t of teacherList) {
            if (t.rollNo && teacherIdPattern.test(String(t.rollNo))) {
                const num = parseInt(String(t.rollNo).replace('t', ''), 10);
                if (!Number.isNaN(num) && num > maxNum) maxNum = num;
            }
        }

        await setCounterValue('teacherId', Math.max(maxNum, 0));

        let count = 0;
        for (const teacher of teachersNeedingId) {
            const nextRollNo = await getNextRollNo();
            await run(
                supabase
                    .from('users')
                    .update({ rollNo: nextRollNo, updatedAt: nowISO() })
                    .eq('_id', teacher._id)
            );
            count++;
        }

        return ok({ success: true, message: `Assigned IDs to ${count} teachers`, count });
    },
};
