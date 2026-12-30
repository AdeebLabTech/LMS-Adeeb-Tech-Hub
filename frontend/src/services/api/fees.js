/**
 * Supabase-backed implementation of the `feeAPI` contract from
 * `frontend/src/services/api.js` (→ old backend/routes/fees.js).
 *
 * Every method keeps the exact name/signature of the axios client and returns
 * the exact `res.data` payload the old Express routes returned (via ok()/run()),
 * or an axios-like error (`err.response.data.message`) built with fail().
 *
 * Server-side concerns reproduced client-side:
 *   - `protect`                          → requireUser()
 *   - `authorize('student', 'intern')`   → requireRole()
 *   - `requireScreenAccess('fee_verification')` → screen-assignment lookup
 *   - `requireFeeReadAccess`             → admin / teacher-with-screen lookup
 *   - mongoose `.populate()`             → batched user/course fetches (picked
 *                                          fields only, same field lists)
 *   - `Fee#updateStatus()`               → updateStatus() (same totals math)
 *   - `Enrollment#installments` sync     → same index/number mapping
 *   - PKT overdue helpers                → getPakistanDateKey/getDueDateKey/
 *                                          isInstallmentOverdue (verbatim ports)
 *   - `Counter.getNextRollNo()`          → counters table increment (client-side,
 *                                          non-atomic — see note in verify)
 *   - receipt screenshot                 → uploadFile() → public URL stored in
 *                                          `installments[].receiptUrl`
 *
 * NOT reproducible from the browser (silently skipped, old server only):
 *   - socket.io emits (`fee_submitted`, `fee_updated`, browser notifications)
 *   - web-push `sendPushNotification`
 *   - the daily cron (scripts/generateInstallments.js) that appends monthly
 *     installments + flips enrollments/fees to `overdue` — unchanged, still a
 *     server concern; only GET /my's inline auto-repair is ported here.
 */

import { supabase } from '../../utils/supabase';
import {
    ok,
    fail,
    run,
    runOne,
    runCount,
    attachRefs,
    requireUser,
    uploadFile,
    deleteFile,
    newId,
    nowISO,
    str,
} from './_client';
import { notifyRooms, broadcast } from './_notify';

// ---------------------------------------------------------------------------
// Access-control middleware (backend/middleware/auth.js + screenAccess.js)
// ---------------------------------------------------------------------------

function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(`Role '${user.role}' is not authorized to access this resource`, 403);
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
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!data.length) {
        throw fail('You do not have access to this screen. Contact admin.', 403);
    }
}

/** routes/fees.js requireFeeReadAccess — read-only fee lists for management screens. */
async function requireFeeReadAccess(user) {
    if (user.role === 'admin') return;
    if (user.role !== 'teacher') throw fail('Access denied.', 403);
    const screens = [
        'fee_verification',
        'student_management',
        'teacher_management',
        'intern_management',
        'course_management',
    ];
    const { data, error } = await supabase
        .from('teacherscreenassignments')
        .select('_id')
        .eq('teacher', str(user._id))
        .in('screenId', screens)
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!data.length) {
        throw fail('You do not have access to fee data. Contact admin.', 403);
    }
}

// ---------------------------------------------------------------------------
// Date helpers (verbatim ports of the inline helpers in routes/fees.js)
// ---------------------------------------------------------------------------

const getPakistanDateKey = (date = new Date()) =>
    new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(date);

const getDueDateKey = (dueDate) => {
    const date = new Date(dueDate);
    if (Number.isNaN(date.getTime())) return null;
    return [
        date.getUTCFullYear(),
        String(date.getUTCMonth() + 1).padStart(2, '0'),
        String(date.getUTCDate()).padStart(2, '0'),
    ].join('-');
};

const isInstallmentOverdue = (installment, todayKey = getPakistanDateKey()) => {
    if (['verified', 'paid'].includes(installment?.status)) return false;
    const dueDateKey = getDueDateKey(installment?.dueDate);
    return Boolean(dueDateKey && dueDateKey < todayKey);
};

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Populate helpers (mongoose .populate() replicas — batched, field-picked)
// ---------------------------------------------------------------------------

const USER_POP_FIELDS = [
    'name', 'email', 'rollNo', 'photo', 'phone',
    'guardianName', 'guardianRelation', 'guardianPhone', 'guardianOccupation',
];
const COURSE_MY_FIELDS = ['title', 'fee', 'duration', 'city', 'location', 'targetAudience'];
const COURSE_ADMIN_FIELDS = ['title', 'fee', 'city', 'location', 'targetAudience'];
const COURSE_ACCESS_FIELDS = ['title', 'targetAudience'];

const TABLE_FOR_FIELD = { user: 'users', course: 'courses' };

const pick = (obj, fields) => {
    if (!obj) return obj;
    const out = { _id: obj._id };
    for (const f of fields) if (obj[f] !== undefined) out[f] = obj[f];
    return out;
};

/**
 * attachRefs() + field trimming, i.e. `populate('user', 'a b c')`.
 *   await attachPicked(fees, { user: USER_POP_FIELDS, course: COURSE_ADMIN_FIELDS });
 */
async function attachPicked(rows, fieldsSpec) {
    const spec = {};
    for (const field of Object.keys(fieldsSpec)) spec[field] = TABLE_FOR_FIELD[field];
    await attachRefs(rows, spec);

    const list = Array.isArray(rows) ? rows : [rows];
    for (const row of list) {
        if (!row) continue;
        for (const [field, fields] of Object.entries(fieldsSpec)) {
            if (row[field]) row[field] = pick(row[field], fields);
        }
    }
    return rows;
}

// ---------------------------------------------------------------------------
// Row helpers
// ---------------------------------------------------------------------------

async function fetchFeeById(id, notFoundMessage = 'Fee not found') {
    const { data } = await runOne(
        supabase.from('fees').select('*').eq('_id', str(id)).limit(1),
        notFoundMessage
    );
    return data;
}

async function fetchFeeByUserCourse(userId, courseId) {
    const { data, error } = await supabase
        .from('fees')
        .select('*')
        .eq('user', str(userId))
        .eq('course', str(courseId))
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0] || null;
}

async function findEnrollment(userId, courseId) {
    const { data, error } = await supabase
        .from('enrollments')
        .select('*')
        .eq('user', str(userId))
        .eq('course', str(courseId))
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0] || null;
}

async function deleteRow(table, id) {
    const { error } = await supabase.from(table).delete().eq('_id', str(id));
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
}

/** `fee.save()` — persists the fee columns this module mutates. */
async function saveFee(fee) {
    fee.updatedAt = nowISO();
    const payload = {
        installments: fee.installments ?? [],
        paidAmount: fee.paidAmount ?? 0,
        status: fee.status ?? 'pending',
        rollNoAssigned: Boolean(fee.rollNoAssigned),
        planCleared: Boolean(fee.planCleared),
        updatedAt: fee.updatedAt,
    };
    const { data, error } = await supabase
        .from('fees')
        .update(payload)
        .eq('_id', str(fee._id))
        .select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    // Only copy back the managed columns — never clobber populated `user`/`course` refs.
    if (data?.[0]) {
        fee.installments = data[0].installments ?? fee.installments;
        fee.paidAmount = data[0].paidAmount;
        fee.status = data[0].status;
        fee.rollNoAssigned = data[0].rollNoAssigned;
        fee.planCleared = data[0].planCleared;
        fee.updatedAt = data[0].updatedAt;
    }
    return fee;
}

/** `enrollment.save()` — persists the enrollment columns this module mutates. */
async function saveEnrollment(enrollment) {
    enrollment.updatedAt = nowISO();
    const payload = {
        installments: enrollment.installments ?? [],
        enrollmentDate: enrollment.enrollmentDate ?? null,
        status: enrollment.status ?? 'pending',
        isActive: Boolean(enrollment.isActive),
        feeStatus: enrollment.feeStatus ?? 'pending',
        updatedAt: enrollment.updatedAt,
    };
    const { data, error } = await supabase
        .from('enrollments')
        .update(payload)
        .eq('_id', str(enrollment._id))
        .select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (data?.[0]) {
        enrollment.installments = data[0].installments ?? enrollment.installments;
        enrollment.enrollmentDate = data[0].enrollmentDate;
        enrollment.status = data[0].status;
        enrollment.isActive = data[0].isActive;
        enrollment.feeStatus = data[0].feeStatus;
        enrollment.updatedAt = data[0].updatedAt;
    }
    return enrollment;
}

/**
 * models/Fee.js feeSchema.methods.updateStatus — same math, verbatim:
 * paidAmount = Σ verified installments; pending / partial / verified by totalFee.
 */
function updateStatus(fee) {
    const verifiedInstallments = (fee.installments || []).filter((i) => i.status === 'verified');
    fee.paidAmount = verifiedInstallments.reduce((sum, i) => sum + (Number(i.amount) || 0), 0);

    if (fee.paidAmount === 0) {
        fee.status = 'pending';
    } else if (fee.paidAmount < fee.totalFee) {
        fee.status = 'partial';
    } else if (fee.paidAmount >= fee.totalFee) {
        fee.status = 'verified';
    }
}

/** models/Counter.js statics.getNextRollNo — increments the `rollNo` counter.
 *  NOTE: read-then-write instead of Mongo's atomic $inc; concurrent first
 *  verifications could race (old backend was atomic). */
async function getNextRollNo() {
    const { data, error } = await supabase
        .from('counters')
        .select('*')
        .eq('name', 'rollNo')
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    const next = (data?.[0]?.value ?? 0) + 1;

    if (data?.length) {
        const { error: updErr } = await supabase
            .from('counters')
            .update({ value: next })
            .eq('_id', str(data[0]._id));
        if (updErr) throw fail(updErr.message || 'Database request failed', updErr.status || 400, { code: updErr.code });
    } else {
        const { error: insErr } = await supabase
            .from('counters')
            .insert({ _id: newId(), name: 'rollNo', value: next });
        if (insErr) throw fail(insErr.message || 'Database request failed', insErr.status || 400, { code: insErr.code });
    }

    return String(next).padStart(4, '0');
}

/** routes/fees.js markUserOldWhenNoEnrollmentsRemain */
async function markUserOldWhenNoEnrollmentsRemain(userId) {
    const { count } = await runCount(
        supabase.from('enrollments').select('*', { count: 'exact', head: true }).eq('user', str(userId))
    );
    if (!count) {
        const { error } = await supabase
            .from('users')
            .update({ registeredOld: true, updatedAt: nowISO() })
            .eq('_id', str(userId));
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
}

/** Remove a receipt image from storage (old code destroyed the Cloudinary asset). */
async function removeReceiptImage(receiptUrl) {
    if (!receiptUrl) return;
    try {
        await deleteFile(receiptUrl);
    } catch (e) {
        console.error('Failed to delete receipt image:', e);
    }
}

// ---------------------------------------------------------------------------
// feeAPI — frontend/src/services/api.js contract
// ---------------------------------------------------------------------------

export const feeAPI = {
    /**
     * GET /api/fees/my → { success, data: fees[] } (course populated)
     * Includes the route's inline auto-repair that creates a default pending
     * installment when a fee has none (skipped when planCleared).
     */
    getMy: async () => {
        const user = requireUser();

        const { data: fees } = await run(
            supabase
                .from('fees')
                .select('*')
                .eq('user', str(user._id))
                .order('createdAt', { ascending: false })
        );

        await attachPicked(fees, { course: COURSE_MY_FIELDS });

        for (const fee of fees) {
            // Skip auto-repair when admin manually cleared the plan, otherwise a
            // deleted challan would reappear on the student's next fetch.
            if (!fee.planCleared && (!fee.installments || fee.installments.length === 0)) {
                const amount = fee.totalFee > 0 ? fee.totalFee : (fee.course?.fee || 0);
                if (amount > 0) {
                    fee.installments = [{
                        _id: newId(),
                        amount: Number(amount),
                        dueDate: nowISO(), // Due today
                        status: 'pending',
                    }];
                    await saveFee(fee);
                }
            }
        }

        // (route refetches after repairs; the in-memory rows are equivalent)
        return ok({ success: true, data: fees });
    },

    /**
     * GET /api/fees/access-status (student/intern)
     * → { success, hasOverdue, canAccessCourseData, overdueInstallment }
     */
    getAccessStatus: async () => {
        const user = requireUser();
        requireRole(user, 'student', 'intern');

        const [{ data: fees }, { data: enrollments, error: enrErr }] = await Promise.all([
            run(supabase.from('fees').select('*').eq('user', str(user._id))),
            supabase
                .from('enrollments')
                .select('course')
                .eq('user', str(user._id))
                // Enrollment.find({ status: { $nin: ['completed'] } }) — NULL status
                // also matches $nin in Mongo, hence the explicit or().
                .or('status.neq.completed,status.is.null'),
        ]);
        if (enrErr) throw fail(enrErr.message || 'Database request failed', enrErr.status || 400, { code: enrErr.code });

        await attachPicked(fees, { course: COURSE_ACCESS_FIELDS });

        const enrolledCourseIds = new Set((enrollments || []).map((e) => String(e.course)));
        const todayKey = getPakistanDateKey();
        let overdueInstallment = null;

        for (const fee of fees) {
            const courseId = String(fee.course?._id || fee.course || '');
            if (!enrolledCourseIds.has(courseId)) continue;

            const installmentIndex = (fee.installments || []).findIndex((installment) =>
                isInstallmentOverdue(installment, todayKey)
            );

            if (installmentIndex >= 0) {
                const installment = fee.installments[installmentIndex];
                overdueInstallment = {
                    feeId: fee._id,
                    courseId,
                    courseTitle:
                        fee.course?.title ||
                        (user.role === 'intern' ? 'Enrolled skill' : 'Enrolled course'),
                    installmentNumber: installmentIndex + 1,
                    amount: installment.amount,
                    dueDate: installment.dueDate,
                    status: installment.status,
                };
                break;
            }
        }

        return ok({
            success: true,
            hasOverdue: Boolean(overdueInstallment),
            canAccessCourseData: !overdueInstallment,
            overdueInstallment,
        });
    },

    /**
     * GET /api/fees/pending (admin / fee-read screens)
     * → { success, data: fees[] } — ALL fees, frontend filters `submitted`.
     */
    getPending: async () => {
        const user = requireUser();
        await requireFeeReadAccess(user);

        const { data: fees } = await run(
            supabase.from('fees').select('*').order('updatedAt', { ascending: false })
        );
        await attachPicked(fees, { user: USER_POP_FIELDS, course: COURSE_ADMIN_FIELDS });
        return ok({ success: true, data: fees });
    },

    /**
     * GET /api/fees/all (admin / fee-read screens)
     * → { success, data: fees[] }
     */
    getAll: async () => {
        const user = requireUser();
        await requireFeeReadAccess(user);

        const { data: fees } = await run(
            supabase.from('fees').select('*').order('createdAt', { ascending: false })
        );
        await attachPicked(fees, { user: USER_POP_FIELDS, course: COURSE_ADMIN_FIELDS });
        return ok({ success: true, data: fees });
    },

    /**
     * GET /api/fees/user/:userId (admin / fee-read screens)
     * → { success, data: fees[] }
     */
    getUserFees: async (userId) => {
        const user = requireUser();
        await requireFeeReadAccess(user);

        const { data: fees } = await run(
            supabase
                .from('fees')
                .select('*')
                .eq('user', str(userId))
                .order('createdAt', { ascending: false })
        );
        await attachPicked(fees, { user: USER_POP_FIELDS, course: COURSE_ADMIN_FIELDS });
        return ok({ success: true, data: fees });
    },

    /**
     * GET /api/fees/check-status/:courseId
     * → { success, hasOverdue, canSubmit, overdueInstallment }
     */
    checkStatus: async (courseId) => {
        const user = requireUser();

        const fee = await fetchFeeByUserCourse(user._id, courseId);

        if (!fee || !fee.installments || fee.installments.length === 0) {
            return ok({ success: true, hasOverdue: false, canSubmit: true });
        }

        const todayKey = getPakistanDateKey();
        let hasOverdue = false;
        let overdueInstallment = null;

        for (const inst of fee.installments) {
            if (isInstallmentOverdue(inst, todayKey)) {
                const dueDateKey = getDueDateKey(inst.dueDate);
                const daysPastDue = Math.max(
                    1,
                    Math.floor(
                        (new Date(`${todayKey}T00:00:00Z`) - new Date(`${dueDateKey}T00:00:00Z`)) / DAY_MS
                    )
                );
                hasOverdue = true;
                overdueInstallment = {
                    installmentNumber: fee.installments.indexOf(inst) + 1,
                    amount: inst.amount,
                    dueDate: inst.dueDate,
                    daysPastDue,
                };
                break;
            }
        }

        return ok({
            success: true,
            hasOverdue,
            canSubmit: !hasOverdue,
            overdueInstallment,
        });
    },

    /**
     * POST /api/fees/:id/pay (multipart: `receipt` file + installmentId, slipId)
     * → { success, fee }
     */
    pay: async (feeId, formData) => {
        const user = requireUser();

        const fee = await fetchFeeById(feeId, 'Fee record not found');

        // Check if user owns this fee
        if (String(fee.user) !== String(user._id)) {
            throw fail('Not authorized', 403);
        }

        const get = (key) =>
            typeof formData?.get === 'function' ? formData.get(key) : formData?.[key];
        const installmentId = get('installmentId');
        const slipId = get('slipId');
        const receipt = get('receipt');

        const installment = (fee.installments || []).find(
            (i) => String(i._id) === String(installmentId)
        );
        if (!installment) throw fail('Installment not found', 404);

        if (
            installment.status !== 'pending' &&
            installment.status !== 'rejected' &&
            installment.status !== 'overdue'
        ) {
            throw fail('Installment is not in a payable status', 400);
        }

        // Update the installment exactly like the direct Mongoose modification.
        if (slipId !== undefined && slipId !== null) installment.slipId = String(slipId);
        if (receipt) {
            // uploadReceipt.single('receipt') → Cloudinary URL in receiptUrl
            const { data: uploaded } = await uploadFile(
                `fees/${feeId}/${installmentId}/${receipt.name || 'receipt'}`,
                receipt
            );
            installment.receiptUrl = uploaded.url;
        }
        installment.status = 'submitted';
        installment.paidAt = nowISO();

        await saveFee(fee);

        // Admin Fee Verification screen ko live refresh (old route side-effect).
        broadcast('fee_submitted', {});

        return ok({ success: true, fee });
    },

    /**
     * PUT /api/fees/:feeId/installments/:installmentId/verify (admin)
     * → { success, fee, message: 'Payment verified successfully' }
     * Reproduces: totals recompute, roll-number assignment on first payment,
     * enrollment activation + embedded-installment sync.
     */
    verify: async (feeId, installmentId) => {
        const user = requireUser();
        await requireScreenAccess(user, 'fee_verification');

        const fee = await fetchFeeById(feeId, 'Fee not found');

        const installment = (fee.installments || []).find(
            (i) => String(i._id) === String(installmentId)
        );
        if (!installment) throw fail('Installment not found', 404);

        // Verify installment
        installment.status = 'verified';
        installment.verifiedBy = str(user._id);
        installment.verifiedAt = nowISO();

        // Receipt image stays in storage so admin can view the slip later.

        // Update fee status (paidAmount/status recompute)
        updateStatus(fee);

        // Assign roll number on first-ever verification
        if (!fee.rollNoAssigned) {
            const { data: users, error: uErr } = await supabase
                .from('users')
                .select('_id, rollNo')
                .eq('_id', str(fee.user))
                .limit(1);
            if (uErr) throw fail(uErr.message || 'Database request failed', uErr.status || 400, { code: uErr.code });

            const targetUser = users?.[0];
            if (targetUser && !targetUser.rollNo) {
                const rollNo = await getNextRollNo();
                const { error: ruErr } = await supabase
                    .from('users')
                    .update({ rollNo, updatedAt: nowISO() })
                    .eq('_id', str(targetUser._id));
                if (ruErr) throw fail(ruErr.message || 'Database request failed', ruErr.status || 400, { code: ruErr.code });
                console.log(
                    `Fallback: Assigned roll number ${rollNo} to user ${targetUser._id} during fee verification`
                );
            }
            fee.rollNoAssigned = true;
        }

        // ALWAYS ensure enrollment is active when any installment is verified,
        // and sync the embedded installments so frontend checks work correctly.
        const updatedEnrollment = await findEnrollment(fee.user, fee.course);
        if (updatedEnrollment) {
            const instIndex = (fee.installments || []).findIndex(
                (i) => String(i._id) === String(installmentId)
            );
            const eInstallments = Array.isArray(updatedEnrollment.installments)
                ? updatedEnrollment.installments
                : [];

            if (instIndex >= 0 && eInstallments[instIndex]) {
                eInstallments[instIndex] = { ...eInstallments[instIndex], status: 'verified' };
                updatedEnrollment.installments = eInstallments;
            } else if (instIndex === 0) {
                // Ensure at least first installment is reflected
                if (eInstallments.length === 0) {
                    updatedEnrollment.installments = [{
                        installmentNumber: 1,
                        amount: installment.amount,
                        dueDate: installment.dueDate,
                        status: 'verified',
                    }];
                } else {
                    eInstallments[0] = { ...eInstallments[0], status: 'verified' };
                    updatedEnrollment.installments = eInstallments;
                }
            }

            if (!updatedEnrollment.enrollmentDate) {
                updatedEnrollment.enrollmentDate = nowISO();
                // Increment course enrolled count on first verification
                const { data: courseRows, error: cErr } = await supabase
                    .from('courses')
                    .select('_id, enrolledCount')
                    .eq('_id', str(fee.course))
                    .limit(1);
                if (cErr) throw fail(cErr.message || 'Database request failed', cErr.status || 400, { code: cErr.code });
                if (courseRows?.length) {
                    const { error: incErr } = await supabase
                        .from('courses')
                        .update({ enrolledCount: (courseRows[0].enrolledCount ?? 0) + 1 })
                        .eq('_id', str(courseRows[0]._id));
                    if (incErr) throw fail(incErr.message || 'Database request failed', incErr.status || 400, { code: incErr.code });
                }
            }

            updatedEnrollment.status = 'enrolled';
            // Force active instantly upon any admin verification (route calls
            // updateActiveStatus() then overrides with true — same end state).
            updatedEnrollment.isActive = true;
            updatedEnrollment.feeStatus = fee.status === 'verified' ? 'verified' : 'partial';

            await saveEnrollment(updatedEnrollment);
        }

        await saveFee(fee);

        // Student ko toast + fee refresh (old route side-effects).
        try {
            const { data: courseRows } = await supabase
                .from('courses')
                .select('title')
                .eq('_id', str(fee.course))
                .limit(1);
            const courseName = courseRows?.[0]?.title || 'your course';
            const instNumber = (fee.installments || []).findIndex(
                (i) => String(i._id) === String(installmentId)
            ) + 1;
            const studentId = str(fee.user);
            notifyRooms('new_browser_notification', [studentId], {
                title: 'Fee Payment Verified ✅',
                message: `Installment #${instNumber} for "${courseName}" (PKR ${Number(installment.amount || 0).toLocaleString()}) has been verified.`,
                url: '/student/fees',
            });
            notifyRooms('fee_updated', [studentId], {});
        } catch (err) {
            console.warn('fee notification failed:', err);
        }

        return ok({ success: true, fee, message: 'Payment verified successfully' });
    },

    /**
     * PUT /api/fees/:feeId/installments/:installmentId/reject (admin)
     * → { success, fee, message: 'Payment rejected. Student can now re-upload.' }
     */
    reject: async (feeId, installmentId) => {
        const user = requireUser();
        await requireScreenAccess(user, 'fee_verification');

        const fee = await fetchFeeById(feeId, 'Fee not found');

        const installment = (fee.installments || []).find(
            (i) => String(i._id) === String(installmentId)
        );
        if (!installment) throw fail('Installment not found', 404);

        // Update status
        installment.status = 'rejected';

        // Delete the stored receipt so the student must upload a fresh one.
        await removeReceiptImage(installment.receiptUrl);

        // Reset receipt fields so student can upload fresh
        installment.receiptUrl = null;
        installment.slipId = null;

        await saveFee(fee);

        // Sync with Enrollment model — the old route matched
        // `installments.installmentNumber: installment.installmentNumber || 1`
        // where the FEE subdoc has no installmentNumber → always #1.
        const enrollment = await findEnrollment(fee.user, fee.course);
        if (enrollment && Array.isArray(enrollment.installments)) {
            const targetNumber = installment.installmentNumber || 1;
            const target = enrollment.installments.find(
                (i) => (i?.installmentNumber || 1) === targetNumber
            );
            if (target) {
                target.status = 'pending';
                target.paymentProof = null;
                target.paidDate = null;
                await saveEnrollment(enrollment);
            }
        }

        // Student ko toast + fee refresh (old route side-effects).
        try {
            const studentId = str(fee.user);
            notifyRooms('fee_updated', [studentId], {});
            notifyRooms('new_browser_notification', [studentId], {
                title: 'Payment Rejected ❌',
                message: `Your payment was rejected. Please re-upload.`,
                url: '/student/fees',
            });
        } catch (err) {
            console.warn('fee notification failed:', err);
        }

        return ok({
            success: true,
            fee,
            message: 'Payment rejected. Student can now re-upload.',
        });
    },

    /**
     * POST /api/fees/:id/installments (admin)
     * body: { installments: [{ amount, dueDate, _id?, status? }] }
     * → { success, fee }
     */
    setInstallments: async (feeId, installments) => {
        const user = requireUser();
        await requireScreenAccess(user, 'fee_verification');

        if (!Array.isArray(installments)) {
            throw fail('Installments must be an array', 400);
        }

        const fee = await fetchFeeById(feeId, 'Fee not found');

        // Block installment creation if student is paused
        const enrollment = await findEnrollment(fee.user, fee.course);
        if (enrollment?.isPaused) {
            throw fail(
                'Student is currently paused. Resume the student before generating new installments.',
                400
            );
        }

        // Match by ID so an admin can remove an exact paid/submitted challan
        // without shifting or overwriting the remaining installment rows.
        const newInstallments = [];
        const existingById = new Map(
            (fee.installments || []).map((inst) => [String(inst._id), inst])
        );

        for (let i = 0; i < installments.length; i++) {
            const newInst = installments[i];
            const existing = newInst?._id ? existingById.get(String(newInst._id)) : null;

            if (existing && (existing.status === 'verified' || existing.status === 'submitted')) {
                // Preserve existing paid installment exactly as is
                newInstallments.push(existing);
            } else {
                // Ensure amount is a Number and dueDate exists (mongoose cast)
                const parsedAmount = Number(newInst?.amount) || 0;
                let parsedDueDate = null;
                if (newInst?.dueDate) {
                    const d = new Date(newInst.dueDate);
                    if (!Number.isNaN(d.getTime())) parsedDueDate = d.toISOString();
                }
                if (!parsedDueDate && existing?.dueDate) parsedDueDate = existing.dueDate;
                if (!parsedDueDate) {
                    // Default: i months from today (route: setMonth(getMonth() + i))
                    parsedDueDate = new Date(new Date().setMonth(new Date().getMonth() + i)).toISOString();
                }

                const entry = {
                    // mongoose auto-generates a fresh subdoc _id in this branch
                    _id: newId(),
                    amount: parsedAmount,
                    dueDate: parsedDueDate,
                    status: newInst?.status === 'verified' ? 'verified' : 'pending',
                };
                if (entry.status === 'verified') {
                    entry.verifiedBy = str(user._id);
                    entry.verifiedAt = nowISO();
                }
                newInstallments.push(entry);
            }
        }

        const previousHadUnpaid = (fee.installments || []).some(
            (inst) => inst.status !== 'verified' && inst.status !== 'paid'
        );
        fee.installments = newInstallments;

        // A manually saved plan with a pending month means auto-generation should
        // resume. If the admin removed every unpaid month, keep them deleted by
        // marking the plan as cleared so the daily job cannot recreate one.
        if (newInstallments.some((i) => i.status === 'pending')) {
            fee.planCleared = false;
        } else if (previousHadUnpaid) {
            fee.planCleared = true;
        }

        updateStatus(fee);
        await saveFee(fee);

        // Sync with Enrollment model if it exists (parallel-array shape)
        if (enrollment) {
            enrollment.installments = newInstallments.map((inst, index) => ({
                installmentNumber: index + 1,
                amount: inst.amount,
                dueDate: inst.dueDate,
                status: inst.status === 'verified' ? 'verified' : 'pending',
                paymentProof: inst.receiptUrl ?? null,
            }));
            if (newInstallments.some((i) => i.status === 'verified')) {
                enrollment.isActive = true;
                enrollment.status = 'enrolled';
            }
            await saveEnrollment(enrollment);
        }

        // (socket "Fee Challan Generated" notification — skipped)

        return ok({ success: true, fee });
    },

    /**
     * DELETE /api/fees/:id/installments/:installmentId (admin)
     * → { success, message, fee } or
     *   { success, message, fullyDeleted: true } when nothing remains unpaid.
     */
    deleteInstallment: async (feeId, installmentId) => {
        const user = requireUser();
        await requireScreenAccess(user, 'fee_verification');

        const fee = await fetchFeeById(feeId, 'Fee not found');

        const initialCount = (fee.installments || []).length;
        fee.installments = (fee.installments || []).filter(
            (inst) => String(inst._id) !== String(installmentId)
        );

        if (fee.installments.length === initialCount) {
            throw fail('Installment not found', 404);
        }

        // Check if no installments remain AND student never had a verified
        // payment — delete the entire fee record so the auto-repair in
        // GET /api/fees/my cannot recreate a pending installment.
        const hadVerifiedPayment = fee.installments.some((inst) => inst.status === 'verified');
        if (fee.installments.length === 0 && !hadVerifiedPayment) {
            console.log(
                `[FEE] No installments remain and student never paid. Deleting Fee ${fee._id} and enrollment.`
            );
            const enrollmentId = await enrollmentIdFor(fee);
            if (enrollmentId) await deleteRow('enrollments', enrollmentId);
            await deleteRow('fees', fee._id);
            await markUserOldWhenNoEnrollmentsRemain(fee.user);
            return ok({
                success: true,
                message: 'Fee challan deleted. Student can re-register for the course.',
                fullyDeleted: true,
            });
        }

        // If no unpaid installment is left, mark the plan as manually cleared so
        // the daily generation job cannot recreate the deleted challan.
        if (!fee.installments.some((inst) => inst.status !== 'verified' && inst.status !== 'paid')) {
            fee.planCleared = true;
        }
        updateStatus(fee);
        await saveFee(fee);

        // Sync remaining installments with Enrollment model
        const enrollment = await findEnrollment(fee.user, fee.course);
        if (enrollment) {
            enrollment.installments = fee.installments.map((inst, index) => ({
                installmentNumber: index + 1,
                amount: inst.amount,
                dueDate: inst.dueDate,
                status: inst.status === 'verified' ? 'verified' : 'pending',
                paymentProof: inst.receiptUrl ?? null,
            }));
            await saveEnrollment(enrollment);
        }

        return ok({ success: true, message: 'Installment deleted successfully', fee });
    },

    /**
     * DELETE /api/fees/:id (admin)
     * → { success, message: 'Fee Record and Enrollment removed. User moved to
     *    Registered (Old) when no enrollments remain.' }
     */
    delete: async (id) => {
        const user = requireUser();
        await requireScreenAccess(user, 'fee_verification');

        const fee = await fetchFeeById(id, 'Fee not found');

        // Cleanup associated receipt images
        for (const inst of fee.installments || []) {
            if (inst.receiptUrl) {
                console.log(`Deleting image for installment ${inst._id}:`, inst.receiptUrl);
                await removeReceiptImage(inst.receiptUrl);
            }
        }

        // Delete associated enrollment
        console.log(`[FEE DELETE] Deleting associated enrollment for User ${fee.user} and Course ${fee.course}`);
        const enrollmentId = await enrollmentIdFor(fee);
        if (enrollmentId) await deleteRow('enrollments', enrollmentId);

        await deleteRow('fees', fee._id);
        await markUserOldWhenNoEnrollmentsRemain(fee.user);

        return ok({
            success: true,
            message:
                'Fee Record and Enrollment removed. User moved to Registered (Old) when no enrollments remain.',
        });
    },
};

/** Resolve the enrollment `_id` for a fee (user + course), or null. */
async function enrollmentIdFor(fee) {
    const enrollment = await findEnrollment(fee.user, fee.course);
    return enrollment?._id || null;
}
