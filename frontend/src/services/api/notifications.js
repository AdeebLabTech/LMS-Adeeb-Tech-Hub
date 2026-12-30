/**
 * Notifications / User-notifications / Stats — Supabase-backed service module.
 *
 * Reimplements backend/routes/notifications.js, backend/routes/userNotifications.js
 * and backend/routes/stats.js client-side against the `notifications`,
 * `usernotifications`, `users`, `fees`, `enrollments`, `systemsettings` and
 * `teacherscreenassignments` tables.
 *
 * Contract: identical method names/signatures to frontend/src/services/api.js.
 * Every success resolves `{ data, status }` where `data` is EXACTLY what the old
 * Express route put in `res.json(...)` (so callers keep doing `res.data.data`,
 * `res.data.count`, ...), and every failure throws `err.response.data.message`.
 */
import { supabase } from '../../utils/supabase';
import {
    ok,
    fail,
    run,
    runCount,
    attachRefs,
    requireUser,
    newId,
    nowISO,
} from './_client';
import { broadcast } from './_notify';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/**
 * Server-side `requireScreenAccess(screenId)` middleware (backend/middleware/
 * screenAccess.js): admins pass, teachers need a teacherscreenassignments row,
 * everyone else gets 403.
 */
async function requireScreenAccess(screenId) {
    const user = requireUser();
    const screenIds = Array.isArray(screenId) ? screenId : [screenId];

    if (user.role === 'admin') return user;
    if (user.role !== 'teacher') throw fail('Access denied.', 403);

    const { data, error } = await supabase
        .from('teacherscreenassignments')
        .select('_id')
        .eq('teacher', user._id)
        .in('screenId', screenIds);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    if (!data || !data.length) {
        throw fail('You do not have access to this screen. Contact admin.', 403);
    }
    return user;
}

/** Fetch the DB user row (protect() used to load the full doc from the token). */
async function loadDbUser(userId, columns = '*') {
    const { data, error } = await supabase
        .from('users')
        .select(columns)
        .eq('_id', userId)
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!data || !data.length) throw fail('User not found', 401);
    return data[0];
}

/** SystemSetting.findOne({ key }) — returns `{ key, value }` or null. */
async function findOneSetting(key) {
    const { data, error } = await supabase
        .from('systemsettings')
        .select('key, value')
        .eq('key', key)
        .maybeSingle();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data || null;
}

/** Coerce datetime-local / ISO strings into ISO strings for timestamptz columns. */
const toISO = (v) => {
    if (!v) return v;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? v : d.toISOString();
};

// ---------------------------------------------------------------------------
// notifications route (backend/routes/notifications.js)
// ---------------------------------------------------------------------------

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const toAMPM = (time24) => {
    if (!time24) return time24;
    const [h, m] = time24.split(':').map(Number);
    const period = h >= 12 ? 'PM' : 'AM';
    const hour12 = h % 12 || 12;
    return `${hour12}:${String(m).padStart(2, '0')} ${period}`;
};

/**
 * Build the synthetic "Time Table" notifications from systemsettings
 * (verbatim port of the schedule block in GET /api/notifications/active).
 */
async function buildScheduleNotifications(userRole) {
    const rolesToShow = (userRole === 'teacher')
        ? [
            { key: 'student', label: 'Student', classTimeKey: 'student_class_slots', holidayKey: 'studentHolidayDays' },
            { key: 'intern', label: 'Internship', classTimeKey: 'intern_class_slots', holidayKey: 'internHolidayDays' },
        ]
        : [{
            key: userRole,
            label: userRole === 'intern' ? 'Internship' : 'Student',
            classTimeKey: userRole === 'intern' ? 'intern_class_slots' : 'student_class_slots',
            holidayKey: userRole === 'intern' ? 'internHolidayDays' : 'studentHolidayDays',
        }];

    const scheduleNotifications = [];

    for (const roleConfig of rolesToShow) {
        let [classTimeSetting, offDaysSetting] = await Promise.all([
            findOneSetting(roleConfig.classTimeKey),
            findOneSetting(roleConfig.holidayKey),
        ]);

        // Fallback to legacy keys if role-specific keys have no data
        if (!classTimeSetting) classTimeSetting = await findOneSetting('class_time_slots');
        if (!offDaysSetting) offDaysSetting = await findOneSetting('globalHolidayDays');

        const hasSlots = classTimeSetting && Array.isArray(classTimeSetting.value) && classTimeSetting.value.length > 0;
        const hasOffDays = offDaysSetting && Array.isArray(offDaysSetting.value);

        if (hasSlots || hasOffDays) {
            let messageHtml = '';

            // Class Time Slots section
            if (hasSlots) {
                const slotList = classTimeSetting.value.map((s) => {
                    const slot = typeof s === 'object'
                        ? `${s.name} (${toAMPM(s.startTime)} - ${toAMPM(s.endTime)}) ${s.mode === 'online' ? 'Online' : 'On-Site'}`
                        : s;
                    return `<li style="margin-bottom:4px;">${slot}</li>`;
                }).join('');
                messageHtml += `<p style="margin-bottom:8px;">Current <strong>Class Time Slots</strong>:</p><ul style="padding-left:18px;margin:0;">${slotList}</ul>`;
            }

            // Weekly Off Days section
            if (hasOffDays) {
                const offDayNames = offDaysSetting.value.map((d) => DAY_NAMES[d]).filter(Boolean);
                const dayBadges = DAY_NAMES.map((name, i) => {
                    const isOff = offDaysSetting.value.includes(i);
                    return `<span style="display:inline-block;padding:4px 10px;margin:3px;border-radius:8px;font-size:12px;font-weight:bold;${isOff ? 'background:#fed7aa;color:#c2410c;border:1px solid #fb923c;' : 'background:#e5e7eb;color:#6b7280;border:1px solid #d1d5db;'}">${name.substring(0, 3).toUpperCase()}</span>`;
                }).join('');
                messageHtml += `<p style="margin-top:12px;margin-bottom:8px;"><strong>Weekly Off Days</strong>:</p><div style="margin:10px 0;">${dayBadges}</div><p style="font-size:12px;color:#666;">Off days: <strong>${offDayNames.length > 0 ? offDayNames.join(', ') : 'None'}</strong></p>`;
            }

            messageHtml += `<p style="margin-top:8px;font-size:12px;color:#666;">Please check your schedule.</p>`;

            scheduleNotifications.push({
                _id: `schedule-combined-${roleConfig.key}`,
                title: `📢 ${roleConfig.label} Time Table`,
                message: messageHtml,
                type: 'blue',
                isHtml: true,
                createdAt: new Date(),
            });
        }
    }

    return scheduleNotifications;
}

/** Client-side equivalent of the Mongo filter in GET /notifications/active. */
function isActiveFor(row, now, userRole, userLocation) {
    if (row.isActive !== true) return false;

    const lifetime = row.showLifetime === true;
    const inRange = row.startDate && row.endDate
        && new Date(row.startDate) <= now
        && new Date(row.endDate) >= now;
    if (!(lifetime || inRange)) return false;

    const audience = Array.isArray(row.targetAudience) ? row.targetAudience : [];
    if (!(audience.includes('all') || audience.includes(userRole))) return false;

    const locations = Array.isArray(row.targetLocation) ? row.targetLocation : [];
    if (!(locations.includes('all') || locations.includes('both') || locations.includes(userLocation))) return false;

    return true;
}

async function getActive() {
    const sessionUser = requireUser();
    // protect() resolved role/location from the DB row; mirror that.
    const dbUser = await loadDbUser(sessionUser._id, 'role, location');

    const now = new Date();
    const userRole = dbUser.role;
    const userLocation = (dbUser.location || '').toLowerCase();

    const { data: rows, error } = await supabase
        .from('notifications')
        .select('*')
        .eq('isActive', true)
        .order('createdAt', { ascending: false });
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    const dbNotifications = (rows || []).filter((n) => isActiveFor(n, now, userRole, userLocation));

    let notifications = dbNotifications;

    // Skip schedule notifications for job role
    if (userRole !== 'job') {
        const scheduleNotifications = await buildScheduleNotifications(userRole);
        notifications = [...scheduleNotifications, ...dbNotifications];
    }

    return ok({ success: true, data: notifications });
}

async function getAll() {
    await requireScreenAccess('notification_management');

    const { data: rows, error } = await supabase
        .from('notifications')
        .select('*')
        .order('createdAt', { ascending: false });
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    return ok({ success: true, data: rows || [] });
}

async function create(data = {}) {
    const user = await requireScreenAccess('notification_management');

    const {
        title, message, type, startDate, endDate, isHtml,
        showLifetime, isActive, targetAudience, targetLocation,
    } = data;

    if (!message) throw fail('Notification message is required', 400);

    const row = {
        _id: newId(),
        title: title ?? '',
        message,
        type,
        isHtml: isHtml || false,
        showLifetime: showLifetime || false,
        isActive: isActive !== undefined ? isActive : true,
        targetAudience: targetAudience || ['all'],
        targetLocation: targetLocation || ['both'],
        createdBy: user._id,
        createdAt: nowISO(),
        updatedAt: nowISO(),
    };

    // Only add dates if not showing lifetime
    if (!showLifetime) {
        row.startDate = toISO(startDate);
        row.endDate = toISO(endDate);
    }

    const { data: created, error } = await supabase.from('notifications').insert(row).select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    // Sab connected clients ko real-time announcement toast (old route ki
    // web-push ke bajaye in-app delivery). Web-push still needs the server.
    broadcast('new_browser_notification', {
        title: row.title || 'Announcement 📢',
        message: String(message).replace(/<[^>]*>/g, '').slice(0, 400),
        type: 'announcement',
        url: '',
    });

    return ok({ success: true, data: (created || [])[0] }, 201);
}

async function update(id, data = {}) {
    await requireScreenAccess('notification_management');

    const { data: existing, error: checkErr } = await supabase
        .from('notifications')
        .select('_id')
        .eq('_id', id)
        .limit(1);
    if (checkErr) throw fail(checkErr.message || 'Database request failed', checkErr.status || 400, { code: checkErr.code });
    if (!existing || !existing.length) throw fail('Notification not found', 404);

    const payload = { ...data, updatedAt: nowISO() };

    // If switching to lifetime, clear dates (route set them to undefined)
    if (payload.showLifetime) {
        delete payload.startDate;
        delete payload.endDate;
    } else {
        if ('startDate' in payload) payload.startDate = toISO(payload.startDate);
        if ('endDate' in payload) payload.endDate = toISO(payload.endDate);
    }
    delete payload._id;
    delete payload.createdAt;
    delete payload.createdBy;

    const { data: updated, error } = await supabase
        .from('notifications')
        .update(payload)
        .eq('_id', id)
        .select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    return ok({ success: true, data: (updated || [])[0] });
}

async function remove(id) {
    await requireScreenAccess('notification_management');

    const { data: existing, error: checkErr } = await supabase
        .from('notifications')
        .select('_id')
        .eq('_id', id)
        .limit(1);
    if (checkErr) throw fail(checkErr.message || 'Database request failed', checkErr.status || 400, { code: checkErr.code });
    if (!existing || !existing.length) throw fail('Notification not found', 404);

    const { error } = await supabase.from('notifications').delete().eq('_id', id);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    return ok({ success: true, message: 'Notification removed' });
}

export const notificationAPI = {
    getActive,
    getAll,
    create,
    update,
    delete: remove,
};

// ---------------------------------------------------------------------------
// user-notifications route (backend/routes/userNotifications.js)
// ---------------------------------------------------------------------------

async function getMyNotifications() {
    const user = requireUser();

    const { data: rows, error } = await supabase
        .from('usernotifications')
        .select('*')
        .eq('user', user._id)
        .order('createdAt', { ascending: false })
        .limit(50);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    const list = rows || [];

    // .populate('relatedUser', 'name email') / .populate('relatedTask', 'title')
    await attachRefs(list, {
        relatedUser: { as: 'relatedUser', table: 'users' },
        relatedTask: { as: 'relatedTask', table: 'paidtasks' },
    });
    for (const r of list) {
        r.relatedUser = r.relatedUser
            ? { _id: r.relatedUser._id, name: r.relatedUser.name, email: r.relatedUser.email }
            : null;
        r.relatedTask = r.relatedTask
            ? { _id: r.relatedTask._id, title: r.relatedTask.title }
            : null;
    }

    return ok({ success: true, data: list });
}

async function getUnreadCount() {
    const user = requireUser();

    const { data: count } = await runCount(
        supabase
            .from('usernotifications')
            .select('*', { count: 'exact', head: true })
            .eq('user', user._id)
            .eq('isRead', false)
    );

    return ok({ success: true, count });
}

async function markAsRead(id) {
    const user = requireUser();

    const { data: rows, error } = await supabase
        .from('usernotifications')
        .update({ isRead: true, readAt: nowISO(), updatedAt: nowISO() })
        .eq('_id', id)
        .eq('user', user._id)
        .select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!rows || !rows.length) throw fail('Notification not found', 404);

    return ok({ success: true, data: rows[0] });
}

async function markAllAsRead() {
    const user = requireUser();

    const { error } = await supabase
        .from('usernotifications')
        .update({ isRead: true, readAt: nowISO(), updatedAt: nowISO() })
        .eq('user', user._id)
        .eq('isRead', false);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    return ok({ success: true, message: 'All notifications marked as read' });
}

async function removeMyNotification(id) {
    const user = requireUser();

    const { data: rows, error } = await supabase
        .from('usernotifications')
        .delete()
        .eq('_id', id)
        .eq('user', user._id)
        .select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!rows || !rows.length) throw fail('Notification not found', 404);

    return ok({ success: true, message: 'Notification deleted' });
}

/**
 * POST /api/user-notifications/subscribe — stores the Web Push subscription
 * on the user row (`users.pushSubscriptions` jsonb), de-duplicating by
 * endpoint, exactly like the old route. The route itself never sent push
 * messages (sending happens via sendToAll/sendToRole elsewhere), so nothing is
 * lost here — actual delivery still requires a server function with the VAPID
 * private key.
 */
async function subscribe(subscription) {
    const user = requireUser();

    if (!subscription || !subscription.endpoint) {
        throw fail('Invalid subscription object', 400);
    }

    const dbUser = await loadDbUser(user._id, '_id, pushSubscriptions');

    const subs = Array.isArray(dbUser.pushSubscriptions) ? dbUser.pushSubscriptions : [];
    const exists = subs.some((sub) => sub && sub.endpoint === subscription.endpoint);

    if (!exists) {
        const { error } = await supabase
            .from('users')
            .update({ pushSubscriptions: [...subs, subscription], updatedAt: nowISO() })
            .eq('_id', user._id);
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }

    return ok({ success: true, message: 'Successfully subscribed to push notifications' }, 201);
}

export const userNotificationAPI = {
    getAll: getMyNotifications,
    getUnreadCount,
    markAsRead,
    markAllAsRead,
    delete: removeMyNotification,
    subscribe,
};

// ---------------------------------------------------------------------------
// stats route (backend/routes/stats.js)
// ---------------------------------------------------------------------------

async function getAdminDashboard(params = {}) {
    const user = requireUser();
    if (user.role !== 'admin') {
        throw fail(`Role '${user.role}' is not authorized to access this resource`, 403);
    }

    const { startDate, endDate, month } = params || {};

    // Build Date Filter (same JS Date semantics as the route)
    let dateFilter = null;
    if (startDate && endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999); // end of day so today's entries are included
        dateFilter = { gte: new Date(startDate), lte: end };
    } else if (month) {
        const [y, m] = String(month).split('-');
        const start = new Date(y, m - 1, 1);
        const end = new Date(y, m, 0, 23, 59, 59);
        dateFilter = { gte: start, lte: end };
    }
    const hasDateFilter = !!dateFilter;
    const inRange = (iso) => {
        if (!hasDateFilter) return true;
        if (!iso) return false;
        const d = new Date(iso);
        return d >= dateFilter.gte && d <= dateFilter.lte;
    };

    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);

    // ── Parallel fetches (route did these in Promise.all batches) ───────────
    const [
        feesResult,
        studentsResult,
        enrollmentsResult,
        pendingStudentsResult,
        pendingInternsResult,
        pendingTeachersResult,
        activeUsersResult,
        recentUsersResult,
    ] = await Promise.all([
        run(supabase.from('fees').select('*')),
        run(supabase.from('users').select('_id').in('role', ['student', 'intern'])),
        run(supabase.from('enrollments').select('_id, user, status')),
        runCount(supabase.from('users').select('*', { count: 'exact', head: true }).eq('role', 'student').eq('isVerified', false)),
        runCount(supabase.from('users').select('*', { count: 'exact', head: true }).eq('role', 'intern').eq('isVerified', false)),
        runCount(supabase.from('users').select('*', { count: 'exact', head: true }).eq('role', 'teacher').eq('isVerified', false)),
        run(supabase
            .from('users')
            .select('_id, name, email, role, photo, lastSeen')
            .gte('lastSeen', fiveMinutesAgo.toISOString())
            .order('lastSeen', { ascending: false })),
        run(supabase
            .from('users')
            .select('_id, name, email, role, photo, createdAt')
            .neq('role', 'admin')
            .order('createdAt', { ascending: false })
            .limit(5)),
    ]);

    const fees = feesResult.data;
    const allStudents = studentsResult.data;
    const allEnrollments = enrollmentsResult.data;
    const activeUsers = activeUsersResult.data;
    const recentUsers = recentUsersResult.data;

    // populate('user', 'name photo') / populate('course', 'title')
    await attachRefs(fees, { user: 'users', course: 'courses' });

    // ── 1. Revenue + Recent Submissions ─────────────────────────────────────
    let totalRevenue = 0;
    const recentSubmissions = [];

    for (const fee of fees) {
        const installments = Array.isArray(fee.installments) ? fee.installments : [];
        for (const inst of installments) {
            // ── Revenue: count verified installments within date range ──
            if (inst.status === 'verified') {
                if (!hasDateFilter) {
                    totalRevenue += inst.amount;
                } else if (inst.dueDate && inRange(inst.dueDate)) {
                    totalRevenue += inst.amount;
                }
            }

            // ── Recent Submissions: submitted (pending) AND verified ──
            const isSubmitted = inst.status === 'submitted' || inst.status === 'pending';
            const isVerified = inst.status === 'verified';

            if (isSubmitted && inst.receiptUrl) {
                recentSubmissions.push({
                    id: inst._id,
                    feeId: fee._id,
                    student: (fee.user && fee.user.name) || 'Unknown',
                    photo: (fee.user && fee.user.photo) || null,
                    course: (fee.course && fee.course.title) || 'Unknown Course',
                    amount: inst.amount,
                    date: inst.paidAt || fee.createdAt,
                    status: 'pending',
                    receiptUrl: inst.receiptUrl || null,
                });
            } else if (isVerified) {
                const entryDate = inst.dueDate;
                // Apply date filter for verified entries too if set
                if (!hasDateFilter || inRange(inst.dueDate)) {
                    recentSubmissions.push({
                        id: inst._id,
                        feeId: fee._id,
                        student: (fee.user && fee.user.name) || 'Unknown',
                        photo: (fee.user && fee.user.photo) || null,
                        course: (fee.course && fee.course.title) || 'Unknown Course',
                        amount: inst.amount,
                        date: entryDate,
                        status: 'verified',
                        receiptUrl: inst.receiptUrl || null,
                    });
                }
            }
        }
    }

    // ── 2. Student Statistics (including interns) ───────────────────────────
    // populate('user', '_id') resolves only when the referenced user row still
    // exists — reproduce that with one batch lookup of referenced ids.
    const referencedIds = [...new Set(allEnrollments.map((e) => e.user).filter(Boolean))];
    let existingUserIds = new Set();
    if (referencedIds.length) {
        const { data: userRows, error: uErr } = await supabase
            .from('users')
            .select('_id')
            .in('_id', referencedIds);
        if (uErr) throw fail(uErr.message || 'Database request failed', uErr.status || 400, { code: uErr.code });
        existingUserIds = new Set((userRows || []).map((r) => r._id));
    }

    const userEnrollments = {};
    for (const e of allEnrollments) {
        if (!e.user || !existingUserIds.has(e.user)) continue;
        if (!userEnrollments[e.user]) userEnrollments[e.user] = [];
        userEnrollments[e.user].push(e);
    }

    const totalStudents = allStudents.length;
    let registeredCount = 0;
    let passoutCount = 0;

    for (const student of allStudents) {
        const enrollments = userEnrollments[student._id] || [];
        const activeEnrollments = enrollments.filter((e) => e.status === 'enrolled' || e.status === 'pending');
        const completedEnrollments = enrollments.filter((e) => e.status === 'completed');

        if (activeEnrollments.length > 0) {
            registeredCount++;
        } else if (completedEnrollments.length > 0) {
            passoutCount++;
        }
    }

    // ── 3. Fee Status Graph Data ────────────────────────────────────────────
    let verifiedCount = 0;
    let pendingCount = 0;
    let rejectedCount = 0;

    for (const fee of fees) {
        const installments = Array.isArray(fee.installments) ? fee.installments : [];
        for (const inst of installments) {
            if (inst.status === 'verified') verifiedCount++;
            else if (inst.status === 'rejected') rejectedCount++;
            else if (['pending', 'submitted', 'overdue'].includes(inst.status)) pendingCount++;
        }
    }

    // ── 4. Essential Management Stats ───────────────────────────────────────
    const pendingStudents = pendingStudentsResult.data;
    const pendingInterns = pendingInternsResult.data;
    const pendingTeachers = pendingTeachersResult.data;

    return ok({
        success: true,
        data: {
            totalRevenue,
            studentStats: {
                total: totalStudents,
                registered: registeredCount,
                passout: passoutCount,
            },
            recentSubmissions: recentSubmissions.sort((a, b) => new Date(b.date) - new Date(a.date)),
            feeStatus: {
                verified: verifiedCount,
                pending: pendingCount,
                rejected: rejectedCount,
            },
            managementPulse: {
                pendingApprovals: {
                    students: pendingStudents,
                    interns: pendingInterns,
                    teachers: pendingTeachers,
                    total: pendingStudents + pendingInterns + pendingTeachers,
                },
                activeNow: activeUsers.length,
                activeUsers,
                recentRegistrations: recentUsers,
            },
        },
    });
}

async function getGames() {
    requireUser();

    const { data: users, error } = await supabase
        .from('users')
        .select('_id, name, email, photo, gameScore')
        .gt('gameScore', 0)
        .order('gameScore', { ascending: false });
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

    // One entry per email (route deduped after the desc sort)
    const seen = new Map();
    for (const u of users || []) {
        const email = u.email && u.email.toLowerCase();
        if (!email) continue;
        if (!seen.has(email)) {
            seen.set(email, {
                _id: u._id,
                name: u.name,
                photo: u.photo,
                gameScore: u.gameScore,
            });
        }
    }

    return ok({ success: true, data: Array.from(seen.values()).slice(0, 10) });
}

async function saveGameScore(score) {
    const user = requireUser();

    if (typeof score !== 'number' || score < 0) {
        throw fail('Invalid score', 400);
    }

    const me = await loadDbUser(user._id, '_id, email, gameScore');

    const currentBest = me.gameScore || 0;
    if (score > currentBest && me.email) {
        // "Save to ALL accounts with same email" — one UPDATE, like updateMany
        const { error } = await supabase
            .from('users')
            .update({ gameScore: score, updatedAt: nowISO() })
            .eq('email', me.email.toLowerCase())
            .lt('gameScore', score);
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }

    return ok({ success: true, gameScore: Math.max(score, currentBest) });
}

export const statsAPI = {
    getAdminDashboard,
    getGames,
    saveGameScore,
};
