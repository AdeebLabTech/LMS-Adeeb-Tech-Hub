/**
 * Supabase-backed implementation of the Paid Tasks API module.
 *
 *   - taskAPI → backend/routes/tasks.js (+ backend/models/PaidTask.js)
 *
 * Every method preserves the exact name, signature, and axios-like `{ data }`
 * response shape (via `ok()`) or error shape (`err.response.data.message` via
 * `fail()`) of `frontend/src/services/api.js`.
 *
 * Server-side concerns reproduced client-side:
 *   - `protect` / `authorize(...)`        → requireUser() / requireRole()
 *   - `requireActiveTeacher`              → checks user.isActive !== false
 *   - `requirePaidTaskAdmin`              → admin or teacher with 'paid_tasks' screen assignment
 *   - mongoose `.populate()`              → batched user fetches with field projections
 *   - `uploadSubmission` (Cloudinary)     → Supabase Storage via uploadFile()
 *   - `$inc` counters                     → read-modify-write (completedTasks, totalEarnings)
 *   - `UserNotification.create(...)`      → inserts directly into `usernotifications`
 *
 * NOT reproducible from the browser (skipped — old server only):
 *   - socket.io emits (`new_browser_notification`, `task_assigned`)
 *   - web-push notifications (`sendPushNotification`)
 */

import { supabase } from '../../utils/supabase';
import {
    ok,
    fail,
    run,
    runOne,
    runCount,
    requireUser,
    uploadFile,
    newId,
    nowISO,
    str,
} from './_client';
import { notifyRooms } from './_notify';

// ---------------------------------------------------------------------------
// Constants & small helpers
// ---------------------------------------------------------------------------

const PAID_TASK_COLUMNS = new Set([
    'title',
    'description',
    'type',
    'image',
    'images',
    'budget',
    'deadline',
    'isLifetime',
    'skills',
    'category',
    'manualStatus',
    'status',
    'applicants',
    'assignedTo',
    'assignedAt',
    'submissions',
    'paymentSent',
    'paymentSentAt',
    'feedback',
    'paymentHistory',
    'createdBy',
    'jobManager',
    'jobManagers',
]);

const VALID_TYPES = new Set(['task', 'product']);
const VALID_MANUAL_STATUSES = new Set(['active', 'expired', 'completed', 'none']);
const VALID_STATUSES = new Set(['open', 'assigned', 'submitted', 'completed']);

const USER_FIELDS = {
    createdBy: ['name', 'photo', 'role'],
    jobManager: ['name', 'email', 'photo', 'role'],
    jobManagers: ['name', 'email', 'photo', 'role'],
    assignedTo: ['name', 'email', 'photo'],
    assignedWorkers: ['name', 'photo', 'role'],
    submissionUser: ['name', 'email', 'photo'],
    feedbackUser: ['name', 'photo', 'totalEarnings'],
    paymentUser: ['name', 'photo', 'totalEarnings'],
    applicantAll: [
        'name',
        'email',
        'phone',
        'skills',
        'experience',
        'portfolio',
        'completedTasks',
        'rating',
        'totalEarnings',
        'cvUrl',
        'photo',
        'education',
        'address',
        'city',
        'cnic',
    ],
    applicantMy: ['name', 'email', 'photo', 'totalEarnings', 'completedTasks', 'rating'],
};

const pick = (obj, fields) => {
    const out = {};
    if (!obj) return out;
    for (const f of fields) {
        if (obj[f] !== undefined) out[f] = obj[f];
    }
    return out;
};

/** Normalize a ref value that may be a string id or a populated object `{ _id }`. */
const idOf = (v) => {
    if (v === undefined || v === null || v === '') return '';
    if (typeof v === 'object') return v._id ? String(v._id) : '';
    return String(v);
};

const asArray = (v) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);

const toBool = (v) => {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return v.toLowerCase() === 'true' || v === '1';
    return Boolean(v);
};

const toNullableISO = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const safeFileName = (name) => str(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');

const isFileLike = (v) =>
    (typeof File !== 'undefined' && v instanceof File) ||
    (typeof Blob !== 'undefined' && v instanceof Blob);

const isFormData = (v) => typeof FormData !== 'undefined' && v instanceof FormData;

/** Build a case-insensitive matcher compatible with Mongo `$regex` while resisting invalid patterns. */
function buildSearchMatcher(search) {
    const term = str(search).trim();
    if (!term) return () => true;
    try {
        const re = new RegExp(term, 'i');
        return (task) => re.test(str(task?.title)) || re.test(str(task?.skills));
    } catch {
        const lower = term.toLowerCase();
        return (task) =>
            str(task?.title).toLowerCase().includes(lower) ||
            str(task?.skills).toLowerCase().includes(lower);
    }
}

/** Return the latest application subdoc for a given userId (highest `cycle`). */
function getLatestApplication(applicants, userId) {
    const uid = String(userId);
    return (applicants || [])
        .filter((a) => idOf(a?.user) === uid)
        .sort((a, b) => (b?.cycle || 1) - (a?.cycle || 1))[0] || null;
}

/** Resolve effective manager IDs matching the backend's fallback chain. */
function getManagerIds(task) {
    const list =
        Array.isArray(task?.jobManagers) && task.jobManagers.length > 0
            ? task.jobManagers
            : [task?.jobManager || task?.createdBy];
    return list.map(idOf).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Auth / role / screen-access guards (backend/middleware/*)
// ---------------------------------------------------------------------------

function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(`Role '${user.role}' is not authorized to access this resource`, 403);
    }
    return user;
}

function requireActiveTeacher(user) {
    if (user.role === 'teacher' && user.isActive === false) {
        throw fail('Your teacher account is inactive. You cannot create or manage paid jobs.', 403);
    }
}

async function hasScreenAccess(userId, screenIds) {
    const ids = asArray(screenIds);
    if (!userId || !ids.length) return false;
    const { data, error } = await supabase
        .from('teacherscreenassignments')
        .select('_id')
        .eq('teacher', userId)
        .in('screenId', ids)
        .limit(1);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    return Boolean(data && data.length > 0);
}

async function requirePaidTaskAdmin(user) {
    if (user?.role === 'admin') return;
    if (user?.role === 'teacher') {
        const okAccess = await hasScreenAccess(user._id, 'paid_tasks');
        if (okAccess) return;
    }
    throw fail('Access denied.', 403);
}

async function validateTeachers(teacherIds) {
    const unique = [...new Set(teacherIds.map(idOf).filter(Boolean))];
    if (!unique.length) return [];
    const { data } = await run(
        supabase
            .from('users')
            .select('_id, role, isVerified, isActive')
            .in('_id', unique)
            .eq('role', 'teacher')
            .eq('isVerified', true)
    );
    const validIds = new Set(
        (data || []).filter((u) => u.isActive !== false).map((u) => String(u._id))
    );
    if (validIds.size !== unique.length) {
        throw fail('Please select valid teachers', 400);
    }
    return unique;
}

// ---------------------------------------------------------------------------
// DB & populate helpers
// ---------------------------------------------------------------------------

async function fetchTaskOr404(id) {
    const { data } = await runOne(
        supabase.from('paidtasks').select('*').eq('_id', id).limit(1),
        'Task not found'
    );
    return data;
}

async function updateTask(id, patch) {
    const payload = { ...patch, updatedAt: nowISO() };
    const { data } = await runOne(
        supabase.from('paidtasks').update(payload).eq('_id', id).select('*').limit(1),
        'Task not found'
    );
    return data;
}

async function fetchUsersMap(ids) {
    const unique = [...new Set((ids || []).map(idOf).filter(Boolean))];
    if (!unique.length) return new Map();
    const { data, error } = await supabase.from('users').select('*').in('_id', unique);
    if (error) {
        throw fail(error.message || 'populate failed', 400, { code: error.code });
    }
    return new Map((data || []).map((u) => [String(u._id), u]));
}

function projectUser(byId, rawRef, fields) {
    const id = idOf(rawRef);
    if (!id) return null;
    const u = byId.get(id);
    return u ? { _id: u._id, ...pick(u, fields) } : null;
}

/** Populate all or selected refs on an array of paidtask rows in a single users query. */
async function populateTasks(tasks, opts = {}) {
    const list = Array.isArray(tasks) ? tasks : [tasks];
    if (!list.length) return tasks;

    const {
        createdBy = false,
        jobManager = false,
        jobManagers = false,
        assignedTo = null,
        submissions = false,
        feedback = false,
        paymentHistory = false,
        applicants = null,
    } = opts;

    const ids = [];
    for (const t of list) {
        if (!t) continue;
        if (createdBy && t.createdBy) ids.push(idOf(t.createdBy));
        if (jobManager && t.jobManager) ids.push(idOf(t.jobManager));
        if (jobManagers) {
            for (const m of asArray(t.jobManagers)) ids.push(idOf(m));
        }
        if (assignedTo) {
            for (const u of asArray(t.assignedTo)) ids.push(idOf(u));
        }
        if (submissions) {
            for (const s of asArray(t.submissions)) ids.push(idOf(s?.user));
        }
        if (feedback) {
            for (const f of asArray(t.feedback)) ids.push(idOf(f?.user));
        }
        if (paymentHistory) {
            for (const p of asArray(t.paymentHistory)) ids.push(idOf(p?.user));
        }
        if (applicants) {
            for (const a of asArray(t.applicants)) ids.push(idOf(a?.user));
        }
    }

    const byId = await fetchUsersMap(ids);

    for (const t of list) {
        if (!t) continue;
        if (createdBy) t.createdBy = projectUser(byId, t.createdBy, USER_FIELDS.createdBy);
        if (jobManager) t.jobManager = projectUser(byId, t.jobManager, USER_FIELDS.jobManager);
        if (jobManagers) {
            t.jobManagers = asArray(t.jobManagers)
                .map((m) => projectUser(byId, m, USER_FIELDS.jobManagers))
                .filter(Boolean);
        }
        if (assignedTo) {
            t.assignedTo = asArray(t.assignedTo)
                .map((u) => projectUser(byId, u, assignedTo))
                .filter(Boolean);
        }
        if (submissions) {
            t.submissions = asArray(t.submissions).map((s) => ({
                ...s,
                user: projectUser(byId, s?.user, USER_FIELDS.submissionUser),
            }));
        }
        if (feedback) {
            t.feedback = asArray(t.feedback).map((f) => ({
                ...f,
                user: projectUser(byId, f?.user, USER_FIELDS.feedbackUser),
            }));
        }
        if (paymentHistory) {
            t.paymentHistory = asArray(t.paymentHistory).map((p) => ({
                ...p,
                user: projectUser(byId, p?.user, USER_FIELDS.paymentUser),
            }));
        }
        if (applicants) {
            t.applicants = asArray(t.applicants).map((a) => ({
                ...a,
                user: projectUser(byId, a?.user, applicants),
            }));
        }
    }

    return tasks;
}

/** Insert one or more rows into `usernotifications` + real-time socket event. */
async function createNotifications(entries) {
    const now = nowISO();
    const rows = (entries || []).filter((e) => e?.user).map((e) => ({
        _id: newId(),
        user: idOf(e.user),
        title: e.title || '',
        message: e.message || '',
        type: e.type || 'general',
        relatedTask: e.relatedTask ? idOf(e.relatedTask) : null,
        relatedUser: e.relatedUser ? idOf(e.relatedUser) : null,
        isRead: false,
        readAt: null,
        createdAt: now,
        updatedAt: now,
    }));
    if (!rows.length) return;
    try {
        await supabase.from('usernotifications').insert(rows);
    } catch (err) {
        console.warn('Failed to write usernotifications:', err);
    }
    // Real-time toast (old server route ke socket emit ki jagah).
    notifyRooms('new_browser_notification', rows.map((r) => r.user), {
        title: rows[0].title,
        message: rows[0].message,
        type: rows[0].type,
    });
}

/** Parse FormData or plain object payload for create/update. */
function parseTaskInput(data) {
    const fields = {};
    const imageFiles = [];
    const existingImages = [];
    let hasJobManagersKey = false;
    let hasExistingImagesKey = false;
    let rawJobManagers = [];

    if (isFormData(data)) {
        for (const [key, value] of data.entries()) {
            if (key === 'images') {
                if (isFileLike(value)) {
                    imageFiles.push(value);
                } else if (typeof value === 'string' && value.trim()) {
                    existingImages.push(value);
                }
            } else if (key === 'existingImages') {
                hasExistingImagesKey = true;
                if (typeof value === 'string' && value.trim()) {
                    existingImages.push(value);
                }
            } else if (key === 'jobManagers') {
                hasJobManagersKey = true;
                if (typeof value === 'string' && value.trim()) {
                    rawJobManagers.push(value.trim());
                }
            } else if (key === 'jobManager') {
                fields.jobManager = typeof value === 'string' ? value.trim() : value;
            } else {
                fields[key] = value;
            }
        }
    } else if (data && typeof data === 'object') {
        for (const [key, value] of Object.entries(data)) {
            if (key === 'images') {
                for (const item of asArray(value)) {
                    if (isFileLike(item)) {
                        imageFiles.push(item);
                    } else if (typeof item === 'string' && item.trim()) {
                        existingImages.push(item);
                    }
                }
            } else if (key === 'existingImages') {
                hasExistingImagesKey = true;
                for (const item of asArray(value)) {
                    if (typeof item === 'string' && item.trim()) {
                        existingImages.push(item);
                    }
                }
            } else if (key === 'jobManagers') {
                hasJobManagersKey = true;
                rawJobManagers = asArray(value).map(idOf).filter(Boolean);
            } else {
                fields[key] = value;
            }
        }
    }

    return {
        fields,
        imageFiles,
        existingImages,
        hasExistingImagesKey,
        hasJobManagersKey,
        rawJobManagers,
    };
}

/** Upload an array of image Files/Blobs to Supabase Storage and return their public URLs. */
async function uploadTaskImages(taskId, files) {
    const urls = [];
    for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const path = `tasks/${taskId}/${Date.now()}-${i}-${safeFileName(file?.name || `image-${i}.png`)}`;
        const { data } = await uploadFile(path, file);
        urls.push(data.url);
    }
    return urls;
}

/** Whitelist and coerce scalar/column fields to match `paidtasks` Postgres types. */
function pickAllowedTaskFields(fields) {
    const out = {};
    for (const [key, value] of Object.entries(fields)) {
        if (!PAID_TASK_COLUMNS.has(key) || value === undefined) continue;
        if (key === 'deadline' || key === 'assignedAt' || key === 'paymentSentAt') {
            out[key] = toNullableISO(value);
        } else if (key === 'isLifetime' || key === 'paymentSent') {
            out[key] = toBool(value);
        } else if (key === 'type') {
            if (VALID_TYPES.has(value)) out[key] = value;
        } else if (key === 'manualStatus') {
            if (VALID_MANUAL_STATUSES.has(value)) out[key] = value;
        } else if (key === 'status') {
            if (VALID_STATUSES.has(value)) out[key] = value;
        } else if (key === 'title') {
            out[key] = str(value).trim();
        } else {
            out[key] = value;
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// taskAPI
// ---------------------------------------------------------------------------

export const taskAPI = {
    /** GET /api/tasks/counts */
    async getCounts() {
        requireUser();

        const [{ data: activeTasks }, { data: totalJobs }] = await Promise.all([
            run(
                supabase
                    .from('paidtasks')
                    .select('assignedTo, submissions')
                    .in('status', ['assigned', 'submitted'])
            ),
            runCount(supabase.from('paidtasks').select('*', { count: 'exact', head: true })),
        ]);

        let totalAssigned = 0;
        const submitterIds = new Set();
        for (const task of activeTasks || []) {
            totalAssigned += asArray(task?.assignedTo).length;
            for (const sub of asArray(task?.submissions)) {
                const uid = idOf(sub?.user);
                if (uid) submitterIds.add(uid);
            }
        }

        return ok({
            success: true,
            data: {
                totalAssigned,
                totalSubmitted: submitterIds.size,
                totalJobs,
            },
        });
    },

    /** GET /api/tasks/assigned-workers */
    async getAssignedWorkers() {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');

        let restrictToTeacher = false;
        if (user.role === 'teacher') {
            const hasJobAccess = await hasScreenAccess(user._id, ['paid_tasks', 'job_management']);
            if (!hasJobAccess) restrictToTeacher = true;
        }

        const { data: rows } = await run(
            supabase.from('paidtasks').select('title, assignedTo, jobManagers, jobManager, createdBy')
        );

        const uid = String(user._id);
        const filtered = (rows || []).filter((task) => {
            if (!asArray(task?.assignedTo).length) return false;
            if (!restrictToTeacher) return true;
            return (
                asArray(task?.jobManagers).map(idOf).includes(uid) ||
                idOf(task?.jobManager) === uid ||
                idOf(task?.createdBy) === uid
            );
        });

        await populateTasks(filtered, { assignedTo: USER_FIELDS.assignedWorkers });

        const byUser = new Map();
        for (const task of filtered) {
            for (const u of asArray(task.assignedTo)) {
                if (!u || !u._id) continue;
                const id = String(u._id);
                if (!byUser.has(id)) {
                    byUser.set(id, {
                        _id: id,
                        name: u.name,
                        photo: u.photo,
                        role: u.role,
                        jobs: [],
                    });
                }
                byUser.get(id).jobs.push(task.title);
            }
        }

        return ok({ success: true, data: [...byUser.values()] });
    },

    /** GET /api/tasks */
    async getAll(params = {}) {
        const { status, search } = params || {};
        let query = supabase.from('paidtasks').select('*').order('createdAt', { ascending: false });
        if (status) query = query.eq('status', status);

        const { data: rows } = await run(query);
        const matcher = buildSearchMatcher(search);
        const tasks = (rows || []).filter(matcher);

        await populateTasks(tasks, {
            createdBy: true,
            jobManager: true,
            jobManagers: true,
            assignedTo: USER_FIELDS.assignedTo,
            submissions: true,
            feedback: true,
            paymentHistory: true,
            applicants: USER_FIELDS.applicantAll,
        });

        return ok({ success: true, data: tasks });
    },

    /** GET /api/tasks/completed-showcase */
    async getCompletedShowcase() {
        requireUser();

        const { data: rows } = await run(
            supabase
                .from('paidtasks')
                .select(
                    '_id, title, description, budget, skills, category, status, assignedTo, feedback, paymentSentAt, createdAt, images, image'
                )
                .order('paymentSentAt', { ascending: false, nullsFirst: false })
        );

        const tasks = (rows || []).filter((t) => Array.isArray(t?.feedback) && t.feedback.length > 0);
        await populateTasks(tasks, {
            assignedTo: USER_FIELDS.assignedTo,
            feedback: true,
        });

        return ok({ success: true, data: tasks });
    },

    /** GET /api/tasks/my */
    async getMy() {
        const user = requireUser();
        requireRole(user, 'job');

        const { data: rows } = await run(
            supabase.from('paidtasks').select('*').order('createdAt', { ascending: false })
        );

        const uid = String(user._id);
        const tasks = (rows || []).filter((t) => {
            const applied = asArray(t?.applicants).some((a) => idOf(a?.user) === uid);
            const assigned = asArray(t?.assignedTo).some((id) => idOf(id) === uid);
            return applied || assigned;
        });

        await populateTasks(tasks, {
            assignedTo: USER_FIELDS.assignedTo,
            feedback: true,
            paymentHistory: true,
            applicants: USER_FIELDS.applicantMy,
        });

        return ok({ success: true, data: tasks });
    },

    /** POST /api/tasks */
    async create(data) {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');
        requireActiveTeacher(user);

        const {
            fields,
            imageFiles,
            existingImages,
            hasJobManagersKey,
            rawJobManagers,
        } = parseTaskInput(data);

        const taskId = newId();
        const uploadedUrls = imageFiles.length ? await uploadTaskImages(taskId, imageFiles) : [];
        const allImages = [...existingImages, ...uploadedUrls];

        const requestedManagers = hasJobManagersKey
            ? rawJobManagers
            : fields.jobManager
              ? [idOf(fields.jobManager)].filter(Boolean)
              : [];

        const isAssignedPaidTask =
            user.role === 'teacher' && (await hasScreenAccess(user._id, 'paid_tasks'));
        const canManageManagers = user.role === 'admin' || isAssignedPaidTask;

        let validManagers = [];
        if (canManageManagers && requestedManagers.length) {
            validManagers = await validateTeachers(requestedManagers);
        }

        const sanitized = pickAllowedTaskFields(fields);
        if (!sanitized.title) throw fail('Title is required', 400);
        if (!sanitized.description) throw fail('Description is required', 400);
        if (sanitized.budget === undefined || sanitized.budget === null || str(sanitized.budget) === '') {
            throw fail('Budget is required', 400);
        }

        const now = nowISO();
        const row = {
            _id: taskId,
            type: 'task',
            isLifetime: false,
            category: 'web',
            manualStatus: 'none',
            status: 'open',
            applicants: [],
            assignedTo: [],
            assignedAt: null,
            submissions: [],
            paymentSent: false,
            paymentSentAt: null,
            feedback: [],
            paymentHistory: [],
            deadline: null,
            ...sanitized,
            ...(allImages.length
                ? { images: allImages, image: allImages[0] }
                : { images: [], image: sanitized.image || null }),
            createdBy: user._id,
            jobManager: canManageManagers ? validManagers[0] || null : user._id,
            jobManagers: canManageManagers ? validManagers : [user._id],
            createdAt: now,
            updatedAt: now,
        };

        const { data: created } = await runOne(
            supabase.from('paidtasks').insert(row).select('*').limit(1),
            'Failed to create task'
        );

        return ok({ success: true, task: created }, 201);
    },

    /** PUT /api/tasks/:id */
    async update(id, data) {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');
        requireActiveTeacher(user);

        const task = await fetchTaskOr404(id);

        const managerIds = getManagerIds(task);
        const isAssignedPaidTask =
            user.role === 'teacher' && (await hasScreenAccess(user._id, 'paid_tasks'));
        if (user.role === 'teacher' && !isAssignedPaidTask && !managerIds.includes(String(user._id))) {
            throw fail('Teachers can only edit jobs they created', 403);
        }

        const {
            fields,
            imageFiles,
            existingImages,
            hasJobManagersKey,
            rawJobManagers,
        } = parseTaskInput(data);

        const patch = pickAllowedTaskFields(fields);

        if (user.role === 'teacher' && !isAssignedPaidTask) {
            delete patch.jobManager;
            delete patch.jobManagers;
        }

        if ((user.role === 'admin' || isAssignedPaidTask) && hasJobManagersKey) {
            if (!rawJobManagers.length) {
                throw fail('Please select valid teachers', 400);
            }
            const validManagers = await validateTeachers(rawJobManagers);
            patch.jobManagers = validManagers;
            patch.jobManager = validManagers[0];
        }

        if (imageFiles.length > 0) {
            const newImages = await uploadTaskImages(id, imageFiles);
            patch.images = [...existingImages, ...newImages];
            patch.image = patch.images[0] || '';
        } else if (existingImages.length > 0) {
            patch.images = existingImages;
            patch.image = patch.images[0] || '';
        }

        const previousManagerIds = (
            Array.isArray(task.jobManagers) && task.jobManagers.length
                ? task.jobManagers
                : [task.jobManager]
        )
            .map(idOf)
            .filter(Boolean);

        const updated = await updateTask(id, patch);

        const newManagerIds = (
            Array.isArray(updated.jobManagers) && updated.jobManagers.length
                ? updated.jobManagers
                : [updated.jobManager]
        )
            .map(idOf)
            .filter(Boolean);

        const newlyAssignedManagers = newManagerIds.filter(
            (mid) => !previousManagerIds.includes(mid)
        );
        if (user.role === 'admin' && newlyAssignedManagers.length) {
            await createNotifications(
                newlyAssignedManagers.map((newManagerId) => ({
                    user: newManagerId,
                    title: 'Job Assigned to You',
                    message: `You are now managing "${updated.title}" and its ${
                        asArray(updated.applicants).length
                    } applicant(s).`,
                    type: 'task_assigned',
                    relatedTask: updated._id,
                }))
            );
        }

        return ok({ success: true, task: updated });
    },

    /** POST /api/tasks/:id/apply */
    async apply(id, message) {
        const user = requireUser();
        requireRole(user, 'job');

        const task = await fetchTaskOr404(id);

        if (task.status !== 'open' && task.status !== 'assigned') {
            throw fail('Task is not open for applications', 400);
        }
        if (task.manualStatus === 'expired' || task.manualStatus === 'completed') {
            throw fail('Task is closed for applications', 400);
        }

        const applicants = asArray(task.applicants);
        const latestApplication = getLatestApplication(applicants, user._id);
        if (latestApplication && latestApplication.status !== 'completed') {
            throw fail('Already applied for this task', 400);
        }

        const nextCycle = latestApplication ? (latestApplication.cycle || 1) + 1 : 1;
        const nextApplicants = [
            ...applicants,
            {
                _id: newId(),
                user: user._id,
                message: message ?? '',
                appliedAt: nowISO(),
                cycle: nextCycle,
                status: 'applied',
            },
        ];

        await updateTask(id, { applicants: nextApplicants });

        // Notify all admins + unique assigned job managers
        const { data: admins } = await run(
            supabase.from('users').select('_id').eq('role', 'admin')
        );
        const recipientIds = new Set((admins || []).map((a) => String(a._id)));
        for (const mid of getManagerIds(task)) {
            if (mid) recipientIds.add(mid);
        }

        await createNotifications(
            [...recipientIds].map((recipientId) => ({
                user: recipientId,
                title: 'New Job Application',
                message: `${user.name} applied for "${task.title}"`,
                type: 'task_application',
                relatedTask: task._id,
                relatedUser: user._id,
            }))
        );

        return ok({ success: true, message: 'Application submitted' });
    },

    /** DELETE /api/tasks/:id/applicants/:userId */
    async deleteApplicant(id, userId) {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');
        requireActiveTeacher(user);

        const task = await fetchTaskOr404(id);

        if (user.role === 'teacher') {
            const managerIds = getManagerIds(task);
            if (!managerIds.includes(String(user._id))) {
                throw fail('You can only manage applicants for your own jobs', 403);
            }
        }

        const applicantId = String(userId);
        const isAssigned = asArray(task.assignedTo).some((uid) => idOf(uid) === applicantId);
        if (isAssigned) {
            throw fail('Unassign this user before deleting the application', 400);
        }

        const applicants = asArray(task.applicants);
        const nextApplicants = applicants.filter((a) => idOf(a?.user) !== applicantId);
        if (nextApplicants.length === applicants.length) {
            throw fail('Application not found', 404);
        }

        await updateTask(id, { applicants: nextApplicants });
        return ok({ success: true, message: 'Application removed successfully' });
    },

    /** PUT /api/tasks/:id/assign */
    async assign(id, userId) {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');
        requireActiveTeacher(user);

        const task = await fetchTaskOr404(id);
        const targetId = String(userId);
        const assignedTo = asArray(task.assignedTo).map(idOf).filter(Boolean);

        if (assignedTo.includes(targetId)) {
            throw fail('User already assigned to this task', 400);
        }

        const nextAssignedTo = [...assignedTo, targetId];
        const applicants = asArray(task.applicants).map((a) => ({ ...a }));
        const assignApplication = getLatestApplication(applicants, targetId);

        if (assignApplication && assignApplication.status === 'completed') {
            // Start a fresh cycle so subsequent submission/payment/feedback stay isolated
            applicants.push({
                _id: newId(),
                user: targetId,
                message: assignApplication.message || '',
                appliedAt: nowISO(),
                cycle: (assignApplication.cycle || 1) + 1,
                status: 'assigned',
            });
        } else if (assignApplication) {
            assignApplication.status = 'assigned';
        }

        const updated = await updateTask(id, {
            assignedTo: nextAssignedTo,
            assignedAt: nowISO(),
            applicants,
            status: task.status === 'open' ? 'assigned' : task.status,
        });

        await createNotifications([
            {
                user: targetId,
                title: 'Task Assigned',
                message: `You have been assigned to the task: "${updated.title}". Please submit your work before the deadline.`,
                type: 'task_assigned',
                relatedTask: updated._id,
            },
        ]);

        return ok({ success: true, task: updated });
    },

    /** PUT /api/tasks/:id/unassign */
    async unassign(id, userId) {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');
        requireActiveTeacher(user);

        const task = await fetchTaskOr404(id);
        const targetId = String(userId);

        const isAssignedPaidTask =
            user.role === 'teacher' && (await hasScreenAccess(user._id, 'paid_tasks'));
        if (user.role === 'teacher' && !isAssignedPaidTask) {
            const managerIds = getManagerIds(task);
            if (!managerIds.includes(String(user._id))) {
                throw fail('You can only assign users to jobs you manage', 403);
            }
        }

        const applicants = asArray(task.applicants).map((a) => ({ ...a }));
        const isApplicant = applicants.some((a) => idOf(a?.user) === targetId);
        if (!isApplicant) {
            throw fail('Only applicants can be assigned to this job', 400);
        }

        const nextAssignedTo = asArray(task.assignedTo)
            .map(idOf)
            .filter((uid) => uid && uid !== targetId);
        const nextSubmissions = asArray(task.submissions).filter(
            (sub) => idOf(sub?.user) !== targetId
        );

        const unassignApplication = getLatestApplication(applicants, targetId);
        if (unassignApplication && unassignApplication.status !== 'completed') {
            unassignApplication.status = 'applied';
        }

        const patch = {
            assignedTo: nextAssignedTo,
            submissions: nextSubmissions,
            applicants,
        };
        if (nextAssignedTo.length === 0) {
            patch.status = 'open';
            patch.assignedAt = null;
        }

        const updated = await updateTask(id, patch);

        await createNotifications([
            {
                user: targetId,
                title: 'Job Unassigned',
                message: `You have been unassigned from "${updated.title}".`,
                type: 'task_assigned',
                relatedTask: updated._id,
            },
        ]);

        return ok({ success: true, task: updated });
    },

    /** POST /api/tasks/:id/cancel */
    async cancel(id) {
        const user = requireUser();
        const uid = String(user._id);

        const task = await fetchTaskOr404(id);

        const assignedTo = asArray(task.assignedTo);
        const applicants = asArray(task.applicants);
        const submissions = asArray(task.submissions);

        const isAssigned = assignedTo.some((item) => idOf(item) === uid);
        const isApplicant = applicants.some((app) => idOf(app?.user) === uid);

        if (!isAssigned && !isApplicant) {
            throw fail('You are not assigned to this task', 403);
        }

        const nextAssignedTo = assignedTo.map(idOf).filter((item) => item && item !== uid);
        const nextApplicants = applicants.filter((app) => idOf(app?.user) !== uid);
        const nextSubmissions = submissions.filter((sub) => idOf(sub?.user) !== uid);

        const patch = {
            assignedTo: nextAssignedTo,
            applicants: nextApplicants,
            submissions: nextSubmissions,
        };
        if (nextAssignedTo.length === 0) {
            patch.status = 'open';
            patch.assignedAt = null;
        }

        const updated = await updateTask(id, patch);

        return ok({
            success: true,
            task: updated,
            message: isAssigned
                ? 'Task assignment cancelled successfully'
                : 'Application cancelled successfully',
        });
    },

    /** POST /api/tasks/:id/submit */
    async submit(id, formData) {
        const user = requireUser();
        const uid = String(user._id);

        let notes = '';
        let projectLink = '';
        let accountDetails = '';
        let googleDriveFileId = null;
        let googleDriveFileName = null;
        let rawRequestedAmount = '';
        let file = null;

        if (isFormData(formData)) {
            notes = formData.get('notes') ?? '';
            projectLink = formData.get('projectLink') ?? '';
            accountDetails = formData.get('accountDetails') ?? '';
            googleDriveFileId = formData.get('googleDriveFileId') || null;
            googleDriveFileName = formData.get('googleDriveFileName') || null;
            rawRequestedAmount = formData.get('requestedAmount') ?? '';
            const candidate = formData.get('file');
            if (isFileLike(candidate)) file = candidate;
        } else if (formData && typeof formData === 'object') {
            notes = formData.notes ?? '';
            projectLink = formData.projectLink ?? '';
            accountDetails = formData.accountDetails ?? '';
            googleDriveFileId = formData.googleDriveFileId || null;
            googleDriveFileName = formData.googleDriveFileName || null;
            rawRequestedAmount = formData.requestedAmount ?? '';
            if (isFileLike(formData.file)) file = formData.file;
        }

        const requestedAmount = Number(String(rawRequestedAmount || '').replace(/,/g, ''));
        const task = await fetchTaskOr404(id);

        const isAssigned = asArray(task.assignedTo).some((item) => idOf(item) === uid);
        if (!isAssigned) {
            throw fail('Not authorized - You are not assigned to this task', 403);
        }

        if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
            throw fail('Please enter a valid requested payment amount', 400);
        }

        const applicants = asArray(task.applicants).map((a) => ({ ...a }));
        const submissions = asArray(task.submissions);
        const currentApplication = getLatestApplication(applicants, uid);
        const currentCycle = currentApplication?.cycle || 1;

        const alreadySubmitted = submissions.some(
            (sub) => idOf(sub?.user) === uid && (sub?.cycle || 1) === currentCycle
        );
        if (alreadySubmitted) {
            throw fail('You have already submitted work for this task', 400);
        }

        let fileUrl = null;
        if (file) {
            const path = `tasks/${id}/submissions/${uid}-${Date.now()}-${safeFileName(file.name)}`;
            const { data: uploaded } = await uploadFile(path, file);
            fileUrl = uploaded.url;
        }

        const nextSubmissions = [
            ...submissions,
            {
                _id: newId(),
                user: uid,
                notes,
                projectLink,
                fileUrl,
                googleDriveFileId,
                googleDriveFileName,
                accountDetails,
                requestedAmount,
                submittedAt: nowISO(),
                cycle: currentCycle,
            },
        ];

        if (currentApplication) currentApplication.status = 'submitted';

        await updateTask(id, {
            submissions: nextSubmissions,
            applicants,
            status: 'submitted',
        });

        return ok({ success: true, message: 'Work submitted successfully' });
    },

    /** PUT /api/tasks/:id/complete */
    async complete(id) {
        const user = requireUser();
        await requirePaidTaskAdmin(user);

        await fetchTaskOr404(id);

        const updated = await updateTask(id, {
            status: 'completed',
            paymentSent: true,
            paymentSentAt: nowISO(),
        });

        const assignedIds = [...new Set(asArray(updated.assignedTo).map(idOf).filter(Boolean))];
        if (assignedIds.length) {
            const usersMap = await fetchUsersMap(assignedIds);
            await Promise.all(
                assignedIds.map((uid) => {
                    const u = usersMap.get(uid);
                    if (!u) return Promise.resolve();
                    return supabase
                        .from('users')
                        .update({
                            completedTasks: (Number(u.completedTasks) || 0) + 1,
                            updatedAt: nowISO(),
                        })
                        .eq('_id', uid);
                })
            );
        }

        return ok({ success: true, task: updated });
    },

    /** PUT /api/tasks/:id/admin-complete */
    async adminComplete(id, payments, paymentProof = '') {
        const user = requireUser();
        await requirePaidTaskAdmin(user);

        const paymentList = Array.isArray(payments) ? payments : [];
        const proof = typeof paymentProof === 'string' ? paymentProof : '';

        const task = await fetchTaskOr404(id);
        if (task.status === 'completed' && task.paymentSent) {
            throw fail('Task is already completed', 400);
        }

        const payableUsers = [
            ...new Set(asArray(task.submissions).map((s) => idOf(s?.user)).filter(Boolean)),
        ];
        if (!payableUsers.length) {
            throw fail('No submitted work is available for payment', 400);
        }

        const paymentMap = new Map(
            paymentList.map((p) => [String(p?.userId), Number(p?.amount)])
        );
        for (const userId of payableUsers) {
            const amount = paymentMap.get(userId);
            if (!Number.isFinite(amount) || amount <= 0) {
                throw fail('Enter a valid payment amount for every submitted user', 400);
            }
        }

        const now = nowISO();
        const applicants = asArray(task.applicants).map((a) => ({ ...a }));
        const paymentHistory = asArray(task.paymentHistory).map((p) => ({ ...p }));

        for (const userId of payableUsers) {
            const currentApplication = getLatestApplication(applicants, userId);
            const cycle = currentApplication?.cycle || 1;
            const amount = paymentMap.get(userId);

            paymentHistory.push({
                _id: newId(),
                user: userId,
                amount,
                paymentProof: proof,
                cycle,
                paidAt: now,
                feedbackSubmitted: false,
            });
            if (currentApplication) currentApplication.status = 'paid';
        }

        const updated = await updateTask(id, {
            status: 'completed',
            paymentSent: true,
            paymentSentAt: now,
            applicants,
            paymentHistory,
        });

        // Read-modify-write completedTasks & totalEarnings on every paid user
        const usersMap = await fetchUsersMap(payableUsers);
        await Promise.all(
            payableUsers.map((userId) => {
                const u = usersMap.get(userId);
                if (!u) return Promise.resolve();
                const amount = paymentMap.get(userId);
                return supabase
                    .from('users')
                    .update({
                        completedTasks: (Number(u.completedTasks) || 0) + 1,
                        totalEarnings: (Number(u.totalEarnings) || 0) + amount,
                        updatedAt: nowISO(),
                    })
                    .eq('_id', userId);
            })
        );

        await createNotifications(
            payableUsers.map((userId) => ({
                user: userId,
                title: 'Payment Received!',
                message: `Payment of Rs ${paymentMap
                    .get(String(userId))
                    .toLocaleString()} for "${updated.title}" has been completed! Please submit your feedback.`,
                type: 'task_paid',
                relatedTask: updated._id,
            }))
        );

        return ok({ success: true, task: updated });
    },

    /** PUT /api/tasks/:id/reopen */
    async reopen(id) {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');
        requireActiveTeacher(user);

        const task = await fetchTaskOr404(id);

        if (user.role === 'teacher') {
            const managerIds = getManagerIds(task);
            if (!managerIds.includes(String(user._id))) {
                throw fail('You can only reopen jobs you manage', 403);
            }
        }

        const applicants = asArray(task.applicants).map((a) => ({ ...a }));
        const latestByUser = new Map();
        for (const applicant of applicants) {
            const uid = idOf(applicant?.user);
            const existing = latestByUser.get(uid);
            if (!existing || (applicant?.cycle || 1) >= (existing?.cycle || 1)) {
                latestByUser.set(uid, applicant);
            }
        }
        latestByUser.forEach((applicant) => {
            applicant.status = 'completed';
        });

        // Preserve `feedback` and `paymentHistory` as history
        const updated = await updateTask(id, {
            applicants,
            assignedTo: [],
            submissions: [],
            assignedAt: null,
            status: 'open',
            manualStatus: 'active',
            paymentSent: false,
            paymentSentAt: null,
        });

        return ok({
            success: true,
            task: updated,
            message: 'Job reopened for new applications; previous feedback was preserved',
        });
    },

    /** POST /api/tasks/:id/feedback */
    async addFeedback(id, data) {
        const user = requireUser();
        requireRole(user, 'job');

        const uid = String(user._id);
        const { text, rating } = data || {};
        const task = await fetchTaskOr404(id);

        if (task.status !== 'completed' || !task.paymentSent) {
            throw fail(
                'Feedback can only be added after task is completed and payment is confirmed',
                400
            );
        }

        const assignedTo = asArray(task.assignedTo);
        const wasAssigned = assignedTo.some((item) => idOf(item) === uid);
        if (!wasAssigned) {
            throw fail('Only assigned users can leave feedback', 403);
        }

        const applicants = asArray(task.applicants).map((a) => ({ ...a }));
        const paymentHistory = asArray(task.paymentHistory).map((p) => ({ ...p }));
        const feedback = asArray(task.feedback);

        const currentApplication = getLatestApplication(applicants, uid);
        const applicationCycle = currentApplication?.cycle || 1;

        const pendingPayment = [...paymentHistory]
            .reverse()
            .find((p) => idOf(p?.user) === uid && p?.feedbackSubmitted === false);
        const currentCycle = pendingPayment ? pendingPayment.cycle || 1 : applicationCycle;

        let paymentRecord =
            pendingPayment ||
            [...paymentHistory]
                .reverse()
                .find((p) => idOf(p?.user) === uid && (p?.cycle || 1) === currentCycle);

        if (!paymentRecord && task.paymentSent) {
            paymentRecord = {
                _id: newId(),
                user: uid,
                amount: 0,
                cycle: currentCycle,
                paidAt: task.paymentSentAt || nowISO(),
                feedbackSubmitted: false,
            };
            paymentHistory.push(paymentRecord);
        }

        if (!paymentRecord) {
            throw fail('Payment is not confirmed for this work cycle yet', 400);
        }

        const alreadyFeedback = feedback.some(
            (f) => idOf(f?.user) === uid && (f?.cycle || 1) === currentCycle
        );
        if (!pendingPayment && alreadyFeedback) {
            throw fail('You have already submitted feedback for this task', 400);
        }

        const nextFeedback = [
            ...feedback,
            {
                _id: newId(),
                user: uid,
                text,
                rating: rating || 5,
                cycle: currentCycle,
                earning: paymentRecord.amount || 0,
                createdAt: nowISO(),
            },
        ];

        paymentRecord.feedbackSubmitted = true;
        if (currentApplication) currentApplication.status = 'completed';

        const nextAssignedTo = assignedTo.map(idOf).filter((item) => item && item !== uid);
        const nextSubmissions = asArray(task.submissions).filter((sub) => idOf(sub?.user) !== uid);

        const patch = {
            feedback: nextFeedback,
            paymentHistory,
            applicants,
            assignedTo: nextAssignedTo,
            submissions: nextSubmissions,
        };
        if (nextAssignedTo.length === 0) {
            patch.status = 'open';
            patch.paymentSent = false;
            patch.paymentSentAt = null;
        }

        await updateTask(id, patch);

        const { data: admins } = await run(
            supabase.from('users').select('_id').eq('role', 'admin')
        );
        await createNotifications(
            (admins || []).map((admin) => ({
                user: admin._id,
                title: 'New Task Feedback',
                message: `${user.name} submitted feedback (Rating: ${rating || 5}) for task "${
                    task.title
                }".`,
                type: 'task_completed',
                relatedTask: task._id,
                relatedUser: user._id,
            }))
        );

        return ok({ success: true, message: 'Feedback submitted successfully' });
    },

    /** PUT /api/tasks/:id/feedback/:feedbackId */
    async editFeedback(taskId, feedbackId, data) {
        const user = requireUser();
        await requirePaidTaskAdmin(user);

        const { text, rating } = data || {};
        const task = await fetchTaskOr404(taskId);

        const feedback = asArray(task.feedback).map((f) => ({ ...f }));
        const idx = feedback.findIndex((f) => String(f?._id) === String(feedbackId));
        if (idx === -1) {
            throw fail('Feedback entry not found', 404);
        }

        if (text !== undefined) feedback[idx].text = text;
        if (rating !== undefined) feedback[idx].rating = rating;

        const updated = await updateTask(taskId, { feedback });
        return ok({ success: true, message: 'Feedback updated successfully', data: updated });
    },

    /** DELETE /api/tasks/:id/feedback/:feedbackId */
    async deleteFeedback(taskId, feedbackId) {
        const user = requireUser();
        await requirePaidTaskAdmin(user);

        const task = await fetchTaskOr404(taskId);
        const feedback = asArray(task.feedback);
        const nextFeedback = feedback.filter((f) => String(f?._id) !== String(feedbackId));

        if (nextFeedback.length === feedback.length) {
            throw fail('Feedback entry not found', 404);
        }

        await updateTask(taskId, { feedback: nextFeedback });
        return ok({ success: true, message: 'Feedback deleted successfully' });
    },

    /** DELETE /api/tasks/:id */
    async delete(id) {
        const user = requireUser();
        await requirePaidTaskAdmin(user);

        await fetchTaskOr404(id);

        const { error } = await supabase.from('paidtasks').delete().eq('_id', id);
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, {
                code: error.code,
            });
        }

        return ok({ success: true, message: 'Task permanently deleted' });
    },
};

export default taskAPI;
