/**
 * Supabase-backed implementation of the Finance and Payment Methods API modules
 * from `frontend/src/services/api.js`:
 *
 *   - financeAPI        → backend/routes/finance.js
 *   - teacherFinanceAPI → backend/routes/teacherFinance.js
 *   - paymentMethodAPI  → backend/routes/paymentMethods.js
 *
 * Every method keeps the exact name/signature of the axios client and returns
 * the exact `res.data` payload the old Express routes returned (via ok()/run()),
 * or an axios-like error (`err.response.data.message`) built with fail().
 *
 * Server-side concerns reproduced client-side:
 *   - `protect`                                              → requireUser()
 *   - `authorize('admin' | 'teacher')`                       → requireRole()
 *   - `requireScreenAccess(['expense_management',
 *       'project_management'])`                              → teacherscreenassignments lookup
 *   - `requireScreenAccess('fee_verification')`              → teacherscreenassignments lookup
 *   - mongoose `.populate()` (field-picked so password hashes
 *     are never returned)                                    → populateEntries() / populateProjects()
 *   - MongoDB `$group` aggregation on `financeentries`       → fetchLinkedTotalsByProject()
 *   - Derived project totals, dues, status & auto-complete   → projectData() + syncCompletedProjects()
 *   - Mongoose `{ _id: true }` subdocument IDs on purchases,
 *     developers, and companies                              → preserved when present, newId() otherwise
 *   - `UserNotification.create()` on project date changes    → inserted into `usernotifications`
 *
 * NOT reproducible from the browser (silently skipped, old server only):
 *   - socket.io emits (`new_browser_notification` on project date changes)
 *   - web-push `sendPushNotification` (project date changes)
 *   - SMTP emails (none were sent in these three routes)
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
} from './_client';
import { notifyRooms } from './_notify';

// ---------------------------------------------------------------------------
// Access-control helpers (backend/middleware/auth.js + screenAccess.js)
// ---------------------------------------------------------------------------

function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(`Role '${user.role}' is not authorized to access this resource`, 403);
    }
    return user;
}

async function requireScreenAccess(user, screenId) {
    if (user.role === 'admin') return;
    if (user.role !== 'teacher') {
        throw fail('Access denied.', 403);
    }
    const screenIds = Array.isArray(screenId) ? screenId : [screenId];
    const { data, error } = await supabase
        .from('teacherscreenassignments')
        .select('_id')
        .eq('teacher', str(user._id))
        .in('screenId', screenIds)
        .limit(1);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    if (!data?.length) {
        throw fail('You do not have access to this screen. Contact admin.', 403);
    }
}

// ---------------------------------------------------------------------------
// Field-picked populate helpers (avoids leaking sensitive user fields)
// ---------------------------------------------------------------------------

function toRefId(val) {
    if (!val) return null;
    return typeof val === 'object' ? (val._id ? str(val._id) : null) : str(val);
}

function normalizeIdList(arr) {
    return (Array.isArray(arr) ? arr : [])
        .map(toRefId)
        .filter(Boolean);
}

async function fetchByIds(table, ids, columns) {
    const uniqueIds = [...new Set((ids || []).filter(Boolean).map(str))];
    if (!uniqueIds.length) return new Map();
    const { data, error } = await supabase
        .from(table)
        .select(columns)
        .in('_id', uniqueIds);
    if (error) {
        throw fail(error.message || 'populate failed', error.status || 400, { code: error.code });
    }
    return new Map((data || []).map((row) => [row._id, row]));
}

/** Populate `createdBy` (name) and `project` (name, clientName, developers, companies). */
async function populateEntries(entries) {
    if (!entries?.length) return entries || [];
    const [usersById, projectsById] = await Promise.all([
        fetchByIds('users', entries.map((e) => toRefId(e.createdBy)), '_id, name'),
        fetchByIds('financeprojects', entries.map((e) => toRefId(e.project)), '_id, name, clientName, developers, companies'),
    ]);
    return entries.map((entry) => ({
        ...entry,
        createdBy: entry.createdBy ? (usersById.get(toRefId(entry.createdBy)) ?? null) : null,
        project: entry.project ? (projectsById.get(toRefId(entry.project)) ?? null) : null,
    }));
}

/** Populate `createdBy` (name) and `assignedTeachers` (name, email). */
async function populateProjects(projects) {
    const isArray = Array.isArray(projects);
    const list = isArray ? projects : (projects ? [projects] : []);
    if (!list.length) return isArray ? [] : null;

    const createdByIds = list.map((p) => toRefId(p.createdBy));
    const teacherIds = list.flatMap((p) => normalizeIdList(p.assignedTeachers));

    const [creatorsById, teachersById] = await Promise.all([
        fetchByIds('users', createdByIds, '_id, name'),
        fetchByIds('users', teacherIds, '_id, name, email'),
    ]);

    const populated = list.map((project) => ({
        ...project,
        createdBy: project.createdBy ? (creatorsById.get(toRefId(project.createdBy)) ?? null) : null,
        assignedTeachers: normalizeIdList(project.assignedTeachers)
            .map((id) => teachersById.get(id))
            .filter(Boolean),
    }));

    return isArray ? populated : populated[0];
}

// ---------------------------------------------------------------------------
// Finance project normalization, linked totals, and derived metrics
// ---------------------------------------------------------------------------

const VALID_ENTRY_TYPES = ['income', 'expense'];
const VALID_PAYMENT_FOR = ['general', 'client', 'team_member', 'company'];
const VALID_PROJECT_STATUS = ['processing', 'completed'];

const emptyLinkedTotals = () => ({
    income: 0,
    expense: 0,
    teamExpense: 0,
    companyExpense: 0,
    teamMembers: {},
    companies: {},
});

function toIsoOrNull(val) {
    if (!val) return null;
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizePurchase(purchase = {}) {
    return {
        _id: purchase._id ? str(purchase._id) : newId(),
        name: str(purchase.name || '').trim(),
        designation: str(purchase.designation || '').trim(),
        percentage: Number(purchase.percentage || 0),
        totalPayable: Number(purchase.totalPayable || 0),
    };
}

function normalizeParty(item = {}) {
    return {
        _id: item._id ? str(item._id) : newId(),
        name: str(item.name || '').trim(),
        designation: str(item.designation || '').trim(),
        percentage: Number(item.percentage || 0),
        totalPayable: Number(item.totalPayable || 0),
        paidAmount: Number(item.paidAmount || 0),
    };
}

function normalizeProjectPayload(body = {}) {
    const purchases = (body.purchases || []).map(normalizePurchase);
    const purchaseCost = purchases.length
        ? purchases.reduce((sum, p) => sum + p.totalPayable, 0)
        : Number(body.purchaseCost || 0);
    const status = VALID_PROJECT_STATUS.includes(body.status) ? body.status : 'processing';

    return {
        name: str(body.name ?? '').trim(),
        clientName: str(body.clientName ?? '').trim(),
        clientPhone: str(body.clientPhone || '').trim(),
        clientTotal: Number(body.clientTotal || 0),
        purchaseCost,
        purchases,
        clientReceived: Number(body.clientReceived || 0),
        developers: (body.developers || []).map(normalizeParty),
        companies: (body.companies || []).map(normalizeParty),
        status,
        startDate: toIsoOrNull(body.startDate) || nowISO(),
        completionDate: status === 'completed' ? (toIsoOrNull(body.completionDate) || nowISO()) : null,
        description: str(body.description || '').trim(),
        assignedTeachers: normalizeIdList(body.assignedTeachers),
    };
}

function validateProjectRequired(payload) {
    if (!payload.name) throw fail('Project name is required', 400);
    if (!payload.clientName) throw fail('Client name is required', 400);
    if (Number.isNaN(payload.clientTotal) || payload.clientTotal < 0) {
        throw fail('Client total must be a non-negative number', 400);
    }
}

function projectData(project, linkedTotals = {}, { extended = true } = {}) {
    const developers = (project.developers || []).map((developer) => ({
        ...developer,
        paidAmount: Number(linkedTotals.teamMembers?.[String(developer._id)] ?? developer.paidAmount ?? 0),
    }));
    const companies = (project.companies || []).map((company) => ({
        ...company,
        paidAmount: Number(linkedTotals.companies?.[String(company._id)] ?? company.paidAmount ?? 0),
    }));
    const developerTotal = developers.reduce((sum, d) => sum + Number(d.totalPayable || 0), 0);
    const savedDeveloperPaid = developers.reduce((sum, d) => sum + Number(d.paidAmount || 0), 0);
    const companyTotal = companies.reduce((sum, c) => sum + Number(c.totalPayable || 0), 0);
    const savedCompanyPaid = companies.reduce((sum, c) => sum + Number(c.paidAmount || 0), 0);
    const developerPaid = Number(linkedTotals.teamExpense ?? savedDeveloperPaid);
    const companyPaid = Number(linkedTotals.companyExpense ?? savedCompanyPaid);
    const clientTotal = Number(project.clientTotal || 0);
    const purchases = (project.purchases || []).map((p) => ({ ...p }));
    const purchaseCost = purchases.length
        ? purchases.reduce((sum, p) => sum + Number(p.totalPayable || 0), 0)
        : Number(project.purchaseCost || 0);
    const clientReceived = Number(linkedTotals.income ?? project.clientReceived ?? 0);
    const clientDue = Math.max(0, clientTotal - clientReceived);
    const developerDue = Math.max(0, developerTotal - developerPaid);
    const companyDue = Math.max(0, companyTotal - companyPaid);
    const remaining = clientTotal - purchaseCost - developerTotal - companyTotal;

    const metrics = extended
        ? {
            developerTotal,
            developerPaid,
            companyTotal,
            companyPaid,
            purchaseCost,
            remaining,
            clientDue,
            developerDue,
            companyDue,
            expectedProfit: companyTotal || clientTotal - purchaseCost - developerTotal,
            currentCash: developerDue,
            financialStatus: clientDue === 0 && developerDue === 0 && companyDue === 0 ? 'cleared' : 'outstanding',
        }
        : {
            developerTotal,
            developerPaid,
            companyTotal,
            purchaseCost,
            remaining,
            clientDue,
            developerDue,
            currentCash: developerDue,
        };

    return {
        ...project,
        developers,
        companies,
        purchases,
        clientReceived,
        purchaseCost,
        status: clientTotal > 0 && clientDue === 0 && developerDue === 0 ? 'completed' : 'processing',
        metrics,
    };
}

/**
 * Equivalent of FinanceEntry.aggregate([{ $match: { project: { $in: projectIds } } }, { $group: ... }]).
 */
async function fetchLinkedTotalsByProject(projectIds) {
    const ids = (projectIds || []).filter(Boolean).map(str);
    if (!ids.length) return {};

    const { data: entries, error } = await supabase
        .from('financeentries')
        .select('project, type, teamMemberId, companyId, amount')
        .in('project', ids);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }

    return (entries || []).reduce((totals, entry) => {
        const projectId = str(entry.project);
        if (!totals[projectId]) totals[projectId] = emptyLinkedTotals();
        const amount = Number(entry.amount || 0);
        if (entry.type === 'income' || entry.type === 'expense') {
            totals[projectId][entry.type] += amount;
        }
        if (entry.type === 'expense' && entry.teamMemberId) {
            const memberId = str(entry.teamMemberId);
            totals[projectId].teamMembers[memberId] = (totals[projectId].teamMembers[memberId] || 0) + amount;
            totals[projectId].teamExpense += amount;
        }
        if (entry.type === 'expense' && entry.companyId) {
            const companyId = str(entry.companyId);
            totals[projectId].companies[companyId] = (totals[projectId].companies[companyId] || 0) + amount;
            totals[projectId].companyExpense += amount;
        }
        return totals;
    }, {});
}

/** Fire-and-forget DB sync when derived status flips to `completed`. */
function syncCompletedProjects(rawProjects, derivedProjects) {
    const completedIds = derivedProjects
        .filter((derived, idx) => derived.status === 'completed' && rawProjects[idx]?.status !== 'completed')
        .map((derived) => str(derived._id));

    if (!completedIds.length) return;

    const now = nowISO();
    Promise.resolve(
        supabase
            .from('financeprojects')
            .update({ status: 'completed', completionDate: now, updatedAt: now })
            .in('_id', completedIds)
            .is('completionDate', null)
    ).catch(() => {});

    Promise.resolve(
        supabase
            .from('financeprojects')
            .update({ status: 'completed', updatedAt: now })
            .in('_id', completedIds)
            .not('completionDate', 'is', null)
    ).catch(() => {});
}

/** Insert in-app notifications for assigned teachers when project dates change. */
async function notifyAssignedTeachersOfDateChange(project) {
    const teacherIds = normalizeIdList(project.assignedTeachers);
    if (!teacherIds.length) return;

    const title = 'Project Updated 📁';
    const startLabel = project.startDate ? new Date(project.startDate).toLocaleDateString() : 'N/A';
    const completionLabel = project.completionDate ? new Date(project.completionDate).toLocaleDateString() : 'N/A';
    const message = `The project "${project.name}" has been updated. Start: ${startLabel}, Completion: ${completionLabel}.`;
    const ts = nowISO();

    const rows = teacherIds.map((userId) => ({
        _id: newId(),
        user: userId,
        title,
        message,
        type: 'project_updated',
        isRead: false,
        readAt: null,
        createdAt: ts,
        updatedAt: ts,
    }));

    try {
        const { error } = await supabase.from('usernotifications').insert(rows);
        if (error) console.error('Error creating project update notification:', error);
    } catch (err) {
        console.error('Error creating project update notification:', err);
    }
    // Real-time toast (old server route ke socket emit ki jagah).
    notifyRooms('new_browser_notification', rows.map((r) => r.user), {
        title,
        message,
        type: 'project_updated',
        url: '/teacher/projects',
    });
}

function validateEntryPayload(payload, { partial = false } = {}) {
    if (!partial || payload.type !== undefined) {
        if (!VALID_ENTRY_TYPES.includes(payload.type)) {
            throw fail('Entry type must be income or expense', 400);
        }
    }
    if (!partial || payload.title !== undefined) {
        if (!str(payload.title).trim()) throw fail('Title is required', 400);
    }
    if (!partial || payload.category !== undefined) {
        if (!str(payload.category).trim()) throw fail('Category is required', 400);
    }
    if (!partial || payload.amount !== undefined) {
        const amt = Number(payload.amount);
        if (Number.isNaN(amt) || amt < 0) {
            throw fail('Amount must be a non-negative number', 400);
        }
    }
    if (payload.paymentFor !== undefined && !VALID_PAYMENT_FOR.includes(payload.paymentFor)) {
        throw fail('Invalid paymentFor value', 400);
    }
}

// ---------------------------------------------------------------------------
// financeAPI — backend/routes/finance.js
// ---------------------------------------------------------------------------

export const financeAPI = {
    /**
     * GET /api/finance
     * → { success: true, data: entries, summary: { feeIncome, manualIncome,
     *     projectIncome, projectExpenses, totalIncome, totalExpenses, balance,
     *     categoryTotals } }
     */
    getAll: async (params = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, ['expense_management', 'project_management']);

        const { startDate, endDate } = params || {};
        const gteDate = startDate ? new Date(`${startDate}T00:00:00.000Z`) : null;
        const lteDate = endDate ? new Date(`${endDate}T23:59:59.999Z`) : null;
        const hasDateFilter = Boolean(gteDate || lteDate);

        let entryQuery = supabase.from('financeentries').select('*');
        if (gteDate && !Number.isNaN(gteDate.getTime())) {
            entryQuery = entryQuery.gte('transactionDate', gteDate.toISOString());
        }
        if (lteDate && !Number.isNaN(lteDate.getTime())) {
            entryQuery = entryQuery.lte('transactionDate', lteDate.toISOString());
        }
        entryQuery = entryQuery
            .order('transactionDate', { ascending: false })
            .order('createdAt', { ascending: false });

        const [{ data: rawEntries }, { data: fees }] = await Promise.all([
            run(entryQuery),
            run(supabase.from('fees').select('installments')),
        ]);

        const entries = await populateEntries(rawEntries);

        const feeIncome = (fees || []).reduce(
            (sum, fee) => sum + (fee.installments || [])
                .filter((item) => {
                    if (!item || item.status !== 'verified') return false;
                    if (!hasDateFilter) return true;
                    // Count verified fee income in the challan's scheduled month.
                    const incomeDate = new Date(item.dueDate);
                    if (Number.isNaN(incomeDate.getTime())) return false;
                    return (!gteDate || incomeDate >= gteDate) && (!lteDate || incomeDate <= lteDate);
                })
                .reduce((total, item) => total + Number(item.amount || 0), 0),
            0
        );

        const manualIncome = entries
            .filter((e) => e.type === 'income' && !e.project)
            .reduce((sum, e) => sum + Number(e.amount || 0), 0);
        const totalExpenses = entries
            .filter((e) => e.type === 'expense' && !e.project)
            .reduce((sum, e) => sum + Number(e.amount || 0), 0);
        const projectIncome = entries
            .filter((e) => e.type === 'income' && e.project)
            .reduce((sum, e) => sum + Number(e.amount || 0), 0);
        const projectExpenses = entries
            .filter((e) => e.type === 'expense' && e.project)
            .reduce((sum, e) => sum + Number(e.amount || 0), 0);
        const categoryTotals = entries
            .filter((e) => e.type === 'expense')
            .reduce((acc, entry) => {
                acc[entry.category] = (acc[entry.category] || 0) + Number(entry.amount || 0);
                return acc;
            }, {});

        return ok({
            success: true,
            data: entries,
            summary: {
                feeIncome,
                manualIncome,
                projectIncome,
                projectExpenses,
                totalIncome: feeIncome + manualIncome + projectIncome,
                totalExpenses: totalExpenses + projectExpenses,
                balance: feeIncome + manualIncome + projectIncome - totalExpenses - projectExpenses,
                categoryTotals,
            },
        });
    },

    /**
     * POST /api/finance
     * → 201 { success: true, data: entry }
     */
    create: async (data = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, ['expense_management', 'project_management']);
        validateEntryPayload(data);

        const ts = nowISO();
        const row = {
            _id: newId(),
            type: data.type,
            title: str(data.title).trim(),
            amount: Number(data.amount),
            category: str(data.category).trim(),
            project: data.project ? str(data.project) : null,
            paymentFor: data.paymentFor || 'general',
            teamMemberId: data.teamMemberId ? str(data.teamMemberId) : null,
            companyId: data.companyId ? str(data.companyId) : null,
            description: str(data.description || '').trim(),
            transactionDate: toIsoOrNull(data.transactionDate) || ts,
            createdBy: currentUserId() || str(user._id),
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: entry } = await runOne(
            supabase.from('financeentries').insert(row).select(),
            'Failed to create finance record'
        );
        return ok({ success: true, data: entry }, 201);
    },

    /**
     * PUT /api/finance/:id
     * → { success: true, data: entry }
     */
    update: async (id, data = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, ['expense_management', 'project_management']);
        validateEntryPayload(data, { partial: true });

        const patch = { updatedAt: nowISO() };
        if (data.type !== undefined) patch.type = data.type;
        if (data.title !== undefined) patch.title = str(data.title).trim();
        if (data.amount !== undefined) patch.amount = Number(data.amount);
        if (data.category !== undefined) patch.category = str(data.category).trim();
        if (data.project !== undefined) patch.project = data.project ? str(data.project) : null;
        if (data.paymentFor !== undefined) patch.paymentFor = data.paymentFor;
        if (data.teamMemberId !== undefined) patch.teamMemberId = data.teamMemberId ? str(data.teamMemberId) : null;
        if (data.companyId !== undefined) patch.companyId = data.companyId ? str(data.companyId) : null;
        if (data.description !== undefined) patch.description = str(data.description || '').trim();
        if (data.transactionDate !== undefined) patch.transactionDate = toIsoOrNull(data.transactionDate) || nowISO();

        const { data: entry } = await runOne(
            supabase.from('financeentries').update(patch).eq('_id', str(id)).select(),
            'Record not found'
        );
        return ok({ success: true, data: entry });
    },

    /**
     * DELETE /api/finance/:id
     * → { success: true }
     */
    delete: async (id) => {
        const user = requireUser();
        await requireScreenAccess(user, ['expense_management', 'project_management']);

        const { data } = await run(
            supabase.from('financeentries').delete().eq('_id', str(id)).select('_id')
        );
        if (!data.length) throw fail('Record not found', 404);
        return ok({ success: true });
    },

    /**
     * GET /api/finance/projects
     * → { success: true, data: projectsWithDerivedMetrics }
     */
    getProjects: async () => {
        const user = requireUser();
        await requireScreenAccess(user, ['expense_management', 'project_management']);

        const { data: rawProjects } = await run(
            supabase
                .from('financeprojects')
                .select('*')
                .order('startDate', { ascending: false })
                .order('createdAt', { ascending: false })
        );

        const populatedProjects = await populateProjects(rawProjects);
        const totalsByProject = await fetchLinkedTotalsByProject(rawProjects.map((p) => p._id));
        const data = populatedProjects.map((project) =>
            projectData(project, totalsByProject[str(project._id)] || emptyLinkedTotals(), { extended: true })
        );

        syncCompletedProjects(rawProjects, data);
        return ok({ success: true, data });
    },

    /**
     * POST /api/finance/projects
     * → 201 { success: true, data: projectWithDerivedMetrics }
     */
    createProject: async (data = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, ['expense_management', 'project_management']);

        const payload = normalizeProjectPayload(data);
        validateProjectRequired(payload);

        const ts = nowISO();
        const row = {
            _id: newId(),
            sourceTask: data.sourceTask ? str(data.sourceTask) : null,
            ...payload,
            createdBy: currentUserId() || str(user._id),
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: project } = await runOne(
            supabase.from('financeprojects').insert(row).select(),
            'Failed to create project'
        );
        return ok({ success: true, data: projectData(project, {}, { extended: true }) }, 201);
    },

    /**
     * PUT /api/finance/projects/:id
     * → { success: true, data: projectWithDerivedMetrics }
     */
    updateProject: async (id, data = {}) => {
        const user = requireUser();
        await requireScreenAccess(user, ['expense_management', 'project_management']);

        const { data: existingProject } = await runOne(
            supabase.from('financeprojects').select('*').eq('_id', str(id)).limit(1),
            'Project not found'
        );

        const payload = normalizeProjectPayload(data);
        validateProjectRequired(payload);
        payload.updatedAt = nowISO();

        const { data: project } = await runOne(
            supabase.from('financeprojects').update(payload).eq('_id', str(id)).select(),
            'Project not found'
        );

        const oldStart = toIsoOrNull(existingProject.startDate);
        const newStart = toIsoOrNull(project.startDate);
        const oldCompletion = toIsoOrNull(existingProject.completionDate);
        const newCompletion = toIsoOrNull(project.completionDate);
        if (oldStart !== newStart || oldCompletion !== newCompletion) {
            notifyAssignedTeachersOfDateChange(project);
        }

        return ok({ success: true, data: projectData(project, {}, { extended: true }) });
    },

    /**
     * DELETE /api/finance/projects/:id
     * → { success: true }
     */
    deleteProject: async (id) => {
        const user = requireUser();
        await requireScreenAccess(user, ['expense_management', 'project_management']);

        const { data } = await run(
            supabase.from('financeprojects').delete().eq('_id', str(id)).select('_id')
        );
        if (!data.length) throw fail('Project not found', 404);
        return ok({ success: true });
    },
};

// ---------------------------------------------------------------------------
// teacherFinanceAPI — backend/routes/teacherFinance.js
// ---------------------------------------------------------------------------

export const teacherFinanceAPI = {
    /**
     * GET /api/teacher/finance/projects (protect + authorize('teacher'))
     * → { success: true, data: assignedProjectsWithDerivedMetrics }
     */
    getAssignedProjects: async () => {
        const user = requireUser();
        requireRole(user, 'teacher');

        const { data: rawProjects } = await run(
            supabase
                .from('financeprojects')
                .select('*')
                .contains('assignedTeachers', [str(user._id)])
                .order('startDate', { ascending: false })
                .order('createdAt', { ascending: false })
        );

        const populatedProjects = await populateProjects(rawProjects);
        const totalsByProject = await fetchLinkedTotalsByProject(rawProjects.map((p) => p._id));
        const data = populatedProjects.map((project) =>
            projectData(project, totalsByProject[str(project._id)] || emptyLinkedTotals(), { extended: false })
        );

        syncCompletedProjects(rawProjects, data);
        return ok({ success: true, data });
    },

    /**
     * PUT /api/teacher/finance/projects/:id (protect + authorize('teacher'))
     * → { success: true, data: populatedProject }
     */
    updateProject: async (id, data = {}) => {
        const user = requireUser();
        requireRole(user, 'teacher');

        await runOne(
            supabase
                .from('financeprojects')
                .select('_id')
                .eq('_id', str(id))
                .contains('assignedTeachers', [str(user._id)])
                .limit(1),
            'Project not found or not assigned to you'
        );

        const updates = { updatedAt: nowISO() };
        if (data.name !== undefined) updates.name = str(data.name).trim();
        if (data.clientName !== undefined) updates.clientName = str(data.clientName).trim();
        if (data.clientPhone !== undefined) updates.clientPhone = str(data.clientPhone || '').trim();
        if (data.clientTotal !== undefined) {
            const total = Number(data.clientTotal || 0);
            if (Number.isNaN(total) || total < 0) {
                throw fail('Client total must be a non-negative number', 400);
            }
            updates.clientTotal = total;
        }
        if (data.purchases !== undefined) {
            updates.purchases = (data.purchases || []).map(normalizePurchase);
            updates.purchaseCost = updates.purchases.reduce((sum, p) => sum + p.totalPayable, 0);
        } else if (data.purchaseCost !== undefined) {
            updates.purchaseCost = Number(data.purchaseCost || 0);
        }
        if (data.clientReceived !== undefined) updates.clientReceived = Number(data.clientReceived || 0);
        if (data.developers !== undefined) updates.developers = (data.developers || []).map(normalizeParty);
        if (data.companies !== undefined) updates.companies = (data.companies || []).map(normalizeParty);
        if (data.status !== undefined) {
            if (!VALID_PROJECT_STATUS.includes(data.status)) {
                throw fail('Invalid project status', 400);
            }
            updates.status = data.status;
        }
        if (data.startDate !== undefined) updates.startDate = toIsoOrNull(data.startDate);
        if (data.completionDate !== undefined) updates.completionDate = toIsoOrNull(data.completionDate);
        if (data.description !== undefined) updates.description = str(data.description || '').trim();

        const { data: updated } = await runOne(
            supabase.from('financeprojects').update(updates).eq('_id', str(id)).select(),
            'Project not found or not assigned to you'
        );

        const populated = await populateProjects(updated);
        return ok({ success: true, data: populated });
    },
};

// ---------------------------------------------------------------------------
// paymentMethodAPI — backend/routes/paymentMethods.js
// ---------------------------------------------------------------------------

export const paymentMethodAPI = {
    /**
     * GET /api/payment-methods/public (public — no auth required)
     * → { success: true, data: activeMethods }
     */
    getPublic: async () => {
        const { data } = await run(
            supabase
                .from('paymentmethods')
                .select('*')
                .eq('isActive', true)
                .order('order', { ascending: true })
                .order('createdAt', { ascending: true })
        );
        return ok({ success: true, data });
    },

    /**
     * GET /api/payment-methods (protect + requireScreenAccess('fee_verification'))
     * → { success: true, data: allMethods }
     */
    getAll: async () => {
        const user = requireUser();
        await requireScreenAccess(user, 'fee_verification');

        const { data } = await run(
            supabase
                .from('paymentmethods')
                .select('*')
                .order('order', { ascending: true })
                .order('createdAt', { ascending: true })
        );
        return ok({ success: true, data });
    },

    /**
     * POST /api/payment-methods (protect + authorize('admin'))
     * → 201 { success: true, data: method }
     */
    create: async (data = {}) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const bankName = str(data.bankName ?? '').trim();
        const accountName = str(data.accountName ?? '').trim();
        const accountNumber = str(data.accountNumber ?? '').trim();
        if (!bankName) throw fail('Bank name is required', 400);
        if (!accountName) throw fail('Account name is required', 400);
        if (!accountNumber) throw fail('Account number is required', 400);

        const ts = nowISO();
        const row = {
            _id: newId(),
            bankName,
            accountName,
            accountNumber,
            imageLink: data.imageLink !== undefined ? str(data.imageLink) : '',
            color: data.color !== undefined ? str(data.color) : '#10b981',
            isActive: data.isActive !== undefined ? Boolean(data.isActive) : true,
            order: data.order !== undefined ? Number(data.order) : 0,
            createdAt: ts,
            updatedAt: ts,
        };

        const { data: method } = await runOne(
            supabase.from('paymentmethods').insert(row).select(),
            'Failed to create payment method'
        );
        return ok({ success: true, data: method }, 201);
    },

    /**
     * PUT /api/payment-methods/:id (protect + authorize('admin'))
     * → { success: true, data: method }
     */
    update: async (id, data = {}) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const patch = { updatedAt: nowISO() };
        if (data.bankName !== undefined) {
            const val = str(data.bankName).trim();
            if (!val) throw fail('Bank name is required', 400);
            patch.bankName = val;
        }
        if (data.accountName !== undefined) {
            const val = str(data.accountName).trim();
            if (!val) throw fail('Account name is required', 400);
            patch.accountName = val;
        }
        if (data.accountNumber !== undefined) {
            const val = str(data.accountNumber).trim();
            if (!val) throw fail('Account number is required', 400);
            patch.accountNumber = val;
        }
        if (data.imageLink !== undefined) patch.imageLink = str(data.imageLink);
        if (data.color !== undefined) patch.color = str(data.color);
        if (data.isActive !== undefined) patch.isActive = Boolean(data.isActive);
        if (data.order !== undefined) patch.order = Number(data.order);

        const { data: method } = await runOne(
            supabase.from('paymentmethods').update(patch).eq('_id', str(id)).select(),
            'Payment method not found'
        );
        return ok({ success: true, data: method });
    },

    /**
     * DELETE /api/payment-methods/:id (protect + authorize('admin'))
     * → { success: true, message: 'Deleted successfully' }
     */
    delete: async (id) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const { data } = await run(
            supabase.from('paymentmethods').delete().eq('_id', str(id)).select('_id')
        );
        if (!data.length) throw fail('Payment method not found', 404);
        return ok({ success: true, message: 'Deleted successfully' });
    },
};
