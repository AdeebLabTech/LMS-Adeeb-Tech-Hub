/**
 * Supabase-backed implementation of two API contract modules:
 *
 *   - attendanceAPI  → backend/routes/attendance.js      (+ utils/attendanceDate.js)
 *   - dailyTaskAPI   → backend/routes/dailyTasks.js
 *
 * Every method keeps the exact name/signature of the axios client in
 * `frontend/src/services/api.js` and returns the exact `res.data` payload the
 * old Express routes returned (via ok()/run()), or an axios-like error
 * (`err.response.data.message`) built with fail().
 *
 * Server-side concerns reproduced client-side:
 *   - `protect`           → requireUser()
 *   - `authorize(...)`    → requireRole()
 *   - `requireScreenAccess('attendance_settings')` → screen-assignment lookup
 *   - mongoose populate   → batched user/course fetches (picked fields only)
 *   - PKT date helpers    → local reimplementation of utils/attendanceDate.js
 *   - holiday settings    → `systemsettings` rows (keys global/student/intern…)
 *
 * NOT reproducible from the browser (silently skipped, old server only):
 *   - socket.io emits and web-push notifications (`sendPushNotification`)
 *   - the midnight-PKT cron that auto-absents & locks yesterday (controller)
 */

import { supabase } from '../../utils/supabase';
import { ok, fail, requireUser, newId, nowISO, str } from './_client';
import { notifyRooms, notifyUsers } from './_notify';

// ---------------------------------------------------------------------------
// Roles (backend/middleware/auth.js authorize())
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
        .eq('teacher', user._id)
        .eq('screenId', screenId)
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!data.length) {
        throw fail('You do not have access to this screen. Contact admin.', 403);
    }
}

// ---------------------------------------------------------------------------
// Date helpers — port of backend/utils/attendanceDate.js (Asia/Karachi, UTC+5,
// no DST), so dates keep the exact "start-of-day PKT stored as a UTC instant"
// semantics the old mongoose pre-save hook produced.
// ---------------------------------------------------------------------------

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Floor an instant to the start of its PKT calendar day. */
function startOfPkDay(ms) {
    return new Date(Math.floor((ms + PKT_OFFSET_MS) / DAY_MS) * DAY_MS - PKT_OFFSET_MS);
}

/** moment(date).tz('Asia/Karachi').startOf('day') equivalent. */
function parseAttendanceDateInput(dateInput) {
    if (dateInput === undefined || dateInput === null || dateInput === '') {
        return startOfPkDay(Date.now());
    }
    if (dateInput instanceof Date) {
        return startOfPkDay(dateInput.getTime());
    }
    const s = String(dateInput).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const [y, m, d] = s.split('-').map(Number);
        return new Date(Date.UTC(y, m - 1, d) - PKT_OFFSET_MS);
    }
    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) return startOfPkDay(parsed.getTime());
    return startOfPkDay(Date.now());
}

function getAttendanceDayRange(dateInput) {
    const start = parseAttendanceDateInput(dateInput);
    return { start, end: new Date(start.getTime() + DAY_MS - 1) };
}

/** moment(date).tz('Asia/Karachi').format('YYYY-MM-DD') equivalent. */
function formatAttendanceDate(date) {
    if (!date) return '';
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return '';
    const t = new Date(d.getTime() + PKT_OFFSET_MS);
    const y = t.getUTCFullYear();
    const m = String(t.getUTCMonth() + 1).padStart(2, '0');
    const day = String(t.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

const sameInstant = (a, b) => new Date(a).getTime() === new Date(b).getTime();

/**
 * Port of findAttendanceByCourseDay(): find the attendance row for a course on
 * a PKT calendar day, normalize its date to start-of-PKT-day, and merge/delete
 * any duplicate rows (legacy UTC-midnight docs) — exactly like the old code.
 * Returns the (mutated, not yet fully persisted) row or null.
 */
async function findAttendanceByCourseDay(courseId, dateInput) {
    const { start, end } = getAttendanceDayRange(dateInput);
    const normalized = parseAttendanceDateInput(dateInput).toISOString();

    const { data: candidates, error } = await supabase
        .from('attendances')
        .select('*')
        .eq('course', str(courseId))
        .gte('date', start.toISOString())
        .lte('date', end.toISOString())
        .order('date', { ascending: true });
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!candidates.length) return null;

    if (candidates.length === 1) {
        const doc = candidates[0];
        if (!sameInstant(doc.date, normalized)) {
            const { error: updErr } = await supabase
                .from('attendances')
                .update({ date: normalized, updatedAt: nowISO() })
                .eq('_id', doc._id);
            if (updErr) throw fail(updErr.message || 'Database request failed', updErr.status || 400, { code: updErr.code });
            doc.date = normalized;
        }
        return doc;
    }

    // Multiple candidates for the same PKT day → merge into the earliest row
    // and delete the duplicates. Duplicates are removed BEFORE the primary's
    // date is normalized so the unique (course, date) index can't collide.
    const primary = candidates[0];
    primary.records = Array.isArray(primary.records) ? primary.records : [];

    for (let i = 1; i < candidates.length; i++) {
        const dup = candidates[i];
        for (const record of Array.isArray(dup.records) ? dup.records : []) {
            const uid = String(record?.user?._id ?? record?.user);
            const exists = primary.records.some(
                (r) => String(r?.user?._id ?? r?.user) === uid
            );
            if (!exists) primary.records.push(record);
        }
        const { error: delErr } = await supabase.from('attendances').delete().eq('_id', dup._id);
        if (delErr) throw fail(delErr.message || 'Database request failed', delErr.status || 400, { code: delErr.code });
    }

    primary.date = normalized;
    primary.updatedAt = nowISO();
    const { error: saveErr } = await supabase
        .from('attendances')
        .upsert(primary, { onConflict: '_id' });
    if (saveErr) throw fail(saveErr.message || 'Database request failed', saveErr.status || 400, { code: saveErr.code });
    return primary;
}

// ---------------------------------------------------------------------------
// Populate helpers (mongoose .populate() replicas — batched, field-picked)
// ---------------------------------------------------------------------------

const pick = (obj, fields) => {
    const out = {};
    if (!obj) return out;
    for (const f of fields) if (obj[f] !== undefined) out[f] = obj[f];
    return out;
};

async function fetchUsersByIds(ids) {
    const unique = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!unique.length) return new Map();
    const { data, error } = await supabase.from('users').select('*').in('_id', unique);
    if (error) throw fail(error.message || 'populate failed', 400, { code: error.code });
    return new Map((data || []).map((u) => [u._id, u]));
}

/**
 * populate('records.user', fields) for attendance rows: replaces each nested
 * `records[].user` id with `{ _id, ...fields }` (mongoose shape), or null.
 */
async function populateRecordUsers(rows, fields) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length) return rows;
    const ids = list.flatMap((r) =>
        (Array.isArray(r?.records) ? r.records : []).map((rec) => rec?.user?._id ?? rec?.user)
    );
    const byId = await fetchUsersByIds(ids);
    for (const row of list) {
        if (!row) continue;
        for (const rec of Array.isArray(row.records) ? row.records : []) {
            const id = rec?.user?._id ?? rec?.user;
            if (!id) {
                rec.user = null;
                continue;
            }
            const u = byId.get(String(id));
            rec.user = u ? { _id: u._id, ...pick(u, fields) } : null;
        }
    }
    return rows;
}

/** populate(field, fields) for flat rows (tasks): replaces id with subdoc. */
async function attachPicked(rows, field, table, fields) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length) return rows;
    const ids = [...new Set(list.map((r) => r?.[field]).filter(Boolean).map(String))];
    if (!ids.length) {
        for (const r of list) if (r) r[field] = null;
        return rows;
    }
    const { data, error } = await supabase.from(table).select('*').in('_id', ids);
    if (error) throw fail(error.message || 'populate failed', 400, { code: error.code });
    const byId = new Map((data || []).map((d) => [d._id, d]));
    for (const r of list) {
        if (!r) continue;
        const id = r[field];
        const found = id ? byId.get(String(id)) : null;
        r[field] = found ? { _id: found._id, ...pick(found, fields) } : null;
    }
    return rows;
}

// ---------------------------------------------------------------------------
// systemsettings helpers (backend/models/SystemSetting.js — unique `key`)
// ---------------------------------------------------------------------------

async function getSettingValue(key) {
    const { data, error } = await supabase
        .from('systemsettings')
        .select('value')
        .eq('key', key)
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0]?.value || [];
}

/** findOneAndUpdate({ key }, { value, description, updatedBy }, { upsert: after }) */
async function upsertSetting(key, value, description, updatedBy) {
    const { data: existing, error: findErr } = await supabase
        .from('systemsettings')
        .select('_id')
        .eq('key', key)
        .limit(1);
    if (findErr) throw fail(findErr.message || 'Database request failed', findErr.status || 400, { code: findErr.code });

    const payload = { key, value, description, updatedBy, updatedAt: nowISO() };
    if (existing.length) {
        const { data, error } = await supabase
            .from('systemsettings')
            .update(payload)
            .eq('_id', existing[0]._id)
            .select();
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        return data?.[0];
    }
    const row = { _id: newId(), ...payload, createdAt: nowISO() };
    const { data, error } = await supabase.from('systemsettings').insert(row).select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0];
}

/** Validate holidayDays exactly like the routes (array of 0-6). */
function assertHolidayDays(holidayDays, message) {
    if (!Array.isArray(holidayDays) || !holidayDays.every((d) => d >= 0 && d <= 6)) {
        throw fail(message, 400);
    }
}

// ---------------------------------------------------------------------------
// attendanceAPI — backend/routes/attendance.js
// ---------------------------------------------------------------------------

export const attendanceAPI = {
    /** GET /api/attendance/:courseId/:date → { success, attendance, canEdit } */
    get: async (courseId, date) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const attendanceDate = parseAttendanceDateInput(date);
        let attendance = await findAttendanceByCourseDay(courseId, date);

        if (attendance) {
            await populateRecordUsers(attendance, ['name', 'rollNo', 'photo', 'role']);
        } else {
            // Route creates an empty placeholder when nothing exists yet.
            attendance = {
                course: str(courseId),
                date: attendanceDate.toISOString(),
                records: [],
                isLocked: false,
            };
        }

        return ok({
            success: true,
            attendance,
            canEdit: !attendance.isLocked,
        });
    },

    /** POST /api/attendance/range-report → { success, data: [{courseId,date,records}] } */
    getRange: async (courseIds, startDate, endDate) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        if (!Array.isArray(courseIds) || courseIds.length === 0 || !startDate || !endDate) {
            throw fail('Courses, start date and end date are required', 400);
        }
        const start = getAttendanceDayRange(startDate).start;
        const end = getAttendanceDayRange(endDate).end;
        if (start > end) {
            throw fail('Start date cannot be after end date', 400);
        }

        const requestedCourseIds = [...new Set(courseIds.map(String))];
        let allowedCourseIds = requestedCourseIds;
        if (user.role === 'teacher') {
            // Course.find({ _id: { $in }, teachers: userId })
            const { data: teacherCourses, error } = await supabase
                .from('courses')
                .select('_id, teachers')
                .in('_id', requestedCourseIds);
            if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
            allowedCourseIds = (teacherCourses || [])
                .filter((c) => Array.isArray(c.teachers) && c.teachers.includes(user._id))
                .map((c) => c._id);
        }
        if (!allowedCourseIds.length) return ok({ success: true, data: [] });

        const { data: attendances, error } = await supabase
            .from('attendances')
            .select('*')
            .in('course', allowedCourseIds)
            .gte('date', start.toISOString())
            .lte('date', end.toISOString())
            .order('date', { ascending: true });
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        await populateRecordUsers(attendances, ['name', 'rollNo', 'photo', 'role']);

        const data = attendances.map((attendance) => ({
            courseId: String(attendance.course),
            date: formatAttendanceDate(attendance.date),
            records: Array.isArray(attendance.records) ? attendance.records : [],
        }));
        return ok({ success: true, data });
    },

    /** POST /api/attendance (mark) → { success, attendance } */
    mark: async (data) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { courseId, date, records } = data || {};
        const attendanceDate = parseAttendanceDateInput(date);

        let attendance = await findAttendanceByCourseDay(courseId, date);
        if (!attendance) {
            attendance = {
                _id: newId(),
                course: str(courseId),
                date: attendanceDate.toISOString(),
                records: [],
                isLocked: false,
                isHoliday: false,
                createdAt: nowISO(),
            };
        }

        // Enrollments → paused students are skipped entirely (old route logic).
        const { data: enrollments, error: enrErr } = await supabase
            .from('enrollments')
            .select('user, isPaused')
            .eq('course', str(courseId));
        if (enrErr) throw fail(enrErr.message || 'Database request failed', enrErr.status || 400, { code: enrErr.code });
        const pausedUserIds = new Set(
            (enrollments || []).filter((e) => e.isPaused).map((e) => String(e.user))
        );

        const recs = Array.isArray(attendance.records) ? attendance.records : [];
        const markedAt = nowISO();

        for (const record of records || []) {
            const userIdStr = String(record?.userId ?? '');
            if (!userIdStr || pausedUserIds.has(userIdStr)) continue;

            const existingIndex = recs.findIndex(
                (r) => String(r?.user?._id ?? r?.user) === userIdStr
            );
            if (existingIndex >= 0) {
                // Upsert into the per-user record for this date.
                recs[existingIndex] = {
                    ...recs[existingIndex],
                    status: record.status,
                    mode: record.mode || 'onsite',
                    markedBy: user._id,
                    markedAt,
                };
            } else {
                recs.push({
                    user: userIdStr,
                    status: record.status,
                    mode: record.mode || 'onsite',
                    markedBy: user._id,
                    markedAt,
                });
            }
        }

        attendance.records = recs;
        attendance.updatedAt = nowISO();

        const { error: upErr } = await supabase
            .from('attendances')
            .upsert(attendance, { onConflict: '_id' });
        if (upErr) throw fail(upErr.message || 'Database request failed', upErr.status || 400, { code: upErr.code });

        // Har student ko toast + attendance refresh event (old route side-effects).
        try {
            const { data: courseRows } = await supabase
                .from('courses')
                .select('title')
                .eq('_id', str(courseId))
                .limit(1);
            const cTitle = courseRows?.[0]?.title || 'Course';
            const displayDate = new Date(attendanceDate).toLocaleDateString('en-US', {
                month: 'short', day: 'numeric', year: 'numeric',
            });
            for (const record of records || []) {
                const studentId = String(record?.userId ?? '');
                if (!studentId || pausedUserIds.has(studentId)) continue;
                notifyRooms('new_browser_notification', [studentId], {
                    title: 'Attendance Marked',
                    message: `Your attendance for "${cTitle}" on ${displayDate} is marked as ${record.status}.`,
                    url: '/student/attendance',
                });
                notifyRooms('attendance_updated', [studentId], {
                    courseId: str(courseId),
                    date: attendanceDate.toISOString(),
                    status: record.status || '',
                });
            }
        } catch (err) {
            console.warn('attendance notification failed:', err);
        }

        return ok({ success: true, attendance });
    },

    /** GET /api/attendance/report/:courseId → { success, attendances } */
    getReport: async (courseId) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { data: attendances, error } = await supabase
            .from('attendances')
            .select('*')
            .eq('course', str(courseId))
            .order('date', { ascending: true });
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        await populateRecordUsers(attendances, ['name', 'rollNo']);
        return ok({ success: true, attendances });
    },

    /** GET /api/attendance/my/:courseId → { success, attendances: [{date,status,markedAt}] } */
    getMy: async (courseId) => {
        const user = requireUser();
        const userIdStr = String(user._id);

        // Weekly off days for this role (studentHolidayDays / internHolidayDays).
        // An off day the teacher never marked must stay blank in the student
        // panel — it is a holiday, not an automatic absent.
        const holidayKey =
            user.role === 'intern'
                ? 'internHolidayDays'
                : user.role === 'student'
                    ? 'studentHolidayDays'
                    : null;
        const holidayDays = holidayKey ? await getSettingValue(holidayKey) : [];

        const { data: attendances, error } = await supabase
            .from('attendances')
            .select('*')
            .eq('course', str(courseId))
            .order('date', { ascending: true });
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        // --- Attendance window: first present → certificate issued ------------
        // A learner's record starts on the day they were first marked present
        // and stops on the day their certificate was issued. Days outside that
        // window stay blank instead of counting as an absent.
        let firstPresent = null;
        for (const a of attendances) {
            const recs = Array.isArray(a.records) ? a.records : [];
            const markedPresent = recs.some(
                (r) => String(r?.user?._id ?? r?.user) === userIdStr && r.status === 'present'
            );
            if (!markedPresent) continue;
            const day = formatAttendanceDate(a.date);
            if (!firstPresent || day < firstPresent) firstPresent = day;
        }
        // Never marked present → nothing has started yet for this learner.
        if (!firstPresent) return ok({ success: true, attendances: [] });

        const { data: certRows, error: certErr } = await supabase
            .from('certificates')
            .select('issuedAt, createdAt')
            .eq('user', userIdStr)
            .eq('course', str(courseId))
            .limit(1);
        if (certErr) {
            throw fail(certErr.message || 'Database request failed', certErr.status || 400, { code: certErr.code });
        }
        const issuedAt = certRows?.[0]?.issuedAt || certRows?.[0]?.createdAt || null;
        const issuedDay = issuedAt ? formatAttendanceDate(issuedAt) : null;
        // An end date before the start date would leave no window at all — ignore it.
        const lastDay = issuedDay && issuedDay >= firstPresent ? issuedDay : null;

        const myHistory = [];
        for (const a of attendances) {
            const day = formatAttendanceDate(a.date);
            if (day < firstPresent) continue; // before the first present
            if (lastDay && day > lastDay) continue; // certificate already issued

            const recs = Array.isArray(a.records) ? a.records : [];
            const userRecord = recs.find((r) => String(r?.user?._id ?? r?.user) === userIdStr);

            if (!userRecord) {
                // Day off (weekly holiday or flagged holiday) → no record = blank.
                const dow = new Date(new Date(a.date).getTime() + PKT_OFFSET_MS).getUTCDay();
                if (a.isHoliday === true || holidayDays.includes(dow)) continue;
            }

            myHistory.push({
                date: a.date,
                status: userRecord ? userRecord.status : 'absent',
                markedAt: userRecord ? userRecord.markedAt : null,
            });
        }
        return ok({ success: true, attendances: myHistory });
    },

    // --- Global holidays (SystemSetting key: 'globalHolidayDays') ----------

    /** GET /api/attendance/global-holidays → { success, holidayDays } */
    getGlobalHolidays: async () => {
        requireUser();
        return ok({ success: true, holidayDays: await getSettingValue('globalHolidayDays') });
    },

    /** PUT /api/attendance/global-holidays → { success, holidayDays } */
    updateGlobalHolidays: async (holidayDays) => {
        const user = requireUser();
        await requireScreenAccess(user, 'attendance_settings');
        assertHolidayDays(
            holidayDays,
            'Invalid holiday days. Must be array of numbers 0-6 (Sunday-Saturday)'
        );
        await upsertSetting(
            'globalHolidayDays',
            holidayDays,
            'Weekly off days for attendance (0=Sunday, 5=Friday, 6=Saturday)',
            user._id
        );
        return ok({ success: true, holidayDays });
    },

    // --- Student holidays (SystemSetting key: 'studentHolidayDays') --------

    /** GET /api/attendance/student-holidays → { success, holidayDays } */
    getStudentHolidays: async () => {
        requireUser();
        return ok({ success: true, holidayDays: await getSettingValue('studentHolidayDays') });
    },

    /** PUT /api/attendance/student-holidays → { success, holidayDays } */
    updateStudentHolidays: async (holidayDays) => {
        const user = requireUser();
        await requireScreenAccess(user, 'attendance_settings');
        assertHolidayDays(holidayDays, 'Invalid holiday days. Must be array of numbers 0-6');
        await upsertSetting(
            'studentHolidayDays',
            holidayDays,
            'Student weekly off days (0=Sunday, 6=Saturday)',
            user._id
        );
        return ok({ success: true, holidayDays });
    },

    // --- Intern holidays (SystemSetting key: 'internHolidayDays') ----------

    /** GET /api/attendance/intern-holidays → { success, holidayDays } */
    getInternHolidays: async () => {
        requireUser();
        return ok({ success: true, holidayDays: await getSettingValue('internHolidayDays') });
    },

    /** PUT /api/attendance/intern-holidays → { success, holidayDays } */
    updateInternHolidays: async (holidayDays) => {
        const user = requireUser();
        await requireScreenAccess(user, 'attendance_settings');
        assertHolidayDays(holidayDays, 'Invalid holiday days. Must be array of numbers 0-6');
        await upsertSetting(
            'internHolidayDays',
            holidayDays,
            'Intern weekly off days (0=Sunday, 6=Saturday)',
            user._id
        );
        return ok({ success: true, holidayDays });
    },

    /**
     * GET /api/attendance/stats/:courseId
     * → { success, totalDays, holidayDays, studentStats }
     * Aggregation is reproduced client-side over the fetched rows (same math).
     */
    getStats: async (courseId) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { data: courses, error: cErr } = await supabase
            .from('courses')
            .select('*')
            .eq('_id', str(courseId))
            .limit(1);
        if (cErr) throw fail(cErr.message || 'Database request failed', cErr.status || 400, { code: cErr.code });
        if (!courses.length) throw fail('Course not found', 404);

        const holidayDays = await getSettingValue('globalHolidayDays');

        // Attendance.find({ course, isHoliday: { $ne: true } }) — NULL counts
        // as "not a holiday", hence the explicit or().
        const { data: attendances, error } = await supabase
            .from('attendances')
            .select('*')
            .eq('course', str(courseId))
            .or('isHoliday.is.null,isHoliday.eq.false');
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        await populateRecordUsers(attendances, ['name', 'rollNo']);

        const totalDays = attendances.length;
        const stats = {};

        for (const att of attendances) {
            for (const record of Array.isArray(att.records) ? att.records : []) {
                const userId = record?.user?._id
                    ? String(record.user._id)
                    : record?.user
                        ? String(record.user)
                        : '';
                if (!userId) continue;

                if (!stats[userId]) {
                    stats[userId] = {
                        name: record.user?.name || 'Unknown',
                        rollNo: record.user?.rollNo || '',
                        present: 0,
                        absent: 0,
                        totalDays: 0,
                    };
                }
                stats[userId].totalDays++;
                if (record.status === 'present') stats[userId].present++;
                else stats[userId].absent++;
            }
        }

        Object.values(stats).forEach((s) => {
            s.percentage = s.totalDays > 0 ? Math.round((s.present / s.totalDays) * 100) : 0;
        });

        return ok({
            success: true,
            totalDays,
            holidayDays,
            studentStats: Object.values(stats),
        });
    },

    /**
     * GET /api/attendance/student/:userId (id or rollNo)
     * → { success, data: [{ courseId, courseTitle, courseCategory, present,
     *                        absent, logs: [{date,dateKey,status,isHoliday,note}] }] }
     */
    getStudentAttendance: async (userId) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const resolved = await resolveUserByIdOrRollNo(userId);
        if (!resolved) return ok({ success: true, data: [] });

        const { data: enrollments, error: enrErr } = await supabase
            .from('enrollments')
            .select('course')
            .eq('user', resolved._id);
        if (enrErr) throw fail(enrErr.message || 'Database request failed', enrErr.status || 400, { code: enrErr.code });

        const courseIds = [...new Set((enrollments || []).map((e) => e.course).filter(Boolean))];
        if (!courseIds.length) return ok({ success: true, data: [] });

        const { data: attendances, error } = await supabase
            .from('attendances')
            .select('*')
            .in('course', courseIds)
            .order('date', { ascending: false });
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        // populate('course', 'title category')
        await attachPicked(attendances, 'course', 'courses', ['title', 'category']);

        const resolvedUserIdStr = String(resolved._id);
        const result = {};

        for (const att of attendances) {
            if (!att.course) continue; // Skip if course is missing
            const courseId = String(att.course._id);

            if (!result[courseId]) {
                result[courseId] = {
                    courseId,
                    courseTitle: att.course.title,
                    courseCategory: att.course.category,
                    present: 0,
                    absent: 0,
                    logs: [],
                };
            }

            const recs = Array.isArray(att.records) ? att.records : [];
            const record = recs.find((r) => String(r?.user?._id ?? r?.user) === resolvedUserIdStr);
            const status = record ? record.status : 'absent';

            if (status === 'present') result[courseId].present++;
            else if (status === 'absent') result[courseId].absent++;

            const log = {
                date: att.date,
                dateKey: formatAttendanceDate(att.date),
                status,
                isHoliday: att.isHoliday,
            };
            if (att.note !== undefined) log.note = att.note; // legacy field, if present
            result[courseId].logs.push(log);
        }

        return ok({ success: true, data: Object.values(result) });
    },
};

// ---------------------------------------------------------------------------
// Shared identity resolution (routes accept an ObjectId OR a roll number)
// ---------------------------------------------------------------------------

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

async function resolveUserByIdOrRollNo(input) {
    const s = str(input);
    if (!s) return null;
    let query = supabase.from('users').select('*');
    if (OBJECT_ID_RE.test(s)) {
        query = query.or(`_id.eq.${s},rollNo.eq.${s}`);
    } else {
        query = query.eq('rollNo', s);
    }
    const { data, error } = await query.limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0] || null;
}

// ---------------------------------------------------------------------------
// dailyTaskAPI — backend/routes/dailyTasks.js
// ---------------------------------------------------------------------------

/** Fee.findOne({user, course}) → any installment ≥ 7… (>=0 days) past due. */
async function hasOverdueFee(userId, courseId) {
    const { data, error } = await supabase
        .from('fees')
        .select('installments')
        .eq('user', str(userId))
        .eq('course', str(courseId))
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    const fee = data?.[0];
    if (!fee || !Array.isArray(fee.installments) || !fee.installments.length) return false;

    const now = Date.now();
    for (const inst of fee.installments) {
        if (inst?.status !== 'verified' && inst?.status !== 'paid') {
            const dueDate = new Date(inst?.dueDate);
            const daysPastDue = Math.floor((now - dueDate.getTime()) / DAY_MS);
            if (daysPastDue >= 0) return true;
        }
    }
    return false;
}

async function fetchTaskById(id, notFoundMessage = 'Task not found') {
    const { data, error } = await supabase
        .from('dailytasks')
        .select('*')
        .eq('_id', str(id))
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!data.length) throw fail(notFoundMessage, 404);
    return data[0];
}

async function saveTask(task) {
    task.updatedAt = nowISO();
    const { error } = await supabase
        .from('dailytasks')
        .upsert(task, { onConflict: '_id' });
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return task;
}

export const dailyTaskAPI = {
    /**
     * POST /api/daily-tasks → { success, data: task }
     * 201 for a new submission, 200 for a resubmission (route logic).
     */
    submit: async (data) => {
        const user = requireUser();
        requireRole(user, 'intern', 'student');
        const { courseId, content, workLink, taskId } = data || {};

        // Course must exist
        const { data: courses, error: cErr } = await supabase
            .from('courses')
            .select('_id')
            .eq('_id', str(courseId))
            .limit(1);
        if (cErr) throw fail(cErr.message || 'Database request failed', cErr.status || 400, { code: cErr.code });
        if (!courses.length) throw fail('Course not found', 404);

        // Overdue-fee gate
        if (await hasOverdueFee(user._id, courseId)) {
            throw fail(
                'You have an overdue fee payment. Please pay your installment to submit daily tasks.',
                403,
                { code: 'FEE_OVERDUE' }
            );
        }

        // Paused-enrollment gate
        const { data: enrollments, error: enrErr } = await supabase
            .from('enrollments')
            .select('_id, isPaused')
            .eq('user', str(user._id))
            .eq('course', str(courseId))
            .limit(1);
        if (enrErr) throw fail(enrErr.message || 'Database request failed', enrErr.status || 400, { code: enrErr.code });
        if (enrollments?.[0]?.isPaused) {
            throw fail(
                'Your access to this course has been temporarily paused by your teacher.',
                403,
                { code: 'PAUSED' }
            );
        }

        let task;

        if (taskId) {
            // Resubmission: only the owner's rejected task may be resubmitted.
            const { data: rows, error: tErr } = await supabase
                .from('dailytasks')
                .select('*')
                .eq('_id', str(taskId))
                .eq('user', str(user._id))
                .limit(1);
            if (tErr) throw fail(tErr.message || 'Database request failed', tErr.status || 400, { code: tErr.code });
            task = rows?.[0];
            if (!task) throw fail('Task not found or unauthorized', 404);
            if (task.status !== 'rejected') throw fail('Only rejected tasks can be resubmitted', 400);

            task.content = content || task.content;
            task.workLink = workLink !== undefined ? workLink : task.workLink;
            task.status = 'submitted';
            task.marks = 0;
            task.feedback = '';
            await saveTask(task);
        } else {
            // New submission (content is required, like the mongoose schema).
            if (content === undefined || content === null || content === '') {
                throw fail('Task description is required', 500);
            }
            const ts = nowISO();
            task = {
                _id: newId(),
                user: str(user._id),
                course: str(courseId),
                content,
                workLink: workLink ?? null,
                date: ts,
                marks: 0,
                feedback: '',
                status: 'submitted',
                createdAt: ts,
                updatedAt: ts,
            };
            const { error: insErr } = await supabase.from('dailytasks').insert(task);
            if (insErr) throw fail(insErr.message || 'Database request failed', insErr.status || 400, { code: insErr.code });
        }

        // Teachers ko real-time 'new_daily_task' (old route side-effect).
        try {
            const { data: cRows } = await supabase
                .from('courses')
                .select('title, teachers')
                .eq('_id', str(courseId))
                .limit(1);
            const teacherIds = (cRows?.[0]?.teachers || []).map((t) => (t && t._id) || t);
            if (teacherIds.length) {
                notifyRooms('new_daily_task', teacherIds, {
                    studentName: user.name || '',
                    courseTitle: cRows[0].title || 'Course',
                    courseId: str(courseId),
                    taskId: String(task._id),
                });
            }
        } catch (err) {
            console.warn('daily task notification failed:', err);
        }

        return ok({ success: true, data: task }, taskId ? 200 : 201);
    },

    /** GET /api/daily-tasks/course/:courseId → { success, count, data } (user populated) */
    getByCourse: async (courseId) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { data: tasks, error } = await supabase
            .from('dailytasks')
            .select('*')
            .eq('course', str(courseId))
            .order('createdAt', { ascending: false });
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        await attachPicked(tasks, 'user', 'users', ['name', 'email', 'rollNo', 'photo', 'role']);
        return ok({ success: true, count: tasks.length, data: tasks });
    },

    /** GET /api/daily-tasks/my/:courseId → { success, count, data } */
    getMy: async (courseId) => {
        const user = requireUser();
        requireRole(user, 'intern', 'student');

        const { data: tasks, error } = await supabase
            .from('dailytasks')
            .select('*')
            .eq('course', str(courseId))
            .eq('user', str(user._id))
            .order('createdAt', { ascending: false });
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        return ok({ success: true, count: tasks.length, data: tasks });
    },

    /** PUT /api/daily-tasks/:id/grade → { success, data: task } */
    grade: async (id, data) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const task = await fetchTaskById(id, 'Task not found');
        const { marks, feedback, status } = data || {};

        task.marks = marks !== undefined ? marks : task.marks;
        task.feedback = feedback || task.feedback;
        task.gradedBy = str(user._id);
        task.gradedAt = nowISO();
        task.status = status || 'graded';
        await saveTask(task);

        // Student ko bell row + toast (old route side-effects).
        const wTitle = task.status === 'rejected' ? 'Work Log Rejected ❌' : 'Work Log Graded ✅';
        const wMessage = task.status === 'rejected'
            ? `Your work log has been rejected. Feedback: ${feedback || 'Please review.'}`
            : `Your work log has been graded. Marks: ${marks}/10`;
        await notifyUsers(
            [{
                user: str(task.user),
                title: wTitle,
                message: wMessage,
                type: 'graded',
            }],
            { url: '/student/notebook' }
        );

        return ok({ success: true, data: task });
    },

    /** PUT /api/daily-tasks/:id (owner edit) → { success, data: task } */
    edit: async (id, data) => {
        const user = requireUser();
        requireRole(user, 'student', 'intern');

        const task = await fetchTaskById(id, 'Task not found');
        if (String(task.user) !== String(user._id)) {
            throw fail('Unauthorized', 403);
        }
        if (task.status === 'verified' || task.status === 'graded') {
            throw fail('Cannot edit a task that has already been graded by the teacher.', 400);
        }

        const { content, workLink } = data || {};
        task.content = content || task.content;
        task.workLink = workLink !== undefined ? workLink : task.workLink;
        await saveTask(task);

        return ok({ success: true, data: task });
    },

    /** DELETE /api/daily-tasks/:id → { success, message } */
    delete: async (id) => {
        const user = requireUser();

        const task = await fetchTaskById(id, 'Task not found');

        const isTeacher = user.role === 'teacher' || user.role === 'admin';
        const isOwner = String(task.user) === String(user._id);

        if (!isTeacher && !isOwner) throw fail('Unauthorized', 403);
        if (isOwner && !isTeacher && (task.status === 'verified' || task.status === 'graded')) {
            throw fail('Cannot delete a task that has been graded by the teacher.', 400);
        }

        const { error } = await supabase.from('dailytasks').delete().eq('_id', str(id));
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        return ok({ success: true, message: 'Task deleted successfully' });
    },

    /** GET /api/daily-tasks/user/:userId (id or rollNo) → { success, count, data } (course populated) */
    getUserDailyTasks: async (userId) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const resolved = await resolveUserByIdOrRollNo(userId);
        if (!resolved) return ok({ success: true, count: 0, data: [] });

        const { data: tasks, error } = await supabase
            .from('dailytasks')
            .select('*')
            .eq('user', resolved._id)
            .order('createdAt', { ascending: false });
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        await attachPicked(tasks, 'course', 'courses', ['title', 'category']);
        return ok({ success: true, count: tasks.length, data: tasks });
    },
};
