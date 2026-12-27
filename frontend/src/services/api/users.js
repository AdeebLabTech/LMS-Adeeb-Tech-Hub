/**
 * Supabase-backed implementation of the `userAPI` contract
 * (frontend/src/services/api.js) → backend/routes/users.js.
 *
 * Every method keeps the exact name/signature of the axios client and returns
 * the exact JSON body the old Express route returned (via ok()/run()/runOne()),
 * or an axios-like error (`err.response.data.message`) built with fail().
 *
 * Server-side concerns reproduced client-side:
 *   - protect                        → requireUser()
 *   - authorize('admin', ...)        → requireRole(user, ...)
 *   - TeacherScreenAssignment.exists → teacherscreenassignments lookup
 *   - mongoose aggregations          → filtered selects + client-side grouping
 *     (same numbers, same field names: totalEnrollments, courseData, ...)
 *   - mongoose .populate('course')  → batched courses fetch (title only)
 *   - uploadPhoto.single('photo')   → uploadFile() → public storage URL
 *   - linked-account identity sync  → select by rollNo/email + batch update
 *   - socket.io / web-push side effects (birthday wish, profile update
 *     notifications) are NOT reproducible from the browser and are skipped.
 *
 * Extra methods (used by pages/teacher/components/BirthdayWish.jsx):
 *   - getBirthdays()  → GET  /api/users/birthdays
 *   - wish(id, data)  → POST /api/users/:id/wish
 */

import { supabase } from '../../utils/supabase';
import {
    ok,
    fail,
    run,
    runOne,
    requireUser,
    currentUserId,
    newId,
    nowISO,
    str,
    uploadFile,
    deleteFile,
} from './_client';

// ---------------------------------------------------------------------------
// Middleware replicas (backend/middleware/auth.js + routes/users.js helpers)
// ---------------------------------------------------------------------------

function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(`Role '${user.role}' is not authorized to access this resource`, 403);
    }
    return user;
}

/** Screens a teacher must own for requireManagementAccess / getAll / counts. */
const MANAGEMENT_SCREENS = ['student_management', 'teacher_management', 'intern_management', 'fee_verification'];

/** TeacherScreenAssignment.exists({ teacher, screenId: { $in: screenIds } }) */
async function hasScreenAssignment(teacherId, screenIds) {
    const { data, error } = await supabase
        .from('teacherscreenassignments')
        .select('_id')
        .eq('teacher', str(teacherId))
        .in('screenId', screenIds)
        .limit(1);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    return (data || []).length > 0;
}

/**
 * routes/users.js `requireManagementAccess` — guards PUT/DELETE /:id,
 * verify/unverify/active-status.
 */
async function requireManagementAccess(user) {
    if (user.role === 'admin') return;
    if (user.role !== 'teacher') throw fail('Access denied.', 403);
    if (!(await hasScreenAssignment(user._id, MANAGEMENT_SCREENS))) {
        throw fail('You do not have access to this action. Contact admin.', 403);
    }
}

/** Access gate for GET /users and GET /users/pending-counts (message differs). */
async function requireListAccess(user) {
    if (user.role === 'admin') return;
    if (user.role !== 'teacher') throw fail('Access denied.', 403);
    if (!(await hasScreenAssignment(user._id, MANAGEMENT_SCREENS))) {
        throw fail('Access denied.', 403);
    }
}

/** getLinkedAccountQuery(user): roll number wins over email. */
function getLinkedAccountQuery(user) {
    const rollNo = str(user.rollNo).trim();
    if (rollNo) return { rollNo };
    return { email: str(user.email).trim().toLowerCase() };
}

/** User.find(getLinkedAccountQuery(user)) */
async function findLinkedAccounts(user) {
    const q = getLinkedAccountQuery(user);
    let builder = supabase.from('users').select('*');
    builder = q.rollNo !== undefined ? builder.eq('rollNo', q.rollNo) : builder.eq('email', q.email);
    const { data, error } = await builder;
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    return data || [];
}

// --- showcase-lists sharing (SystemSetting key) -----------------------------

const SHOWCASE_SHARE_KEY = 'showcaseSharedWith';

async function getShowcaseSharedIds() {
    try {
        const { data, error } = await supabase
            .from('systemsettings')
            .select('value')
            .eq('key', SHOWCASE_SHARE_KEY)
            .limit(1);
        if (error) return [];
        const value = data?.[0]?.value;
        return Array.isArray(value) ? value.map(String) : [];
    } catch {
        return [];
    }
}

async function hasShowcaseAccess(user) {
    if (user.role === 'admin') return true;
    const sharedIds = await getShowcaseSharedIds();
    return sharedIds.includes(String(user._id));
}

async function requireShowcaseAccess(user) {
    if (!(await hasShowcaseAccess(user))) throw fail('Access denied.', 403);
}

/** User.find({ _id: { $in: sharedIds } }).select('name photo rollNo role') */
async function getShowcaseSharedUsers() {
    const sharedIds = await getShowcaseSharedIds();
    if (sharedIds.length === 0) return [];
    const { data, error } = await supabase
        .from('users')
        .select('name, photo, rollNo, role')
        .in('_id', sharedIds);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    return data || [];
}

/** findOneAndUpdate({ key: 'showcaseSharedWith' }, ..., { upsert: after }) */
async function saveSharedSetting(value) {
    const { data: rows, error } = await supabase
        .from('systemsettings')
        .select('_id')
        .eq('key', SHOWCASE_SHARE_KEY)
        .limit(1);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    const ts = nowISO();
    if (rows?.length) {
        const { error: updErr } = await supabase
            .from('systemsettings')
            .update({ value, updatedAt: ts })
            .eq('_id', rows[0]._id);
        if (updErr) {
            throw fail(updErr.message || 'Database request failed', updErr.status || 400, { code: updErr.code });
        }
        return;
    }
    const { error: insErr } = await supabase.from('systemsettings').insert({
        _id: newId(),
        key: SHOWCASE_SHARE_KEY,
        value,
        description: 'Teachers who can view the Work Tasks showcase lists',
        createdAt: ts,
        updatedAt: ts,
    });
    if (insErr) {
        throw fail(insErr.message || 'Database request failed', insErr.status || 400, { code: insErr.code });
    }
}

// ---------------------------------------------------------------------------
// Small shared utilities
// ---------------------------------------------------------------------------

/** `.select('-password')` equivalent for payloads the old route stripped. */
function stripPassword(row) {
    if (row && typeof row === 'object' && 'password' in row) {
        const { password: _password, ...rest } = row;
        return rest;
    }
    return row;
}

/** Mongo BSON string ordering (null/missing first, then UTF-16 code units). */
const byMongoString = (a, b) => {
    const av = a === null || a === undefined ? null : String(a);
    const bv = b === null || b === undefined ? null : String(b);
    if (av === null && bv === null) return 0;
    if (av === null) return -1;
    if (bv === null) return 1;
    return av < bv ? -1 : av > bv ? 1 : 0;
};

/**
 * Literal-ish search term safe to embed in a PostgREST `.or(...ilike...)`
 * filter. Commas/parens/quotes would break the filter grammar, so they are
 * stripped (names, emails and roll numbers never contain them).
 */
const sanitizeSearch = (q) => q.replace(/[,%()"\\]/g, '').trim();

/** Exact `users` columns from supabase/migrations/0001_init.sql. */
const USER_COLUMNS = new Set([
    'name', 'email', 'password', 'passwordResetToken', 'passwordResetExpires',
    'phone', 'photo', 'feeScreenshot', 'role', 'rollNo', 'skills', 'experience',
    'portfolio', 'teachingExperience', 'experienceDetails', 'preferredCity',
    'preferredMode', 'cvUrl', 'completedTasks', 'rating', 'totalEarnings',
    'bankName', 'accountName', 'accountNumber', 'gameScore', 'quizScore',
    'quizWins', 'quizGames', 'resumeUrl', 'requirements', 'reason', 'location',
    'preferences', 'cnic', 'fatherName', 'dob', 'age', 'gender', 'education',
    'guardianName', 'guardianRelation', 'guardianPhone', 'guardianOccupation',
    'address', 'city', 'country', 'attendType', 'classTime', 'heardAbout',
    'degree', 'university', 'department', 'semester', 'rollNumber', 'cgpa',
    'majorSubjects', 'internshipDurationMonths', 'specialization', 'qualification',
    'isVerified', 'isActive', 'registeredOld', 'postChecks', 'verifiedAt',
    'verifiedBy', 'pushSubscriptions', 'birthdayWishes', 'lastSeen',
    'discussionLastReadAt',
]);

const DATE_FIELDS = new Set(['dob', 'verifiedAt', 'passwordResetExpires']);
const NUMERIC_FIELDS = new Set([
    'completedTasks', 'rating', 'totalEarnings', 'gameScore', 'quizScore',
    'quizWins', 'quizGames', 'internshipDurationMonths',
]);
const BOOL_FIELDS = new Set(['isVerified', 'isActive', 'registeredOld', 'rollNoAssigned', 'planCleared']);

/**
 * Mongoose cast equivalents for multipart bodies (FormData values are strings):
 * '' -> null on date/number paths, Number() on doubles, 'true'/'false' -> bool.
 */
function coerceValue(key, value) {
    if (value === '' || value === undefined) {
        if (DATE_FIELDS.has(key) || NUMERIC_FIELDS.has(key)) return null;
        if (BOOL_FIELDS.has(key)) return false;
        return value === undefined ? undefined : value;
    }
    if (NUMERIC_FIELDS.has(key)) {
        const n = Number(value);
        return Number.isNaN(n) ? null : n;
    }
    if (BOOL_FIELDS.has(key)) {
        if (value === 'true') return true;
        if (value === 'false') return false;
    }
    return value;
}

const POST_CHECK_KEYS = ['welcome', 'offerLetter', 'createCertificate', 'certificatePost', 'goodbye'];

const IDENTITY_SYNC_FIELDS = [
    'name', 'email', 'phone', 'cnic', 'dob', 'age', 'gender',
    'address', 'city', 'country', 'fatherName', 'photo', 'rollNo',
];

// ---------------------------------------------------------------------------
// userAPI — frontend/src/services/api.js (lines 38-59) + getBirthdays/wish
// ---------------------------------------------------------------------------

export const userAPI = {
    /**
     * GET /api/users/search?query=&role= (protect + authorize admin/teacher)
     * → { success: true, data: [{ name, email, rollNo, role, photo }] } (max 20)
     */
    search: async (query, role) => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');

        const q = str(query).trim();
        if (!q) return ok({ success: true, data: [] });
        const pattern = sanitizeSearch(q);
        if (!pattern) return ok({ success: true, data: [] });

        let builder = supabase
            .from('users')
            .select('name, email, rollNo, role, photo')
            .or(`name.ilike.%${pattern}%,rollNo.ilike.%${pattern}%,email.ilike.%${pattern}%`);
        if (role && ['teacher', 'student', 'intern'].includes(role)) {
            builder = builder.eq('role', role);
        }
        const { data, error } = await builder.limit(20);
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        return ok({ success: true, data: data || [] });
    },

    /**
     * GET /api/users/role/:role (protect + per-role screen gate)
     * Old route ran an aggregation; the same stats are reproduced client-side
     * with identical field names. NOTE: like the Mongo aggregation, `password`
     * is included here (the $project never excluded it) — the job form reads it.
     * → { success: true, data: users[] }
     */
    getByRole: async (roleParam) => {
        const sessionUser = requireUser();
        const role = str(roleParam);

        if (sessionUser.role === 'admin') {
            // admin access
        } else if (sessionUser.role === 'teacher') {
            const screenMap = {
                student: 'student_management',
                teacher: 'teacher_management',
                intern: 'intern_management',
                job: 'job_management',
            };
            const screenId = screenMap[role];
            if (screenId) {
                const screenIds = screenId === 'job_management' ? ['job_management', 'job_portal'] : [screenId];
                if (!(await hasScreenAssignment(sessionUser._id, screenIds))) {
                    throw fail('Access denied.', 403);
                }
            } else {
                throw fail('Access denied.', 403);
            }
        } else {
            throw fail('Access denied.', 403);
        }

        const isTeacher = role === 'teacher';

        const { data: users, error } = await supabase.from('users').select('*').eq('role', role);
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        const rows = users || [];
        const userIds = rows.map(u => u._id);

        // $lookup certificates (both roles need certificatesWithFuturePassout)
        let certificates = [];
        if (userIds.length) {
            const res = await run(supabase.from('certificates').select('*').in('user', userIds));
            certificates = res.data;
        }
        const certsByUser = {};
        certificates.forEach(c => {
            const key = String(c.user);
            if (!certsByUser[key]) certsByUser[key] = [];
            certsByUser[key].push(c);
        });

        // $lookup enrollments (non-teachers) / courses + paidtasks (teachers)
        let enrollments = [];
        let courses = [];
        let paidTasks = [];
        if (userIds.length && !isTeacher) {
            enrollments = (await run(
                supabase.from('enrollments').select('user, status, isPaused').in('user', userIds)
            )).data;
        }
        if (userIds.length && isTeacher) {
            courses = (await run(supabase.from('courses').select('*'))).data;
            paidTasks = (await run(supabase.from('paidtasks').select('jobManagers, status'))).data;
        }

        const enrByUser = {};
        enrollments.forEach(e => {
            const key = String(e.user);
            if (!enrByUser[key]) enrByUser[key] = [];
            enrByUser[key].push(e);
        });

        // $dateTrunc($$NOW, 'day') vs first 10 chars of the text passoutDate
        const todayStr = new Date().toISOString().slice(0, 10);
        const futurePassoutCount = (certs) => certs.filter(c => {
            if (!c.course || !c.passoutDate) return false;
            const s = String(c.passoutDate).slice(0, 10);
            return /^\d{4}-\d{2}-\d{2}$/.test(s) && s > todayStr;
        }).length;

        const hasId = (arr, id) => Array.isArray(arr) && arr.some(x => String(x) === id);

        const data = rows.map(u => {
            const id = String(u._id);
            const userCerts = certsByUser[id] || [];
            const out = { ...u };
            out.certificatesWithFuturePassout = futurePassoutCount(userCerts);

            if (isTeacher) {
                const myCourses = courses.filter(c => hasId(c.teachers, id));
                out.courseData = myCourses; // $project keeps courseData for teachers
                out.totalEnrollments = myCourses.length;
                out.certificateCount = userCerts.length;
                out.completedEnrollments = myCourses.filter(c => c.isActive === false).length;
                out.activeEnrollments = myCourses.filter(
                    c => c.isActive === true && !hasId(c.pausedTeachers, id)
                ).length;
                out.pausedEnrollments = myCourses.filter(c => hasId(c.pausedTeachers, id)).length;
                out.assignedJobCount = paidTasks.filter(
                    t => hasId(t.jobManagers, id) && ['open', 'assigned', 'submitted'].includes(t.status)
                ).length;
            } else {
                const myEnr = enrByUser[id] || [];
                out.totalEnrollments = myEnr.length;
                out.certificateCount = 0;
                out.completedEnrollments = myEnr.filter(e => e.status === 'completed').length;
                out.activeEnrollments = myEnr.filter(
                    e => e.status === 'enrolled' || e.status === 'pending'
                ).length;
                out.pausedEnrollments = myEnr.filter(e => e.isPaused === true).length;
                out.assignedJobCount = 0;
            }
            return out;
        });

        return ok({ success: true, data });
    },

    /**
     * GET /api/users/role/:role/verified (protect)
     * teachers additionally keep isActive !== false ($ne: false → NULL included)
     * → { success: true, data: users[] } (password stripped, as .select('-password'))
     */
    getVerifiedByRole: async (roleParam) => {
        requireUser();
        const role = str(roleParam);

        let builder = supabase
            .from('users')
            .select('*')
            .eq('role', role)
            .eq('isVerified', true);
        if (role === 'teacher') {
            builder = builder.or('isActive.is.null,isActive.eq.true');
        }
        const { data, error } = await builder;
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        return ok({ success: true, data: (data || []).map(stripPassword) });
    },

    /**
     * GET /api/users/showcase-lists (protect + admin-or-shared-teacher)
     * → { success: true, data: { students, interns, teachers, sharedWith } }
     *
     * Reproduces: Fee.distinct(user, verified OR installment verified) →
     * role audiences (isActive !== false, rollNo sort) → enrollment
     * active/completed gate → populate('course','title') subject join, plus the
     * teacher list keyed by courses.teachers.
     */
    getShowcaseLists: async () => {
        const user = requireUser();
        await requireShowcaseAccess(user);

        // Fee.distinct('user', { $or: [status verified, any installment verified] })
        const { data: fees, error: feeErr } = await supabase
            .from('fees')
            .select('user, status, installments');
        if (feeErr) {
            throw fail(feeErr.message || 'Database request failed', feeErr.status || 400, { code: feeErr.code });
        }
        const verifiedFeeUserIds = new Set();
        (fees || []).forEach(f => {
            const installmentVerified = Array.isArray(f.installments)
                && f.installments.some(i => i && i.status === 'verified');
            if (f.status === 'verified' || installmentVerified) {
                if (f.user) verifiedFeeUserIds.add(String(f.user));
            }
        });

        const fetchAudience = async (role) => {
            const { data: users, error } = await supabase
                .from('users')
                .select('_id, name, photo, rollNo, email, postChecks')
                .eq('role', role);
            if (error) {
                throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
            }

            const audience = (users || [])
                .filter(u => u.isActive !== false && verifiedFeeUserIds.has(String(u._id)))
                .sort((a, b) => byMongoString(a.rollNo, b.rollNo));
            if (audience.length === 0) return [];
            const audienceIds = audience.map(u => u._id);

            // Enrollment.aggregate → { total, completed, paused } per user
            const { data: enrollments, error: eErr } = await supabase
                .from('enrollments')
                .select('user, status, isPaused')
                .in('user', audienceIds);
            if (eErr) {
                throw fail(eErr.message || 'Database request failed', eErr.status || 400, { code: eErr.code });
            }
            const statByUser = {};
            (enrollments || []).forEach(e => {
                const key = String(e.user);
                if (!statByUser[key]) statByUser[key] = { total: 0, completed: 0, paused: 0 };
                const stat = statByUser[key];
                stat.total += 1;
                if (e.status === 'completed') stat.completed += 1;
                if (e.isPaused === true) stat.paused += 1;
            });

            const isActiveOrCompleted = (userId) => {
                const stat = statByUser[String(userId)] || { total: 0, completed: 0, paused: 0 };
                if (stat.total === 0) return false;
                if (stat.total === stat.completed) return true;
                const pending = stat.total - stat.completed - stat.paused;
                return pending > 0;
            };

            const eligibleUsers = audience.filter(u => isActiveOrCompleted(u._id));
            if (eligibleUsers.length === 0) return [];

            // populate('course', 'title') for the eligible users' subjects
            const { data: eligibleEnr, error: eeErr } = await supabase
                .from('enrollments')
                .select('user, course')
                .in('user', eligibleUsers.map(u => u._id));
            if (eeErr) {
                throw fail(eeErr.message || 'Database request failed', eeErr.status || 400, { code: eeErr.code });
            }
            const { data: courseRows, error: cErr } = await supabase
                .from('courses')
                .select('_id, title');
            if (cErr) {
                throw fail(cErr.message || 'Database request failed', cErr.status || 400, { code: cErr.code });
            }
            const titleById = new Map((courseRows || []).map(c => [String(c._id), c.title]));
            const subjectsByUser = {};
            (eligibleEnr || []).forEach(enr => {
                const title = titleById.get(String(enr.course));
                if (!title) return;
                const key = String(enr.user);
                if (!subjectsByUser[key]) subjectsByUser[key] = [];
                if (!subjectsByUser[key].includes(title)) subjectsByUser[key].push(title);
            });

            // NOTE (faithful to the reference): the route maps over the FULL
            // fee-verified `users` list here, not just eligibleUsers — subjects
            // are simply empty for users that failed the enrollment gate.
            return audience.map(u => ({
                _id: u._id,
                name: u.name,
                photo: u.photo,
                rollNo: u.rollNo || '',
                email: u.email,
                subject: (subjectsByUser[String(u._id)] || []).join(', '),
                postChecks: u.postChecks || {},
            }));
        };

        const [students, interns, courseRes] = await Promise.all([
            fetchAudience('student'),
            fetchAudience('intern'),
            run(supabase.from('courses').select('title, teachers, pausedTeachers, isActive')),
        ]);
        const activeCourses = courseRes.data.filter(c => c.isActive !== false);

        const subjectsByTeacher = {};
        activeCourses.forEach(course => {
            (Array.isArray(course.teachers) ? course.teachers : []).forEach(teacherId => {
                const key = String(teacherId);
                if (!subjectsByTeacher[key]) subjectsByTeacher[key] = [];
                if (course.title && !subjectsByTeacher[key].includes(course.title)) {
                    subjectsByTeacher[key].push(course.title);
                }
            });
        });

        const teacherIds = Object.keys(subjectsByTeacher);
        let teachers = [];
        if (teacherIds.length) {
            const res = await run(
                supabase.from('users')
                    .select('_id, name, photo, rollNo, email, postChecks')
                    .in('_id', teacherIds)
            );
            teachers = res.data.sort((a, b) => byMongoString(a.name, b.name));
        }

        const sharedWith = await getShowcaseSharedUsers();

        return ok({
            success: true,
            data: {
                students,
                interns,
                teachers: teachers.map(teacher => {
                    const subjects = subjectsByTeacher[String(teacher._id)] || [];
                    return {
                        _id: teacher._id,
                        name: teacher.name,
                        photo: teacher.photo,
                        rollNo: teacher.rollNo || '',
                        email: teacher.email,
                        subject: subjects.length > 2
                            ? `${subjects.slice(0, 2).join(', ')} .....`
                            : subjects.join(', '),
                        postChecks: teacher.postChecks || {},
                    };
                }),
                sharedWith,
            },
        });
    },

    /**
     * PUT /api/users/:id/post-checks (protect + admin-or-shared-teacher)
     * → { success: true, data: user.postChecks }
     */
    updatePostChecks: async (id, key, value) => {
        const user = requireUser();
        await requireShowcaseAccess(user);

        const current = await runOne(
            supabase.from('users').select('postChecks').eq('_id', str(id)).limit(1),
            'User not found.'
        );
        const postChecks = { ...(current.data.postChecks || {}) };

        if (key === 'note') {
            postChecks.note = String(value || '').slice(0, 300);
        } else {
            if (!POST_CHECK_KEYS.includes(key)) throw fail('Invalid checklist key.', 400);
            postChecks[key] = Boolean(value);
        }

        const { error } = await supabase
            .from('users')
            .update({ postChecks, updatedAt: nowISO() })
            .eq('_id', str(id));
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        return ok({ success: true, data: postChecks });
    },

    /**
     * POST /api/users/showcase-lists/share (protect + authorize admin)
     * → { success: true, data: sharedUsers[] }
     */
    shareShowcase: async (userId) => {
        const user = requireUser();
        requireRole(user, 'admin');
        if (!userId) throw fail('userId required.', 400);

        const { data: rows, error } = await supabase
            .from('users')
            .select('_id, role')
            .eq('_id', str(userId))
            .limit(1);
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        const teacher = rows?.[0];
        if (!teacher || teacher.role !== 'teacher') throw fail('Teacher nahi mila.', 404);

        const sharedIds = await getShowcaseSharedIds();
        const teacherId = String(teacher._id);
        if (!sharedIds.includes(teacherId)) sharedIds.push(teacherId);
        await saveSharedSetting(sharedIds);

        return ok({ success: true, data: await getShowcaseSharedUsers() });
    },

    /**
     * DELETE /api/users/showcase-lists/share/:userId (protect + authorize admin)
     * → { success: true, data: sharedUsers[] }
     */
    unshareShowcase: async (userId) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const sharedIds = await getShowcaseSharedIds();
        const next = sharedIds.filter(x => x !== String(userId));
        // findOneAndUpdate without upsert: a missing setting stays missing.
        if (sharedIds.length > 0 || next.length > 0) await saveSharedSetting(next);

        return ok({ success: true, data: await getShowcaseSharedUsers() });
    },

    /**
     * GET /api/users (protect + list access; route selected '+password')
     * → { success: true, data: users[] }
     */
    getAll: async () => {
        const user = requireUser();
        await requireListAccess(user);

        const { data, error } = await supabase.from('users').select('*');
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        return ok({ success: true, data: data || [] });
    },

    /**
     * GET /api/users/pending-counts (protect + list access)
     * → { success: true, data: { <role>: n, fees, feesAwaiting,
     *                            studentRegisteredNew, teacherRegisteredNew,
     *                            internRegisteredNew, teacherActive,
     *                            newApplicants } }
     */
    getPendingCounts: async () => {
        const user = requireUser();
        await requireListAccess(user);

        const { data: allUsers } = await run(
            supabase.from('users').select('_id, role, isVerified, registeredOld, isActive')
        );
        const { data: fees } = await run(supabase.from('fees').select('installments'));
        const { data: enrollments } = await run(supabase.from('enrollments').select('user'));
        const { data: courses } = await run(supabase.from('courses').select('teachers'));
        const { data: tasks } = await run(supabase.from('paidtasks').select('applicants, assignedTo'));

        // 1. Unverified users grouped by role ($match isVerified:false, role != admin)
        const counts = {};
        allUsers.forEach(u => {
            if (u.isVerified === false && u.role !== 'admin') {
                counts[u.role] = (counts[u.role] || 0) + 1;
            }
        });

        // 2. Fee installment badges (unwind + $count)
        let feesCount = 0;
        let feesAwaiting = 0;
        fees.forEach(f => {
            (Array.isArray(f.installments) ? f.installments : []).forEach(i => {
                if (i && i.status === 'submitted') feesCount += 1;
                if (i && i.status === 'pending') feesAwaiting += 1;
            });
        });

        // 3. Registered (New) = registeredOld !== true && no enrollments
        //    (teachers additionally must not appear on any course roster)
        const enrolledIds = new Set(enrollments.map(e => String(e.user)));
        const teacherCourseIds = new Set();
        courses.forEach(c => {
            (Array.isArray(c.teachers) ? c.teachers : []).forEach(t => teacherCourseIds.add(String(t)));
        });

        const registeredNew = (role) => allUsers.filter(u => {
            if (u.role !== role || u.registeredOld === true) return false;
            return role === 'teacher'
                ? !teacherCourseIds.has(String(u._id))
                : !enrolledIds.has(String(u._id));
        }).length;

        // 4. Active teachers = isActive !== false AND on at least one course
        const teacherActive = allUsers.filter(
            u => u.role === 'teacher' && u.isActive !== false && teacherCourseIds.has(String(u._id))
        ).length;

        // 5. Applicants across all paid tasks that were never assigned
        let newApplicants = 0;
        tasks.forEach(task => {
            const assignedIds = (Array.isArray(task.assignedTo) ? task.assignedTo : []).map(String);
            const applicants = Array.isArray(task.applicants) ? task.applicants : [];
            newApplicants += applicants.filter(a => !assignedIds.includes(String(a.user))).length;
        });

        const result = {
            ...counts,
            fees: feesCount,
            feesAwaiting: feesAwaiting,
            studentRegisteredNew: registeredNew('student'),
            teacherRegisteredNew: registeredNew('teacher'),
            internRegisteredNew: registeredNew('intern'),
            teacherActive,
            newApplicants,
        };

        return ok({ success: true, data: result });
    },

    /**
     * PUT /api/users/:id/verify (protect + requireManagementAccess)
     * → { success: true, data: user, message: 'User verified successfully' }
     */
    verify: async (id) => {
        const user = requireUser();
        await requireManagementAccess(user);

        const ts = nowISO();
        const { data, error } = await supabase
            .from('users')
            .update({
                isVerified: true,
                verifiedAt: ts,
                verifiedBy: user._id,
                updatedAt: ts,
            })
            .eq('_id', str(id))
            .select();
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        if (!data?.length) throw fail('User not found', 404);

        return ok({ success: true, data: stripPassword(data[0]), message: 'User verified successfully' });
    },

    /**
     * PUT /api/users/:id/unverify (protect + requireManagementAccess)
     * → { success: true, data: user, message: 'User verification revoked' }
     */
    unverify: async (id) => {
        const user = requireUser();
        await requireManagementAccess(user);

        const { data, error } = await supabase
            .from('users')
            .update({
                isVerified: false,
                verifiedAt: null,
                verifiedBy: null,
                updatedAt: nowISO(),
            })
            .eq('_id', str(id))
            .select();
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        if (!data?.length) throw fail('User not found', 404);

        return ok({ success: true, data: stripPassword(data[0]), message: 'User verification revoked' });
    },

    /**
     * PUT /api/users/:id/active-status (protect + requireManagementAccess)
     * Deactivation also $pulls the teacher out of courses.teachers /
     * courses.pausedTeachers / paidtasks.jobManagers and clears paidtasks.jobManager.
     * → { success: true, data: teacher, stoppedCourses, stoppedPaidTasks, message }
     */
    setActiveStatus: async (id, isActive) => {
        const sessionUser = requireUser();
        await requireManagementAccess(sessionUser);

        const uid = str(id);
        const active = isActive === true;

        const current = await runOne(
            supabase.from('users').select('*').eq('_id', uid).limit(1),
            'Teacher not found'
        );
        if (current.data.role !== 'teacher') throw fail('Teacher not found', 404);

        const { data: updated, error } = await supabase
            .from('users')
            .update({ isActive: active, updatedAt: nowISO() })
            .eq('_id', uid)
            .select();
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        const teacher = updated?.[0] || current.data;

        let stoppedCourses = 0;
        let stoppedPaidTasks = 0;

        if (!active) {
            // Course.updateMany({ teachers: id }, { $pull: { teachers, pausedTeachers } })
            const [inTeachers, inPaused] = await Promise.all([
                run(supabase.from('courses').select('_id, teachers, pausedTeachers').contains('teachers', [uid])),
                run(supabase.from('courses').select('_id, teachers, pausedTeachers').contains('pausedTeachers', [uid])),
            ]);
            const courseById = new Map();
            [...inTeachers.data, ...inPaused.data].forEach(c => courseById.set(c._id, c));

            for (const course of courseById.values()) {
                const teachers = (Array.isArray(course.teachers) ? course.teachers : []).filter(t => String(t) !== uid);
                const paused = (Array.isArray(course.pausedTeachers) ? course.pausedTeachers : []).filter(t => String(t) !== uid);
                const changed = teachers.length !== (course.teachers || []).length
                    || paused.length !== (course.pausedTeachers || []).length;
                if (!changed) continue;
                const { error: cErr } = await supabase
                    .from('courses')
                    .update({ teachers, pausedTeachers: paused, updatedAt: nowISO() })
                    .eq('_id', course._id);
                if (cErr) {
                    throw fail(cErr.message || 'Database request failed', cErr.status || 400, { code: cErr.code });
                }
                stoppedCourses += 1;
            }

            // PaidTask.updateMany({ jobManagers: id }, { $pull }) and
            // PaidTask.updateMany({ jobManager: id }, { $set: null }) — max of both
            const [inManagers, primaryManager] = await Promise.all([
                run(supabase.from('paidtasks').select('_id, jobManagers').contains('jobManagers', [uid])),
                run(supabase.from('paidtasks').select('_id').eq('jobManager', uid)),
            ]);

            for (const task of inManagers.data) {
                const jobManagers = (Array.isArray(task.jobManagers) ? task.jobManagers : []).filter(t => String(t) !== uid);
                const { error: tErr } = await supabase
                    .from('paidtasks')
                    .update({ jobManagers, updatedAt: nowISO() })
                    .eq('_id', task._id);
                if (tErr) {
                    throw fail(tErr.message || 'Database request failed', tErr.status || 400, { code: tErr.code });
                }
            }
            for (const task of primaryManager.data) {
                const { error: tErr } = await supabase
                    .from('paidtasks')
                    .update({ jobManager: null, updatedAt: nowISO() })
                    .eq('_id', task._id);
                if (tErr) {
                    throw fail(tErr.message || 'Database request failed', tErr.status || 400, { code: tErr.code });
                }
            }
            stoppedPaidTasks = Math.max(inManagers.data.length, primaryManager.data.length);
        }

        return ok({
            success: true,
            data: teacher,
            stoppedCourses,
            stoppedPaidTasks,
            message: active
                ? 'Teacher activated successfully'
                : 'Teacher deactivated and removed from current assignments',
        });
    },

    /**
     * PUT /api/users/:id/class-time (protect + authorize admin/teacher)
     * → { success: true, data: user }
     */
    updateClassTime: async (id, classTime) => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');

        const { data, error } = await supabase
            .from('users')
            .update({ classTime: classTime || null, updatedAt: nowISO() })
            .eq('_id', str(id))
            .select();
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        if (!data?.length) throw fail('User not found', 404);

        return ok({ success: true, data: stripPassword(data[0]) });
    },

    /**
     * DELETE /api/users/:id (protect + requireManagementAccess)
     * The reference route deleted ONLY the user document (mongoose has no
     * cascades), so no related rows are removed here either.
     * → { success: true, message: 'User deleted' }
     */
    delete: async (id) => {
        const user = requireUser();
        await requireManagementAccess(user);

        const { data, error } = await supabase.from('users').delete().eq('_id', str(id)).select();
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        if (!data?.length) throw fail('User not found', 404);

        return ok({ success: true, message: 'User deleted' });
    },

    /**
     * PUT /api/users/:id (protect + requireManagementAccess, multipart photo)
     * Reproduces: multer photo upload → cloudinary delete of the old asset →
     * email conflict check (409) → shared-identity sync across linked accounts.
     * → { success: true, data: user, linkedUpdatedCount,
     *                     message: 'Updated N linked portal account(s)' }
     */
    update: async (id, data) => {
        const sessionUser = requireUser();
        await requireManagementAccess(sessionUser);

        const uid = str(id);
        const currentUser = (await runOne(
            supabase.from('users').select('*').eq('_id', uid).limit(1),
            'User not found'
        )).data;

        const updateData = {};

        if (typeof FormData !== 'undefined' && data instanceof FormData) {
            for (const [key, value] of data.entries()) {
                if (typeof Blob !== 'undefined' && value instanceof Blob) {
                    // multer only accepted the `photo` field; cv/resume files are
                    // accepted defensively and land on the schema's cvUrl column.
                    const targetField = key === 'photo'
                        ? 'photo'
                        : (['cv', 'cvFile', 'resume'].includes(key) ? 'cvUrl' : null);
                    if (!targetField) continue;

                    const safeName = String(value.name || 'file').replace(/[^\w.-]/g, '_');
                    const { data: up } = await uploadFile(
                        `users/${uid}/${targetField}-${Date.now()}-${safeName}`,
                        value
                    );
                    const oldUrl = currentUser[targetField];
                    if (oldUrl && oldUrl !== up.url) {
                        try { await deleteFile(oldUrl); } catch { /* best effort */ }
                    }
                    updateData[targetField] = up.url;
                } else {
                    updateData[key] = value;
                }
            }
        } else if (data && typeof data === 'object') {
            Object.assign(updateData, data);
        }

        // mongoose (strict mode) ignored unknown paths; PostgREST would 400.
        delete updateData._id;
        delete updateData.createdAt;
        delete updateData.updatedAt;
        for (const key of Object.keys(updateData)) {
            if (!USER_COLUMNS.has(key)) {
                delete updateData[key];
                continue;
            }
            const coerced = coerceValue(key, updateData[key]);
            if (coerced === undefined) delete updateData[key];
            else updateData[key] = coerced;
        }
        // The old route's minlength validator rejected an empty password; the
        // UI sends `user.password || ''`, so drop the no-op instead of failing.
        if (updateData.password === '') delete updateData.password;

        if (typeof updateData.email === 'string') {
            updateData.email = updateData.email.trim().toLowerCase();
        }

        const linkedAccounts = await findLinkedAccounts(currentUser);
        const linkedAccountIds = linkedAccounts.map(a => String(a._id));

        if (updateData.email && updateData.email !== currentUser.email) {
            const { data: conflictRows, error: cErr } = await supabase
                .from('users')
                .select('_id')
                .eq('email', updateData.email);
            if (cErr) {
                throw fail(cErr.message || 'Database request failed', cErr.status || 400, { code: cErr.code });
            }
            const conflict = (conflictRows || []).find(r => !linkedAccountIds.includes(String(r._id)));
            if (conflict) throw fail('This email belongs to a different roll number.', 409);
        }

        const syncData = {};
        IDENTITY_SYNC_FIELDS.forEach(field => {
            if (updateData[field] !== undefined) syncData[field] = updateData[field];
        });
        if (updateData.password) syncData.password = updateData.password;

        let userRow = currentUser;
        if (Object.keys(updateData).length > 0) {
            updateData.updatedAt = nowISO();
            const { data: updatedRows, error: uErr } = await supabase
                .from('users')
                .update(updateData)
                .eq('_id', uid)
                .select();
            if (uErr) {
                throw fail(uErr.message || 'Database request failed', uErr.status || 400, { code: uErr.code });
            }
            userRow = updatedRows?.[0] || currentUser;
        }

        let linkedUpdatedCount = 1;
        if (Object.keys(syncData).length > 0) {
            const targets = linkedAccountIds.filter(x => x !== uid);
            if (targets.length) {
                const { data: syncedRows, error: sErr } = await supabase
                    .from('users')
                    .update({ ...syncData, updatedAt: nowISO() })
                    .in('_id', targets)
                    .select('_id');
                if (sErr) {
                    throw fail(sErr.message || 'Database request failed', sErr.status || 400, { code: sErr.code });
                }
                linkedUpdatedCount += (syncedRows || []).length;
            }
        }

        return ok({
            success: true,
            data: stripPassword(userRow),
            linkedUpdatedCount,
            message: `Updated ${linkedUpdatedCount} linked portal account(s)`,
        });
    },

    /**
     * PUT /api/users/change-password-by-email (protect + authorize admin)
     * → { success: true, message: 'Password updated successfully for N linked account(s)' }
     */
    changePasswordByEmail: async (data) => {
        const sessionUser = requireUser();
        requireRole(sessionUser, 'admin');

        const email = data?.email;
        const newPassword = data?.newPassword;
        if (!email || !newPassword) {
            throw fail('Please provide email and new password', 400);
        }

        const normalized = String(email).trim().toLowerCase();
        const requestedUser = (await runOne(
            supabase.from('users').select('*').eq('email', normalized).limit(1),
            'User not found'
        )).data;

        const linked = await findLinkedAccounts(requestedUser);
        const ts = nowISO();
        for (const account of linked) {
            const { error } = await supabase
                .from('users')
                .update({ password: newPassword, updatedAt: ts })
                .eq('_id', account._id);
            if (error) {
                throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
            }
        }

        return ok({
            success: true,
            message: `Password updated successfully for ${linked.length} linked account(s)`,
        });
    },

    /**
     * GET /api/users/birthdays (protect) — EXTRA method for BirthdayWish.jsx
     * Verified users with a dob whose (month, day) falls inside the ±1 day
     * window around "today" in Asia/Karachi, restricted to teachers/admins/jobs
     * and students/interns with an enrolled-or-pending enrollment; deduped by
     * email with a merged `roles` array.
     * → { success: true, data: [{ _id, name, email, phone, photo, dob, role,
     *                             birthdayWishes, rollNo, roles }] }
     */
    getBirthdays: async () => {
        requireUser();

        const { data: users, error } = await supabase
            .from('users')
            .select('_id, name, email, phone, photo, dob, role, birthdayWishes, rollNo')
            .eq('isVerified', true)
            .not('dob', 'is', null);
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }

        const { data: enrollments, error: eErr } = await supabase
            .from('enrollments')
            .select('user, status');
        if (eErr) {
            throw fail(eErr.message || 'Database request failed', eErr.status || 400, { code: eErr.code });
        }
        const activeEnrolled = new Set(
            (enrollments || [])
                .filter(e => e.status === 'enrolled' || e.status === 'pending')
                .map(e => String(e.user))
        );

        // Role gate from the second $match of the aggregation.
        const candidates = (users || []).filter(u => {
            if (u.role === 'teacher' || u.role === 'admin' || u.role === 'job') return true;
            if (u.role === 'student' || u.role === 'intern') {
                return activeEnrolled.has(String(u._id));
            }
            return false;
        });

        // Asia/Karachi is UTC+5 with no DST: local midnight in ms since epoch.
        const DAY = 86400000;
        const KARACHI_OFFSET = 5 * 3600 * 1000;
        const karachiMidnight = (ms) => Math.floor((ms + KARACHI_OFFSET) / DAY) * DAY - KARACHI_OFFSET;
        const todayMidnight = karachiMidnight(Date.now());
        const todayYear = new Date(Date.now() + KARACHI_OFFSET).getUTCFullYear();

        const birthdayPeople = candidates.filter(u => {
            const dob = new Date(u.dob);
            if (Number.isNaN(dob.getTime())) return false;
            const birthMonth = dob.getUTCMonth();
            const birthDay = dob.getUTCDate();

            // prev / current / next year handles year-end crossovers
            return [todayYear - 1, todayYear, todayYear + 1].some(year => {
                const birthMidnight = karachiMidnight(Date.UTC(year, birthMonth, birthDay));
                const diff = Math.abs(todayMidnight - birthMidnight);
                return diff <= DAY; // today between birthDate-1d and birthDate+1d
            });
        });

        // Group by email to avoid duplicates for users with multiple roles
        const uniquePeopleMap = new Map();
        for (const person of birthdayPeople) {
            if (!uniquePeopleMap.has(person.email)) {
                const personObj = { ...person };
                personObj.roles = [person.role];
                uniquePeopleMap.set(person.email, personObj);
            } else {
                const existing = uniquePeopleMap.get(person.email);
                if (!existing.roles.includes(person.role)) existing.roles.push(person.role);
            }
        }

        return ok({ success: true, data: Array.from(uniquePeopleMap.values()) });
    },

    /**
     * POST /api/users/:id/wish (protect) — EXTRA method for BirthdayWish.jsx
     * Appends { from, year, createdAt } for every account sharing the target's
     * email (unless already wished this year by the current user).
     * Push notification + socket.io celebration are server-only: skipped.
     * → { success: true, message: 'Wish sent successfully!' }
     */
    wish: async (id) => {
        const sessionUser = requireUser();

        const target = (await runOne(
            supabase.from('users').select('_id, email, name').eq('_id', str(id)).limit(1),
            'User not found'
        )).data;

        const currentYear = new Date().getFullYear();
        const from = currentUserId() || sessionUser._id;

        const { data: sameEmail, error } = await supabase
            .from('users')
            .select('_id, birthdayWishes')
            .eq('email', target.email);
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }

        const ts = nowISO();
        for (const row of sameEmail || []) {
            const wishes = Array.isArray(row.birthdayWishes) ? row.birthdayWishes : [];
            const alreadyWished = wishes.some(
                w => w && String(w.from) === String(from) && w.year === currentYear
            );
            if (alreadyWished) continue;

            const { error: uErr } = await supabase
                .from('users')
                .update({
                    birthdayWishes: [...wishes, { from, year: currentYear, createdAt: ts }],
                    updatedAt: ts,
                })
                .eq('_id', row._id);
            if (uErr) {
                throw fail(uErr.message || 'Database request failed', uErr.status || 400, { code: uErr.code });
            }
        }

        return ok({ success: true, message: 'Wish sent successfully!' });
    },
};
