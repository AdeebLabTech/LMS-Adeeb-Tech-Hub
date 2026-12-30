/**
 * Supabase-backed implementation of the Admin utilities API modules:
 *
 *   - adminWorkTaskAPI            → backend/routes/adminWorkTasks.js
 *   - teacherScreenAssignmentAPI  → backend/routes/teacherScreenAssignments.js
 *                                   + backend/config/assignableScreens.js
 *   - internProjectAPI            → backend/routes/internProjects.js
 *   - liveClassAPI                → backend/routes/liveClass.js
 *
 * Every method preserves the exact name, signature, axios-like `{ data }`
 * response shape, and `err.response.data.message` error shape used by
 * `frontend/src/services/api.js`.
 *
 * Server-side concerns reproduced client-side:
 *   - `protect`                        → requireUser()
 *   - `authorize(...roles)`            → requireRole(user, ...roles)
 *   - `requireScreenAccess(screenId)`  → teacherscreenassignments lookup
 *   - mongoose `.populate()`           → batched Supabase queries selecting only
 *                                        the requested public fields (never
 *                                        pulling password/reset tokens)
 *   - cross-portal rollNo sync         → adminWorkTaskAPI sharing & visibility
 *   - jsonb `items` subdoc CRUD        → adminWorkTaskAPI create/update/deleteItem
 *   - slot compaction & uncheck guards → internProjectAPI update()
 *   - auto-end expiry filtering        → liveClassAPI getAll/getActive/cleanupExpired
 *
 * Skipped server-only side effects (no persistent backend server in Supabase mode):
 *   - Socket.IO emits:
 *       • `work_task_updated` (adminWorkTasks createItem/updateItem/deleteItem)
 *       • `live_class_started` (liveClass create)
 *       • `live_class_ended` (liveClass update/end/delete/cleanupExpired)
 *   - Web push notifications / SMTP emails (none were called directly in these
 *     four routes, and server-only push/email dispatch is intentionally omitted).
 */

import { supabase } from '../../utils/supabase';
import {
    ok,
    fail,
    run,
    runOne,
    requireUser,
    newId,
    nowISO,
    str,
} from './_client';

// ---------------------------------------------------------------------------
// Verbatim copy of backend/config/assignableScreens.js
// ---------------------------------------------------------------------------

const ASSIGNABLE_SCREENS = [
    { id: 'student_directory', name: 'Directory', route: '/admin/directory', icon: 'FolderOpen' },
    { id: 'teacher_directory', name: 'Teacher Directory', route: '/admin/teacher-directory', icon: 'FolderOpen' },
    { id: 'attendance_settings', name: 'Attendance Settings', route: '/admin/attendance-settings', icon: 'Settings' },
    { id: 'course_management', name: 'Course Management', route: '/admin/courses', icon: 'BookOpen' },
    { id: 'student_management', name: 'Student Management', route: '/admin/students', icon: 'Users' },
    { id: 'teacher_management', name: 'Teacher Management', route: '/admin/teachers', icon: 'Users' },
    { id: 'intern_management', name: 'Intern Management', route: '/admin/interns', icon: 'Users' },
    { id: 'fee_verification', name: 'Fee Verification', route: '/admin/fees', icon: 'CreditCard' },
    { id: 'certificate_management', name: 'Certificate Management', route: '/admin/certificates', icon: 'Award' },
    { id: 'letter_pad', name: 'Later Paid', route: '/admin/later-paid', icon: 'FileText' },
    { id: 'notification_management', name: 'Notification Management', route: '/admin/notifications', icon: 'Bell' },
    { id: 'expense_management', name: 'Expense Management', route: '/admin/expense', icon: 'DollarSign' },
    { id: 'project_management', name: 'Project Management', route: '/admin/projects', icon: 'FolderOpen' },
    { id: 'paid_tasks', name: 'Paid Tasks', route: '/admin/paid-tasks', icon: 'Briefcase' },
    { id: 'job_management', name: 'Job Management', route: '/admin/jobs', icon: 'Users' },
    { id: 'job_chat', name: 'Job Chat', route: '/admin/job-chat', icon: 'MessageSquare' },
    { id: 'registration_pages', name: 'Registration Pages', route: '/admin/registration-pages', icon: 'FileText' },
    { id: 'intern_project_list', name: 'Project List', route: '/admin/project-interns', icon: 'FolderOpen' },
];

// ---------------------------------------------------------------------------
// Shared auth & populate helpers
// ---------------------------------------------------------------------------

function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(`Role '${user.role}' is not authorized to access this resource`, 403);
    }
    return user;
}

/** Replica of backend/middleware/screenAccess.js requireScreenAccess(screenId). */
async function requireScreenAccess(user, screenId) {
    if (user.role === 'admin') return;
    if (user.role !== 'teacher') {
        throw fail('Access denied.', 403);
    }
    const screenIds = Array.isArray(screenId) ? screenId : [screenId];
    const { data } = await run(
        supabase
            .from('teacherscreenassignments')
            .select('_id')
            .eq('teacher', user._id)
            .in('screenId', screenIds)
            .limit(1)
    );
    if (!data.length) {
        throw fail('You do not have access to this screen. Contact admin.', 403);
    }
}

const refId = (val) => {
    if (!val) return '';
    return typeof val === 'object' ? str(val._id || val.id) : str(val);
};

function pickFields(row, fields) {
    if (!row) return null;
    const out = { _id: row._id };
    for (const f of fields) {
        if (f in row) out[f] = row[f];
    }
    return out;
}

async function fetchUsersMap(ids, selectCols = '_id, name, email, rollNo, role, photo') {
    const unique = [...new Set(ids.map(refId).filter(Boolean))];
    if (!unique.length) return new Map();
    const { data } = await run(
        supabase.from('users').select(selectCols).in('_id', unique)
    );
    return new Map(data.map((u) => [u._id, u]));
}

async function fetchCoursesMap(ids, selectCols = '_id, title') {
    const unique = [...new Set(ids.map(refId).filter(Boolean))];
    if (!unique.length) return new Map();
    const { data } = await run(
        supabase.from('courses').select(selectCols).in('_id', unique)
    );
    return new Map(data.map((c) => [c._id, c]));
}

// ---------------------------------------------------------------------------
// 1. adminWorkTaskAPI — backend/routes/adminWorkTasks.js
// ---------------------------------------------------------------------------

const WORK_TASK_PRIORITIES = ['low', 'medium', 'high'];
const WORK_TASK_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'];
const WORK_ITEM_STATUSES = ['pending', 'in_progress', 'completed'];

const isAdmin = (user) => user.role === 'admin';
const isTeacher = (user) => user.role === 'teacher';
const isListOwner = (list, user) => refId(list.createdBy) === str(user._id);
const canManageList = (list, user) => isAdmin(user) || isListOwner(list, user);
const canAccessList = (list, user) =>
    isAdmin(user) ||
    isListOwner(list, user) ||
    (list.sharedWith || []).some((m) => refId(m) === str(user._id));

const deduplicateSharedWith = (sharedWith) => {
    const seen = new Map();
    (sharedWith || []).forEach((member) => {
        if (!member) return;
        const key = (typeof member === 'object' && member.rollNo)
            ? member.rollNo
            : refId(member);
        if (key && !seen.has(key)) {
            seen.set(key, member);
        }
    });
    return Array.from(seen.values());
};

const presentList = (list, user) => {
    const owner = isListOwner(list, user);
    return {
        ...list,
        sharedWith: deduplicateSharedWith(list.sharedWith),
        isOwner: owner,
        items: (list.items || []).map((item) => ({
            ...item,
            // List access grants edit/delete permission on all items in the list
            canDelete: true,
            canEdit: true,
        })),
    };
};

async function populateWorkTasks(rows, { includeUpdatedBy = false } = {}) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length) return rows;

    const userIds = [];
    for (const task of list) {
        if (!task) continue;
        (task.sharedWith || []).forEach((m) => userIds.push(m));
        if (task.createdBy) userIds.push(task.createdBy);
        if (includeUpdatedBy && task.updatedBy) userIds.push(task.updatedBy);
        (task.items || []).forEach((it) => {
            if (it?.createdBy) userIds.push(it.createdBy);
        });
    }

    const usersById = await fetchUsersMap(userIds, '_id, name, email, rollNo, role, photo');

    const mapped = list.map((task) => {
        if (!task) return task;
        const sharedWith = (task.sharedWith || [])
            .map((m) => pickFields(usersById.get(refId(m)), ['name', 'rollNo', 'role', 'photo']))
            .filter(Boolean);
        const createdBy = task.createdBy
            ? pickFields(usersById.get(refId(task.createdBy)), ['name', 'email', 'rollNo', 'role', 'photo'])
            : null;
        const items = (task.items || []).map((it) => ({
            ...it,
            createdBy: it?.createdBy
                ? pickFields(usersById.get(refId(it.createdBy)), ['name', 'rollNo', 'photo'])
                : null,
        }));
        const out = { ...task, sharedWith, createdBy, items };
        if (includeUpdatedBy) {
            out.updatedBy = task.updatedBy
                ? pickFields(usersById.get(refId(task.updatedBy)), ['name', 'email'])
                : null;
        }
        return out;
    });

    return Array.isArray(rows) ? mapped : mapped[0];
}

async function fetchAccessibleWorkTasks(user, selectCols = '*') {
    const { data: allRows } = await run(
        supabase.from('adminworktasks').select(selectCols)
    );

    if (isAdmin(user)) return allRows;

    const myId = str(user._id);
    const sameRollIds = new Set([myId]);
    if (user.rollNo) {
        const { data: sameRollUsers } = await run(
            supabase.from('users').select('_id').eq('rollNo', user.rollNo)
        );
        sameRollUsers.forEach((u) => sameRollIds.add(str(u._id)));
    }

    return allRows.filter((row) => {
        if (refId(row.createdBy) === myId) return true;
        return (row.sharedWith || []).some((m) => sameRollIds.has(refId(m)));
    });
}

function sortWorkTasks(tasks) {
    return [...tasks].sort((a, b) => {
        // 1. status ASC
        const sa = str(a.status);
        const sb = str(b.status);
        if (sa !== sb) return sa.localeCompare(sb);

        // 2. dueDate ASC (MongoDB orders null/missing before dates on ASC)
        const da = a.dueDate ? new Date(a.dueDate).getTime() : -Infinity;
        const db = b.dueDate ? new Date(b.dueDate).getTime() : -Infinity;
        if (da !== db) return da - db;

        // 3. createdAt DESC
        const ca = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const cb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return cb - ca;
    });
}

async function getRawWorkTask(id) {
    const { data } = await runOne(
        supabase.from('adminworktasks').select('*').eq('_id', id).limit(1),
        'List not found.'
    );
    return data;
}

export const adminWorkTaskAPI = {
    /** GET /api/admin-work-tasks */
    getAll: async () => {
        const user = requireUser();
        const rows = await fetchAccessibleWorkTasks(user, '*');
        const sorted = sortWorkTasks(rows);
        const populated = await populateWorkTasks(sorted, { includeUpdatedBy: true });
        return ok({
            success: true,
            data: populated.map((task) => presentList(task, user)),
        });
    },

    /** GET /api/admin-work-tasks/counts */
    getCounts: async () => {
        const user = requireUser();
        const lists = await fetchAccessibleWorkTasks(user, '_id, createdBy, sharedWith, items');
        let total = 0;
        let pending = 0;
        lists.forEach((list) => {
            (list.items || []).forEach((item) => {
                total += 1;
                if (item.status !== 'completed') pending += 1;
            });
        });
        return ok({
            success: true,
            data: { total, pending, lists: lists.length },
        });
    },

    /** POST /api/admin-work-tasks */
    create: async (data) => {
        const user = requireUser();
        if (!isAdmin(user) && !isTeacher(user)) {
            throw fail('Only admins and teachers can create lists.', 403);
        }
        const title = data?.title?.trim();
        if (!title) throw fail('List title is required.', 400);

        const sharedWith = [];
        if (isTeacher(user)) {
            const { data: admins } = await run(
                supabase.from('users').select('_id').eq('role', 'admin').limit(1)
            );
            if (admins[0]?._id) sharedWith.push(admins[0]._id);
        }

        const ts = nowISO();
        const row = {
            _id: newId(),
            title,
            description: data?.description || '',
            receivedFrom: '',
            assignedTo: '',
            sharedWith,
            receivedDate: ts,
            dueDate: null,
            items: [],
            priority: 'medium',
            status: 'pending',
            completedAt: null,
            createdBy: user._id,
            updatedBy: user._id,
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: created } = await runOne(
            supabase.from('adminworktasks').insert(row).select()
        );
        const populated = await populateWorkTasks(created);
        return ok({ success: true, data: presentList(populated, user) }, 201);
    },

    /** PUT /api/admin-work-tasks/:id */
    update: async (id, data) => {
        const user = requireUser();
        const list = await getRawWorkTask(id);
        if (!canManageList(list, user)) {
            throw fail('You cannot update this list.', 403);
        }

        const allowed = [
            'title',
            'description',
            'receivedFrom',
            'assignedTo',
            'receivedDate',
            'dueDate',
            'priority',
            'status',
        ];
        const updates = Object.fromEntries(
            Object.entries(data || {}).filter(([key]) => allowed.includes(key))
        );

        if (updates.title !== undefined) {
            const trimmed = str(updates.title).trim();
            if (!trimmed) throw fail('List title is required.', 400);
            updates.title = trimmed;
        }
        if (updates.priority !== undefined && !WORK_TASK_PRIORITIES.includes(updates.priority)) {
            throw fail('Invalid priority value.', 400);
        }
        if (updates.status !== undefined && !WORK_TASK_STATUSES.includes(updates.status)) {
            throw fail('Invalid status value.', 400);
        }

        updates.updatedBy = user._id;
        updates.updatedAt = nowISO();
        if (updates.status === 'completed') updates.completedAt = nowISO();
        if (updates.status && updates.status !== 'completed') updates.completedAt = null;

        const { data: updated } = await runOne(
            supabase.from('adminworktasks').update(updates).eq('_id', id).select(),
            'List not found.'
        );
        const populated = await populateWorkTasks(updated);
        return ok({ success: true, data: presentList(populated, user) });
    },

    /** DELETE /api/admin-work-tasks/:id */
    delete: async (id) => {
        const user = requireUser();
        const list = await getRawWorkTask(id);
        if (!canManageList(list, user)) {
            throw fail('You cannot delete this list.', 403);
        }
        await run(supabase.from('adminworktasks').delete().eq('_id', id));
        return ok({ success: true, message: 'List deleted successfully' });
    },

    /** POST /api/admin-work-tasks/:id/share */
    share: async (id, userId) => {
        const user = requireUser();
        const list = await getRawWorkTask(id);
        if (!canAccessList(list, user)) {
            throw fail('You cannot access this list.', 403);
        }
        if (!userId) throw fail('User ID is required.', 400);

        const { data: userToAdd } = await runOne(
            supabase.from('users').select('_id, name, rollNo, role').eq('_id', userId).limit(1),
            'User not found.'
        );

        // Cross-portal sync: share with every user sharing the same roll number
        let userIdsToAdd = [str(userToAdd._id)];
        if (userToAdd.rollNo) {
            const { data: sameRollUsers } = await run(
                supabase.from('users').select('_id').eq('rollNo', userToAdd.rollNo)
            );
            userIdsToAdd = [...new Set([...userIdsToAdd, ...sameRollUsers.map((u) => str(u._id))])];
        }

        const existingShared = (list.sharedWith || []).map(refId).filter(Boolean);
        const newIds = userIdsToAdd.filter((uid) => !existingShared.includes(uid));
        if (newIds.length === 0) {
            throw fail('User is already in this list.', 400);
        }

        const sharedWith = [...existingShared, ...newIds];
        const { data: updated } = await runOne(
            supabase
                .from('adminworktasks')
                .update({ sharedWith, updatedBy: user._id, updatedAt: nowISO() })
                .eq('_id', id)
                .select(),
            'List not found.'
        );
        const populated = await populateWorkTasks(updated);
        return ok({ success: true, data: presentList(populated, user) });
    },

    /** DELETE /api/admin-work-tasks/:id/share/:userId */
    unshare: async (id, userId) => {
        const user = requireUser();
        const list = await getRawWorkTask(id);
        if (!canManageList(list, user)) {
            throw fail('You cannot manage this list.', 403);
        }

        const { data: userToRemove } = await runOne(
            supabase.from('users').select('_id, rollNo').eq('_id', userId).limit(1),
            'User not found.'
        );

        const idsToRemove = new Set([str(userToRemove._id)]);
        if (userToRemove.rollNo) {
            const { data: sameRollUsers } = await run(
                supabase.from('users').select('_id').eq('rollNo', userToRemove.rollNo)
            );
            sameRollUsers.forEach((u) => idsToRemove.add(str(u._id)));
        }

        const currentShared = list.sharedWith || [];
        const nextShared = currentShared.filter((m) => !idsToRemove.has(refId(m)));
        if (nextShared.length === currentShared.length) {
            throw fail('User is not in this list.', 400);
        }

        const { data: updated } = await runOne(
            supabase
                .from('adminworktasks')
                .update({ sharedWith: nextShared, updatedBy: user._id, updatedAt: nowISO() })
                .eq('_id', id)
                .select(),
            'List not found.'
        );
        const populated = await populateWorkTasks(updated);
        return ok({ success: true, data: presentList(populated, user) });
    },

    /** POST /api/admin-work-tasks/:listId/items */
    createItem: async (listId, data) => {
        const user = requireUser();
        const title = data?.title?.trim();
        if (!title) throw fail('Task title is required.', 400);

        const list = await getRawWorkTask(listId);
        if (!canAccessList(list, user)) {
            throw fail('You cannot access this list.', 403);
        }

        const ts = nowISO();
        const newItem = {
            _id: newId(),
            title,
            description: data?.description || '',
            status: 'pending',
            completedAt: null,
            createdBy: user._id,
            createdByRole: user.role,
            isAdminCreated: isAdmin(user),
            createdAt: ts,
            updatedAt: ts,
        };

        const items = [...(list.items || []), newItem];
        const { data: updated } = await runOne(
            supabase
                .from('adminworktasks')
                .update({ items, updatedBy: user._id, updatedAt: ts })
                .eq('_id', listId)
                .select(),
            'List not found.'
        );
        const populated = await populateWorkTasks(updated);
        return ok({ success: true, data: presentList(populated, user) }, 201);
    },

    /** PUT /api/admin-work-tasks/:listId/items/:itemId */
    updateItem: async (listId, itemId, data) => {
        const user = requireUser();
        const list = await getRawWorkTask(listId);
        if (!canAccessList(list, user)) {
            throw fail('You cannot access this list.', 403);
        }

        const items = [...(list.items || [])];
        const idx = items.findIndex((it) => str(it?._id) === str(itemId));
        if (idx === -1) throw fail('Task not found.', 404);

        const ts = nowISO();
        const item = { ...items[idx] };

        if (data?.title !== undefined) {
            const title = str(data.title).trim();
            if (!title) throw fail('Task title cannot be empty.', 400);
            item.title = title;
        }
        if (data?.description !== undefined) {
            item.description = data.description;
        }
        if (data?.status !== undefined) {
            if (!WORK_ITEM_STATUSES.includes(data.status)) {
                throw fail('Invalid task status.', 400);
            }
            item.status = data.status;
            item.completedAt = data.status === 'completed' ? ts : null;
        }
        item.updatedAt = ts;
        items[idx] = item;

        const { data: updated } = await runOne(
            supabase
                .from('adminworktasks')
                .update({ items, updatedBy: user._id, updatedAt: ts })
                .eq('_id', listId)
                .select(),
            'List not found.'
        );
        const populated = await populateWorkTasks(updated);
        return ok({ success: true, data: presentList(populated, user) });
    },

    /** DELETE /api/admin-work-tasks/:listId/items/:itemId */
    deleteItem: async (listId, itemId) => {
        const user = requireUser();
        const list = await getRawWorkTask(listId);
        if (!canAccessList(list, user)) {
            throw fail('You cannot access this list.', 403);
        }

        const currentItems = list.items || [];
        const nextItems = currentItems.filter((it) => str(it?._id) !== str(itemId));
        if (nextItems.length === currentItems.length) {
            throw fail('Task not found.', 404);
        }

        const { data: updated } = await runOne(
            supabase
                .from('adminworktasks')
                .update({ items: nextItems, updatedBy: user._id, updatedAt: nowISO() })
                .eq('_id', listId)
                .select(),
            'List not found.'
        );
        const populated = await populateWorkTasks(updated);
        return ok({ success: true, data: presentList(populated, user) });
    },
};

// ---------------------------------------------------------------------------
// 2. teacherScreenAssignmentAPI — backend/routes/teacherScreenAssignments.js
// ---------------------------------------------------------------------------

async function populateScreenAssignments(rows, teacherFields = ['name', 'email', 'rollNo', 'photo']) {
    if (!rows.length) return [];
    const userIds = [];
    for (const r of rows) {
        if (r.teacher) userIds.push(r.teacher);
        if (r.assignedBy) userIds.push(r.assignedBy);
    }
    const usersById = await fetchUsersMap(userIds, '_id, name, email, rollNo, photo, role');
    return rows.map((r) => ({
        ...r,
        teacher: r.teacher ? pickFields(usersById.get(refId(r.teacher)), teacherFields) : null,
        assignedBy: r.assignedBy ? pickFields(usersById.get(refId(r.assignedBy)), ['name']) : null,
    }));
}

export const teacherScreenAssignmentAPI = {
    /** GET /api/teacher-screen-assignments (admin) */
    getAll: async () => {
        const user = requireUser();
        requireRole(user, 'admin');

        const { data } = await run(
            supabase
                .from('teacherscreenassignments')
                .select('*')
                .order('createdAt', { ascending: false })
        );
        const populated = await populateScreenAssignments(data, ['name', 'email', 'rollNo', 'photo', 'role']);
        return ok({ success: true, data: populated });
    },

    /** GET /api/teacher-screen-assignments/my (teacher) */
    getMy: async () => {
        const user = requireUser();
        requireRole(user, 'teacher');

        const { data } = await run(
            supabase
                .from('teacherscreenassignments')
                .select('screenId')
                .eq('teacher', user._id)
        );
        const screenIds = data.map((a) => a.screenId);
        const screens = ASSIGNABLE_SCREENS.filter((s) => screenIds.includes(s.id));
        return ok({ success: true, data: screens });
    },

    /** GET /api/teacher-screen-assignments/screen/:screenId (admin) */
    getScreenTeachers: async (screenId) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const { data } = await run(
            supabase
                .from('teacherscreenassignments')
                .select('*')
                .eq('screenId', screenId)
                .order('createdAt', { ascending: false })
        );
        const populated = await populateScreenAssignments(data, ['name', 'email', 'rollNo', 'photo']);
        return ok({ success: true, data: populated });
    },

    /** GET /api/teacher-screen-assignments/screens (authenticated) */
    getScreens: async () => {
        requireUser();
        return ok({ success: true, data: ASSIGNABLE_SCREENS });
    },

    /** POST /api/teacher-screen-assignments (admin) */
    assign: async (screenId, teacherIds) => {
        const user = requireUser();
        requireRole(user, 'admin');

        if (!screenId || !Array.isArray(teacherIds) || teacherIds.length === 0) {
            throw fail('screenId and teacherIds array are required.', 400);
        }
        const screen = ASSIGNABLE_SCREENS.find((s) => s.id === screenId);
        if (!screen) {
            throw fail('Invalid screen ID.', 400);
        }

        const { data: existingRows } = await run(
            supabase
                .from('teacherscreenassignments')
                .select('teacher')
                .eq('screenId', screenId)
        );
        const existingTeachers = new Set(existingRows.map((r) => str(r.teacher)));

        const ts = nowISO();
        const toInsert = [];
        for (const teacherId of [...new Set(teacherIds.map(str).filter(Boolean))]) {
            if (!existingTeachers.has(teacherId)) {
                existingTeachers.add(teacherId);
                toInsert.push({
                    _id: newId(),
                    teacher: teacherId,
                    screenId,
                    assignedBy: user._id,
                    createdAt: ts,
                    updatedAt: ts,
                });
            }
        }

        if (toInsert.length > 0) {
            await run(supabase.from('teacherscreenassignments').insert(toInsert));
        }

        const { data: allAssignments } = await run(
            supabase
                .from('teacherscreenassignments')
                .select('*')
                .eq('screenId', screenId)
        );
        const populated = await populateScreenAssignments(allAssignments, ['name', 'email', 'rollNo', 'photo']);
        return ok({ success: true, data: populated, created: toInsert.length }, 201);
    },

    /** DELETE /api/teacher-screen-assignments (admin) */
    remove: async (screenId, teacherId) => {
        const user = requireUser();
        requireRole(user, 'admin');

        if (!screenId || !teacherId) {
            throw fail('screenId and teacherId are required.', 400);
        }

        await run(
            supabase
                .from('teacherscreenassignments')
                .delete()
                .eq('teacher', teacherId)
                .eq('screenId', screenId)
        );

        const { data: remaining } = await run(
            supabase
                .from('teacherscreenassignments')
                .select('*')
                .eq('screenId', screenId)
        );
        const populated = await populateScreenAssignments(remaining, ['name', 'email', 'rollNo', 'photo']);
        return ok({ success: true, data: populated });
    },
};

// ---------------------------------------------------------------------------
// 3. internProjectAPI — backend/routes/internProjects.js
// ---------------------------------------------------------------------------

async function assertUniqueProjectTitle(title, excludeId = null) {
    const target = title.toLowerCase();
    const { data: rows } = await run(
        supabase.from('internprojects').select('_id, title')
    );
    const conflict = rows.find(
        (r) =>
            (!excludeId || str(r._id) !== str(excludeId)) &&
            str(r.title).trim().toLowerCase() === target
    );
    if (conflict) {
        throw fail(`"${title}" naam ka group pehle se bana hua hai`, 409);
    }
}

export const internProjectAPI = {
    /** GET /api/intern-projects (admin + teacher) */
    getAll: async () => {
        const user = requireUser();
        if (!['admin', 'teacher'].includes(user.role)) {
            throw fail('Access denied.', 403);
        }
        const { data } = await run(
            supabase
                .from('internprojects')
                .select('*')
                .order('createdAt', { ascending: false })
        );
        return ok({ success: true, data });
    },

    /** POST /api/intern-projects (admin or teacher with 'intern_project_list') */
    create: async (data) => {
        const user = requireUser();
        await requireScreenAccess(user, 'intern_project_list');

        const { title, description, counts, categories, links, details } = data || {};
        if (!title || !str(title).trim()) {
            throw fail('Title is required', 400);
        }
        if (!Array.isArray(categories) || !categories.length) {
            throw fail('Select at least one category', 400);
        }

        const normalizedTitle = str(title).trim();
        await assertUniqueProjectTitle(normalizedTitle);

        const ts = nowISO();
        const row = {
            _id: newId(),
            title: normalizedTitle,
            description: description || '',
            counts: counts || {},
            categories,
            links: links || {},
            details: details || {},
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: created } = await runOne(
            supabase.from('internprojects').insert(row).select()
        );
        return ok({ success: true, data: created }, 201);
    },

    /** PUT /api/intern-projects/:id (admin or teacher with 'intern_project_list') */
    update: async (id, data) => {
        const user = requireUser();
        await requireScreenAccess(user, 'intern_project_list');

        const body = data || {};
        const updates = {};
        if (body.title !== undefined) updates.title = str(body.title).trim();
        if (body.description !== undefined) updates.description = body.description;
        if (body.counts !== undefined) updates.counts = body.counts;
        if (body.categories !== undefined) updates.categories = body.categories;
        if (body.links !== undefined) updates.links = body.links;
        if (body.details !== undefined) updates.details = body.details;

        if (updates.title !== undefined && !updates.title) {
            throw fail('Title is required', 400);
        }
        if (updates.title !== undefined) {
            await assertUniqueProjectTitle(updates.title, id);
        }
        if (updates.categories !== undefined && !Array.isArray(updates.categories)) {
            throw fail('Categories must be a list', 400);
        }

        if (updates.categories !== undefined || updates.counts !== undefined) {
            const { data: existingProject } = await runOne(
                supabase.from('internprojects').select('*').eq('_id', id).limit(1),
                'Project not found'
            );

            const oldCategories = existingProject.categories || [];
            const oldCounts = existingProject.counts || {};
            const newCategories = updates.categories !== undefined ? updates.categories : oldCategories;
            const newCounts = updates.counts !== undefined ? updates.counts : oldCounts;
            const compactDetails = { ...(existingProject.details || {}) };
            const compactLinks = { ...(existingProject.links || {}) };

            for (const category of [...new Set([...oldCategories, ...newCategories])]) {
                const matchesCategorySlot = (key) => key === category || key.startsWith(`${category}#`);
                const categoryKeys = [...new Set([
                    ...Object.keys(compactDetails).filter(matchesCategorySlot),
                    ...Object.keys(compactLinks).filter(matchesCategorySlot),
                ])].sort((a, b) => {
                    const indexA = a === category ? 0 : Number(a.split('#')[1] || 1);
                    const indexB = b === category ? 0 : Number(b.split('#')[1] || 1);
                    return indexA - indexB;
                });

                const filledKeys = categoryKeys.filter((key) => {
                    const slotDetails = compactDetails[key] || {};
                    const slotLinks = compactLinks[key] || {};
                    return !!(
                        (typeof slotDetails.title === 'string' && slotDetails.title.trim()) ||
                        (typeof slotDetails.description === 'string' && slotDetails.description.trim()) ||
                        (slotDetails.status && slotDetails.status !== 'waiting') ||
                        (typeof slotLinks.github === 'string' && slotLinks.github.trim()) ||
                        (typeof slotLinks.live === 'string' && slotLinks.live.trim())
                    );
                });
                const titleCount = categoryKeys.filter(
                    (key) => typeof compactDetails[key]?.title === 'string' && compactDetails[key].title.trim()
                ).length;
                const githubCount = categoryKeys.filter(
                    (key) => typeof compactLinks[key]?.github === 'string' && compactLinks[key].github.trim()
                ).length;
                const minimumCount = Math.max(titleCount, githubCount);
                const newCount = newCounts[category] || 0;

                if (newCategories.includes(category) && newCount < minimumCount) {
                    throw fail(
                        `${category} category mein ${minimumCount} filled slot${minimumCount > 1 ? 's hain' : ' hai'}. Is se kam count allowed nahi.`,
                        409
                    );
                }
                if (!newCategories.includes(category) && filledKeys.length > 0) {
                    throw fail(
                        `${category} category mein saved data hai. Linked ya filled category ko uncheck nahi kar sakte.`,
                        409
                    );
                }

                const savedDetails = {};
                const savedLinks = {};
                filledKeys.forEach((oldKey) => {
                    if (compactDetails[oldKey]) savedDetails[oldKey] = { ...compactDetails[oldKey] };
                    if (compactLinks[oldKey]) savedLinks[oldKey] = { ...compactLinks[oldKey] };
                });

                categoryKeys.forEach((key) => {
                    delete compactDetails[key];
                    delete compactLinks[key];
                });

                if (newCategories.includes(category) && newCount > 0) {
                    filledKeys.slice(0, newCount).forEach((oldKey, slotIndex) => {
                        const newKey = slotIndex === 0 ? category : `${category}#${slotIndex}`;
                        if (savedDetails[oldKey]) compactDetails[newKey] = savedDetails[oldKey];
                        if (savedLinks[oldKey]) compactLinks[newKey] = savedLinks[oldKey];
                    });
                }
            }

            updates.details = compactDetails;
            updates.links = compactLinks;
        }

        updates.updatedAt = nowISO();
        const { data: project } = await runOne(
            supabase.from('internprojects').update(updates).eq('_id', id).select(),
            'Project not found'
        );
        return ok({ success: true, data: project });
    },

    /** DELETE /api/intern-projects/:id (admin or teacher with 'intern_project_list') */
    delete: async (id) => {
        const user = requireUser();
        await requireScreenAccess(user, 'intern_project_list');

        await runOne(
            supabase.from('internprojects').delete().eq('_id', id).select('_id'),
            'Project not found'
        );
        return ok({ success: true, message: 'Deleted successfully' });
    },
};

// ---------------------------------------------------------------------------
// 4. liveClassAPI — backend/routes/liveClass.js
// ---------------------------------------------------------------------------

function isNotExpiredLiveClass(lc, nowMs) {
    if (!lc.isActive || !lc.autoEndMinutes) return true;
    const startMs = new Date(lc.startTime).getTime();
    if (Number.isNaN(startMs)) return true;
    const expiresAt = startMs + lc.autoEndMinutes * 60 * 1000;
    return nowMs < expiresAt;
}

async function populateLiveClasses(rows) {
    if (!rows.length) return [];
    const creatorIds = rows.map((r) => r.createdBy).filter(Boolean);
    const courseIds = rows.map((r) => r.course).filter(Boolean);

    const [usersById, coursesById] = await Promise.all([
        fetchUsersMap(creatorIds, '_id, name, photo'),
        fetchCoursesMap(courseIds, '_id, title'),
    ]);

    return rows.map((r) => ({
        ...r,
        createdBy: r.createdBy ? pickFields(usersById.get(refId(r.createdBy)), ['name', 'photo']) : null,
        course: r.course ? pickFields(coursesById.get(refId(r.course)), ['title']) : null,
    }));
}

function assertLiveClassOwnerOrAdmin(liveClass, user) {
    if (user.role !== 'admin' && refId(liveClass.createdBy) !== str(user._id)) {
        throw fail('Not authorized', 403);
    }
}

export const liveClassAPI = {
    /** POST /api/live-class (teacher, admin) */
    create: async (data) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const {
            title,
            link,
            description,
            visibility,
            courseId,
            autoEndMinutes,
            startAt,
        } = data || {};

        if (!title || !link) {
            throw fail('Title and link are required', 400);
        }

        const nowMs = Date.now();
        const requestedStart = startAt ? new Date(startAt) : new Date(nowMs);
        const effectiveStart =
            Number.isNaN(requestedStart.getTime()) || requestedStart.getTime() <= nowMs
                ? new Date(nowMs)
                : requestedStart;

        const parsedAutoEnd = autoEndMinutes ? parseInt(autoEndMinutes, 10) : null;
        const ts = nowISO();
        const row = {
            _id: newId(),
            title,
            link,
            description: description || '',
            visibility: visibility || 'all',
            course: courseId || null,
            createdBy: user._id,
            isActive: true,
            startTime: effectiveStart.toISOString(),
            endTime: null,
            autoEndMinutes: Number.isNaN(parsedAutoEnd) ? null : parsedAutoEnd,
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: created } = await runOne(
            supabase.from('liveclasses').insert(row).select()
        );
        return ok({ success: true, data: created }, 201);
    },

    /** GET /api/live-class (teacher, admin) */
    getAll: async () => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { data } = await run(
            supabase
                .from('liveclasses')
                .select('*')
                .order('createdAt', { ascending: false })
        );
        const populated = await populateLiveClasses(data);
        const nowMs = Date.now();
        const liveClasses = populated.filter((lc) => isNotExpiredLiveClass(lc, nowMs));
        return ok({ success: true, data: liveClasses });
    },

    /** GET /api/live-class/active (any authenticated user) */
    getActive: async () => {
        const user = requireUser();

        // Enrollment check applies only to students/interns
        if (user.role === 'student' || user.role === 'intern') {
            const { data: enrollment } = await run(
                supabase
                    .from('enrollments')
                    .select('_id')
                    .eq('user', user._id)
                    .in('status', ['enrolled', 'pending'])
                    .limit(1)
            );
            if (!enrollment.length) {
                return ok({ success: true, data: [] });
            }
        }

        let visibilities = ['all', 'student', 'intern'];
        if (user.role === 'student') visibilities = ['all', 'student'];
        else if (user.role === 'intern') visibilities = ['all', 'intern'];

        const { data } = await run(
            supabase
                .from('liveclasses')
                .select('*')
                .eq('isActive', true)
                .in('visibility', visibilities)
                .order('createdAt', { ascending: false })
        );
        const populated = await populateLiveClasses(data);
        const nowMs = Date.now();
        const liveClasses = populated.filter((lc) => isNotExpiredLiveClass(lc, nowMs));
        return ok({ success: true, data: liveClasses });
    },

    /** PUT /api/live-class/:id (teacher owner, admin) */
    update: async (id, data) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { data: liveClass } = await runOne(
            supabase.from('liveclasses').select('*').eq('_id', id).limit(1),
            'Live class not found'
        );
        assertLiveClassOwnerOrAdmin(liveClass, user);

        const body = data || {};
        const patch = { updatedAt: nowISO() };
        if (body.title !== undefined) patch.title = body.title;
        if (body.link !== undefined) patch.link = body.link;
        if (body.description !== undefined) patch.description = body.description;
        if (body.visibility !== undefined) patch.visibility = body.visibility;
        if (body.isActive !== undefined) patch.isActive = body.isActive;
        if (body.isActive === false) patch.endTime = nowISO();

        const { data: updated } = await runOne(
            supabase.from('liveclasses').update(patch).eq('_id', id).select(),
            'Live class not found'
        );
        return ok({ success: true, data: updated });
    },

    /** PUT /api/live-class/:id/end (teacher owner, admin) */
    end: async (id) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { data: liveClass } = await runOne(
            supabase.from('liveclasses').select('*').eq('_id', id).limit(1),
            'Live class not found'
        );
        assertLiveClassOwnerOrAdmin(liveClass, user);

        const ts = nowISO();
        const { data: updated } = await runOne(
            supabase
                .from('liveclasses')
                .update({ isActive: false, endTime: ts, updatedAt: ts })
                .eq('_id', id)
                .select(),
            'Live class not found'
        );
        return ok({ success: true, message: 'Live class ended', data: updated });
    },

    /** DELETE /api/live-class/:id (teacher owner, admin) */
    delete: async (id) => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { data: liveClass } = await runOne(
            supabase.from('liveclasses').select('*').eq('_id', id).limit(1),
            'Live class not found'
        );
        assertLiveClassOwnerOrAdmin(liveClass, user);

        await run(supabase.from('liveclasses').delete().eq('_id', id));
        return ok({ success: true, message: 'Live class ended and removed' });
    },

    /** DELETE /api/live-class/cleanup-expired (teacher, admin) */
    cleanupExpired: async () => {
        const user = requireUser();
        requireRole(user, 'teacher', 'admin');

        const { data: classesWithTimer } = await run(
            supabase
                .from('liveclasses')
                .select('_id, startTime, autoEndMinutes')
                .eq('isActive', true)
                .not('autoEndMinutes', 'is', null)
        );

        const nowMs = Date.now();
        const idsToDelete = classesWithTimer
            .filter((lc) => {
                const startMs = new Date(lc.startTime).getTime();
                if (Number.isNaN(startMs)) return false;
                return nowMs >= startMs + lc.autoEndMinutes * 60 * 1000;
            })
            .map((lc) => lc._id);

        if (idsToDelete.length > 0) {
            await run(
                supabase.from('liveclasses').delete().in('_id', idsToDelete)
            );
        }

        return ok({ success: true, deleted: idsToDelete.length });
    },
};
