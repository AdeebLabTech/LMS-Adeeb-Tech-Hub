/**
 * Supabase-backed implementation of two API contract modules:
 *
 *   - courseAPI     → backend/routes/courses.js
 *   - enrollmentAPI → backend/routes/enrollments.js (+ models/Enrollment.updateActiveStatus)
 *
 * Every method keeps the exact name/signature of the axios client in
 * `frontend/src/services/api.js` and returns the exact `res.data` payload the
 * old Express route returned (via ok()), or an axios-like error
 * (`err.response.data.message`) built with fail().
 *
 * Server-side concerns reproduced client-side:
 *   - `protect`                          → requireUser() / currentUserId()
 *   - `authorize(...)`                   → requireRole()
 *   - `requireScreenAccess('course_management')` → teacherscreenassignments lookup
 *   - mongoose `.populate()`             → attachRefs() + batched, field-picked
 *                                          user fetches (teachers / user / course)
 *   - `$inc` counters                    → read-modify-write (views/likes)
 *   - `uploadCourse.single('image')`     → uploadFile() → public URL
 *   - `enrollment.updateActiveStatus()`  → ported into getMy()/getAll()
 *
 * NOT reproducible from the browser (silently skipped, old server only):
 *   - socket.io emits / web-push notifications fired by some old routes.
 */

import { supabase } from '../../utils/supabase';
import {
    ok,
    fail,
    run,
    runOne,
    attachRefs,
    getSession,
    currentUserId,
    requireUser,
    uploadFile,
    newId,
    nowISO,
    str,
} from './_client';

// ---------------------------------------------------------------------------
// Roles / screens (backend/middleware/auth.js + middleware/screenAccess.js)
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
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    if (!data.length) {
        throw fail('You do not have access to this screen. Contact admin.', 403);
    }
}

// ---------------------------------------------------------------------------
// Populate helpers (mongoose .populate() replicas)
// ---------------------------------------------------------------------------

const pick = (obj, fields) => {
    const out = {};
    if (!obj) return out;
    for (const f of fields) if (obj[f] !== undefined) out[f] = obj[f];
    return out;
};

/** Normalize a ref value that may already have been populated ({_id}). */
const uidOf = (v) => {
    if (v === undefined || v === null || v === '') return '';
    if (typeof v === 'object') return v._id ? String(v._id) : '';
    return String(v);
};

async function fetchUsersMap(ids) {
    const unique = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!unique.length) return new Map();
    const { data, error } = await supabase.from('users').select('*').in('_id', unique);
    if (error) throw fail(error.message || 'populate failed', 400, { code: error.code });
    return new Map((data || []).map((u) => [String(u._id), u]));
}

/**
 * populate('teachers', 'name email specialization photo') — `teachers` is a
 * jsonb array, so attachRefs() (single-id refs) can't handle it.
 */
async function attachTeachers(rows) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length) return rows;

    const ids = list.flatMap((r) =>
        Array.isArray(r?.teachers) ? r.teachers : []
    );
    const byId = await fetchUsersMap(ids);

    for (const r of list) {
        if (!r) continue;
        const source = Array.isArray(r.teachers) ? r.teachers : [];
        r.teachers = source.map((id) => {
            const u = byId.get(String(id));
            return u
                ? { _id: u._id, ...pick(u, ['name', 'email', 'specialization', 'photo']) }
                : null;
        });
    }
    return rows;
}

/** populate(field, fields) for flat rows: replaces the id with a picked doc. */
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
    const byId = new Map(data.map((d) => [String(d._id), d]));

    for (const r of list) {
        if (!r) continue;
        const id = r[field];
        const found = id ? byId.get(String(id)) : null;
        r[field] = found ? { _id: found._id, ...pick(found, fields) } : null;
    }
    return rows;
}

/** populate('course', select) after attachRefs — narrows to the picked shape. */
function narrowRef(row, field, fields) {
    if (row && row[field] && typeof row[field] === 'object') {
        row[field] = { ...pick(row[field], fields) };
    }
    return row;
}

// ---------------------------------------------------------------------------
// PKT date helpers (backend/utils/attendanceDate.js) — for the teacher
// dashboard's "today's attendance" window.
// ---------------------------------------------------------------------------

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function startOfPkDay(ms) {
    return new Date(Math.floor((ms + PKT_OFFSET_MS) / DAY_MS) * DAY_MS - PKT_OFFSET_MS);
}

/** Asia/Karachi calendar day containing `date`, as {start, end} instants. */
function getAttendanceDayRange(date) {
    const d = date instanceof Date ? startOfPkDay(date.getTime()) : startOfPkDay(Date.now());
    return { start: d, end: new Date(d.getTime() + DAY_MS - 1) };
}

// ---------------------------------------------------------------------------
// Payload helpers (multer `uploadCourse.single('image')` replacement)
// ---------------------------------------------------------------------------

const isFileLike = (v) =>
    v &&
    typeof v === 'object' &&
    typeof v.name === 'string' &&
    typeof v.size === 'number';

/**
 * Split an axios payload into plain fields + an optional uploaded file.
 * FormData values arrive as strings; repeated keys (teachers) become arrays —
 * exactly what multer produced for the old routes.
 */
function readPayload(data) {
    if (!(data instanceof FormData)) {
        return { fields: { ...(data || {}) }, file: null };
    }
    const fields = {};
    let file = null;
    for (const [key, value] of data.entries()) {
        if (key === 'image' && isFileLike(value)) {
            file = value;
            continue;
        }
        if (key in fields) {
            fields[key] = Array.isArray(fields[key]) ? [...fields[key], value] : [fields[key], value];
        } else {
            fields[key] = value;
        }
    }
    return { fields, file };
}

/** Old route: teachers.map(t => String(t).replace(/[\[\]\'\"\s]/g,'').split(',')).flat().filter(Boolean) */
function parseTeachers(raw) {
    if (raw === undefined || raw === null || raw === '') return [];
    const arr = Array.isArray(raw) ? raw : [raw];
    return arr
        .map((t) => String(t).replace(/[[\]'"\s]/g, '').split(','))
        .flat()
        .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Course schema validation (backend/models/Course.js — mongoose messages)
// ---------------------------------------------------------------------------

const COURSE_FIELDS = [
    'title', 'description', 'image', 'fee', 'originalPrice', 'durationMonths',
    'city', 'teachers', 'jober', 'targetAudience', 'location', 'maxStudents',
    'enrolledCount', 'isActive', 'category', 'rating', 'bookLink',
    'pausedTeachers', 'holidayDays', 'views', 'likes', 'likedBy',
];

const COURSE_REQUIRED = [
    ['title', 'Course title is required'],
    ['description', 'Description is required'],
    ['fee', 'Fee is required'],
    ['city', 'City is required'],
    ['targetAudience', null], // schema has no custom message
    ['location', 'Location is required'],
];

const COURSE_ENUMS = {
    city: ['Bahawalpur', 'Islamabad'],
    targetAudience: ['students', 'interns'],
    location: ['islamabad', 'bahawalpur'],
};

/**
 * Validate (and cast) the fields present in `fields`, mirroring mongoose's
 * create / update-validator behaviour. Throws a 500 like the old route's
 * catch-all (`res.status(500).json({ success:false, message: error.message })`).
 */
function validateCourseFields(fields, { partial = false } = {}) {
    const problems = [];
    const out = { ...fields };

    if (!partial) {
        for (const [path, message] of COURSE_REQUIRED) {
            const v = out[path];
            if (v === undefined || v === null || v === '') {
                problems.push(
                    message
                        ? `${path}: ${message}`
                        : `${path}: Path \`${path}\` is required.`
                );
            }
        }
    }

    for (const [path, allowed] of Object.entries(COURSE_ENUMS)) {
        if (out[path] === undefined || out[path] === null || out[path] === '') continue;
        if (!allowed.includes(out[path])) {
            problems.push(`${path}: \`${out[path]}\` is not a valid enum value for path \`${path}\`.`);
        }
    }

    if ('durationMonths' in out && out.durationMonths !== undefined && out.durationMonths !== null && out.durationMonths !== '') {
        const n = Number(out.durationMonths);
        if (Number.isNaN(n)) {
            problems.push(
                `durationMonths: Cast to Number failed for value "${out.durationMonths}" at path "durationMonths" because of its type \`String\``
            );
        } else {
            out.durationMonths = n;
            if (n < 1) problems.push('durationMonths: Duration must be at least 1 month');
            if (n > 10) problems.push('durationMonths: Duration cannot exceed 10 months');
        }
    } else if ('durationMonths' in out) {
        out.durationMonths = out.durationMonths === '' ? null : out.durationMonths;
    }

    if ('holidayDays' in out && out.holidayDays != null) {
        const arr = Array.isArray(out.holidayDays) ? out.holidayDays : null;
        if (!arr || !arr.every((d) => d >= 0 && d <= 6)) {
            problems.push('holidayDays: Holiday days must be between 0 (Sunday) and 6 (Saturday)');
        }
    }

    if (problems.length) {
        throw fail(`Course validation failed: ${problems.join(', ')}`, 500);
    }
    return out;
}

/** fee is stored as text but Fee.totalFee is a number (mongoose cast). */
function castNumber(value, path) {
    const n = Number(value);
    if (value === undefined || value === null || value === '' || Number.isNaN(n)) {
        throw fail(
            `Cast to Number failed for value "${value}" at path "${path}" because of its type \`String\``,
            500
        );
    }
    return n;
}

/** Course.find({ teachers, pausedTeachers: { $nin } }) over the jsonb arrays. */
function teacherCoursesFilter(courses, teacherId) {
    return (courses || []).filter((c) =>
        Array.isArray(c.teachers) && c.teachers.map(String).includes(teacherId)
    );
}

// ---------------------------------------------------------------------------
// courseAPI — backend/routes/courses.js
// ---------------------------------------------------------------------------

async function fetchCourse(id) {
    const row = await runOne(
        supabase.from('courses').select('*').eq('_id', str(id)).limit(1),
        'Course not found'
    );
    return row.data;
}

async function populateCourseRefs(courses) {
    const list = Array.isArray(courses) ? courses : [courses];
    await attachRefs(list, { jober: { as: 'jober', table: 'users' } });
    await attachTeachers(list);
    return courses;
}

/** Save a course row and return the updated document. */
async function saveCourse(course) {
    course.updatedAt = nowISO();
    const { data, error } = await supabase
        .from('courses')
        .upsert(course, { onConflict: '_id' })
        .select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0] || course;
}

/** POST/PUT body → schema fields (+ optional uploaded image URL). */
async function buildCourseWrite(fields, { fileId, file }) {
    const body = {};
    for (const key of COURSE_FIELDS) {
        if (key in fields) body[key] = fields[key];
    }

    if (file) {
        const safeName = encodeURIComponent(file.name || 'image');
        const { data } = await uploadFile(`courses/${fileId}/${safeName}`, file);
        body.image = data.url;
    } else if (fields.existingImage) {
        // Old route: `else if (bodyData.existingImage) bodyData.image = existingImage`
        body.image = fields.existingImage;
    }

    if ('teachers' in body) body.teachers = parseTeachers(body.teachers);
    if ('durationMonths' in body) {
        body.durationMonths =
            body.durationMonths === '' || body.durationMonths === null
                ? null
                : Number(body.durationMonths);
    }

    return body;
}

async function assertActiveTeachers(teachers) {
    if (!teachers || !teachers.length) return;
    const { data, error } = await supabase
        .from('users')
        .select('_id, role, isVerified, isActive')
        .in('_id', teachers.map(String));
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    // User.countDocuments({ _id: { $in }, role:'teacher', isVerified:true, isActive:{$ne:false} })
    const validCount = (data || []).filter(
        (u) => u.role === 'teacher' && u.isVerified && u.isActive !== false
    ).length;
    if (validCount !== teachers.length) {
        throw fail('Please select active teachers only', 400);
    }
}

export const courseAPI = {
    /**
     * GET /api/courses (public, with role-aware filtering for students/interns)
     * → { success, count, data }
     */
    getAll: async (params) => {
        const { targetAudience, location, city, isActive, search } = params || {};

        const filters = {};
        let enrolledCourseIds = [];

        // Old route read the Bearer token manually so the route stayed public:
        // students/interns get location + audience + active filters forced, and
        // their already-enrolled courses are always merged back in.
        const { user } = getSession();
        if (user && (user.role === 'student' || user.role === 'intern')) {
            if (user.location) filters.location = user.location;
            filters.targetAudience = user.role === 'student' ? 'students' : 'interns';
            filters.isActive = true;

            const { data: myEnrollments } = await run(
                supabase.from('enrollments').select('course').eq('user', str(user._id))
            );
            enrolledCourseIds = (myEnrollments || []).map((e) => e.course).filter(Boolean);
        }

        if (targetAudience && !filters.targetAudience) filters.targetAudience = targetAudience;
        if (location && !filters.location) filters.location = location;
        if (city) filters.city = city;
        if (isActive !== undefined && filters.isActive === undefined) {
            filters.isActive = isActive === true || isActive === 'true';
        }

        let query = supabase.from('courses').select('*');
        if (filters.targetAudience) query = query.eq('targetAudience', filters.targetAudience);
        if (filters.location) query = query.ilike('location', str(filters.location).trim());
        if (filters.city) query = query.ilike('city', str(filters.city).trim());
        if (filters.isActive !== undefined) query = query.eq('isActive', filters.isActive);

        if (search) {
            // title/description case-insensitive substring match (old $regex 'i')
            const cleaned = str(search).replace(/[(),]/g, '');
            const pattern = `%${cleaned.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
            query = query.or(`title.ilike.${pattern},description.ilike.${pattern}`);
        }

        const { data: courses } = await run(
            query.order('createdAt', { ascending: false })
        );
        let data = courses || [];

        // Merge in enrolled courses that the filters hid (old route did this too)
        if (enrolledCourseIds.length > 0) {
            const existingIds = new Set(data.map((c) => String(c._id)));
            const missingIds = enrolledCourseIds.filter((id) => !existingIds.has(String(id)));
            if (missingIds.length > 0) {
                const { data: extras } = await run(
                    supabase
                        .from('courses')
                        .select('*')
                        .in('_id', missingIds)
                        .order('createdAt', { ascending: false })
                );
                data = [...data, ...(extras || [])];
            }
        }

        await populateCourseRefs(data);
        return ok({ success: true, count: data.length, data });
    },

    /** GET /api/courses/:id → { success, course } (teachers + jober populated) */
    getOne: async (id) => {
        const course = await fetchCourse(id);
        await populateCourseRefs(course);
        return ok({ success: true, course });
    },

    /** POST /api/courses/:id/view → { success, views } (read-modify-write) */
    addView: async (id) => {
        const course = await fetchCourse(id);
        const views = Number(course.views || 0) + 1;
        await run(
            supabase
                .from('courses')
                .update({ views, updatedAt: nowISO() })
                .eq('_id', str(id))
                .select()
        );
        return ok({ success: true, views });
    },

    /** POST /api/courses/:id/like (protect) → { success, likes, isLiked } */
    addLike: async (id) => {
        const userId = currentUserId();
        if (!userId) throw fail('Not authorized', 401);

        const course = await fetchCourse(id);
        const likedBy = Array.isArray(course.likedBy) ? course.likedBy.map(String) : [];
        const alreadyLiked = likedBy.includes(String(userId));

        let likes = Number(course.likes || 0);
        let nextLiked;
        if (alreadyLiked) {
            nextLiked = likedBy.filter((x) => x !== String(userId));
            likes = Math.max(0, likes - 1);
        } else {
            nextLiked = [...likedBy, String(userId)];
            likes += 1;
        }

        await run(
            supabase
                .from('courses')
                .update({ likedBy: nextLiked, likes, updatedAt: nowISO() })
                .eq('_id', str(id))
                .select()
        );
        return ok({ success: true, likes, isLiked: !alreadyLiked });
    },

    /** POST /api/courses (protect + screen) → 201 { success, course } */
    create: async (data) => {
        const user = requireUser();
        await requireScreenAccess(user, 'course_management');

        const { fields, file } = readPayload(data);
        const write = await buildCourseWrite(fields, { fileId: newId(), file });
        if ('teachers' in write) await assertActiveTeachers(write.teachers);

        const validated = validateCourseFields(write, { partial: false });

        const ts = nowISO();
        const course = {
            _id: newId(),
            ...validated,
            image: validated.image || '',
            originalPrice: validated.originalPrice || '',
            durationMonths: validated.durationMonths ?? null,
            teachers: validated.teachers || [],
            jober: validated.jober ?? null,
            maxStudents: validated.maxStudents ?? 50,
            enrolledCount: validated.enrolledCount ?? 0,
            isActive: validated.isActive ?? true,
            category: validated.category || 'General',
            rating: validated.rating ?? 0,
            bookLink: validated.bookLink || '',
            pausedTeachers: validated.pausedTeachers || [],
            holidayDays: validated.holidayDays || [],
            views: validated.views ?? 0,
            likes: validated.likes ?? 0,
            likedBy: validated.likedBy || [],
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: rows, error } = await supabase.from('courses').insert(course).select();
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        return ok({ success: true, course: rows?.[0] || course }, 201);
    },

    /** PUT /api/courses/:id (protect + screen) → { success, course } */
    update: async (id, data) => {
        const user = requireUser();
        await requireScreenAccess(user, 'course_management');

        const course = await fetchCourse(id);

        const { fields, file } = readPayload(data);
        const write = await buildCourseWrite(fields, { fileId: str(id), file });
        if ('teachers' in write) await assertActiveTeachers(write.teachers);

        const validated = validateCourseFields(write, { partial: true });

        // NOTE (deliberate deviation): the old route reset `teachers` to [] on
        // every PUT that omitted the key (e.g. the isActive toggle), wiping the
        // assignment. Here `teachers` is only touched when actually provided.
        const patch = { ...validated, updatedAt: nowISO() };
        const updated = await saveCourse({ ...course, ...patch });
        return ok({ success: true, course: updated });
    },

    /** DELETE /api/courses/:id (protect + screen) → { success, message } */
    delete: async (id) => {
        const user = requireUser();
        await requireScreenAccess(user, 'course_management');

        await fetchCourse(id); // 404 when missing

        const cid = str(id);
        // Cascade delete — same collection list as the old route.
        const cascade = [
            'enrollments',
            'assignments',
            'attendances',
            'fees',
            'dailytasks',
            'tests',
            'certificates',
            'liveclasses',
            'globalmessages',
        ];
        await Promise.all(
            cascade.map((table) => run(supabase.from(table).delete().eq('course', cid)))
        );
        await run(supabase.from('courses').delete().eq('_id', cid));

        return ok({ success: true, message: 'Course and all related data deleted' });
    },

    /** GET /api/courses/:id/students (admin, teacher) → { success, count, students } */
    getStudents: async (id) => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');

        const { data: enrollments } = await run(
            supabase
                .from('enrollments')
                .select('*')
                .eq('course', str(id))
                .eq('status', 'enrolled')
                .order('createdAt', { ascending: true })
        );
        const rows = enrollments || [];
        await attachPicked(rows, 'user', 'users', ['name', 'email', 'phone', 'photo', 'rollNo', 'role']);

        const students = rows.map((e) => e.user);
        return ok({ success: true, count: students.length, students });
    },

    /**
     * GET /api/courses/teacher/dashboard (teacher, admin) → { success, data }
     * All aggregation (enrollment/assignment/attendance/unread-message counts)
     * reproduced client-side over batched queries.
     */
    getTeacherDashboard: async () => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');
        const teacherId = str(user._id);

        // Courses where this teacher is assigned AND not paused.
        // Filter client-side with teacherCoursesFilter() instead of PostgREST
        // `.contains('teachers', [teacherId])`, which sends Postgres array
        // syntax `{id}` and throws `22P02: invalid input syntax for type json`
        // when `teachers` is a json/jsonb column.
        const { data: assigned } = await run(
            supabase
                .from('courses')
                .select(
                    '_id, title, category, targetAudience, location, city, isActive, durationMonths, bookLink, teachers, pausedTeachers'
                )
                .order('createdAt', { ascending: true })
        );
        const allCourses = teacherCoursesFilter(assigned || [], teacherId).filter(
            (c) => !(Array.isArray(c.pausedTeachers) && c.pausedTeachers.map(String).includes(teacherId))
        );

        if (!allCourses.length) return ok({ success: true, data: [] });

        const courseIds = allCourses.map((c) => c._id);
        const todayRange = getAttendanceDayRange(new Date());

        // One batched query per related collection
        const [enrRes, asgRes, attRes, msgRes] = await Promise.all([
            run(
                supabase
                    .from('enrollments')
                    .select('*')
                    .in('course', courseIds)
                    .order('createdAt', { ascending: true })
            ),
            run(supabase.from('assignments').select('*').in('course', courseIds)),
            run(
                supabase
                    .from('attendances')
                    .select('*')
                    .in('course', courseIds)
                    .gte('date', todayRange.start.toISOString())
                    .lte('date', todayRange.end.toISOString())
            ),
            run(
                supabase
                    .from('globalmessages')
                    .select('course')
                    .eq('recipient', teacherId)
                    .in('course', courseIds)
                    .eq('isRead', false)
            ),
        ]);

        const enrollments = enrRes.data || [];
        await attachPicked(
            enrollments,
            'user',
            'users',
            ['name', 'email', 'rollNo', 'photo', 'role', 'attendType', 'guardianPhone', 'lastSeen', 'classTime']
        );
        // mongoose .select('course user isActive status isPaused')
        const selectedEnrollments = enrollments.map((e) => ({
            _id: e._id,
            course: e.course,
            user: e.user,
            isActive: e.isActive,
            status: e.status,
            isPaused: e.isPaused,
        }));

        const enrollmentMap = {};
        const assignmentMap = {};
        const attendanceMap = {};
        const unreadMessageMap = {};
        courseIds.forEach((id) => {
            enrollmentMap[id] = [];
            assignmentMap[id] = { pending: 0 };
            attendanceMap[id] = { present: 0, absent: 0 };
            unreadMessageMap[id] = 0;
        });

        selectedEnrollments.forEach((e) => {
            const courseId = uidOf(e.course);
            if (courseId && enrollmentMap[courseId]) enrollmentMap[courseId].push(e);
        });

        // Only active members are counted (Quick Attendance parity)
        const activeUserIds = {};
        courseIds.forEach((id) => { activeUserIds[id] = new Set(); });
        selectedEnrollments.forEach((e) => {
            const courseId = uidOf(e.course);
            const userId = uidOf(e.user);
            if (!courseId || !userId || !activeUserIds[courseId]) return;
            if (e.isActive && e.status !== 'completed' && !e.isPaused) {
                activeUserIds[courseId].add(userId);
            }
        });

        (asgRes.data || []).forEach((a) => {
            const courseId = uidOf(a.course);
            if (!assignmentMap[courseId]) return;
            const hasUngraded = (Array.isArray(a.submissions) ? a.submissions : []).some((s) => {
                const isUngraded = typeof s?.marks !== 'number';
                return isUngraded && s?.status !== 'graded' && s?.status !== 'rejected';
            });
            if (hasUngraded) assignmentMap[courseId].pending++;
        });

        (attRes.data || []).forEach((att) => {
            const courseId = uidOf(att.course);
            if (!attendanceMap[courseId]) return;
            const active = activeUserIds[courseId];
            (Array.isArray(att.records) ? att.records : []).forEach((r) => {
                const userId = uidOf(r?.user);
                if (!userId || (active && !active.has(userId))) return;
                if (r.status === 'present') attendanceMap[courseId].present++;
                else if (r.status === 'absent') attendanceMap[courseId].absent++;
            });
        });

        (msgRes.data || []).forEach((m) => {
            const courseId = uidOf(m.course);
            if (unreadMessageMap[courseId] !== undefined) unreadMessageMap[courseId]++;
        });

        const coursesWithData = allCourses.map((course) => {
            const courseId = course._id;
            const courseEnrollments = enrollmentMap[courseId] || [];
            const totalStudents = courseEnrollments.length;
            const activeStudents = courseEnrollments.filter(
                (e) => e.isActive && e.status !== 'completed' && !e.isPaused
            ).length;

            return {
                id: course._id,
                _id: course._id,
                name: course.title,
                title: course.title,
                category: course.category,
                targetAudience: course.targetAudience || 'students',
                location: course.location,
                city: course.city,
                status: course.isActive !== false ? 'active' : 'inactive',
                startDate: undefined,
                durationMonths: course.durationMonths,
                bookLink: course.bookLink || '',
                internCount: totalStudents,
                activeStudents,
                pendingAssignments: assignmentMap[courseId]?.pending || 0,
                presentCount: attendanceMap[courseId]?.present || 0,
                absentCount: attendanceMap[courseId]?.absent || 0,
                unreadMessages: unreadMessageMap[courseId] || 0,
                enrollments: courseEnrollments,
            };
        });

        return ok({ success: true, data: coursesWithData });
    },

    /** PUT /api/courses/:courseId/pause-teacher/:teacherId → { success, message, course } */
    pauseTeacher: async (courseId, teacherId) => {
        const user = requireUser();
        await requireScreenAccess(user, 'course_management');

        const course = await fetchCourse(courseId);
        const tid = str(teacherId);

        const isAssigned = (Array.isArray(course.teachers) ? course.teachers : [])
            .some((t) => String(t) === tid);
        if (!isAssigned) throw fail('Teacher is not assigned to this course', 400);

        const paused = (Array.isArray(course.pausedTeachers) ? course.pausedTeachers : []).map(String);
        let updated = course;
        if (!paused.includes(tid)) {
            updated = await saveCourse({
                ...course,
                pausedTeachers: [...paused, tid],
            });
        }

        return ok({ success: true, message: 'Teacher paused from this course', course: updated });
    },

    /** PUT /api/courses/:courseId/resume-teacher/:teacherId → { success, message, course } */
    resumeTeacher: async (courseId, teacherId) => {
        const user = requireUser();
        await requireScreenAccess(user, 'course_management');

        const course = await fetchCourse(courseId);
        const tid = str(teacherId);

        const paused = (Array.isArray(course.pausedTeachers) ? course.pausedTeachers : []).map(String);
        const updated = await saveCourse({
            ...course,
            pausedTeachers: paused.filter((t) => t !== tid),
        });

        return ok({ success: true, message: 'Teacher resumed for this course', course: updated });
    },
};

// ---------------------------------------------------------------------------
// Enrollment status auto-sync (backend/models/Enrollment.updateActiveStatus)
// ---------------------------------------------------------------------------

/**
 * isActive = first installment verified AND no installment past due date
 * (or feeStatus === 'verified' when there are no installments).
 */
function computeActiveStatus(enrollment) {
    const installments = Array.isArray(enrollment.installments) ? enrollment.installments : [];
    if (!installments.length) return enrollment.feeStatus === 'verified';

    const first = installments[0];
    const isFirstVerified = !!first && first.status === 'verified';

    const now = Date.now();
    const hasOverdue = installments.some((inst) => {
        if (inst?.status === 'verified') return false;
        const due = new Date(inst?.dueDate).getTime();
        return Number.isNaN(due) ? false : now > due;
    });

    return isFirstVerified && !hasOverdue;
}

/**
 * Old routes: `if (!e.isActive || e.status !== 'enrolled') { const nowActive =
 * e.updateActiveStatus(); if (wasActive !== nowActive) await e.save(); }`
 * Returns true when the row was persisted.
 */
async function syncEnrollmentActiveStatus(enrollment) {
    if (enrollment.isActive && enrollment.status === 'enrolled') return false;
    const wasActive = !!enrollment.isActive;
    const nowActive = computeActiveStatus(enrollment);
    if (wasActive === nowActive) return false;

    enrollment.isActive = nowActive;
    const { error } = await supabase
        .from('enrollments')
        .update({ isActive: nowActive, updatedAt: nowISO() })
        .eq('_id', str(enrollment._id));
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return true;
}

// ---------------------------------------------------------------------------
// Enrollment learning stats (attendance / assignments / tests / daily tasks)
// ---------------------------------------------------------------------------

/**
 * Reproduces the per-enrollment stat block the old /enrollments routes
 * computed with seven count queries. `detailed` adds the extra fields the
 * /enrollments/user/:userId route returned.
 */
async function loadCourseStats(courseId, userId, { detailed = false } = {}) {
    const cid = str(courseId);
    const uid = str(userId);

    const [attRes, asgRes, tstRes, dtRes] = await Promise.all([
        run(supabase.from('attendances').select('*').eq('course', cid).order('date', { ascending: true })),
        run(supabase.from('assignments').select('*').eq('course', cid)),
        run(supabase.from('tests').select('*').eq('course', cid)),
        run(supabase.from('dailytasks').select('_id').eq('course', cid).eq('user', uid)),
    ]);

    const attendanceRows = (attRes.data || []).filter((r) =>
        (Array.isArray(r.records) ? r.records : []).some((rec) => uidOf(rec?.user) === uid)
    );
    const attendanceDetails = attendanceRows.map((r) => {
        const rec = (Array.isArray(r.records) ? r.records : []).find((x) => uidOf(x?.user) === uid);
        return { date: r.date, status: rec ? rec.status : 'absent' };
    });

    const totalClasses = attendanceRows.length;
    const attendedClasses = attendanceDetails.filter((d) => d.status === 'present').length;
    const absentClasses = attendanceDetails.filter((d) => d.status === 'absent').length;
    const attendancePercentage = totalClasses > 0 ? Math.round((attendedClasses / totalClasses) * 100) : 0;

    const applicable = (rows) =>
        (rows || []).filter(
            (a) =>
                a.assignTo === 'all' ||
                (Array.isArray(a.assignedUsers) && a.assignedUsers.map(uidOf).includes(uid))
        );

    const applicableAssignments = applicable(asgRes.data);
    const totalAssignments = applicableAssignments.length;
    const submittedAssignments = applicableAssignments.filter((a) =>
        (Array.isArray(a.submissions) ? a.submissions : []).some((s) => uidOf(s?.user) === uid)
    ).length;

    const applicableTests = applicable(tstRes.data);
    const totalTests = applicableTests.length;
    const submittedTests = applicableTests.filter((t) =>
        (Array.isArray(t.submissions) ? t.submissions : []).some((s) => uidOf(s?.user) === uid)
    ).length;

    const submittedDailyTasks = (dtRes.data || []).length;

    const attendanceProg = totalClasses > 0 ? (attendedClasses / totalClasses) * 100 : 0;
    const assignmentProg = totalAssignments > 0 ? (submittedAssignments / totalAssignments) * 100 : 0;
    const testProg = totalTests > 0 ? (submittedTests / totalTests) * 100 : 0;
    const classLogProg = totalClasses > 0 ? (submittedDailyTasks / totalClasses) * 100 : 0;

    let activeMetricsCount = 0;
    let totalPercent = 0;
    if (totalClasses > 0) {
        activeMetricsCount += 2;
        totalPercent += attendanceProg + classLogProg;
    }
    if (totalAssignments > 0) {
        activeMetricsCount += 1;
        totalPercent += assignmentProg;
    }
    if (totalTests > 0) {
        activeMetricsCount += 1;
        totalPercent += testProg;
    }

    const stats = {
        totalClasses,
        attendedClasses,
        progress: activeMetricsCount > 0 ? Math.round(totalPercent / activeMetricsCount) : 0,
    };
    if (detailed) {
        stats.absentClasses = absentClasses;
        stats.attendancePercentage = attendancePercentage;
        stats.attendanceDetails = attendanceDetails;
    }
    return stats;
}

/** Attach `course` (full doc + populated teachers) to enrollment rows. */
async function attachEnrollmentCourses(rows) {
    await attachRefs(rows, { course: 'courses' });
    const courses = [...new Map(
        rows
            .map((r) => r?.course)
            .filter((c) => c && typeof c === 'object')
            .map((c) => [String(c._id), c])
    ).values()];
    await attachTeachers(courses);
    return rows;
}

/** routes accept an ObjectId OR a roll number (users.rollNo) */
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
// enrollmentAPI — backend/routes/enrollments.js
// ---------------------------------------------------------------------------

async function fetchEnrollment(id) {
    return runOne(
        supabase.from('enrollments').select('*').eq('_id', str(id)).limit(1),
        'Enrollment not found'
    ).then((r) => r.data);
}

export const enrollmentAPI = {
    /** GET /api/enrollments/my (protect) → { success, data } + status sync */
    getMy: async () => {
        const user = requireUser();

        const { data: enrollments } = await run(
            supabase
                .from('enrollments')
                .select('*')
                .eq('user', str(user._id))
                .order('createdAt', { ascending: false })
        );
        const rows = enrollments || [];
        await attachEnrollmentCourses(rows);

        const statsCache = new Map();
        const data = [];
        for (const e of rows) {
            await syncEnrollmentActiveStatus(e);

            const courseId = e.course?._id;
            if (courseId) {
                if (!statsCache.has(String(courseId))) {
                    statsCache.set(String(courseId), await loadCourseStats(courseId, user._id));
                }
                Object.assign(e, statsCache.get(String(courseId)));
            } else {
                e.totalClasses = 0;
                e.attendedClasses = 0;
                e.progress = 0;
            }
            data.push(e);
        }

        return ok({ success: true, data });
    },

    /**
     * POST /api/enrollments (protect) → 201 { success, enrollment, message }
     * Creates the pending enrollment + matching Fee record.
     */
    enroll: async (courseId, data = {}) => {
        const user = requireUser();

        const { data: courses, error: cErr } = await supabase
            .from('courses')
            .select('*')
            .eq('_id', str(courseId))
            .limit(1);
        if (cErr) throw fail(cErr.message || 'Database request failed', cErr.status || 400, { code: cErr.code });
        const course = courses?.[0];
        if (!course) throw fail('Course not found', 404);
        if (course.isActive !== true) throw fail('Course is not active', 400);

        const { data: existing, error: eErr } = await supabase
            .from('enrollments')
            .select('_id')
            .eq('user', str(user._id))
            .eq('course', str(courseId))
            .limit(1);
        if (eErr) throw fail(eErr.message || 'Database request failed', eErr.status || 400, { code: eErr.code });
        if (existing?.length) throw fail('Already enrolled in this course', 400);

        const { data: rows, error: uErr } = await supabase
            .from('users')
            .select('*')
            .eq('_id', str(user._id))
            .limit(1);
        if (uErr) throw fail(uErr.message || 'Database request failed', uErr.status || 400, { code: uErr.code });
        const dbUser = rows?.[0];
        if (!dbUser) throw fail('User not found', 401);

        const { installments: rawInstallments, internshipDurationMonths } = data || {};
        const selectedDuration = Number(internshipDurationMonths);
        if (dbUser.role === 'intern' && ![3, 6, 12].includes(selectedDuration)) {
            throw fail('Please select an internship duration: 3, 6, or 12 months', 400);
        }

        const ts = nowISO();
        const enrollmentData = {
            user: str(user._id),
            course: str(courseId),
            status: 'pending', // → 'enrolled' when the first installment is verified
            registrationDate: dbUser.createdAt || ts,
            feeStatus: 'pending',
            isActive: false, // → true when the first installment is verified
            enrolledAt: ts,
        };
        if (dbUser.role === 'intern') {
            enrollmentData.internshipDurationMonths = selectedDuration;
        }

        if (Array.isArray(rawInstallments) && rawInstallments.length > 0) {
            enrollmentData.installments = rawInstallments.map((inst, index) => ({
                installmentNumber: index + 1,
                amount: castNumber(inst.amount, `installments.${index}.amount`),
                dueDate: inst.dueDate ?? ts,
                status: 'pending',
            }));
        } else {
            // Single default installment for the full fee
            enrollmentData.installments = [{
                installmentNumber: 1,
                amount: castNumber(course.fee, 'installments.0.amount'),
                dueDate: ts,
                status: 'pending',
            }];
        }

        const enrollment = {
            _id: newId(),
            ...enrollmentData,
            isPaused: false,
            pausedAt: null,
            pausedPeriods: [],
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: inserted, error: insErr } = await supabase
            .from('enrollments')
            .insert(enrollment)
            .select();
        if (insErr) throw fail(insErr.message || 'Database request failed', insErr.status || 400, { code: insErr.code });
        const created = inserted?.[0] || enrollment;

        if (dbUser.role === 'intern') {
            const { error: upErr } = await supabase
                .from('users')
                .update({ internshipDurationMonths: selectedDuration, updatedAt: nowISO() })
                .eq('_id', str(user._id));
            if (upErr) throw fail(upErr.message || 'Database request failed', upErr.status || 400, { code: upErr.code });
        }

        // Corresponding Fee record for the management system
        const fee = {
            _id: newId(),
            user: str(user._id),
            course: str(courseId),
            totalFee: castNumber(course.fee, 'totalFee'),
            paidAmount: 0,
            installments: enrollmentData.installments.map((inst) => ({
                amount: inst.amount,
                dueDate: inst.dueDate,
                status: 'pending',
            })),
            status: 'pending',
            rollNoAssigned: false,
            planCleared: false,
            createdAt: ts,
            updatedAt: ts,
        };
        const { error: feeErr } = await supabase.from('fees').insert(fee);
        if (feeErr) throw fail(feeErr.message || 'Database request failed', feeErr.status || 400, { code: feeErr.code });

        return ok({
            success: true,
            enrollment: created,
            message: 'Enrollment created. Please submit payment for verification.',
        }, 201);
    },

    /** PUT /api/enrollments/:id/complete (admin) → { success, enrollment } */
    complete: async (id, data) => {
        const user = requireUser();
        requireRole(user, 'admin');

        await fetchEnrollment(id); // 404 when missing

        const patch = { status: 'completed', completedAt: nowISO(), updatedAt: nowISO() };
        if (data && data.grade !== undefined) patch.grade = data.grade;
        if (data && data.percentage !== undefined) patch.percentage = data.percentage;

        const { data: rows, error } = await supabase
            .from('enrollments')
            .update(patch)
            .eq('_id', str(id))
            .select();
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        if (!rows?.length) throw fail('Enrollment not found', 404);

        return ok({ success: true, enrollment: rows[0] });
    },

    /** DELETE /api/enrollments/:id (protect) → { success, message } */
    withdraw: async (id) => {
        const user = requireUser();

        const enrollment = await fetchEnrollment(id);

        if (String(enrollment.user) !== String(user._id) && user.role !== 'admin') {
            throw fail('Not authorized', 401);
        }

        const installments = Array.isArray(enrollment.installments) ? enrollment.installments : [];
        const isVerified = installments.some((inst) => inst?.status === 'verified');
        if (isVerified && user.role !== 'admin') {
            throw fail(
                'Cannot withdraw from a course after fee verification. Please contact admin.',
                400
            );
        }

        // Delete the matching Fee record, then the enrollment
        await run(
            supabase
                .from('fees')
                .delete()
                .eq('user', str(enrollment.user))
                .eq('course', str(enrollment.course))
        );
        await run(supabase.from('enrollments').delete().eq('_id', str(id)));

        // Admin removing a user's final course moves them to Registered (Old)
        if (user.role === 'admin') {
            const { data: others, error } = await supabase
                .from('enrollments')
                .select('_id')
                .eq('user', str(enrollment.user))
                .limit(1);
            if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
            if (!others?.length) {
                const { error: uErr } = await supabase
                    .from('users')
                    .update({ registeredOld: true, updatedAt: nowISO() })
                    .eq('_id', str(enrollment.user));
                if (uErr) throw fail(uErr.message || 'Database request failed', uErr.status || 400, { code: uErr.code });
            }
        }

        return ok({ success: true, message: 'Course withdrawal successful' });
    },

    /** GET /api/enrollments/all (admin, teacher) → { success, count, data } + sync */
    getAll: async () => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');

        const { data: enrollments } = await run(
            supabase.from('enrollments').select('*').order('createdAt', { ascending: false })
        );
        const rows = enrollments || [];

        await attachPicked(rows, 'user', 'users', [
            'name', 'email', 'rollNo', 'role', 'photo', 'guardianPhone', 'attendType', 'lastSeen',
        ]);
        await attachRefs(rows, { course: 'courses' });
        for (const e of rows) narrowRef(e, 'course', ['_id', 'title', 'city', 'durationMonths']);

        for (const e of rows) {
            try {
                await syncEnrollmentActiveStatus(e);
            } catch (err) {
                // Old route logged and continued per enrollment
                console.error(`Sync error for enrollment ${e?._id}:`, err?.message);
            }
        }

        return ok({ success: true, count: rows.length, data: rows });
    },

    /** GET /api/enrollments/user/:userId (admin, teacher) → { success, data } */
    getUserEnrollments: async (userId) => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');

        const resolved = await resolveUserByIdOrRollNo(userId);
        if (!resolved) return ok({ success: true, data: [] });

        const { data: enrollments } = await run(
            supabase
                .from('enrollments')
                .select('*')
                .eq('user', str(resolved._id))
                .order('createdAt', { ascending: false })
        );
        const rows = enrollments || [];
        await attachEnrollmentCourses(rows);

        const statsCache = new Map();
        const data = [];
        for (const e of rows) {
            const courseId = e.course?._id;
            if (courseId) {
                if (!statsCache.has(String(courseId))) {
                    statsCache.set(
                        String(courseId),
                        await loadCourseStats(courseId, resolved._id, { detailed: true })
                    );
                }
                Object.assign(e, statsCache.get(String(courseId)));
            } else {
                e.totalClasses = 0;
                e.attendedClasses = 0;
                e.progress = 0;
            }
            data.push(e);
        }

        return ok({ success: true, data });
    },

    /** PUT /api/enrollments/:id/pause (teacher, admin) → { success, enrollment, message } */
    pause: async (enrollmentId) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const enrollment = await fetchEnrollment(enrollmentId);

        const now = nowISO();
        const pausedPeriods = Array.isArray(enrollment.pausedPeriods)
            ? [...enrollment.pausedPeriods]
            : [];
        pausedPeriods.push({ from: now, to: null });

        const { data: rows, error } = await supabase
            .from('enrollments')
            .update({ isPaused: true, pausedAt: now, pausedPeriods, updatedAt: now })
            .eq('_id', str(enrollmentId))
            .select();
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        return ok({
            success: true,
            enrollment: rows?.[0] || { ...enrollment, isPaused: true, pausedAt: now, pausedPeriods },
            message: 'Student has been paused successfully',
        });
    },

    /** PUT /api/enrollments/:id/resume (teacher, admin) → { success, enrollment, message } */
    resume: async (enrollmentId) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const enrollment = await fetchEnrollment(enrollmentId);

        const now = nowISO();
        const pausedPeriods = Array.isArray(enrollment.pausedPeriods)
            ? enrollment.pausedPeriods.map((p) => ({ ...p }))
            : [];
        // Close the last open pause period (to: null means still paused)
        if (pausedPeriods.length && !pausedPeriods[pausedPeriods.length - 1]?.to) {
            pausedPeriods[pausedPeriods.length - 1].to = now;
        }

        const { data: rows, error } = await supabase
            .from('enrollments')
            .update({ isPaused: false, pausedAt: null, pausedPeriods, updatedAt: now })
            .eq('_id', str(enrollmentId))
            .select();
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        return ok({
            success: true,
            enrollment: rows?.[0] || { ...enrollment, isPaused: false, pausedAt: null, pausedPeriods },
            message: 'Student has been resumed successfully',
        });
    },
};
