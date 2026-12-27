/**
 * chatAPI — Supabase-backed implementation of backend/routes/chat.js.
 *
 * Contract: identical method names/signatures to the axios client in
 * frontend/src/services/api.js; every success resolves `{ data, status }` where
 * `data` is EXACTLY what the old Express route put in `res.json(...)`, and every
 * failure throws an axios-like error (`err.response.data.message`).
 *
 * Collection ↔ chat-type mapping — ALL five chat types live in ONE table
 * (`globalmessages`), discriminated by columns (exactly like the old single
 * GlobalMessage mongoose collection):
 *
 *   personal / admin chat : course IS NULL AND task IS NULL AND discussionRoom <> true
 *   course chat           : course = <courses._id>
 *   job chat              : task = <paidtasks._id>
 *   discussion room       : discussionRoom = true (course/task NULL)
 *   bot reply             : isBot = true (personal chat, sender = admin id)
 *
 * Server-side behaviour reproduced client-side:
 *   - protect()             → requireUser()
 *   - authorize(...)        → requireRole()
 *   - linked accounts       → users rows sharing the same email
 *   - mongoose populate     → batched, field-picked user lookups
 *   - conversation / unread / course-list / job-list aggregations → client-side
 *   - poll votes & reactions → read-modify-write of the jsonb columns
 *   - file uploads          → uploadFile() into the `lms-uploads` bucket
 *
 * NOT reproducible from the browser (old server-only concerns):
 *   - socket.io events (`new_global_message`, `discussion_message`,
 *     `discussion_poll_updated`, `discussion_reaction_updated`,
 *     `discussion_unread_changed`, `discussion_read`, `discussion_cleared`,
 *     `active_users_count`, `user_status_update`, heartbeat, classroom_*, ...)
 *     → these need Supabase Realtime (postgres_changes + presence).
 *   - web-push `sendPushNotification` (VAPID secrets are server-side).
 *   - upload progress events are approximated (one tick per finished file).
 */
import { supabase } from '../../utils/supabase';
import {
    ok,
    fail,
    runCount,
    requireUser,
    newId,
    nowISO,
    uploadFile,
} from './_client';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** backend/middleware/auth.js authorize(...) */
function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(
            `Role '${user.role}' is not authorized to access this resource`,
            403
        );
    }
    return user;
}

const dbError = (error) =>
    fail(error.message || 'Database request failed', error.status || 400, {
        code: error.code,
        details: error.details,
        hint: error.hint,
    });

/** Await a mutation builder (insert/update/delete with .select()) or throw. */
async function exec(query) {
    const { data, error } = await query;
    if (error) throw dbError(error);
    return data ?? [];
}

const pick = (obj, fields) => {
    const out = {};
    if (!obj) return out;
    for (const f of fields) if (obj[f] !== undefined) out[f] = obj[f];
    return out;
};

/**
 * backend getLinkedAccountIds(userId): every account sharing my email is the
 * same "person" for chat purposes (multiple roles share one email).
 */
async function getLinkedAccountIds(userId) {
    const id = String(userId);
    const { data, error } = await supabase
        .from('users')
        .select('_id, email')
        .eq('_id', id)
        .limit(1);
    if (error) throw dbError(error);
    const email = data?.[0]?.email;
    if (!email) return [id];

    const { data: linked, error: linkErr } = await supabase
        .from('users')
        .select('_id')
        .eq('email', email);
    if (linkErr) throw dbError(linkErr);
    return (linked || []).map((u) => u._id);
}

/** backend getLinkedAccountIdsFromEmail(email, fallbackId) */
async function getLinkedAccountIdsFromEmail(email, fallbackId) {
    if (!email) return [String(fallbackId)];
    const { data, error } = await supabase
        .from('users')
        .select('_id')
        .eq('email', email);
    if (error) throw dbError(error);
    return (data || []).map((u) => u._id);
}

/** Batched `.populate(field, fields)` replica: replaces ids with picked users. */
async function attachUsers(rows, field, fields) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length) return rows;

    const ids = [...new Set(list.map((r) => r?.[field]).filter(Boolean).map(String))];
    if (!ids.length) {
        for (const r of list) if (r && r[field]) r[field] = null;
        return rows;
    }

    const { data, error } = await supabase.from('users').select('*').in('_id', ids);
    if (error) throw dbError(error);
    const byId = new Map((data || []).map((u) => [String(u._id), u]));

    for (const r of list) {
        if (!r) continue;
        const u = r[field] ? byId.get(String(r[field])) : null;
        r[field] = u ? { _id: u._id, ...pick(u, fields) } : null;
    }
    return rows;
}

const MESSAGE_USER_FIELDS = ['name', 'role', 'photo'];
const DISCUSSION_SENDER_FIELDS = ['name', 'role', 'email', 'photo', 'rollNo', 'lastSeen'];

/**
 * Make a raw row look like the mongoose document the old route returned:
 *  - `poll` NULL → key removed (mongoose always exposed an object, and the UI
 *    calls `getPollStats(msg.poll)` which only has a default for `undefined`,
 *    never `null`)
 *  - array subdocs (media / reactions / options) default to [] in mongoose
 */
function normalizeMessage(row) {
    if (!row) return row;
    if (row.poll === null || row.poll === undefined) delete row.poll;
    if (!Array.isArray(row.media)) row.media = [];
    if (!Array.isArray(row.reactions)) row.reactions = [];
    if (!Array.isArray(row.options)) row.options = [];
    return row;
}

/** GlobalMessage.create({...}) + timestamps + mongoose defaults. */
async function insertMessage(fields) {
    const ts = nowISO();
    const row = {
        _id: newId(),
        text: '',
        media: [],
        course: null,
        task: null,
        discussionRoom: false,
        isRead: false,
        isBot: false,
        reactions: [],
        replyTo: null,
        ...fields,
        createdAt: ts,
        updatedAt: ts,
    };
    const { data, error } = await supabase
        .from('globalmessages')
        .insert(row)
        .select();
    if (error) throw dbError(error);
    return normalizeMessage(data?.[0]);
}

/** Persist a patched row (poll / reactions read-modify-write) and return it. */
async function saveMessagePatch(row, patch) {
    const { data, error } = await supabase
        .from('globalmessages')
        .update({ ...patch, updatedAt: nowISO() })
        .eq('_id', row._id)
        .select();
    if (error) throw dbError(error);
    return normalizeMessage(data?.[0] ?? row);
}

/** Delete by ids in chunks (avoids absurd query strings on big clears). */
async function deleteByIds(ids) {
    const unique = [...new Set(ids.filter(Boolean).map(String))];
    let deleted = 0;
    for (let i = 0; i < unique.length; i += 200) {
        const chunk = unique.slice(i, i + 200);
        const { data, error } = await supabase
            .from('globalmessages')
            .delete()
            .in('_id', chunk)
            .select('_id');
        if (error) throw dbError(error);
        deleted += (data || []).length;
    }
    return deleted;
}

/**
 * Personal-chat (admin chat) discriminator:
 *   course IS NULL AND task IS NULL AND discussionRoom <> true
 * (`$ne: true` in Mongo also matches missing/null, hence the explicit or().)
 */
function personalChatScope(query) {
    return query
        .is('course', null)
        .is('task', null)
        .or('discussionRoom.is.null,discussionRoom.eq.false');
}

/**
 * (sender ∈ A ∧ recipient ∈ B) ∨ (sender ∈ B ∧ recipient ∈ A) — the two
 * directions of a 1:1 conversation, as two queries merged by the caller.
 * (avoids nesting and() inside an or= parameter.)
 */
async function fetchBothWays(baseQuery, colA, idsA, colB, idsB) {
    const [a, b] = await Promise.all([
        exec(baseQuery().in(colA, idsA).in(colB, idsB)),
        exec(baseQuery().in(colA, idsB).in(colB, idsA)),
    ]);
    return [a, b];
}

// ---------------------------------------------------------------------------
// Chat APIs — backend/routes/chat.js
// ---------------------------------------------------------------------------

export const chatAPI = {
    /**
     * POST /api/chat/upload → { success, files: [{url,name,type,size,thumbnail}] }
     * Cloudinary `uploadChatFiles.array('files')` → Supabase Storage.
     */
    uploadFiles: async (formData, onUploadProgress) => {
        requireUser();

        let files = [];
        try {
            files = formData?.getAll?.('files') || [];
            if (!files.length && typeof formData?.entries === 'function') {
                files = [...formData.entries()].map(([, v]) => v).filter((v) => v instanceof Blob);
            }
        } catch { /* not a FormData */ }
        if (!files.length) throw fail('Please select at least one file.', 400);

        const out = [];
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const name = file.name || 'file';
            const type = file.type || 'application/octet-stream';
            const safeName = name.replace(/[^\w.-]+/g, '_').slice(-80) || 'file';

            const { data } = await uploadFile(`chat/${newId()}-${safeName}`, file);

            out.push({
                url: data.url,
                name,
                type,
                size: Number(file.size || 0),
                thumbnail: type.startsWith('image/') ? data.url : '',
            });

            if (typeof onUploadProgress === 'function') {
                try {
                    onUploadProgress({ loaded: i + 1, total: files.length });
                } catch { /* progress callbacks must never break uploads */ }
            }
        }

        return ok({ success: true, files: out }, 201);
    },

    /** GET /api/chat/messages/:otherUserId → { success, data: messages } */
    getMessages: async (otherUserId) => {
        const user = requireUser();
        const myIds = await getLinkedAccountIds(user._id);
        const otherIds = await getLinkedAccountIds(otherUserId);

        const [a, b] = await fetchBothWays(
            () => personalChatScope(supabase.from('globalmessages').select('*')),
            'sender', myIds,
            'recipient', otherIds
        );

        const byId = new Map();
        for (const m of [...a, ...b]) byId.set(m._id, m);
        const messages = [...byId.values()].sort(
            (x, y) => new Date(x.createdAt) - new Date(y.createdAt)
        );

        await attachUsers(messages, 'sender', MESSAGE_USER_FIELDS);
        await attachUsers(messages, 'recipient', MESSAGE_USER_FIELDS);
        messages.forEach(normalizeMessage);

        return ok({ success: true, data: messages });
    },

    /** POST /api/chat/messages → { success, data: message } (201) */
    sendMessage: async (recipientId, text, media = []) => {
        const user = requireUser();

        const row = await insertMessage({
            sender: String(user._id),
            recipient: recipientId ? String(recipientId) : null,
            text: text || '',
            media: media || [],
        });

        await attachUsers([row], 'sender', MESSAGE_USER_FIELDS);
        await attachUsers([row], 'recipient', MESSAGE_USER_FIELDS);

        // (socket `new_global_message` + web-push skipped — server-only)
        return ok({ success: true, data: row }, 201);
    },

    /**
     * POST /api/chat/bot-reply → { success, data: message } (201)
     *
     * NOTE: the old route did NOT call an AI service — the chatbot answer is
     * generated client-side in ChatWidget.jsx and this endpoint only persists
     * it "as if the Admin sent it" (sender = adminId, isBot: true) so the admin
     * sees the conversation. Implemented as a plain insert.
     */
    sendBotReply: async (recipientId, text, options) => {
        const user = requireUser();

        const row = await insertMessage({
            sender: String(recipientId),
            recipient: String(user._id),
            text: text || '',
            isBot: true,
            options: options || [],
        });

        await attachUsers([row], 'sender', MESSAGE_USER_FIELDS);
        await attachUsers([row], 'recipient', MESSAGE_USER_FIELDS);

        return ok({ success: true, data: row }, 201);
    },

    /**
     * GET /api/chat/conversations → { success, data: conversations }
     * Admin only; last-message + unread aggregation reproduced client-side
     * over the 1000 most recent personal-chat messages.
     */
    getConversations: async () => {
        const user = requireUser();
        requireRole(user, 'admin');

        const adminIds = await getLinkedAccountIds(user._id);
        const adminIdStrings = adminIds.map(String);

        // sender ∈ adminIds ∨ recipient ∈ adminIds (personal chat only)
        const convBase = () => personalChatScope(supabase.from('globalmessages').select('*'));
        const [a, b] = await Promise.all([
            exec(convBase().in('sender', adminIds)),
            exec(convBase().in('recipient', adminIds)),
        ]);

        const byId = new Map();
        for (const m of [...a, ...b]) byId.set(m._id, m);
        const messages = [...byId.values()]
            .sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt))
            .slice(0, 1000);

        const CONVERSATION_USER_FIELDS = ['name', 'role', 'email', 'photo', 'phone', 'rollNo'];
        await attachUsers(messages, 'sender', CONVERSATION_USER_FIELDS);
        await attachUsers(messages, 'recipient', CONVERSATION_USER_FIELDS);

        const grouped = new Map();
        for (const message of messages) {
            const senderIsAdmin = adminIdStrings.includes(String(message.sender?._id));
            const otherUser = senderIsAdmin ? message.recipient : message.sender;
            if (!otherUser?._id || adminIdStrings.includes(String(otherUser._id))) continue;

            const key = (otherUser.email || String(otherUser._id)).toLowerCase();
            if (!grouped.has(key)) {
                grouped.set(key, {
                    _id: otherUser._id,
                    user: otherUser,
                    lastMessage: message.text,
                    lastMessageAt: message.createdAt,
                    unreadCount: 0,
                });
            }

            if (
                !senderIsAdmin &&
                adminIdStrings.includes(String(message.recipient?._id)) &&
                !message.isRead
            ) {
                grouped.get(key).unreadCount += 1;
            }
        }

        const conversations = [...grouped.values()].sort(
            (x, y) => new Date(y.lastMessageAt) - new Date(x.lastMessageAt)
        );

        return ok({ success: true, data: conversations });
    },

    /** PUT /api/chat/read/:senderId → { success, message } */
    markAsRead: async (senderId) => {
        const user = requireUser();
        const recipientIds = await getLinkedAccountIds(user._id);
        const senderIds = await getLinkedAccountIds(senderId);

        const { error } = await personalChatScope(
            supabase.from('globalmessages')
                .update({ isRead: true, updatedAt: nowISO() })
                .in('sender', senderIds)
                .in('recipient', recipientIds)
                .eq('isRead', false)
        );
        if (error) throw dbError(error);

        return ok({ success: true, message: 'Messages marked as read' });
    },

    /** GET /api/chat/unread → { success, count } (personal chat only) */
    getUnread: async () => {
        const user = requireUser();
        const accountIds = await getLinkedAccountIds(user._id);

        const { count } = await runCount(
            personalChatScope(
                supabase
                    .from('globalmessages')
                    .select('*', { count: 'exact', head: true })
                    .in('recipient', accountIds)
                    .eq('isRead', false)
            )
        );

        return ok({ success: true, count });
    },

    /**
     * POST /api/chat/action/clear-messages/:userId (admin)
     * → { success, message, messagesRemoved }
     */
    clearChatHistory: async (userId) => {
        const user = requireUser();
        requireRole(user, 'admin');

        // Verify the target user exists first (route returned 404 otherwise).
        const { data: targetRows, error: tErr } = await supabase
            .from('users')
            .select('_id, email')
            .eq('_id', String(userId))
            .limit(1);
        if (tErr) throw dbError(tErr);
        if (!targetRows?.length) throw fail('User not found', 404);

        const adminAccountIds = await getLinkedAccountIds(user._id);
        const targetAccountIds = await getLinkedAccountIdsFromEmail(
            targetRows[0].email,
            userId
        );

        const base = () =>
            personalChatScope(supabase.from('globalmessages').select('_id'));
        const [a, b] = await Promise.all([
            exec(base().in('sender', adminAccountIds).in('recipient', targetAccountIds)),
            exec(base().in('sender', targetAccountIds).in('recipient', adminAccountIds)),
        ]);

        const ids = [...new Set([...a, ...b].map((r) => r._id))];
        const messagesRemoved = await deleteByIds(ids);

        return ok({
            success: true,
            message: 'Chat history cleared successfully. User account was NOT affected.',
            messagesRemoved,
        });
    },

    // =====================================================
    // COURSE-BASED CHAT ROUTES
    // =====================================================

    /** GET /api/chat/course/:courseId/messages/:userId → { success, data } */
    getCourseMessages: async (courseId, userId) => {
        const user = requireUser();

        const base = () =>
            supabase
                .from('globalmessages')
                .select('*')
                .eq('course', String(courseId));

        const [a, b] = await Promise.all([
            exec(base().eq('sender', String(user._id)).eq('recipient', String(userId))),
            exec(base().eq('sender', String(userId)).eq('recipient', String(user._id))),
        ]);

        const byId = new Map();
        for (const m of [...a, ...b]) byId.set(m._id, m);
        const messages = [...byId.values()].sort(
            (x, y) => new Date(x.createdAt) - new Date(y.createdAt)
        );

        // The old route returned these rows WITHOUT populate (ids only).
        messages.forEach(normalizeMessage);
        return ok({ success: true, data: messages });
    },

    /** POST /api/chat/course/:courseId/send → { success, data } (201) */
    sendCourseMessage: async (courseId, recipientId, text, media = []) => {
        const user = requireUser();

        const row = await insertMessage({
            sender: String(user._id),
            recipient: recipientId ? String(recipientId) : null,
            text: text || '',
            media: media || [],
            course: String(courseId),
        });

        await attachUsers([row], 'sender', MESSAGE_USER_FIELDS);
        await attachUsers([row], 'recipient', MESSAGE_USER_FIELDS);

        return ok({ success: true, data: row }, 201);
    },

    /**
     * GET /api/chat/teacher/courses → { success, data: [{_id,title,students,totalUnread}] }
     * (teacher only; unread counts aggregated client-side)
     */
    getTeacherCourses: async () => {
        const user = requireUser();
        requireRole(user, 'teacher');
        const teacherId = String(user._id);

        const { data: courses, error: cErr } = await supabase
            .from('courses')
            .select('_id, title')
            .contains('teachers', [teacherId]);
        if (cErr) throw dbError(cErr);
        const courseList = courses || [];
        if (!courseList.length) return ok({ success: true, data: [] });
        const courseIds = courseList.map((c) => c._id);

        const { data: enrollments, error: eErr } = await supabase
            .from('enrollments')
            .select('user, course')
            .in('course', courseIds)
            .in('status', ['pending', 'enrolled']);
        if (eErr) throw dbError(eErr);

        const studentIds = [...new Set((enrollments || []).map((e) => e.user).filter(Boolean))];
        const usersMap = await fetchUsersMap(studentIds);

        // One batch instead of a countDocuments() per student (same math).
        const { data: unreadRows, error: uErr } = await supabase
            .from('globalmessages')
            .select('course, sender')
            .in('course', courseIds)
            .eq('recipient', teacherId)
            .eq('isRead', false);
        if (uErr) throw dbError(uErr);
        const unread = new Map();
        for (const r of unreadRows || []) {
            const key = `${r.course}|${r.sender}`;
            unread.set(key, (unread.get(key) || 0) + 1);
        }

        const data = courseList.map((course) => {
            const students = (enrollments || [])
                .filter((e) => String(e.course) === String(course._id))
                .map((e) => usersMap.get(String(e.user)))
                .filter(Boolean)
                .map((u) => ({
                    _id: u._id,
                    name: u.name,
                    email: u.email,
                    photo: u.photo,
                    role: u.role,
                    unreadCount: unread.get(`${course._id}|${u._id}`) || 0,
                }));
            return {
                _id: course._id,
                title: course.title,
                students,
                totalUnread: students.reduce((sum, s) => sum + s.unreadCount, 0),
            };
        });

        return ok({ success: true, data });
    },

    /**
     * GET /api/chat/student/courses → { success, data: [{_id,title,teachers,totalUnread}] }
     * (student / intern)
     */
    getStudentCourses: async () => {
        const user = requireUser();
        requireRole(user, 'student', 'intern');
        const studentId = String(user._id);

        const { data: enrollments, error: eErr } = await supabase
            .from('enrollments')
            .select('course')
            .eq('user', studentId)
            .in('status', ['pending', 'enrolled'])
            .order('createdAt', { ascending: true });
        if (eErr) throw dbError(eErr);

        const courseIds = [...new Set((enrollments || []).map((e) => e.course).filter(Boolean))];
        if (!courseIds.length) return ok({ success: true, data: [] });

        const { data: courses, error: cErr } = await supabase
            .from('courses')
            .select('_id, title, teachers')
            .in('_id', courseIds);
        if (cErr) throw dbError(cErr);
        const coursesById = new Map((courses || []).map((c) => [String(c._id), c]));

        const teacherIds = [
            ...new Set(
                (courses || []).flatMap((c) => (Array.isArray(c.teachers) ? c.teachers : []))
            ),
        ];
        const usersMap = await fetchUsersMap(teacherIds);

        const { data: unreadRows, error: uErr } = await supabase
            .from('globalmessages')
            .select('course, sender')
            .in('course', courseIds)
            .eq('recipient', studentId)
            .eq('isRead', false);
        if (uErr) throw dbError(uErr);
        const unread = new Map();
        for (const r of unreadRows || []) {
            const key = `${r.course}|${r.sender}`;
            unread.set(key, (unread.get(key) || 0) + 1);
        }

        const data = [];
        for (const enrollment of enrollments || []) {
            const course = coursesById.get(String(enrollment.course));
            if (!course) continue;

            const teachers = (Array.isArray(course.teachers) ? course.teachers : [])
                .map((id) => usersMap.get(String(id)))
                .filter(Boolean)
                .map((u) => ({
                    _id: u._id,
                    name: u.name,
                    email: u.email,
                    photo: u.photo,
                    unreadCount: unread.get(`${course._id}|${u._id}`) || 0,
                }));

            data.push({
                _id: course._id,
                title: course.title,
                teachers,
                totalUnread: teachers.reduce((sum, t) => sum + t.unreadCount, 0),
            });
        }

        return ok({ success: true, data });
    },

    /** GET /api/chat/search?email=&courseId= → { success, data: users } (admin/teacher) */
    searchByEmail: async (email, courseId = null) => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');

        if (!email) throw fail('Email is required', 400);

        let query = supabase
            .from('users')
            .select('_id, name, email, photo, role')
            .ilike('email', `%${email}%`)
            .limit(10);

        // Teacher: only search inside the given course's enrolled students.
        if (user.role === 'teacher' && courseId) {
            const { data: enrollments, error: eErr } = await supabase
                .from('enrollments')
                .select('user')
                .eq('course', String(courseId))
                .in('status', ['pending', 'enrolled']);
            if (eErr) throw dbError(eErr);

            const studentIds = [...new Set((enrollments || []).map((e) => e.user).filter(Boolean))];
            if (!studentIds.length) return ok({ success: true, data: [] });
            query = query.in('_id', studentIds);
        }

        const { data, error } = await query;
        if (error) throw dbError(error);

        return ok({ success: true, data: data || [] });
    },

    /** PUT /api/chat/course/:courseId/read/:senderId → { success, message } */
    markCourseAsRead: async (courseId, senderId) => {
        const user = requireUser();

        const { error } = await supabase
            .from('globalmessages')
            .update({ isRead: true, updatedAt: nowISO() })
            .eq('sender', String(senderId))
            .eq('recipient', String(user._id))
            .eq('course', String(courseId))
            .eq('isRead', false);
        if (error) throw dbError(error);

        return ok({ success: true, message: 'Messages marked as read' });
    },

    /** POST /api/chat/course/:courseId/clear/:userId (teacher/admin) → { success, message, deletedCount } */
    clearCourseChat: async (courseId, userId) => {
        const user = requireUser();
        if (user.role !== 'admin' && user.role !== 'teacher') {
            throw fail('Unauthorized', 403);
        }

        const base = () =>
            supabase
                .from('globalmessages')
                .select('_id')
                .eq('course', String(courseId));

        const [a, b] = await Promise.all([
            exec(base().eq('sender', String(user._id)).eq('recipient', String(userId))),
            exec(base().eq('sender', String(userId)).eq('recipient', String(user._id))),
        ]);

        const ids = [...new Set([...a, ...b].map((r) => r._id))];
        const deletedCount = await deleteByIds(ids);

        return ok({
            success: true,
            message: 'Course chat history cleared successfully',
            deletedCount,
        });
    },

    // =====================================================
    // JOB-BASED CHAT ROUTES
    // =====================================================

    /**
     * GET /api/chat/job/tasks → { success, data, totalUnread, totalApplicants,
     *                             totalAssigned, totalSubmitted }
     */
    getJobChats: async () => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher', 'job');
        const userId = String(user._id);

        const { data: tasks, error: tErr } = await supabase
            .from('paidtasks')
            .select('_id, title, status, createdBy, jobManager, jobManagers, applicants, assignedTo, submissions, updatedAt')
            .order('updatedAt', { ascending: false });
        if (tErr) throw dbError(tErr);

        // 'assignedTo.0' { $exists: true } → non-empty assignedTo array
        let visible = (tasks || []).filter(
            (t) => Array.isArray(t.assignedTo) && t.assignedTo.length > 0
        );

        if (user.role === 'teacher') {
            const { data: screens, error: sErr } = await supabase
                .from('teacherscreenassignments')
                .select('screenId')
                .eq('teacher', userId)
                .in('screenId', ['job_chat', 'job_management']);
            if (sErr) throw dbError(sErr);
            const hasJobAccess = (screens || []).length > 0;

            if (!hasJobAccess) {
                visible = visible.filter((t) => {
                    const managers = Array.isArray(t.jobManagers) ? t.jobManagers : [];
                    if (managers.some((id) => String(id) === userId)) return true;
                    if (t.jobManager && String(t.jobManager) === userId) return true;
                    if (!managers.length && !t.jobManager && t.createdBy && String(t.createdBy) === userId) {
                        return true;
                    }
                    return false;
                });
            }
        } else if (user.role === 'job') {
            visible = visible.filter((t) =>
                (t.assignedTo || []).some((id) => String(id) === userId)
            );
        }

        const empty = {
            success: true,
            data: [],
            totalUnread: 0,
            totalApplicants: 0,
            totalAssigned: 0,
            totalSubmitted: 0,
        };
        if (!visible.length) return ok(empty);

        // --- Batch the lookups the route did per-task ------------------------
        const referencedIds = [
            ...new Set(
                visible.flatMap((t) => [
                    t.createdBy,
                    t.jobManager,
                    ...(Array.isArray(t.jobManagers) ? t.jobManagers : []),
                    ...(Array.isArray(t.assignedTo) ? t.assignedTo : []),
                    ...(Array.isArray(t.applicants) ? t.applicants.map((a) => a?.user) : []),
                    ...(Array.isArray(t.submissions) ? t.submissions.map((s) => s?.user) : []),
                ].filter(Boolean))
            ),
        ];
        const usersMap = await fetchUsersMap(referencedIds);

        const taskIds = visible.map((t) => t._id);
        const { data: unreadRows, error: uErr } = await supabase
            .from('globalmessages')
            .select('task, sender')
            .in('task', taskIds)
            .eq('recipient', userId)
            .eq('isRead', false);
        if (uErr) throw dbError(uErr);

        const unreadByTask = new Map();      // taskId -> total (recipient = me)
        const unreadByTaskSender = new Map(); // taskId|senderId -> per-contact
        for (const r of unreadRows || []) {
            unreadByTask.set(r.task, (unreadByTask.get(r.task) || 0) + 1);
            const key = `${r.task}|${r.sender}`;
            unreadByTaskSender.set(key, (unreadByTaskSender.get(key) || 0) + 1);
        }

        let adminUsers = [];
        if (user.role === 'job') {
            const { data: admins, error: aErr } = await supabase
                .from('users')
                .select('_id, name, email, photo, role')
                .eq('role', 'admin');
            if (aErr) throw dbError(aErr);
            adminUsers = admins || [];
        }

        const toContact = (u, taskId) => ({
            _id: u._id,
            name: u.name,
            email: u.email,
            photo: u.photo,
            role: u.role,
            unreadCount: unreadByTaskSender.get(`${taskId}|${u._id}`) || 0,
        });

        const data = visible.map((task) => {
            const managers = Array.isArray(task.jobManagers) && task.jobManagers.length
                ? task.jobManagers
                : task.jobManager
                    ? [task.jobManager]
                    : task.createdBy
                        ? [task.createdBy]
                        : [];

            let contacts;
            if (user.role === 'job') {
                // managers + all admin contacts, deduped by id
                const merged = new Map();
                for (const id of managers) {
                    const u = usersMap.get(String(id));
                    if (u) merged.set(String(u._id), u);
                }
                for (const u of adminUsers) merged.set(String(u._id), u);
                contacts = [...merged.values()].map((u) => toContact(u, task._id));
            } else {
                contacts = (task.assignedTo || [])
                    .map((id) => usersMap.get(String(id)))
                    .filter(Boolean)
                    .map((u) => toContact(u, task._id));
            }

            const totalUnread = user.role === 'job'
                ? unreadByTask.get(task._id) || 0
                : contacts.reduce((n, c) => n + c.unreadCount, 0);

            // Latest application per applicant (by cycle), then pending count
            const latestApplicationByUser = new Map();
            for (const application of task.applicants || []) {
                const applicantId = String(application?.user?._id ?? application?.user);
                const existing = latestApplicationByUser.get(applicantId);
                if (!existing || (application.cycle || 1) >= (existing.cycle || 1)) {
                    latestApplicationByUser.set(applicantId, application);
                }
            }
            const assignedIds = new Set((task.assignedTo || []).map((id) => String(id)));
            const submittedIds = new Set(
                (task.submissions || []).map((s) => String(s?.user?._id ?? s?.user))
            );
            const pendingApplicants = [...latestApplicationByUser.values()].filter(
                (application) =>
                    application.status === 'applied' &&
                    !assignedIds.has(String(application?.user?._id ?? application?.user))
            ).length;

            return {
                _id: task._id,
                title: task.title,
                status: task.status,
                contacts,
                totalUnread,
                pendingApplicants,
                assignedCount: assignedIds.size,
                submittedCount: submittedIds.size,
            };
        });

        const isJobRole = user.role === 'job';
        return ok({
            success: true,
            data,
            totalUnread: data.reduce((n, t) => n + t.totalUnread, 0),
            totalApplicants: data.reduce((n, t) => n + (isJobRole ? 0 : t.pendingApplicants), 0),
            totalAssigned: data.reduce((n, t) => n + (isJobRole ? 1 : t.assignedCount), 0),
            totalSubmitted: data.reduce((n, t) => n + (isJobRole ? 0 : t.submittedCount), 0),
        });
    },

    /** GET /api/chat/job/:taskId/messages/:userId → { success, data } */
    getJobMessages: async (taskId, userId) => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher', 'job');

        const task = await fetchPaidTask(taskId);
        if (!task || !(await canAccessJobChat(task, user, userId))) {
            throw fail('Job chat access denied', 403);
        }

        const base = () =>
            supabase.from('globalmessages').select('*').eq('task', String(taskId));
        const scope = user.role === 'job' ? String(user._id) : String(userId);

        const [a, b] = await Promise.all([
            exec(base().eq('sender', scope)),
            exec(base().eq('recipient', scope)),
        ]);

        const byId = new Map();
        for (const m of [...a, ...b]) byId.set(m._id, m);
        const messages = [...byId.values()].sort(
            (x, y) => new Date(x.createdAt) - new Date(y.createdAt)
        );

        await attachUsers(messages, 'sender', ['name', 'photo', 'role']);
        await attachUsers(messages, 'recipient', ['name', 'photo', 'role']);
        messages.forEach(normalizeMessage);

        return ok({ success: true, data: messages });
    },

    /** POST /api/chat/job/:taskId/send → { success, data } (201) */
    sendJobMessage: async (taskId, recipientId, text, media = []) => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher', 'job');

        const task = await fetchPaidTask(taskId);
        const hasContent = !!(text && String(text).trim()) || (media && media.length > 0);

        if (!hasContent || !task || !(await canAccessJobChat(task, user, recipientId))) {
            throw fail('Job chat access denied', 403);
        }

        const row = await insertMessage({
            sender: String(user._id),
            recipient: recipientId ? String(recipientId) : null,
            text: String(text).trim() || '',
            media: media || [],
            task: String(taskId),
        });

        await attachUsers([row], 'sender', ['name', 'photo', 'role']);
        await attachUsers([row], 'recipient', ['name', 'photo', 'role']);

        return ok({ success: true, data: row }, 201);
    },

    /** PUT /api/chat/job/:taskId/read/:senderId → { success } */
    markJobChatRead: async (taskId, senderId) => {
        const user = requireUser();

        let query = supabase
            .from('globalmessages')
            .update({ isRead: true, updatedAt: nowISO() })
            .eq('task', String(taskId))
            .eq('recipient', String(user._id))
            .eq('isRead', false);

        // Per-sender mark-read: only the open contact's badges are cleared.
        if (senderId && senderId !== 'all') {
            query = query.eq('sender', String(senderId));
        }

        const { error } = await query;
        if (error) throw dbError(error);

        return ok({ success: true });
    },

    /** DELETE /api/chat/job/:taskId/messages/:userId (admin) → { success, deletedCount } */
    clearJobChat: async (taskId, userId) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const base = () =>
            supabase.from('globalmessages').select('_id').eq('task', String(taskId));
        const [a, b] = await Promise.all([
            exec(base().eq('sender', String(userId))),
            exec(base().eq('recipient', String(userId))),
        ]);

        const ids = [...new Set([...a, ...b].map((r) => r._id))];
        const deletedCount = await deleteByIds(ids);

        return ok({ success: true, deletedCount });
    },

    // =====================================================
    // DISCUSSION ROOM ROUTES (common group chat for everyone)
    // =====================================================

    /** GET /api/chat/discussion → { success, data } (last 500, sender + replyTo populated) */
    getDiscussionMessages: async () => {
        requireUser();

        const { data: messages, error } = await supabase
            .from('globalmessages')
            .select('*')
            .eq('discussionRoom', true)
            .is('course', null)
            .is('task', null)
            .order('createdAt', { ascending: true })
            .limit(500);
        if (error) throw dbError(error);

        const list = messages || [];
        await attachUsers(list, 'sender', DISCUSSION_SENDER_FIELDS);
        await populateReplyTo(list);
        list.forEach(normalizeMessage);

        return ok({ success: true, data: list });
    },

    /** GET /api/chat/discussion/online-count → { success, count } (users.lastSeen < 2 min) */
    getDiscussionOnlineCount: async () => {
        requireUser();
        const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();

        const { count } = await runCount(
            supabase
                .from('users')
                .select('*', { count: 'exact', head: true })
                .gte('lastSeen', twoMinutesAgo)
        );

        return ok({ success: true, count });
    },

    /** GET /api/chat/discussion/unread → { success, count } */
    getDiscussionUnread: async () => {
        const user = requireUser();
        const accountIds = await getLinkedAccountIds(user._id);

        const { data: accounts, error } = await supabase
            .from('users')
            .select('discussionLastReadAt')
            .in('_id', accountIds);
        if (error) throw dbError(error);

        let lastReadAt = null;
        for (const account of accounts || []) {
            if (!account.discussionLastReadAt) continue;
            const readAt = new Date(account.discussionLastReadAt);
            if (!lastReadAt || readAt > lastReadAt) lastReadAt = readAt;
        }

        let query = supabase
            .from('globalmessages')
            .select('*', { count: 'exact', head: true })
            .eq('discussionRoom', true)
            .is('course', null)
            .is('task', null)
            .not('sender', 'in', `(${accountIds.join(',')})`);
        if (lastReadAt) query = query.gt('createdAt', lastReadAt.toISOString());

        const { count } = await runCount(query);
        return ok({ success: true, count });
    },

    /** PUT /api/chat/discussion/read → { success, count: 0, readAt } */
    markDiscussionRead: async () => {
        const user = requireUser();
        const accountIds = await getLinkedAccountIds(user._id);
        const readAt = nowISO();

        const { error } = await supabase
            .from('users')
            .update({ discussionLastReadAt: readAt, updatedAt: nowISO() })
            .in('_id', accountIds);
        if (error) throw dbError(error);

        // (socket `discussion_read` emit skipped — server-only)
        return ok({ success: true, count: 0, readAt });
    },

    /** POST /api/chat/discussion → { success, data } (201) */
    sendDiscussionMessage: async (text, media = [], replyTo = null) => {
        const user = requireUser();

        const trimmed = (text || '').trim();
        const mediaList = media || [];
        if (!trimmed && mediaList.length === 0) {
            throw fail('Message is required', 400);
        }

        let replyToId = null;
        if (replyTo && /^[0-9a-fA-F]{24}$/.test(String(replyTo))) {
            const { data: target, error } = await supabase
                .from('globalmessages')
                .select('_id')
                .eq('_id', String(replyTo))
                .eq('discussionRoom', true)
                .limit(1);
            if (error) throw dbError(error);
            if (target?.length) replyToId = target[0]._id;
        }

        const row = await insertMessage({
            sender: String(user._id),
            recipient: null,
            text: trimmed,
            media: mediaList,
            discussionRoom: true,
            replyTo: replyToId,
        });

        await attachUsers([row], 'sender', DISCUSSION_SENDER_FIELDS);
        await populateReplyTo([row]);

        return ok({ success: true, data: row }, 201);
    },

    /** POST /api/chat/discussion/poll (teacher) → { success, data } (201) */
    createDiscussionPoll: async (question, options) => {
        const user = requireUser();
        requireRole(user, 'teacher');

        const q = String(question || '').trim();
        const opts = Array.isArray(options)
            ? options.map((o) => String(o || '').trim()).filter(Boolean)
            : [];

        if (!q) throw fail('Poll question is required', 400);
        if (opts.length < 2) throw fail('At least 2 poll options are required', 400);
        if (opts.length > 6) throw fail('Maximum 6 poll options allowed', 400);

        const row = await insertMessage({
            sender: String(user._id),
            recipient: null,
            text: `Poll: ${q}`,
            discussionRoom: true,
            poll: {
                question: q,
                options: opts.map((t) => ({ text: t, votes: [] })),
                createdBy: String(user._id),
            },
        });

        await attachUsers([row], 'sender', DISCUSSION_SENDER_FIELDS);

        return ok({ success: true, data: row }, 201);
    },

    /** PUT /api/chat/discussion/:messageId/poll-vote → { success, data } */
    voteDiscussionPoll: async (messageId, optionIndex) => {
        const user = requireUser();
        const idx = Number(optionIndex);
        const uid = String(user._id);

        const { data: rows, error } = await supabase
            .from('globalmessages')
            .select('*')
            .eq('_id', String(messageId))
            .eq('discussionRoom', true)
            .limit(1);
        if (error) throw dbError(error);

        const message = rows?.[0];
        if (!message?.poll?.options?.length) throw fail('Poll not found', 404);
        if (!Number.isInteger(idx) || idx < 0 || idx >= message.poll.options.length) {
            throw fail('Invalid poll option', 400);
        }

        // read-modify-write of the jsonb poll (route did message.save())
        const poll = JSON.parse(JSON.stringify(message.poll));
        for (const option of poll.options) {
            option.votes = (option.votes || []).filter((v) => String(v) !== uid);
        }
        poll.options[idx].votes.push(uid);

        const updated = await saveMessagePatch(message, { poll });

        await attachUsers([updated], 'sender', DISCUSSION_SENDER_FIELDS);
        await populateReplyTo([updated]);

        return ok({ success: true, data: updated });
    },

    /** PUT /api/chat/discussion/:messageId/reaction → { success, data } */
    toggleDiscussionReaction: async (messageId, emoji) => {
        const user = requireUser();
        const uid = String(user._id);
        const e = String(emoji || '').trim();

        const allowedEmojis = ['👍', '❤️', '😂', '😮', '😢', '👏', '🔥'];
        if (!allowedEmojis.includes(e)) throw fail('Invalid reaction emoji', 400);

        const { data: rows, error } = await supabase
            .from('globalmessages')
            .select('*')
            .eq('_id', String(messageId))
            .eq('discussionRoom', true)
            .limit(1);
        if (error) throw dbError(error);

        const message = rows?.[0];
        if (!message) throw fail('Message not found', 404);

        const reactions = Array.isArray(message.reactions) ? [...message.reactions] : [];
        const existingIndex = reactions.findIndex(
            (r) => String(r?.user) === uid && r?.emoji === e
        );

        let next;
        if (existingIndex >= 0) {
            reactions.splice(existingIndex, 1);
            next = reactions;
        } else {
            // one reaction per user: drop their previous one, then add this
            const filtered = reactions.filter((r) => String(r?.user) !== uid);
            filtered.push({ emoji: e, user: uid, createdAt: nowISO() });
            next = filtered;
        }

        const updated = await saveMessagePatch(message, { reactions: next });

        await attachUsers([updated], 'sender', DISCUSSION_SENDER_FIELDS);
        await populateReplyTo([updated]);

        return ok({ success: true, data: updated });
    },

    /** DELETE /api/chat/discussion/:messageId (admin) → { success, deletedId } */
    deleteDiscussionMessage: async (messageId) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const { data, error } = await supabase
            .from('globalmessages')
            .delete()
            .eq('_id', String(messageId))
            .eq('discussionRoom', true)
            .select('_id');
        if (error) throw dbError(error);
        if (!data?.length) throw fail('Message not found', 404);

        return ok({ success: true, deletedId: String(messageId) });
    },

    /** DELETE /api/chat/discussion (admin) → { success, deletedCount } */
    clearDiscussion: async () => {
        const user = requireUser();
        requireRole(user, 'admin');

        const { data, error } = await supabase
            .from('globalmessages')
            .delete()
            .eq('discussionRoom', true)
            .select('_id');
        if (error) throw dbError(error);

        return ok({ success: true, deletedCount: (data || []).length });
    },
};

// ---------------------------------------------------------------------------
// Internal helpers used above (declared after the export for readability)
// ---------------------------------------------------------------------------

async function fetchUsersMap(ids) {
    const unique = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!unique.length) return new Map();
    const { data, error } = await supabase.from('users').select('*').in('_id', unique);
    if (error) throw dbError(error);
    return new Map((data || []).map((u) => [String(u._id), u]));
}

/** populate('replyTo', 'text media poll sender') + nested sender populate. */
async function populateReplyTo(messages) {
    const list = Array.isArray(messages) ? messages : [messages];
    if (!list.length) return messages;

    const ids = [...new Set(list.map((m) => m?.replyTo).filter(Boolean).map(String))];
    if (!ids.length) {
        for (const m of list) if (m && m.replyTo) m.replyTo = null;
        return messages;
    }

    const { data: targets, error } = await supabase
        .from('globalmessages')
        .select('_id, text, media, poll, sender')
        .in('_id', ids);
    if (error) throw dbError(error);

    const byId = new Map((targets || []).map((t) => [String(t._id), t]));
    await attachUsers(targets || [], 'sender', ['name', 'role', 'photo', 'rollNo']);

    for (const m of list) {
        if (!m) continue;
        if (!m.replyTo) {
            m.replyTo = null;
            continue;
        }
        const target = byId.get(String(m.replyTo));
        m.replyTo = target
            ? {
                _id: target._id,
                text: target.text,
                media: target.media,
                poll: target.poll,
                sender: target.sender,
            }
            : null;
    }
    return messages;
}

/** PaidTask.findById(taskId) */
async function fetchPaidTask(taskId) {
    const { data, error } = await supabase
        .from('paidtasks')
        .select('*')
        .eq('_id', String(taskId))
        .limit(1);
    if (error) throw dbError(error);
    return data?.[0] || null;
}

/** backend canAccessJobChat(task, user, otherUserId) */
async function canAccessJobChat(task, user, otherUserId) {
    const assignedIds = (task.assignedTo || []).map(String);
    const myId = String(user._id);

    if (user.role === 'admin') return assignedIds.includes(String(otherUserId));

    const managerIds = (
        Array.isArray(task.jobManagers) && task.jobManagers.length
            ? task.jobManagers
            : [task.jobManager || task.createdBy]
    )
        .filter(Boolean)
        .map(String);

    if (user.role === 'teacher') {
        return managerIds.includes(myId) && assignedIds.includes(String(otherUserId));
    }

    if (user.role !== 'job' || !assignedIds.includes(myId)) return false;
    if (managerIds.includes(String(otherUserId))) return true;

    const { data, error } = await supabase
        .from('users')
        .select('role')
        .eq('_id', String(otherUserId))
        .limit(1);
    if (error) throw dbError(error);
    return data?.[0]?.role === 'admin';
}
