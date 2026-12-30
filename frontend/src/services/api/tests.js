/**
 * assignmentAPI / testAPI / quizGameAPI — Supabase-backed service module.
 *
 * Reimplements backend/routes/assignments.js, backend/routes/tests.js and
 * backend/routes/quizGame.js client-side against the `assignments`, `tests`,
 * `quizgames`, `enrollments`, `fees`, `users`, `courses` and `internprojects`
 * tables (embedded subdocuments live in the `submissions` / `questions` /
 * `players` jsonb columns and are mutated + written back like mongoose
 * push/save did).
 *
 * Contract: identical method names/signatures to frontend/src/services/api.js.
 * Every success resolves `{ data, status }` whose `data` is EXACTLY what the
 * old Express route put in `res.json(...)` (callers keep doing
 * `res.data.assignments`, `res.data.data`, `res.data.questions`, ...), and
 * every failure throws an axios-like error (`err.response.data.message`,
 * plus `err.response.data.code` where the old route set one).
 *
 * Reproduced server-side concerns:
 *   - `protect`                          → requireUser()
 *   - `authorize('teacher','admin')`     → requireRole()
 *   - mongoose `.populate()`             → batched ref fetches (attachRefs +
 *                                          submission-user helpers, picked fields)
 *   - multipart `POST /:id/submit`       → uploadFile() → storage public URL
 *   - PKT end-of-day due dates           → karachiEndOfDay()
 *   - test question sanitizing/auto-grade, quiz scoring/leaderboard/open rooms
 *   - Admin "Project List" intern-project status transitions
 *
 * Notification side-effects (socket events + `usernotifications` rows) are
 * restored via ./_notify.js — only web-push still needs the server (VAPID
 * private key).
 */

import { supabase } from '../../utils/supabase';
import {
    ok,
    fail,
    attachRefs,
    requireUser,
    uploadFile,
    newId,
    nowISO,
} from './_client';
import { notifyUsers, notifyRooms, broadcast } from './_notify';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** backend/middleware/auth.js authorize() — 403 with the same message. */
function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(
            `Role '${user.role}' is not authorized to access this resource`,
            403
        );
    }
    return user;
}

const isStaff = (role) => role === 'teacher' || role === 'admin';

/** PostgREST error → axios-like error (same payload run() builds). */
const dbErr = (error) =>
    fail(error.message || 'Database request failed', error.status || 400, {
        code: error.code,
        details: error.details,
        hint: error.hint,
    });

/** Await a query builder, return the rows (or [] for writes without select). */
async function fetchRows(query) {
    const { data, error } = await query;
    if (error) throw dbErr(error);
    return data || [];
}

/** First row or a 404-style axios error. */
async function fetchOne(query, notFoundMessage = 'Not found') {
    const rows = await fetchRows(query);
    if (!rows.length) throw fail(notFoundMessage, 404);
    return rows[0];
}

/** insert/update/delete that returns the affected rows. */
async function mutate(query) {
    const { data, error } = await query;
    if (error) throw dbErr(error);
    return data || [];
}

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** ISO coercion for datetime-local / date strings (mongoose Date cast). */
const toISO = (v) => {
    if (!v) return v;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? v : d.toISOString();
};

/**
 * moment.tz(dueDate, 'Asia/Karachi').endOf('day') — Pakistan is UTC+5 with no
 * DST. Date-only / naive strings are read as PKT wall-clock; strings carrying
 * an explicit offset are converted to PKT first (moment parsed those to an
 * instant before applying endOf('day')).
 */
function karachiEndOfDay(input) {
    if (!input) return input;
    const s = String(input);
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s;

    let y;
    let m;
    let day;
    if (/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
        const pkt = new Date(d.getTime() + 5 * 3600 * 1000);
        y = pkt.getUTCFullYear();
        m = pkt.getUTCMonth();
        day = pkt.getUTCDate();
    } else {
        const parts = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (parts) {
            y = Number(parts[1]);
            m = Number(parts[2]) - 1;
            day = Number(parts[3]);
        } else {
            y = d.getFullYear();
            m = d.getMonth();
            day = d.getDate();
        }
    }
    return new Date(Date.UTC(y, m, day, 23, 59, 59, 999) - 5 * 3600 * 1000).toISOString();
}

/** FormData (or plain object) accessors — old routes read multer fields. */
const fdGet = (fd, key) =>
    fd && typeof fd.get === 'function' ? fd.get(key) : fd ? fd[key] : null;
const fdGetAll = (fd, key) =>
    fd && typeof fd.getAll === 'function'
        ? fd.getAll(key)
        : fd && fd[key] !== undefined
            ? [fd[key]]
            : [];

/** Full user row for profile fields; falls back to the stored session. */
async function loadMe(userId) {
    const session = requireUser();
    try {
        const rows = await fetchRows(
            supabase.from('users').select('_id, name, photo, role').eq('_id', userId).limit(1)
        );
        if (rows[0]) return rows[0];
    } catch { /* offline row lookup — session is good enough */ }
    return session;
}

// ---------------------------------------------------------------------------
// assignmentAPI — backend/routes/assignments.js
// ---------------------------------------------------------------------------

/** .populate('createdBy', 'name') */
async function populateCreatedBy(rows) {
    await attachRefs(rows, { createdBy: { as: 'createdBy', table: 'users' } });
    for (const r of rows) {
        r.createdBy = r.createdBy ? { _id: r.createdBy._id, name: r.createdBy.name } : null;
    }
}

/** .populate('submissions.user', 'name email rollNo photo role') — one batch. */
async function populateSubmissionUsers(rows, fields = '_id, name, email, rollNo, photo, role') {
    const ids = new Set();
    for (const r of rows) {
        for (const s of r.submissions || []) if (s && s.user) ids.add(s.user);
    }
    if (!ids.size) return;
    const users = await fetchRows(supabase.from('users').select(fields).in('_id', [...ids]));
    const byId = new Map(users.map((u) => [u._id, u]));
    for (const r of rows) {
        for (const s of r.submissions || []) {
            if (s && s.user) s.user = byId.get(s.user) || null;
        }
    }
}

/** Fee.findOne({ user, course }) — any installment ≥ its due date, unpaid. */
async function hasOverdueFee(userId, courseId) {
    const rows = await fetchRows(
        supabase.from('fees').select('installments').eq('user', userId).eq('course', courseId).limit(1)
    );
    const fee = rows[0];
    if (!fee || !Array.isArray(fee.installments) || !fee.installments.length) return false;

    const now = Date.now();
    for (const inst of fee.installments) {
        if (inst.status !== 'verified' && inst.status !== 'paid') {
            const due = new Date(inst.dueDate);
            const daysPastDue = Math.floor((now - due.getTime()) / (1000 * 60 * 60 * 24));
            if (daysPastDue >= 0) return true;
        }
    }
    return false;
}

// --- Admin "Project List" auto-status helper (verbatim port) ---------------

const normalizeKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

async function resolveInternProjectRef(explicitRef, title) {
    if (explicitRef?.project && explicitRef?.linkKey) return explicitRef;
    const target = normalizeKey(title);
    if (!target) return null;
    try {
        const projects = await fetchRows(
            supabase.from('internprojects').select('_id, title, details')
        );
        for (const project of projects) {
            const details = project.details || {};
            for (const [linkKey, info] of Object.entries(details)) {
                if (normalizeKey(info?.title) === target) {
                    return { project: project._id, linkKey };
                }
            }
            if (normalizeKey(project.title) === target && details.category) {
                return { project: project._id, linkKey: 'category' };
            }
        }
    } catch (err) {
        console.error('resolveInternProjectRef error:', err.message);
    }
    return null;
}

async function transitionInternProjectStatus(ref, allowedFrom, toStatus) {
    if (!ref?.project || !ref?.linkKey) return;
    try {
        const rows = await fetchRows(
            supabase.from('internprojects').select('_id, details').eq('_id', ref.project).limit(1)
        );
        const project = rows[0];
        const details = project?.details || {};
        if (!project || !Object.prototype.hasOwnProperty.call(details, ref.linkKey)) return;
        const detail = details[ref.linkKey] || {};
        const current = detail.status || 'waiting';
        if (!allowedFrom.includes(current)) return; // manual/advanced status ko overwrite mat karo
        detail.status = toStatus;
        details[ref.linkKey] = detail;
        await mutate(
            supabase.from('internprojects')
                .update({ details, updatedAt: nowISO() })
                .eq('_id', ref.project)
                .select()
        );
    } catch (err) {
        console.error('transitionInternProjectStatus error:', err.message);
    }
}

// --- GET /api/assignments/course/:courseId ---------------------------------

async function getAssignmentsByCourse(courseId) {
    const user = requireUser();
    const now = new Date();

    const [assignments, enrollments] = await Promise.all([
        fetchRows(
            supabase.from('assignments').select('*').eq('course', courseId)
                .order('createdAt', { ascending: false })
        ),
        fetchRows(
            supabase.from('enrollments').select('_id').eq('user', user._id).eq('course', courseId)
        ),
    ]);

    if (!isStaff(user.role)) {
        // Students/Interns — enrollment ya direct assignment required.
        const isDirectlyAssigned = assignments.some(
            (a) => Array.isArray(a.assignedUsers) && a.assignedUsers.includes(user._id)
        );
        if (!enrollments.length && !isDirectlyAssigned) {
            throw fail('Not enrolled in this course', 403);
        }

        const visible = assignments
            .filter((a) => {
                const published =
                    !a.publishDate ||
                    new Date(a.publishDate) <= now ||
                    String(a.createdBy) === user._id;
                if (!published) return false;
                return (
                    (Array.isArray(a.assignedUsers) && a.assignedUsers.includes(user._id)) ||
                    (Array.isArray(a.submissions) &&
                        a.submissions.some((s) => String(s?.user) === user._id))
                );
            })
            // SECURITY: only the current user's submission is visible
            .map((a) => ({
                ...a,
                submissions: (a.submissions || []).filter(
                    (s) => String(s?.user) === user._id
                ),
            }));

        await populateCreatedBy(visible);
        return ok({ success: true, assignments: visible });
    }

    // Teachers/Admins see all assignments with all submissions
    await Promise.all([populateCreatedBy(assignments), populateSubmissionUsers(assignments)]);
    return ok({ success: true, assignments });
}

// --- GET /api/assignments/user/:userId -------------------------------------

async function getUserAssignments(userId) {
    const user = requireUser();
    requireRole(user, 'admin', 'teacher');

    // Advanced identity resolution: find the user by ID or roll number
    const input = String(userId);
    let resolved = null;
    if (/^[0-9a-fA-F]{24}$/.test(input)) {
        const rows = await fetchRows(
            supabase.from('users').select('_id, rollNo').eq('_id', input).limit(1)
        );
        resolved = rows[0] || null;
    }
    if (!resolved) {
        const rows = await fetchRows(
            supabase.from('users').select('_id, rollNo').eq('rollNo', input).limit(1)
        );
        resolved = rows[0] || null;
    }
    if (!resolved) return ok({ success: true, assignments: [] });

    const enrollments = await fetchRows(
        supabase.from('enrollments').select('_id, course').eq('user', resolved._id)
    );
    if (!enrollments.length) return ok({ success: true, assignments: [] });

    const courseIds = [...new Set(enrollments.map((e) => e.course).filter(Boolean))];
    const rows = await fetchRows(
        supabase.from('assignments').select('*').in('course', courseIds)
            .order('createdAt', { ascending: false })
    );

    const target = resolved._id;
    const assignments = rows
        .filter(
            (a) =>
                (Array.isArray(a.assignedUsers) && a.assignedUsers.includes(target)) ||
                (Array.isArray(a.submissions) &&
                    a.submissions.some((s) => String(s?.user) === target))
        )
        // Filter submissions to only show the target user's submission
        .map((a) => ({
            ...a,
            submissions: (a.submissions || []).filter(
                (s) => s?.user && String(s.user) === target
            ),
        }));

    await attachRefs(assignments, { course: { as: 'course', table: 'courses' } });
    for (const a of assignments) {
        a.course = a.course ? { _id: a.course._id, title: a.course.title } : null;
    }

    return ok({ success: true, assignments });
}

// --- GET /api/assignments/my -----------------------------------------------

async function getMyAssignments() {
    const user = requireUser();
    const now = new Date();

    const enrollments = await fetchRows(
        supabase.from('enrollments').select('_id, course').eq('user', user._id)
    );
    const courseIds = enrollments.map((e) => e.course).filter(Boolean);

    // The old route ran one broad $or over the collection; assignments are
    // few per LMS, so fetch once and apply the identical predicate here.
    const all = await fetchRows(
        supabase.from('assignments').select('*').order('createdAt', { ascending: false })
    );

    const assignments = all
        .filter((a) => {
            const published =
                !a.publishDate || new Date(a.publishDate) <= now;
            const assigned =
                Array.isArray(a.assignedUsers) && a.assignedUsers.includes(user._id);
            const submitted =
                Array.isArray(a.submissions) &&
                a.submissions.some((s) => String(s?.user) === user._id);
            const inEnrolledCourse = courseIds.includes(a.course);
            // 1. enrolled course + published + (assigned | submitted)
            // 2. assigned directly (even without enrollment) + published
            // 3. has a submission
            return (
                (inEnrolledCourse && published && (assigned || submitted)) ||
                (assigned && published) ||
                submitted
            );
        })
        // SECURITY: only return the current user's submission
        .map((a) => ({
            ...a,
            submissions: (a.submissions || []).filter((s) => String(s?.user) === user._id),
        }));

    await attachRefs(assignments, { course: { as: 'course', table: 'courses' } });
    for (const a of assignments) {
        a.course = a.course
            ? { _id: a.course._id, title: a.course.title, bookLink: a.course.bookLink }
            : null;
    }

    return ok({ success: true, assignments });
}

// --- POST /api/assignments --------------------------------------------------

async function createAssignment(data = {}) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    const {
        courseId,
        title,
        description,
        dueDate,
        publishDate,
        totalMarks,
        assignTo,
        assignedUsers: selectedUsers,
        selectedUsers: altSelectedUsers,
        internProjectRef,
    } = data;

    if (!courseId || !title) {
        throw fail('Course ID and title are required', 400);
    }

    const courses = await fetchRows(
        supabase.from('courses').select('_id').eq('_id', courseId).limit(1)
    );
    if (!courses.length) throw fail('Course not found', 404);

    let assignedUsers = [];
    if (assignTo === 'all') {
        // All enrolled users (including pending so they see it immediately)
        const enrollments = await fetchRows(
            supabase.from('enrollments').select('_id, user').eq('course', courseId)
        );
        assignedUsers = enrollments.map((e) => e.user);
    } else {
        assignedUsers = selectedUsers || altSelectedUsers || [];
    }

    const row = {
        _id: newId(),
        course: courseId,
        title,
        description: description ?? null,
        // due date = end of day in Pakistan time (23:59:59 PKT)
        dueDate: dueDate ? karachiEndOfDay(dueDate) : null,
        publishDate: publishDate ? toISO(publishDate) : nowISO(),
        totalMarks: totalMarks || 100,
        assignTo: assignTo || 'all',
        assignedUsers,
        internProjectRef: internProjectRef || null,
        submissions: [],
        createdBy: user._id,
        createdAt: nowISO(),
        updatedAt: nowISO(),
    };

    const created = await mutate(supabase.from('assignments').insert(row).select());
    const assignment = created[0];

    // Admin "Project List" ka reference — assign hote hi Waiting → Working
    const ref = await resolveInternProjectRef(internProjectRef, title);
    if (ref) await transitionInternProjectStatus(ref, ['waiting'], 'processing');

    // Old route ke side-effects: bell rows + socket 'new_assignment' (push
    // still needs the server's VAPID key — out of scope here).
    await notifyUsers(
        assignedUsers.map((userId) => ({
            user: userId,
            title: 'New Assignment 📝',
            message: `A new assignment "${title}" has been posted in your course.`,
            type: 'assignment_assigned',
        })),
        {
            event: 'new_assignment',
            payload: {
                courseId: String(courseId),
                assignmentId: String(assignment._id),
                title,
            },
        }
    );

    return ok({ success: true, assignment }, 201);
}

// --- POST /api/assignments/:id/submit (multipart) --------------------------

async function submitAssignment(id, formData) {
    const user = requireUser();

    const assignment = await fetchOne(
        supabase.from('assignments').select('*').eq('_id', id).limit(1),
        'Assignment not found'
    );

    if (assignment.dueDate && new Date() > new Date(assignment.dueDate)) {
        throw fail(
            'Submission deadline has passed. You can only view your submission.',
            403,
            { code: 'DEADLINE_PASSED' }
        );
    }
    if (await hasOverdueFee(user._id, assignment.course)) {
        throw fail(
            'You have an overdue fee payment. Please pay your installment to submit assignments.',
            403,
            { code: 'FEE_OVERDUE' }
        );
    }
    const enrollmentRows = await fetchRows(
        supabase.from('enrollments').select('isPaused')
            .eq('user', user._id).eq('course', assignment.course).limit(1)
    );
    if (enrollmentRows[0]?.isPaused) {
        throw fail(
            'Your access to this course has been temporarily paused by your teacher.',
            403,
            { code: 'PAUSED' }
        );
    }
    if (
        assignment.assignTo !== 'all' &&
        !(Array.isArray(assignment.assignedUsers) && assignment.assignedUsers.includes(user._id))
    ) {
        throw fail('Not assigned to this assignment', 403);
    }

    // --- multipart body (multer fields) ------------------------------------
    const notes = fdGet(formData, 'notes');
    const livePreview = fdGet(formData, 'livePreview');
    const fileUrlValues = fdGetAll(formData, 'fileUrl').filter((v) => typeof v === 'string' && v);
    const bodyFileUrl = fileUrlValues.length ? fileUrlValues[fileUrlValues.length - 1] : null;

    // Old route: uploadSubmission.single('file') → Cloudinary URL stored as
    // fileUrl. New: upload the File to Storage and store the public URL.
    let uploadedUrl = null;
    const file = fdGet(formData, 'file');
    if (file && typeof file !== 'string' && typeof file.arrayBuffer === 'function') {
        const { data: up } = await uploadFile(`assignments/${id}/${file.name || 'submission'}`, file);
        uploadedUrl = up.url;
    }

    const googleDriveFileId = fdGet(formData, 'googleDriveFileId');
    const googleDriveFile = googleDriveFileId
        ? {
            id: googleDriveFileId,
            name: fdGet(formData, 'googleDriveFileName') || '',
            mimeType: fdGet(formData, 'googleDriveFileMimeType') || '',
            size: Number(fdGet(formData, 'googleDriveFileSize') || 0),
            thumbnailLink: fdGet(formData, 'googleDriveThumbnailLink') || '',
        }
        : undefined;

    const submissions = Array.isArray(assignment.submissions)
        ? [...assignment.submissions]
        : [];
    const existingIndex = submissions.findIndex((s) => String(s?.user) === user._id);
    let message;

    if (existingIndex !== -1) {
        const existing = submissions[existingIndex];
        const deadlineNotPassed =
            !assignment.dueDate || new Date(assignment.dueDate) > new Date();

        // Resubmission only if rejected, or the deadline was extended
        if (existing.status !== 'rejected' && !deadlineNotPassed) {
            throw fail(
                'Already submitted. Resubmission is only allowed if rejected or if the deadline has been extended.',
                400
            );
        }

        const updated = { ...existing };
        updated.notes = notes || existing.notes;
        updated.fileUrl = uploadedUrl || bodyFileUrl || existing.fileUrl;
        if (livePreview !== undefined && livePreview !== null) updated.livePreview = livePreview;
        if (googleDriveFile) updated.googleDriveFile = googleDriveFile;
        updated.submittedAt = nowISO();
        updated.status = 'submitted';
        // Clear marks and feedback so teacher grades fresh submission
        delete updated.marks;
        delete updated.feedback;
        submissions[existingIndex] = updated;
        message = 'Assignment resubmitted';
    } else {
        submissions.push({
            _id: newId(),
            user: user._id,
            notes: notes || undefined,
            fileUrl: uploadedUrl || bodyFileUrl || null,
            livePreview: livePreview || '',
            ...(googleDriveFile ? { googleDriveFile } : {}),
            submittedAt: nowISO(),
            status: 'submitted',
        });
        message = 'Assignment submitted';
    }

    await mutate(
        supabase.from('assignments')
            .update({ submissions, updatedAt: nowISO() })
            .eq('_id', id)
            .select()
    );

    // Intern ne submit kar diya → Admin panel: Working → Verify (pending)
    if (existingIndex === -1) {
        const ref = await resolveInternProjectRef(
            assignment.internProjectRef,
            assignment.title
        );
        if (ref) await transitionInternProjectStatus(ref, ['waiting', 'processing'], 'pending');
    }

    // Teachers ko real-time 'new_submission' (old route side-effect).
    const courseRows = await fetchRows(
        supabase.from('courses').select('teachers').eq('_id', assignment.course).limit(1)
    );
    const teacherIds = (courseRows[0]?.teachers || []).map((t) => (t && t._id) || t);
    if (teacherIds.length) {
        notifyRooms('new_submission', teacherIds, {
            type: 'assignment_submission',
            courseId: String(assignment.course),
            assignmentId: String(id),
            assignmentTitle: assignment.title,
            studentId: user._id,
            studentName: user.name || '',
        });
    }

    return ok({ success: true, message });
}

// --- PUT /api/assignments/:assignmentId/grade/:submissionId ----------------

async function gradeAssignment(assignmentId, submissionId, marks, feedback, status) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    const assignment = await fetchOne(
        supabase.from('assignments').select('*').eq('_id', assignmentId).limit(1),
        'Assignment not found'
    );

    const submissions = Array.isArray(assignment.submissions)
        ? [...assignment.submissions]
        : [];
    const index = submissions.findIndex((s) => String(s?._id) === String(submissionId));
    if (index === -1) throw fail('Submission not found', 404);

    // Require feedback when rejecting
    if (status === 'rejected' && !(feedback || '').trim()) {
        throw fail('Feedback is required when rejecting a submission', 400);
    }

    const submission = { ...submissions[index] };
    if (marks !== undefined) submission.marks = marks;
    submission.feedback = feedback || submission.feedback;
    submission.status = status || 'graded';
    submission.gradedBy = user._id;
    submission.gradedAt = nowISO();
    submissions[index] = submission;

    const updated = await mutate(
        supabase.from('assignments')
            .update({ submissions, updatedAt: nowISO() })
            .eq('_id', assignmentId)
            .select()
    );

    // Teacher ne grade kar diya → Verify → Completed (reject par wapas Working)
    const ref = await resolveInternProjectRef(assignment.internProjectRef, assignment.title);
    if (ref) {
        if (status === 'rejected') {
            await transitionInternProjectStatus(ref, ['pending'], 'processing');
        } else {
            await transitionInternProjectStatus(ref, ['pending'], 'completed');
        }
    }

    // Student ko bell row + toast (old route side-effects).
    const gradedUserId = (submission.user && submission.user._id) || submission.user;
    if (gradedUserId) {
        const nTitle = status === 'rejected' ? 'Assignment Rejected' : 'Assignment Graded';
        const nMessage = status === 'rejected'
            ? `Your submission for "${assignment.title}" has been rejected. Feedback: ${feedback || ''}`
            : `Your submission for "${assignment.title}" has been graded. Marks: ${marks}/${assignment.totalMarks}`;
        await notifyUsers(
            [{
                user: String(gradedUserId),
                title: nTitle,
                message: nMessage,
                type: 'graded',
            }],
            { url: '/student/assignments' }
        );
    }

    return ok({ success: true, assignment: updated[0] });
}

// --- PUT /api/assignments/:id ----------------------------------------------

async function updateAssignment(id, data = {}) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    const existing = await fetchOne(
        supabase.from('assignments').select('*').eq('_id', id).limit(1),
        'Assignment not found'
    );

    const payload = { ...data };
    // mongoose ignores _id/createdAt in findByIdAndUpdate; populated refs are
    // cast back to their ObjectId.
    delete payload._id;
    delete payload.createdAt;
    for (const key of Object.keys(payload)) {
        if (payload[key] === undefined) delete payload[key];
    }
    if (payload.course && typeof payload.course === 'object') payload.course = payload.course._id;
    if (payload.createdBy && typeof payload.createdBy === 'object') {
        payload.createdBy = payload.createdBy._id;
    }

    // dueDate → end of day in Pakistan time (23:59:59 PKT)
    if (payload.dueDate) payload.dueDate = karachiEndOfDay(payload.dueDate);

    // If assignTo becomes 'all', refresh the assignedUsers list
    if (payload.assignTo === 'all') {
        const enrollments = await fetchRows(
            supabase.from('enrollments').select('_id, user').eq('course', existing.course)
        );
        payload.assignedUsers = enrollments.map((e) => e.user);
    }

    payload.updatedAt = nowISO();

    const updated = await mutate(
        supabase.from('assignments').update(payload).eq('_id', id).select()
    );

    // Due date badli → assigned users ko bell row + toast (old route).
    const newDue = updated[0]?.dueDate ? new Date(updated[0].dueDate).toISOString() : null;
    const oldDue = existing.dueDate ? new Date(existing.dueDate).toISOString() : null;
    if (payload.dueDate && newDue && newDue !== oldDue) {
        let targets = (updated[0].assignedUsers && updated[0].assignedUsers.length)
            ? updated[0].assignedUsers
            : (existing.assignedUsers || []);
        if (!targets.length) {
            const enrollments = await fetchRows(
                supabase.from('enrollments').select('user').eq('course', existing.course)
            );
            targets = enrollments.map((e) => e.user);
        }
        const notificationTitle = 'Assignment Updated 📝';
        const notificationMessage = `The assignment "${updated[0].title}" has been updated. New due date: ${new Date(newDue).toLocaleDateString()}.`;
        await notifyUsers(
            targets.map((userId) => ({
                user: userId,
                title: notificationTitle,
                message: notificationMessage,
                type: 'assignment_updated',
            })),
            { url: '/student/assignments' }
        );
    }

    return ok({ success: true, assignment: updated[0] });
}

// --- DELETE /api/assignments/:id -------------------------------------------

async function deleteAssignment(id) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    await fetchOne(
        supabase.from('assignments').select('_id').eq('_id', id).limit(1),
        'Assignment not found'
    );
    await mutate(supabase.from('assignments').delete().eq('_id', id));

    return ok({ success: true, message: 'Assignment deleted' });
}

// --- DELETE /api/assignments/:assignmentId/submissions/:submissionId -------

async function deleteAssignmentSubmission(assignmentId, submissionId) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    const assignment = await fetchOne(
        supabase.from('assignments').select('submissions').eq('_id', assignmentId).limit(1),
        'Assignment not found'
    );

    const submissions = Array.isArray(assignment.submissions)
        ? [...assignment.submissions]
        : [];
    const filtered = submissions.filter((s) => String(s?._id) !== String(submissionId));
    if (filtered.length === submissions.length) {
        throw fail('Submission not found', 404);
    }

    await mutate(
        supabase.from('assignments')
            .update({ submissions: filtered, updatedAt: nowISO() })
            .eq('_id', assignmentId)
            .select()
    );

    return ok({ success: true, message: 'Submission deleted' });
}

export const assignmentAPI = {
    getByCourse: getAssignmentsByCourse,
    getUserAssignments,
    getMy: getMyAssignments,
    create: createAssignment,
    submit: submitAssignment,
    grade: gradeAssignment,
    update: updateAssignment,
    delete: deleteAssignment,
    deleteSubmission: deleteAssignmentSubmission,
};

// ---------------------------------------------------------------------------
// testAPI — backend/routes/tests.js
// ---------------------------------------------------------------------------

const normalizeAnswerText = (value) =>
    String(value || '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/^[a-d][).:\-\s]+/i, '')
        .replace(/^option\s+[a-d][).:\-\s]*/i, '')
        .trim();

const resolveOptionIndex = (value, options = []) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;

    const raw = String(value ?? '').trim();
    if (!raw) return -1;

    if (/^-?\d+$/.test(raw)) return Number(raw);

    const letterMatch = raw.match(/^(?:option\s*)?([a-d])(?:[).:\-\s]|$)/i);
    if (letterMatch) return letterMatch[1].toUpperCase().charCodeAt(0) - 65;

    const normalizedRaw = normalizeAnswerText(raw);
    const textIndex = options.findIndex(
        (option) => normalizeAnswerText(option) === normalizedRaw
    );
    if (textIndex !== -1) return textIndex;

    return options.findIndex((option) => {
        const normalizedOption = normalizeAnswerText(option);
        return (
            normalizedOption &&
            (normalizedOption.includes(normalizedRaw) || normalizedRaw.includes(normalizedOption))
        );
    });
};

const sanitizeQuestions = (questions = []) =>
    questions
        .map((q) => {
            const rawOptions = (q.options || []).map((o) =>
                typeof o === 'string' ? o.trim() : ''
            );
            const options = [];
            const originalToCleanIndex = new Map();

            rawOptions.forEach((option, index) => {
                if (option.length > 0) {
                    originalToCleanIndex.set(index, options.length);
                    options.push(option);
                }
            });

            const rawCorrectIndex = resolveOptionIndex(
                q.correctOption ?? q.correctAnswer ?? q.answer,
                rawOptions
            );
            let correctOption = originalToCleanIndex.has(rawCorrectIndex)
                ? originalToCleanIndex.get(rawCorrectIndex)
                : resolveOptionIndex(q.correctOption ?? q.correctAnswer ?? q.answer, options);

            if (
                !Number.isInteger(correctOption) ||
                correctOption < 0 ||
                correctOption >= options.length
            ) {
                correctOption = 0;
            }

            return {
                ...q,
                question: (q.question || '').trim(),
                options,
                correctOption,
                // Every MCQ carries exactly one mark.
                marks: 1,
            };
        })
        .filter((q) => q.question.length > 0 && q.options.length >= 2);

const calculateTotalMarks = (questions = []) => questions.length;

const normalizeSubmissionScore = (submission, totalQuestions) => {
    const previousTotal = Number(submission.totalPossibleScore) || totalQuestions;
    const previousScore = Number(submission.score) || 0;
    if (previousTotal > 0 && previousTotal !== totalQuestions) {
        submission.score = Math.round((previousScore / previousTotal) * totalQuestions);
    }
    submission.totalPossibleScore = totalQuestions;
    return previousTotal !== totalQuestions || previousScore !== Number(submission.score);
};

/** .populate('submissions.user', 'name photo rollNo') — one batch. */
async function populateTestSubmissionUsers(tests) {
    const ids = new Set();
    for (const t of tests) {
        for (const s of t.submissions || []) if (s && s.user) ids.add(s.user);
    }
    if (!ids.size) return;
    const users = await fetchRows(
        supabase.from('users').select('_id, name, photo, rollNo').in('_id', [...ids])
    );
    const byId = new Map(users.map((u) => [u._id, u]));
    for (const t of tests) {
        for (const s of t.submissions || []) {
            if (s && s.user) s.user = byId.get(s.user) || null;
        }
    }
}

// --- GET /api/tests/course/:courseId ---------------------------------------

async function getTestsByCourse(courseId) {
    const user = requireUser();

    const tests = await fetchRows(
        supabase.from('tests').select('*').eq('course', courseId)
            .order('createdAt', { ascending: false })
    );

    // Score correction pass — the route wrote corrections back with
    // Test.updateOne() BEFORE any populate, so keep that order (never write
    // populated user objects into the jsonb column).
    for (const test of tests) {
        const questions = Array.isArray(test.questions) ? test.questions : [];
        const computedTotal = calculateTotalMarks(questions);
        const storedTestTotal = Number(test.totalMarks);
        if (computedTotal > 0) test.totalMarks = computedTotal;
        let needsCorrection = storedTestTotal !== computedTotal;

        const submissions = Array.isArray(test.submissions) ? test.submissions : [];
        submissions.forEach((submission) => {
            if (normalizeSubmissionScore(submission, computedTotal)) needsCorrection = true;
        });

        if (needsCorrection) {
            await mutate(
                supabase.from('tests')
                    .update({
                        totalMarks: computedTotal,
                        submissions,
                        updatedAt: nowISO(),
                    })
                    .eq('_id', test._id)
                    .select()
            );
        }
    }

    await attachRefs(tests, { createdBy: { as: 'createdBy', table: 'users' } });
    for (const t of tests) {
        t.createdBy = t.createdBy ? { _id: t.createdBy._id, name: t.createdBy.name } : null;
    }

    // Staff: full submissions with student details
    if (isStaff(user.role)) {
        await populateTestSubmissionUsers(tests);
        return ok({ success: true, tests });
    }

    // Students/Interns — assigned + published only, own submission only, and
    // no correctOption until they have submitted.
    const userId = user._id;
    const now = new Date();

    const studentTests = tests.filter((test) => {
        const isAssigned =
            test.assignTo === 'all' ||
            (Array.isArray(test.assignedUsers) &&
                test.assignedUsers.some((id) => String(id) === userId));
        const isPublished = !test.scheduledAt || new Date(test.scheduledAt) <= now;
        return isAssigned && isPublished;
    });

    const sanitizedTests = studentTests.map((test) => {
        const testObj = clone(test);
        testObj.submissions = (testObj.submissions || []).filter(
            (s) => String(s?.user) === userId
        );
        if (testObj.submissions.length === 0) {
            testObj.questions = (testObj.questions || []).map((q) => {
                const { correctOption: _correctOption, ...rest } = q;
                return rest;
            });
        }
        return testObj;
    });

    return ok({ success: true, tests: sanitizedTests });
}

// --- POST /api/tests --------------------------------------------------------

async function createTest(data = {}) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    const {
        courseId,
        title,
        description,
        questions,
        duration,
        dueDate,
        scheduledAt,
        assignTo,
        assignedUsers,
    } = data;

    const sanitizedQuestions = sanitizeQuestions(questions).map((q) => ({
        ...q,
        _id: q._id || newId(), // mongoose subdocs always had an _id (submit matches on it)
    }));
    const totalMarks = calculateTotalMarks(sanitizedQuestions);

    const row = {
        _id: newId(),
        course: courseId,
        title,
        description: description ?? null,
        dueDate: dueDate || null,
        scheduledAt: scheduledAt || null,
        questions: sanitizedQuestions,
        totalMarks,
        duration: duration === undefined || duration === null ? 30 : duration,
        assignTo: assignTo || 'all',
        assignedUsers: assignedUsers || [],
        isActive: true,
        submissions: [],
        createdBy: user._id,
        createdAt: nowISO(),
        updatedAt: nowISO(),
    };
    if (row.dueDate) row.dueDate = toISO(row.dueDate);
    if (row.scheduledAt) row.scheduledAt = toISO(row.scheduledAt);

    const created = await mutate(supabase.from('tests').insert(row).select());

    // Target users ko bell row + toast (old route side-effects).
    let targets = Array.isArray(assignedUsers) ? assignedUsers : [];
    if (!targets.length && (assignTo || 'all') === 'all') {
        const enrollments = await fetchRows(
            supabase.from('enrollments').select('user').eq('course', courseId)
        );
        targets = enrollments.map((e) => e.user);
    }
    if (targets.length) {
        await notifyUsers(
            targets.map((userId) => ({
                user: userId,
                title: 'New Test Assigned 📝',
                message: `A new test "${title}" has been assigned to you.`,
                type: 'test_assigned',
            })),
            { url: '/student/tests' }
        );
    }

    return ok({ success: true, test: created[0] }, 201);
}

// --- POST /api/tests/:id/submit --------------------------------------------

async function submitTest(id, answers) {
    const user = requireUser();

    const test = await fetchOne(
        supabase.from('tests').select('*').eq('_id', id).limit(1),
        'Test not found'
    );

    const submissions = Array.isArray(test.submissions) ? test.submissions : [];
    if (submissions.some((s) => String(s?.user) === user._id)) {
        throw fail('Test already submitted', 400);
    }

    // Auto-grading logic
    let score = 0;
    let totalPossibleScore = 0;
    const processedAnswers = (answers || []).map((ans) => {
        const question = (test.questions || []).find(
            (q) => String(q._id) === String(ans.questionId)
        );
        const selectedOption = question
            ? resolveOptionIndex(ans.selectedOption, question.options)
            : -1;

        if (question) {
            const questionMarks = 1;
            totalPossibleScore += questionMarks;
            if (question.correctOption === selectedOption) score += questionMarks;
        }
        return { ...ans, selectedOption };
    });

    const submission = {
        _id: newId(),
        user: user._id,
        answers: processedAnswers,
        score,
        totalPossibleScore,
        submittedAt: nowISO(),
        status: 'completed',
    };

    await mutate(
        supabase.from('tests')
            .update({
                submissions: [...submissions, submission],
                updatedAt: nowISO(),
            })
            .eq('_id', id)
            .select()
    );

    // Teachers ko real-time 'new_test_submission' (old route side-effect).
    const testCourseRows = await fetchRows(
        supabase.from('courses').select('teachers').eq('_id', test.course).limit(1)
    );
    const testTeacherIds = (testCourseRows[0]?.teachers || []).map((t) => (t && t._id) || t);
    if (testTeacherIds.length) {
        notifyRooms('new_test_submission', testTeacherIds, {
            testId: String(id),
            testTitle: test.title,
            studentId: user._id,
            studentName: user.name || '',
            score,
            totalMarks: totalPossibleScore,
        });
    }

    return ok({
        success: true,
        message: 'Test submitted and graded successfully',
        score,
        totalMarks: totalPossibleScore,
        questions: test.questions, // now including correctOption
    });
}

// --- PUT /api/tests/:id -----------------------------------------------------

async function updateTest(id, data = {}) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    await fetchOne(
        supabase.from('tests').select('_id').eq('_id', id).limit(1),
        'Test not found'
    );

    const { title, description, questions, duration, dueDate, scheduledAt, assignTo, assignedUsers } =
        data;

    const sanitizedQuestions = sanitizeQuestions(questions).map((q) => ({
        ...q,
        _id: q._id || newId(),
    }));
    const totalMarks = calculateTotalMarks(sanitizedQuestions);

    const updatedData = {
        title,
        description,
        questions: sanitizedQuestions,
        totalMarks,
        duration,
        dueDate: dueDate || null,
        scheduledAt: scheduledAt || null,
        assignTo: assignTo || 'all',
        assignedUsers: assignedUsers || [],
        updatedAt: nowISO(),
    };
    // mongoose ignores `undefined` values in update objects — drop them so the
    // stored column keeps its previous value.
    for (const key of Object.keys(updatedData)) {
        if (updatedData[key] === undefined) delete updatedData[key];
    }

    const updated = await mutate(
        supabase.from('tests').update(updatedData).eq('_id', id).select()
    );

    // NOTE: due-date-change notifications skipped (see header).
    return ok({ success: true, test: updated[0] });
}

// --- DELETE /api/tests/:id --------------------------------------------------

async function deleteTest(id) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    const existing = await fetchOne(
        supabase.from('tests').select('_id, title, course, assignTo, assignedUsers').eq('_id', id).limit(1),
        'Test not found'
    );
    await mutate(supabase.from('tests').delete().eq('_id', id));

    // Target users ko bell row + toast (old route side-effects).
    let targets = Array.isArray(existing.assignedUsers) ? existing.assignedUsers : [];
    if (!targets.length && (existing.assignTo || 'all') === 'all') {
        const enrollments = await fetchRows(
            supabase.from('enrollments').select('user').eq('course', existing.course)
        );
        targets = enrollments.map((e) => e.user);
    }
    if (targets.length) {
        await notifyUsers(
            targets.map((userId) => ({
                user: userId,
                title: 'Test Removed',
                message: `The test "${existing.title}" has been removed.`,
                type: 'test_deleted',
            })),
            { url: '/student/tests' }
        );
    }

    return ok({ success: true, message: 'Test deleted' });
}

// --- DELETE /api/tests/:testId/submissions/:submissionId --------------------

async function deleteTestSubmission(testId, submissionId) {
    const user = requireUser();
    requireRole(user, 'teacher', 'admin');

    const test = await fetchOne(
        supabase.from('tests').select('submissions').eq('_id', testId).limit(1),
        'Test not found'
    );

    const submissions = Array.isArray(test.submissions) ? [...test.submissions] : [];
    const filtered = submissions.filter((s) => String(s?._id) !== String(submissionId));
    if (filtered.length === submissions.length) {
        throw fail('Submission not found', 404);
    }

    await mutate(
        supabase.from('tests')
            .update({ submissions: filtered, updatedAt: nowISO() })
            .eq('_id', testId)
            .select()
    );

    return ok({ success: true, message: 'Submission deleted' });
}

export const testAPI = {
    getByCourse: getTestsByCourse,
    create: createTest,
    submit: submitTest,
    update: updateTest,
    delete: deleteTest,
    deleteSubmission: deleteTestSubmission,
};

// ---------------------------------------------------------------------------
// quizGameAPI — backend/routes/quizGame.js
// ---------------------------------------------------------------------------

const GAME_QUESTION_COUNT = 10;
const WAITING_TIMEOUT_MS = 2 * 60 * 1000; // 2 min tak koi join na kare to room cancel

const pickRandomQuestions = (questions, count) => {
    const pool = [...(questions || [])];
    const picked = [];
    while (picked.length < count && pool.length > 0) {
        const index = Math.floor(Math.random() * pool.length);
        picked.push(pool.splice(index, 1)[0]);
    }
    return picked.map((q) => ({
        question: q.question,
        options: q.options || [],
        correctOption: q.correctOption,
    }));
};

/**
 * presentGame() — strips correctOption while the game is running, hides other
 * players' answers, and reports whether the viewer is a player.
 */
function presentGame(game, viewerUserId) {
    const data = { ...game };
    const viewer = String(viewerUserId || '');
    const players = Array.isArray(data.players) ? data.players : [];
    const isPlayer = players.some((p) => String(p?.user) === viewer);
    const revealAnswers = isPlayer || data.status === 'ended';

    const safePlayers = players.map((p) => ({
        _id: p._id,
        user: String(p?.user ?? ''),
        role: p?.role,
        name: p?.name,
        photo: p?.photo,
        joinedAt: p?.joinedAt,
        score: p?.score,
        finished: p?.finished,
        finishedAt: p?.finishedAt,
        // Answers sirf apne dikhte hain (ya game end hone par)
        answers: revealAnswers ? p?.answers || {} : {},
        reveal: revealAnswers ? p?.reveal || [] : [],
    }));

    return {
        ...data,
        questions: (data.questions || []).map((q) => ({
            question: q.question,
            options: q.options || [],
            // correctOption client ko nahi bhejte jab tak game end na ho
        })),
        correctOptions:
            data.status === 'ended'
                ? (data.questions || []).map((q) => q.correctOption)
                : null,
        players: safePlayers,
        isPlayer,
    };
}

/** .populate('players.user', 'name photo role') — names/photos from users. */
async function hydrateGame(game) {
    const players = Array.isArray(game.players) ? game.players : [];
    const ids = [...new Set(players.map((p) => p?.user).filter(Boolean))];
    if (!ids.length) return game;

    const users = await fetchRows(
        supabase.from('users').select('_id, name, photo, role').in('_id', ids)
    );
    const byId = new Map(users.map((u) => [u._id, u]));
    return {
        ...game,
        players: players.map((p) => {
            const u = byId.get(p?.user);
            return {
                ...p,
                name: (u && u.name) || p?.name,
                photo: (u && u.photo) || p?.photo,
            };
        }),
    };
}

// --- GET /api/quiz-game/summary --------------------------------------------

async function getQuizSummary() {
    requireUser();

    const tests = await fetchRows(
        supabase.from('tests')
            .select('_id, title, course, totalMarks, questions')
            .eq('isActive', true)
            .order('createdAt', { ascending: false })
    );
    await attachRefs(tests, { course: { as: 'course', table: 'courses' } });

    const courseMap = new Map();
    for (const test of tests) {
        if (!test.course?._id) continue; // dangling course ref → skipped
        const courseId = String(test.course._id);
        if (!courseMap.has(courseId)) {
            courseMap.set(courseId, {
                _id: courseId,
                title: test.course.title,
                testCount: 0,
            });
        }
        courseMap.get(courseId).testCount += 1;
    }

    return ok({ success: true, data: Array.from(courseMap.values()) });
}

// --- GET /api/quiz-game/tests/:courseId ------------------------------------

async function getQuizTests(courseId) {
    requireUser();

    const tests = await fetchRows(
        supabase.from('tests')
            .select('_id, title, totalMarks, questions')
            .eq('course', courseId)
            .eq('isActive', true)
            .order('createdAt', { ascending: false })
    );

    return ok({
        success: true,
        data: tests
            .map((t) => ({
                _id: t._id,
                title: t.title,
                totalMarks: t.totalMarks,
                questionCount: (t.questions || []).length,
            }))
            .filter((t) => t.questionCount > 0),
    });
}

// --- POST /api/quiz-game/create --------------------------------------------

async function createQuizGame(testId, mode) {
    const user = requireUser();
    if (!testId) throw fail('Test is required', 400);
    const isSolo = mode === 'solo';

    // Pehle koi purana waiting/active game nahi hona chahiye
    const waiting = await fetchRows(
        supabase.from('quizgames').select('*').in('status', ['waiting', 'active'])
            .order('createdAt', { ascending: false }).limit(200)
    );
    const existing = waiting.find((g) =>
        (Array.isArray(g.players) ? g.players : []).some((p) => String(p?.user) === user._id)
    );
    if (existing) {
        return ok({ success: true, data: presentGame(existing, user._id), resumed: true });
    }

    const tests = await fetchRows(
        supabase.from('tests').select('_id, title, course, questions').eq('_id', testId).limit(1)
    );
    const test = tests[0];
    if (!test || !(test.questions || []).length) {
        throw fail('Test not found or has no questions', 404);
    }

    const me = await loadMe(user._id);
    const questions = pickRandomQuestions(test.questions, GAME_QUESTION_COUNT);

    const row = {
        _id: newId(),
        course: test.course,
        test: test._id,
        testTitle: test.title,
        questions,
        mode: isSolo ? 'solo' : 'duel',
        status: isSolo ? 'active' : 'waiting',
        players: [
            {
                user: user._id,
                role: me.role || 'student',
                name: me.name || '',
                photo: me.photo || '',
                joinedAt: nowISO(),
                answers: {},
                score: 0,
                finished: false,
                reveal: [],
            },
        ],
        winner: null,
        isTie: false,
        createdAt: nowISO(),
    };

    const created = await mutate(supabase.from('quizgames').insert(row).select());

    // Solo practice sends no notification; duel → sab ko challenge toast
    // (old route side-effect). hostId se sender apna challenge ignore karega.
    if (!isSolo) {
        broadcast('quiz_challenge', {
            gameId: String(created[0]._id),
            hostId: user._id,
            hostName: me.name || '',
            testTitle: test.title,
        });
    }

    return ok({ success: true, data: presentGame(created[0], user._id) }, 201);
}

// --- POST /api/quiz-game/:id/join ------------------------------------------

async function joinQuizGame(gameId) {
    const user = requireUser();

    const game = await fetchOne(
        supabase.from('quizgames').select('*').eq('_id', gameId).limit(1),
        'Game not found'
    );

    if (game.status === 'ended') throw fail('This game has already ended', 400);

    const players = Array.isArray(game.players) ? [...game.players] : [];
    if (players.some((p) => String(p?.user) === String(user._id))) {
        return ok({ success: true, data: presentGame(game, user._id), resumed: true });
    }

    if (game.status !== 'waiting' || players.length >= 2) {
        throw fail('This room is already full', 400);
    }

    const me = await loadMe(user._id);
    players.push({
        user: user._id,
        role: me.role || 'student',
        name: me.name || '',
        photo: me.photo || '',
        joinedAt: nowISO(),
        answers: {},
        score: 0,
        finished: false,
        reveal: [],
    });

    const updated = await mutate(
        supabase.from('quizgames')
            .update({ players, status: 'active', startedAt: nowISO() })
            .eq('_id', gameId)
            .select()
    );

    // Challenge toasts dismiss karo jab koi opponent join kar le (old route).
    broadcast('quiz_challenge_closed', { gameId: String(gameId) });

    return ok({ success: true, data: presentGame(updated[0], user._id) });
}

// --- POST /api/quiz-game/:id/answer ----------------------------------------

async function answerQuizQuestion(gameId, questionIndex, selectedOption) {
    const user = requireUser();

    const game = await fetchOne(
        supabase.from('quizgames').select('*').eq('_id', gameId).limit(1),
        'Game not found'
    );
    if (game.status !== 'active') throw fail('Game is not active', 400);

    const players = Array.isArray(game.players) ? game.players : [];
    const playerIndex = players.findIndex((p) => String(p?.user) === String(user._id));
    if (playerIndex === -1) throw fail('You are not in this game', 403);

    const idx = Number(questionIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= (game.questions || []).length) {
        throw fail('Invalid question', 400);
    }

    const player = players[playerIndex];
    const answers = { ...(player.answers || {}) };
    if (Object.prototype.hasOwnProperty.call(answers, String(idx))) {
        return ok({ success: true, data: presentGame(game, user._id) });
    }

    answers[String(idx)] = Number(selectedOption);
    const nextPlayers = players.map((p, i) => (i === playerIndex ? { ...p, answers } : p));
    // All players answered this question? (route checked AFTER its own write)
    const allAnswered =
        nextPlayers.length > 0 &&
        nextPlayers.every(
            (p) => p && Object.prototype.hasOwnProperty.call(p.answers || {}, String(idx))
        );

    const updated = await mutate(
        supabase.from('quizgames').update({ players: nextPlayers }).eq('_id', gameId).select()
    );

    // NOTE: socket 'quiz_game_next' / 'quiz_game_opponent_answered' skipped
    // (see header) — `allAnswered` is returned so the caller can advance.
    return ok({ success: true, data: presentGame(updated[0], user._id), allAnswered });
}

// --- POST /api/quiz-game/:id/finish ----------------------------------------

async function finishQuizGame(gameId) {
    const user = requireUser();

    const raw = await fetchOne(
        supabase.from('quizgames').select('*').eq('_id', gameId).limit(1),
        'Game not found'
    );

    if (raw.status === 'ended') {
        return ok({ success: true, data: presentGame(raw, user._id) });
    }

    const game = await hydrateGame(raw);
    const questions = Array.isArray(game.questions) ? game.questions : [];
    const players = Array.isArray(game.players) ? game.players : [];

    // Scores compute + reveal build
    let best = { score: -1, userId: null, count: 0 };
    const scores = players.map((p) => {
        let score = 0;
        const reveal = questions.map((q, idx) => {
            const stored = p.answers ? p.answers[String(idx)] : undefined;
            const selected =
                stored === undefined || stored === null ? undefined : Number(stored);
            const correct = selected !== undefined && selected === q.correctOption;
            if (correct) score += 1;
            return {
                questionIndex: idx,
                correct,
                selected: selected ?? null,
                correctOption: q.correctOption,
            };
        });
        return {
            ...p,
            score,
            reveal,
            finished: true,
            finishedAt: p.finishedAt || nowISO(),
        };
    });

    scores.forEach((p) => {
        const uid = String(p.user ?? '');
        if (p.score > best.score) best = { score: p.score, userId: uid, count: 1 };
        else if (p.score === best.score) best.count += 1;
    });

    const isTie = best.count > 1;
    const winner = isTie ? null : best.userId;
    const endedAt = nowISO();

    // Atomic claim — double finish par sirf ek caller stats count kare
    const claimedRows = await mutate(
        supabase.from('quizgames')
            .update({ players: scores, isTie, winner, status: 'ended', endedAt })
            .eq('_id', gameId)
            .neq('status', 'ended')
            .select()
    );
    const claimed = claimedRows[0] || null;

    if (claimed) {
        // Lifetime stats User par persist karo — leaderboard chalti rahe
        // chahe QuizGame docs delete bhi ho jayein.
        const uids = [...new Set(scores.map((p) => String(p.user)).filter((u) => u && u !== 'null'))];
        if (uids.length) {
            const userRows = await fetchRows(
                supabase.from('users').select('_id, quizScore, quizGames, quizWins').in('_id', uids)
            );
            const scoreByUser = new Map(scores.map((p) => [String(p.user), p.score || 0]));
            for (const u of userRows) {
                const isWinner = !claimed.isTie && String(claimed.winner) === String(u._id);
                await mutate(
                    supabase.from('users')
                        .update({
                            quizScore: (Number(u.quizScore) || 0) + (scoreByUser.get(String(u._id)) || 0),
                            quizGames: (Number(u.quizGames) || 0) + 1,
                            quizWins: (Number(u.quizWins) || 0) + (isWinner ? 1 : 0),
                            updatedAt: nowISO(),
                        })
                        .eq('_id', u._id)
                );
            }
        }
    }

    const finalGame = claimed || (await fetchOne(
        supabase.from('quizgames').select('*').eq('_id', gameId).limit(1),
        'Game not found'
    ));

    // NOTE: socket 'quiz_game_ended' skipped (see header).
    return ok({ success: true, data: presentGame(finalGame, user._id) });
}

// --- GET /api/quiz-game/:id -------------------------------------------------

async function getQuizGame(gameId) {
    const user = requireUser();

    const game = await fetchOne(
        supabase.from('quizgames').select('*').eq('_id', gameId).limit(1),
        'Game not found'
    );
    const hydrated = await hydrateGame(game);
    return ok({ success: true, data: presentGame(hydrated, user._id) });
}

// --- GET /api/quiz-game/open ------------------------------------------------

async function getOpenQuizGames() {
    const user = requireUser();

    const since = new Date(Date.now() - WAITING_TIMEOUT_MS).toISOString();
    const games = await fetchRows(
        supabase.from('quizgames').select('*')
            .eq('status', 'waiting')
            .gte('createdAt', since)
            .order('createdAt', { ascending: false })
            .limit(20)
    );

    const hydrated = await Promise.all(games.map((g) => hydrateGame(g)));

    return ok({
        success: true,
        data: hydrated
            .map((g) => {
                const players = Array.isArray(g.players) ? g.players : [];
                const first = players[0];
                return {
                    _id: g._id,
                    testTitle: g.testTitle,
                    createdAt: g.createdAt,
                    host: first
                        ? {
                            _id: String(first.user?._id || first.user || ''),
                            name: first.user?.name || first.name,
                            photo: first.user?.photo || first.photo,
                        }
                        : null,
                };
            })
            .filter((g) => g.host && String(g.host._id) !== String(user._id)),
    });
}

// --- GET /api/quiz-game/my/history -----------------------------------------

async function getMyQuizHistory() {
    const user = requireUser();

    // Prefer jsonb containment (`players @> [{"user":"<id>"}]`); fall back to a
    // client-side filter if the operator is unavailable.
    let games;
    try {
        games = await fetchRows(
            supabase.from('quizgames').select('*')
                .eq('status', 'ended')
                .contains('players', JSON.stringify([{ user: user._id }]))
                .order('endedAt', { ascending: false })
                .limit(10)
        );
    } catch {
        const all = await fetchRows(
            supabase.from('quizgames').select('*')
                .eq('status', 'ended')
                .order('endedAt', { ascending: false })
                .limit(200)
        );
        games = all
            .filter((g) =>
                (Array.isArray(g.players) ? g.players : []).some(
                    (p) => String(p?.user) === String(user._id)
                )
            )
            .slice(0, 10);
    }

    return ok({
        success: true,
        data: games.map((g) => {
            const players = Array.isArray(g.players) ? g.players : [];
            const mine = players.find((p) => String(p?.user) === String(user._id));
            const opponent = players.find((p) => String(p?.user) !== String(user._id));
            return {
                _id: g._id,
                testTitle: g.testTitle,
                isTie: g.isTie,
                winner: g.winner,
                endedAt: g.endedAt,
                myScore: mine?.score ?? 0,
                opponentScore: opponent?.score ?? 0,
            };
        }),
    });
}

// --- GET /api/quiz-game/leaderboard ----------------------------------------

async function getQuizLeaderboard() {
    requireUser();

    const users = await fetchRows(
        supabase.from('users')
            .select('_id, name, email, photo, quizScore, quizWins, quizGames')
            .gt('quizGames', 0)
            .order('quizWins', { ascending: false })
            .order('quizScore', { ascending: false })
            .limit(50)
    );

    // Same email ke duplicate accounts dedupe karo (jaisa Tip to Play karta hai)
    const seen = new Map();
    for (const u of users) {
        const key = (u.email || String(u._id)).toLowerCase();
        if (seen.has(key)) continue;
        const games = u.quizGames || 0;
        const totalScore = u.quizScore || 0;
        seen.set(key, {
            _id: u._id,
            name: u.name,
            photo: u.photo || '',
            wins: u.quizWins || 0,
            totalScore,
            games,
            avgScore: games ? Math.round((totalScore / games) * 10) / 10 : 0,
        });
    }

    return ok({ success: true, data: Array.from(seen.values()).slice(0, 10) });
}

export const quizGameAPI = {
    getSummary: getQuizSummary,
    getTests: getQuizTests,
    create: createQuizGame,
    join: joinQuizGame,
    answer: answerQuizQuestion,
    finish: finishQuizGame,
    get: getQuizGame,
    getOpen: getOpenQuizGames,
    getMyHistory: getMyQuizHistory,
    getLeaderboard: getQuizLeaderboard,
};
