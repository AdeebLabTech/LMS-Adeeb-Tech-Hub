/**
 * Supabase-backed implementation of four API contract modules:
 *
 *   - settingsAPI          → backend/routes/settings.js
 *   - registrationPageAPI  → backend/routes/registrationPages.js
 *   - helpSupportAPI       → backend/routes/helpSupport.js
 *   - directoryAPI         → backend/routes/directory.js
 *
 * Every method keeps the exact name/signature of the axios client in
 * `frontend/src/services/api.js` and returns the exact `res.data` payload the
 * old Express routes returned (via ok()/run()), or an axios-like error
 * (`err.response.data.message`) built with fail().
 *
 * Server-side concerns reproduced client-side:
 *   - `protect`                        → requireUser()
 *   - `authorize('admin')`             → requireRole(user, 'admin')
 *   - `requireScreenAccess(screenId)`  → teacherscreenassignments lookup
 *   - mongoose upserts/bulkWrite       → select + update/insert by unique key
 *   - mongoose populate('course','title') → batched courses fetch (title only,
 *     exactly the field-pick the old route asked for)
 *   - help-support default seeding     → frontend/src/data/helpSupportFaq.js
 *     (same constants the old backend seeded from)
 */

import { supabase } from '../../utils/supabase';
import { ok, fail, requireUser, currentUserId, newId, nowISO, str } from './_client';
import { FAQ_HIGHLIGHTS, FAQ_SECTIONS } from '../../data/helpSupportFaq';

// ---------------------------------------------------------------------------
// Middleware replicas (backend/middleware/auth.js + screenAccess.js)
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
        .eq('teacher', user._id)
        .eq('screenId', screenId)
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    if (!data.length) {
        throw fail('You do not have access to this screen. Contact admin.', 403);
    }
}

// ---------------------------------------------------------------------------
// settingsAPI — backend/routes/settings.js
// ---------------------------------------------------------------------------

export const settingsAPI = {
    /**
     * GET /api/settings (protect)
     * → { success: true, data: { [key]: value, ... } }
     */
    getAll: async () => {
        requireUser();

        const { data, error } = await supabase.from('systemsettings').select('key, value');
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        const settingsMap = (data || []).reduce((acc, curr) => {
            acc[curr.key] = curr.value;
            return acc;
        }, {});

        return ok({ success: true, data: settingsMap });
    },

    /**
     * PUT /api/settings/:key (protect + authorize('admin'))
     * findOneAndUpdate({ key }, { value, updatedBy }, { upsert: after })
     * → { success: true, data: setting }
     */
    update: async (key, value) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const { data: existing, error: findErr } = await supabase
            .from('systemsettings')
            .select('*')
            .eq('key', str(key))
            .limit(1);
        if (findErr) throw fail(findErr.message || 'Database request failed', findErr.status || 400, { code: findErr.code });

        if (existing.length) {
            const patch = { value, updatedBy: currentUserId(), updatedAt: nowISO() };
            const { data, error } = await supabase
                .from('systemsettings')
                .update(patch)
                .eq('_id', existing[0]._id)
                .select();
            if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
            return ok({ success: true, data: data?.[0] });
        }

        const row = {
            _id: newId(),
            key: str(key),
            value,
            updatedBy: currentUserId(),
            createdAt: nowISO(),
            updatedAt: nowISO(),
        };
        const { data, error } = await supabase.from('systemsettings').insert(row).select();
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        return ok({ success: true, data: data?.[0] });
    },
};

// ---------------------------------------------------------------------------
// registrationPageAPI — backend/routes/registrationPages.js
// ---------------------------------------------------------------------------

// Default data for each form type (verbatim from the old route)
const defaultData = {
    student: {
        formType: 'student',
        announcement: {
            heading: 'Announcements',
            text: 'Empowering Pakistan through digital learning and professional training.'
        },
        statusInfo: {
            label: 'Status',
            value: 'Open',
            valueColor: 'green',
            dateLabel: 'Last Date',
            dateValue: 'Always Open'
        },
        typeBadge: { classMode: 'Both', campusLocation: 'Islamabad', color: 'primary' },
        sections: [
            {
                title: 'What We Offer',
                type: 'list',
                items: ['Practical Learning', 'Daily Expert Classes', 'Real Market Skills', 'Recognized Certificates']
            },
            {
                title: 'Courses Offered',
                type: 'grid',
                items: ['Web Development (React, JS)', 'Graphic Designing (PS, AI)', 'App Development (Flutter)', 'Digital Marketing & SEO', 'Computer Basics & Office', 'Freelancing & E-Commerce']
            },
            {
                title: 'Program Benefits',
                type: 'list',
                items: ['Learn with Professionals', 'Hands-On Project Work', 'Career & Portfolio Support', 'Online Resources Access']
            }
        ]
    },
    intern: {
        formType: 'intern',
        announcement: {
            heading: 'Announcement',
            text: 'Launch your tech career with hands-on experience!'
        },
        statusInfo: {
            label: 'Status',
            value: 'Open',
            valueColor: 'green',
            dateLabel: 'Last Date',
            dateValue: '06/06/2026'
        },
        typeBadge: { classMode: 'Both', campusLocation: 'Islamabad', color: 'blue' },
        sections: [
            {
                title: 'Internship Requirements',
                type: 'list',
                items: ['Personal Laptop', 'Home Wi-Fi']
            },
            {
                title: 'Internship Fields Include',
                type: 'grid',
                items: ['Office Work (IT)', 'Social Media Marketing', 'Graphic Designing', 'Video Editing', 'Web, App & Software Development', 'Team Management']
            },
            {
                title: 'Internship Benefits',
                type: 'list',
                items: ['Work on real projects', 'Learn industry skills', 'Internship Certificate', 'Online & On-Site Available']
            }
        ]
    },
    job: {
        formType: 'job',
        announcement: {
            heading: 'Job Application Form',
            text: 'Applications are currently open!'
        },
        statusInfo: {
            label: 'Status',
            value: 'Open',
            valueColor: 'green',
            dateLabel: 'Last Date To Apply',
            dateValue: 'Always Open'
        },
        typeBadge: { classMode: 'Both', campusLocation: 'Islamabad', color: 'fuchsia' },
        sections: [
            {
                title: 'Why Join Our Team?',
                type: 'list',
                items: ['Teach in Professional Environment', 'Get Paid for Each Course', 'Build Career with Adeeb Tech Hub', 'Teach Online or On-Site']
            },
            {
                title: 'Teaching Fields Available',
                type: 'grid',
                items: ['Web Development', 'Artificial Intelligence', 'Digital Marketing', 'Graphic Design', 'IELTS & Communication', 'Taxation & E-Commerce']
            }
        ]
    },
    teacher: {
        formType: 'teacher',
        announcement: {
            heading: 'Job Application Form',
            text: 'Hiring is closed Now!'
        },
        statusInfo: {
            label: 'Status',
            value: 'Closed',
            valueColor: 'red',
            dateLabel: 'Last Date To Apply',
            dateValue: '22/04/2026'
        },
        typeBadge: { classMode: 'Both', campusLocation: 'Islamabad', color: 'primary' },
        sections: [
            {
                title: 'Why Join Our Team?',
                type: 'list',
                items: ['Teach in Professional Environment', 'Get Paid for Each Course', 'Build Career with Adeeb Tech Hub', 'Teach Online or On-Site']
            },
            {
                title: 'Teaching Fields Available',
                type: 'grid',
                items: ['Web Development', 'Artificial Intelligence', 'Digital Marketing', 'Graphic Design', 'IELTS & Communication', 'Taxation & E-Commerce']
            }
        ]
    }
};

async function fetchPage(formType) {
    const { data, error } = await supabase
        .from('registrationpages')
        .select('*')
        .eq('formType', str(formType))
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0] || null;
}

/**
 * findOneAndUpdate({ formType }, { ...data, updatedBy }, { upsert: after,
 * setDefaultsOnInsert: true }) → returns the stored row.
 */
async function upsertPage(formType, data, updatedBy) {
    const existing = await fetchPage(formType);
    const ts = nowISO();

    // Mongoose ignores _id/createdAt/updatedAt coming in on an update.
    const { _id, createdAt: _createdAt, updatedAt: _updatedAt, ...incoming } = data || {};

    if (existing) {
        const patch = { ...incoming, formType: str(formType), updatedBy, updatedAt: ts };
        const { data: rows, error } = await supabase
            .from('registrationpages')
            .update(patch)
            .eq('_id', existing._id)
            .select();
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        return rows?.[0];
    }

    // setDefaultsOnInsert: seeded from the route's default data, then payload.
    const row = {
        _id: newId(),
        ...(defaultData[formType] || defaultData.student),
        ...incoming,
        formType: str(formType),
        updatedBy,
        createdAt: ts,
        updatedAt: ts,
    };
    const { data: rows, error } = await supabase.from('registrationpages').insert(row).select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return rows?.[0];
}

export const registrationPageAPI = {
    /**
     * GET /api/registration-pages (public)
     * Seeds defaults when the table is empty, then returns
     * { success: true, data: { student: {...}, intern: {...}, ... } }
     */
    getAll: async () => {
        const { data: pages, error } = await supabase
            .from('registrationpages')
            .select('*')
            .order('formType', { ascending: true });
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        let rows = pages || [];

        // If no pages exist, seed with defaults (old route: insertMany)
        if (rows.length === 0) {
            const ts = nowISO();
            rows = [];
            for (const formType of Object.keys(defaultData)) {
                const { data: inserted, error: insErr } = await supabase
                    .from('registrationpages')
                    .insert({ _id: newId(), ...defaultData[formType], updatedBy: null, createdAt: ts, updatedAt: ts })
                    .select();
                if (insErr) throw fail(insErr.message || 'Database request failed', insErr.status || 400, { code: insErr.code });
                rows.push(inserted?.[0]);
            }
        }

        const pagesMap = {};
        rows.forEach(p => { pagesMap[p.formType] = p; });

        return ok({ success: true, data: pagesMap });
    },

    /**
     * GET /api/registration-pages/:formType (public)
     * Creates the row from defaults when missing → { success: true, data: page }
     */
    getByType: async (formType) => {
        let page = await fetchPage(formType);

        if (!page) {
            page = await upsertPage(formType, defaultData[formType] || defaultData.student, null);
        }

        return ok({ success: true, data: page });
    },

    /**
     * PUT /api/registration-pages/:formType (protect + requireScreenAccess)
     * → { success: true, data: page }
     */
    update: async (formType, data) => {
        const user = requireUser();
        await requireScreenAccess(user, 'registration_pages');

        const page = await upsertPage(formType, data, currentUserId());

        return ok({ success: true, data: page });
    },

    /**
     * PUT /api/registration-pages (protect + requireScreenAccess)
     * bulkWrite of one updateOne({ formType }, { ...data, updatedBy }, upsert)
     * per entry → { success: true, message: 'All pages updated successfully' }
     */
    updateAll: async (pages) => {
        const user = requireUser();
        await requireScreenAccess(user, 'registration_pages');

        const entries = Object.entries(pages || {});
        for (const [formType, data] of entries) {
            await upsertPage(formType, data, currentUserId());
        }

        return ok({ success: true, message: 'All pages updated successfully' });
    },
};

// ---------------------------------------------------------------------------
// helpSupportAPI — backend/routes/helpSupport.js (router.use(protect))
// ---------------------------------------------------------------------------

/** The old route's section mapping (id/title/titleEn/items with links). */
function defaultSections() {
    return FAQ_SECTIONS.map(s => ({
        id: s.id,
        title: s.title,
        titleEn: s.titleEn,
        items: s.items.map(i => ({
            id: i.id,
            q: i.q,
            a: i.a,
            links: i.links || []
        }))
    }));
}

/** HelpSupport.findOne().sort({ updatedAt: -1 }) */
async function findLatestHelpSupport() {
    const { data, error } = await supabase
        .from('helpsupports')
        .select('*')
        .order('updatedAt', { ascending: false })
        .limit(1);
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0] || null;
}

async function saveHelpSupport(row) {
    const isNew = !row._id;
    if (isNew) row._id = newId();
    row.updatedAt = nowISO();
    if (!row.createdAt) row.createdAt = nowISO();

    const { data, error } = await supabase.from('helpsupports').upsert(row, { onConflict: '_id' }).select();
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return data?.[0];
}

export const helpSupportAPI = {
    /**
     * GET /api/help-support (protect) — seeds defaults on first fetch
     * → { success: true, data: helpSupportDoc }
     */
    get: async () => {
        requireUser();

        let data = await findLatestHelpSupport();

        if (!data) {
            data = await saveHelpSupport({
                highlights: FAQ_HIGHLIGHTS,
                sections: defaultSections(),
                updatedBy: null,
            });
        }

        return ok({ success: true, data });
    },

    /**
     * PUT /api/help-support (protect + authorize('admin')) — 400 on failure
     * → { success: true, data: helpSupportDoc }
     */
    update: async (data) => {
        const user = requireUser();
        requireRole(user, 'admin');

        try {
            let doc = await findLatestHelpSupport();
            if (!doc) {
                doc = { highlights: [], sections: [] };
            }

            const { highlights, sections } = data || {};
            if (highlights !== undefined) doc.highlights = highlights;
            if (sections !== undefined) doc.sections = sections;
            doc.updatedBy = currentUserId();

            doc = await saveHelpSupport(doc);

            return ok({ success: true, data: doc });
        } catch (err) {
            // Route answered 400 (not 500) for PUT failures.
            if (err?.response) throw err;
            throw fail(err?.message || 'Bad request', 400);
        }
    },
};

// ---------------------------------------------------------------------------
// directoryAPI — backend/routes/directory.js
// ---------------------------------------------------------------------------

export const directoryAPI = {
    /**
     * GET /api/directory?filter=&type= (protect + requireScreenAccess)
     * filter: all | active | certified | not-registered | pending
     * type:   'teachers' | undefined
     * → { success: true, count, data: userList }
     *
     * The old route aggregated enrollments/certificates server-side; the same
     * grouping, filtering and roll-number sort are reproduced here client-side.
     */
    getAll: async (filter, type) => {
        const user = requireUser();
        await requireScreenAccess(user, 'student_directory');

        // Users by role — default to all roles when type is not specified
        const roleFilter = type === 'teachers' ? ['teacher'] : ['student', 'intern', 'teacher'];

        // [MODIFIED in old route]: pending → unverified users, otherwise verified
        const isVerifiedFilter = filter !== 'pending';

        const { data: users, error } = await supabase
            .from('users')
            .select('name email phone cnic rollNo role photo createdAt lastSeen')
            .in('role', roleFilter)
            .eq('isVerified', isVerifiedFilter);
        if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });

        // All enrollments + courses (populate('course', 'title'))
        const { data: enrollments, error: enrErr } = await supabase
            .from('enrollments')
            .select('user, course, status');
        if (enrErr) throw fail(enrErr.message || 'Database request failed', enrErr.status || 400, { code: enrErr.code });

        const { data: courses, error: cErr } = await supabase.from('courses').select('_id, title');
        if (cErr) throw fail(cErr.message || 'Database request failed', cErr.status || 400, { code: cErr.code });
        const courseTitleById = new Map((courses || []).map(c => [String(c._id), c.title]));

        // All certificates
        const { data: certificates, error: certErr } = await supabase.from('certificates').select('user');
        if (certErr) throw fail(certErr.message || 'Database request failed', certErr.status || 400, { code: certErr.code });

        // Group enrollments by user
        const enrollmentsByUser = {};
        (enrollments || []).forEach(e => {
            const uId = e.user ? String(e.user) : '';
            if (!enrollmentsByUser[uId]) enrollmentsByUser[uId] = [];
            enrollmentsByUser[uId].push(e);
        });

        // Group certificates by user
        const certsByUser = {};
        (certificates || []).forEach(c => {
            const uId = c.user ? String(c.user) : '';
            if (!certsByUser[uId]) certsByUser[uId] = [];
            certsByUser[uId].push(c);
        });

        // Build user list with enrollment data
        let userList = (users || []).map(u => {
            const userId = String(u._id);
            const userEnrollments = enrollmentsByUser[userId] || [];
            const userCerts = certsByUser[userId] || [];

            // Get unique courses (only enrollments whose course populated a title)
            const courseTitles = userEnrollments
                .map(e => courseTitleById.get(String(e.course)))
                .filter(Boolean);
            const uniqueCourses = [...new Set(courseTitles)];

            // Check if user has any active enrollment
            const hasActiveEnrollment = userEnrollments.some(e =>
                e.status === 'enrolled' || e.status === 'pending'
            );

            // Check if user is certified
            const isCertified = userCerts.length > 0;

            // Determine roles from enrollments. NOTE: the old route populated
            // `course` with select('title') only, so e.course.targetAudience was
            // always undefined there and this branch never added extra roles —
            // reproduced faithfully (roles stays [user.role]).
            const roles = new Set([u.role]);

            return {
                _id: u._id,
                name: u.name,
                email: u.email,
                phone: u.phone || '-',
                cnic: u.cnic || '-',
                rollNo: u.rollNo || '-',
                photo: u.photo,
                role: u.role,
                roles: Array.from(roles),
                courses: uniqueCourses,
                coursesCount: uniqueCourses.length,
                hasActiveEnrollment,
                isCertified,
                certificatesCount: userCerts.length,
                enrollmentsCount: userEnrollments.length,
                createdAt: u.createdAt,
                lastSeen: u.lastSeen
            };
        });

        // Apply filter
        if (filter === 'active') {
            userList = userList.filter(u => u.hasActiveEnrollment);
        } else if (filter === 'certified') {
            userList = userList.filter(u => u.isCertified);
        } else if (filter === 'not-registered') {
            userList = userList.filter(u => u.coursesCount === 0);
        }

        // Sort by roll number (numeric first, then lexicographic)
        userList.sort((a, b) => {
            const rollA = a.rollNo?.toString() || '';
            const rollB = b.rollNo?.toString() || '';
            const numA = parseInt(rollA.replace(/\D/g, ''), 10) || 0;
            const numB = parseInt(rollB.replace(/\D/g, ''), 10) || 0;
            if (numA !== numB) return numA - numB;
            return rollA.localeCompare(rollB);
        });

        return ok({
            success: true,
            count: userList.length,
            data: userList
        });
    },
};
