/**
 * Supabase-backed implementation of five API contract modules:
 *
 *   - googleDriveAPI   → backend/routes/googleDrive.js
 *   - reportAPI        → backend/routes/reports.js
 *   - emailAPI         → backend/routes/email.js
 *   - lmsUpdateAPI     → backend/routes/lmsUpdate.js
 *   - successStoryAPI  → backend/routes/successStories.js
 *
 * Every export keeps the exact method names/signatures of
 * `frontend/src/services/api.js` and returns axios-compatible `{ data }`
 * payloads (via `ok()`) or throws axios-compatible errors
 * (`err.response.data.message`, via `fail()`).
 *
 * Server-only operations (Google Drive OAuth/upload/delete/list and SMTP email)
 * fail cleanly with HTTP 501 and `{ requiresEdgeFunction: true }`.
 */

import { supabase } from '../../utils/supabase';
import { serverRequest } from './_server';
import {
    ok,
    fail,
    run,
    runCount,
    requireUser,
    currentUserId,
    newId,
    nowISO,
    str,
    uploadFile,
    deleteFile,
} from './_client';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function requireRole(user, ...roles) {
    if (!roles.includes(user.role)) {
        throw fail(`Role '${user.role}' is not authorized to access this resource`, 403);
    }
    return user;
}

function getExt(filename) {
    const base = getBasename(filename);
    const idx = base.lastIndexOf('.');
    return idx > 0 ? base.slice(idx).toLowerCase() : '';
}

function getBasename(value) {
    const parts = str(value).split(/[\\/]/);
    return parts[parts.length - 1] || '';
}

function randomHexToken(bytes = 32) {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const buf = new Uint8Array(bytes);
        crypto.getRandomValues(buf);
        return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return `${newId()}${newId()}${newId()}`.slice(0, bytes * 2);
}

function isStorageRef(ref) {
    const value = str(ref);
    return Boolean(value && (value.includes('/') || value.startsWith('http')));
}

async function getSetting(key) {
    const { data, error } = await supabase
        .from('systemsettings')
        .select('*')
        .eq('key', str(key))
        .limit(1);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    return data?.[0] || null;
}

async function upsertSetting(key, value, updatedBy) {
    const existing = await getSetting(key);
    const ts = nowISO();

    if (existing) {
        const { data, error } = await supabase
            .from('systemsettings')
            .update({ value, updatedBy, updatedAt: ts })
            .eq('_id', existing._id)
            .select();
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        return data?.[0] || null;
    }

    const row = {
        _id: newId(),
        key: str(key),
        value,
        updatedBy,
        createdAt: ts,
        updatedAt: ts,
    };
    const { data, error } = await supabase.from('systemsettings').insert(row).select();
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    return data?.[0] || null;
}

async function deleteSetting(key) {
    const { error } = await supabase.from('systemsettings').delete().eq('key', str(key));
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
}

// ---------------------------------------------------------------------------
// googleDriveAPI — backend/routes/googleDrive.js (via the Express bridge)
// ---------------------------------------------------------------------------

/** Drive connections are shared across profiles that use the same email. */
async function getLinkedUserIds(userId) {
    const { data: userRows, error: userErr } = await supabase
        .from('users')
        .select('_id, email')
        .eq('_id', userId)
        .limit(1);
    if (userErr) {
        throw fail(userErr.message || 'Database request failed', userErr.status || 400, { code: userErr.code });
    }
    const email = userRows?.[0]?.email;
    if (!email) return [userId];

    const { data: linked, error: linkErr } = await supabase
        .from('users')
        .select('_id')
        .eq('email', email);
    if (linkErr) {
        throw fail(linkErr.message || 'Database request failed', linkErr.status || 400, { code: linkErr.code });
    }
    const ids = (linked || []).map((u) => u._id).filter(Boolean);
    return ids.length ? ids : [userId];
}

async function getSharedDriveConnection(userId) {
    const linkedUserIds = await getLinkedUserIds(userId);
    const { data, error } = await supabase
        .from('googledriveconnections')
        .select('_id, user, googleEmail, connectedAt')
        .in('user', linkedUserIds)
        .order('connectedAt', { ascending: false, nullsFirst: false })
        .limit(1);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    return data?.[0] || null;
}

export const googleDriveAPI = {
    /**
     * GET /api/google-drive/status (protect)
     * → { success: true, configured, connected, googleEmail }
     *
     * `configured` only exists server-side (it reflects GOOGLE_DRIVE_* env), so
     * the backend answer wins; if the backend is unreachable we still report
     * the connection stored in Supabase with configured=false.
     */
    getStatus: async () => {
        const user = requireUser();
        try {
            const response = await serverRequest('/google-drive/status');
            return ok({
                success: true,
                configured: Boolean(response.data?.configured),
                connected: Boolean(response.data?.connected),
                googleEmail: response.data?.googleEmail || '',
            });
        } catch (error) {
            if (error.response?.status === 401) throw error;
            const connection = await getSharedDriveConnection(user._id);
            return ok({
                success: true,
                configured: false,
                connected: Boolean(connection),
                googleEmail: connection?.googleEmail || '',
            });
        }
    },

    /**
     * GET /api/google-drive/auth-url (protect)
     * → { success: true, url }
     */
    getAuthUrl: async () => {
        requireUser();
        const response = await serverRequest('/google-drive/auth-url');
        return ok({ success: true, url: response.data?.url });
    },

    /**
     * POST /api/google-drive/upload (protect, multipart)
     * → { success: true, file } (folder + files already on Drive)
     */
    upload: async (formData, onUploadProgress) => {
        requireUser();
        const response = await serverRequest('/google-drive/upload', {
            method: 'POST',
            formData,
            onUploadProgress,
        });
        return ok(response.data, response.status);
    },

    /**
     * DELETE /api/google-drive/files/:fileId (protect)
     */
    deleteFile: async (fileId) => {
        requireUser();
        const response = await serverRequest(`/google-drive/files/${encodeURIComponent(fileId)}`, {
            method: 'DELETE',
        });
        return ok(response.data);
    },

    /**
     * GET /api/google-drive/folders/:folderId/files (protect)
     * → { success: true, folder: { id, name, webViewLink, files: [...] } }
     */
    listFolderFiles: async (folderId) => {
        requireUser();
        const response = await serverRequest(`/google-drive/folders/${encodeURIComponent(folderId)}/files`);
        return ok(response.data);
    },

    /**
     * DELETE /api/google-drive/disconnect (protect)
     * Removes shared Google Drive connections for all profiles sharing this email.
     */
    disconnect: async () => {
        const user = requireUser();
        const linkedUserIds = await getLinkedUserIds(user._id);
        const { error } = await supabase
            .from('googledriveconnections')
            .delete()
            .in('user', linkedUserIds);
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }
        return ok({
            success: true,
            message: 'Google Drive disconnected from all profiles linked to this email',
        });
    },
};

// ---------------------------------------------------------------------------
// reportAPI — backend/routes/reports.js
// ---------------------------------------------------------------------------

const MAX_REPORT_SIZE = 12 * 1024 * 1024;
const REPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

async function uploadReport(role, userId, formData) {
    const user = requireUser();
    requireRole(user, 'admin');

    if (!['intern', 'student'].includes(role)) {
        throw fail('Invalid report role', 400);
    }

    const { data: userRows, error: userErr } = await supabase
        .from('users')
        .select('_id, name')
        .eq('_id', str(userId))
        .eq('role', role)
        .limit(1);
    if (userErr) {
        throw fail(userErr.message || 'Database request failed', userErr.status || 400, { code: userErr.code });
    }
    const reportUser = userRows?.[0];
    if (!reportUser) {
        throw fail('Student/Intern not found', 404);
    }

    const file = formData instanceof FormData
        ? formData.get('report')
        : (formData?.report || formData);
    if (!file) {
        throw fail('PDF report is required', 400);
    }
    if (file.type && file.type !== 'application/pdf') {
        throw fail('PDF report is required', 400);
    }
    if (typeof file.size === 'number' && file.size > MAX_REPORT_SIZE) {
        throw fail('PDF report exceeds the 12MB limit', 400);
    }

    const rawName = str(file.name || `${role}-report.pdf`).trim() || `${role}-report.pdf`;
    const originalName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
    const safeStorageName = originalName
        .replace(/[^\w.-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '') || 'report.pdf';

    const token = randomHexToken(32);
    const storagePath = `reports/${role}/${reportUser._id}/${token}-${safeStorageName}`;
    const { data: uploaded } = await uploadFile(storagePath, file);

    const ts = nowISO();
    const record = {
        _id: newId(),
        token,
        user: reportUser._id,
        fileName: originalName,
        contentType: 'application/pdf',
        expiresAt: new Date(Date.now() + REPORT_TTL_MS).toISOString(),
        createdAt: ts,
        updatedAt: ts,
    };

    try {
        await run(supabase.from('sharedreports').insert(record));
    } catch (err) {
        try { await deleteFile(uploaded.path); } catch { /* ignore cleanup error */ }
        throw err;
    }

    return ok({
        success: true,
        url: uploaded.url,
        path: uploaded.url,
        storagePath: uploaded.path,
        token,
        fileName: originalName,
        expiresIn: '30 days',
    });
}

export const reportAPI = {
    uploadInternReport: (internId, formData) => uploadReport('intern', internId, formData),
    uploadStudentReport: (studentId, formData) => uploadReport('student', studentId, formData),
};

// ---------------------------------------------------------------------------
// emailAPI — backend/routes/email.js
// ---------------------------------------------------------------------------

export const emailAPI = {
    /**
     * POST /api/email/send (protect + authorize('admin', 'teacher'))
     * SMTP delivery lives on the Express backend; the request is forwarded
     * there with the signed-in admin/teacher's backend JWT.
     */
    send: async (payload) => {
        const user = requireUser();
        requireRole(user, 'admin', 'teacher');
        const response = await serverRequest('/email/send', {
            method: 'POST',
            json: payload || {},
        });
        return ok(response.data, response.status);
    },
};

// ---------------------------------------------------------------------------
// lmsUpdateAPI — backend/routes/lmsUpdate.js
// ---------------------------------------------------------------------------

const ACTIVE_GIF_KEY = 'loading_gif';
const GIF_LIBRARY_KEY = 'loading_gif_library';
const SOCIAL_LINKS_KEY = 'social_link_groups';
const CURSOR_KEY = 'custom_cursor';
const CURSORS_LIST_KEY = 'custom_cursors_list';

const ALLOWED_GIF_EXT = new Set(['.gif', '.png', '.webp', '.svg', '.apng', '.jpg', '.jpeg']);
const MAX_GIF_SIZE = 20 * 1024 * 1024;

const SOCIAL_PLATFORMS = new Set([
    'website', 'email', 'whatsapp', 'facebook', 'instagram', 'linkedin', 'x',
    'youtube', 'tiktok', 'threads', 'github', 'snapchat', 'pinterest',
]);

// Cursor-set sites serve size variant CSS URLs (-128/-64/-32). Always use -32.
const normalizeCursorSize = (cssUrl) => str(cssUrl).replace(
    /-(?:16|24|48|64|80|96|128|160|192|256)\.css/gi,
    '-32.css'
);

const sanitizeCursor = (input) => {
    const cssUrl = str(input?.cssUrl).trim().slice(0, 500);
    if (!cssUrl) return { name: '', cssUrl: '' };
    let parsed;
    try {
        parsed = new URL(cssUrl);
    } catch {
        throw fail('Valid CSS URL daalein.', 400);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw fail('Sirf http/https URL allowed hai.', 400);
    }
    if (!/\.css(\?|#|$)/i.test(parsed.pathname + parsed.search)) {
        throw fail('Ye CSS file ka URL nahi hai (.css ending chahiye).', 400);
    }
    const name = str(input?.name).trim().slice(0, 80) || 'Custom Cursor';
    return { name, cssUrl: normalizeCursorSize(parsed.toString()) };
};

const sanitizeGroups = (input) => {
    if (!Array.isArray(input)) throw fail('Groups array required.', 400);
    return input.slice(0, 10).map((group) => ({
        id: str(group?.id).trim().slice(0, 64),
        title: str(group?.title).trim().slice(0, 80),
        ...(group?.badge ? { badge: str(group.badge).trim().slice(0, 20) } : {}),
        links: (Array.isArray(group?.links) ? group.links : []).slice(0, 50).map((link) => ({
            platform: SOCIAL_PLATFORMS.has(link?.platform) ? link.platform : 'website',
            label: str(link?.label).trim().slice(0, 40),
            href: str(link?.href).trim().slice(0, 500),
        })).filter((link) => link.href),
    })).filter((group) => group.id && group.title);
};

const sanitizeGifStem = (originalName) => {
    const ext = getExt(originalName);
    const base = getBasename(originalName);
    const rawStem = ext ? base.slice(0, -ext.length) : base;
    const stem = rawStem
        .replace(/[^\w\- ]+/g, '')
        .replace(/\s+/g, '-')
        .replace(/^-+|-+$/g, '');
    return stem || 'loading';
};

const readFileAsDataUrl = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(fail('File read nahi ho saki.', 400));
    reader.readAsDataURL(file);
});

async function readGifLibrary() {
    const setting = await getSetting(GIF_LIBRARY_KEY);
    const value = setting?.value;
    if (!Array.isArray(value)) return [];
    return value.filter((entry) => (
        entry
        && typeof entry.name === 'string'
        && typeof entry.dataUrl === 'string'
        && entry.dataUrl.startsWith('data:image/')
        && ALLOWED_GIF_EXT.has(getExt(entry.name))
    ));
}

async function writeGifLibrary(entries) {
    await upsertSetting(GIF_LIBRARY_KEY, entries, currentUserId());
}

const toGifFile = (entry, activeName) => ({
    name: entry.name,
    url: entry.dataUrl,
    size: Number(entry.size || 0),
    modifiedAt: entry.modifiedAt || null,
    isActive: entry.name === activeName,
});

function uniqueGifFilename(originalName, existingNames) {
    const ext = getExt(originalName);
    const stem = sanitizeGifStem(originalName);
    let candidate = `${stem}${ext}`;
    let counter = 1;
    while (existingNames.has(candidate)) {
        candidate = `${stem}-${counter}${ext}`;
        counter += 1;
    }
    return candidate;
}

export const lmsUpdateAPI = {
    /**
     * GET /api/lms-update/loading-gifs (protect + authorize('admin'))
     * → { success: true, data: files, active: activeName }
     */
    listGifs: async () => {
        const user = requireUser();
        requireRole(user, 'admin');

        const [setting, entries] = await Promise.all([
            getSetting(ACTIVE_GIF_KEY),
            readGifLibrary(),
        ]);
        const activeName = typeof setting?.value === 'string' ? setting.value : null;

        const files = entries.map((entry) => toGifFile(entry, activeName));
        files.sort((a, b) => new Date(b.modifiedAt || 0) - new Date(a.modifiedAt || 0));

        return ok({ success: true, data: files, active: activeName });
    },

    /**
     * POST /api/lms-update/loading-gifs (protect + authorize('admin'))
     * → 201 { success: true, data: { name, url } }
     */
    uploadGif: async (formData, onUploadProgress) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const file = formData instanceof FormData
            ? formData.get('file')
            : (formData?.file || formData);
        if (!file) {
            throw fail('Sirf GIF ya image file upload ho sakti hai.', 400);
        }

        const ext = getExt(file.name);
        if (!ALLOWED_GIF_EXT.has(ext)) {
            throw fail('Sirf GIF ya image file upload ho sakti hai.', 400);
        }
        if (typeof file.size === 'number' && file.size > MAX_GIF_SIZE) {
            throw fail('File too large (max 20MB).', 400);
        }

        const existingEntries = await readGifLibrary();
        const existingNames = new Set(existingEntries.map((e) => e.name));
        const filename = uniqueGifFilename(file.name, existingNames);
        let dataUrl = await readFileAsDataUrl(file);
        const mimeByExt = {
            '.gif': 'image/gif',
            '.png': 'image/png',
            '.webp': 'image/webp',
            '.svg': 'image/svg+xml',
            '.apng': 'image/apng',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
        };
        if (!dataUrl.startsWith('data:image/')) {
            const comma = dataUrl.indexOf(',');
            const mime = mimeByExt[ext];
            if (!mime || comma < 0) {
                throw fail('Sirf GIF ya image file upload ho sakti hai.', 400);
            }
            dataUrl = `data:${mime};base64,${dataUrl.slice(comma + 1)}`;
        }

        const next = [
            {
                name: filename,
                dataUrl,
                size: Number(file.size || 0),
                modifiedAt: nowISO(),
            },
            ...existingEntries,
        ];
        await writeGifLibrary(next);
        if (typeof onUploadProgress === 'function') {
            const total = Number(file.size || 1);
            onUploadProgress({ loaded: total, total });
        }

        return ok({ success: true, data: { name: filename, url: dataUrl } }, 201);
    },

    /**
     * DELETE /api/lms-update/loading-gifs/:filename (protect + authorize('admin'))
     * → { success: true, message: 'File deleted.' }
     */
    deleteGif: async (name) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const safeName = getBasename(name);
        if (!safeName || safeName !== str(name) || !ALLOWED_GIF_EXT.has(getExt(safeName))) {
            throw fail('Invalid file name.', 400);
        }

        const existingEntries = await readGifLibrary();
        if (!existingEntries.some((entry) => entry.name === safeName)) {
            throw fail('File not found.', 404);
        }

        await writeGifLibrary(existingEntries.filter((entry) => entry.name !== safeName));

        const setting = await getSetting(ACTIVE_GIF_KEY);
        if (setting?.value === safeName) {
            await deleteSetting(ACTIVE_GIF_KEY);
        }

        return ok({ success: true, message: 'File deleted.' });
    },

    /**
     * POST /api/lms-update/loading-gifs/active (protect + authorize('admin'))
     * → { success: true, data: { name, url } }
     */
    setActiveGif: async (name) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const safeName = getBasename(name);
        if (!safeName || !ALLOWED_GIF_EXT.has(getExt(safeName))) {
            throw fail('File not found.', 400);
        }

        const existingEntries = await readGifLibrary();
        const selected = existingEntries.find((entry) => entry.name === safeName);
        if (!selected) {
            throw fail('File not found.', 400);
        }

        await upsertSetting(ACTIVE_GIF_KEY, safeName, currentUserId());
        return ok({ success: true, data: { name: safeName, url: selected.dataUrl } });
    },

    /**
     * GET /api/lms-update/active (public)
     * → { success: true, data: { name, url } | null }
     */
    getActiveGif: async () => {
        const setting = await getSetting(ACTIVE_GIF_KEY);
        const name = typeof setting?.value === 'string' ? getBasename(setting.value) : '';
        if (name && ALLOWED_GIF_EXT.has(getExt(name))) {
            const entries = await readGifLibrary();
            const selected = entries.find((entry) => entry.name === name);
            if (selected) {
                return ok({ success: true, data: { name, url: selected.dataUrl } });
            }
        }
        return ok({ success: true, data: null });
    },

    /**
     * GET /api/lms-update/social-links (public)
     * → { success: true, data: groups | null }
     */
    getSocialLinks: async () => {
        const setting = await getSetting(SOCIAL_LINKS_KEY);
        return ok({ success: true, data: Array.isArray(setting?.value) ? setting.value : null });
    },

    /**
     * PUT /api/lms-update/social-links (protect + authorize('admin'))
     * → { success: true, data: groups }
     */
    saveSocialLinks: async (groups) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const sanitized = sanitizeGroups(groups);
        await upsertSetting(SOCIAL_LINKS_KEY, sanitized, currentUserId());
        return ok({ success: true, data: sanitized });
    },

    /**
     * GET /api/lms-update/cursor (public)
     * → { success: true, data: { name, cssUrl } | null }
     */
    getCursor: async () => {
        const setting = await getSetting(CURSOR_KEY);
        const value = setting?.value;
        if (value && typeof value === 'object' && value.cssUrl) {
            return ok({
                success: true,
                data: {
                    name: value.name || 'Custom Cursor',
                    cssUrl: normalizeCursorSize(value.cssUrl),
                },
            });
        }
        return ok({ success: true, data: null });
    },

    /**
     * PUT /api/lms-update/cursor (protect + authorize('admin'))
     * → { success: true, data: cursor | null }
     */
    saveCursor: async (data) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const cursor = sanitizeCursor(data || {});
        await upsertSetting(CURSOR_KEY, cursor, currentUserId());
        return ok({ success: true, data: cursor.cssUrl ? cursor : null });
    },

    /**
     * GET /api/lms-update/cursors (protect + authorize('admin'))
     * → { success: true, data: cursor[] }
     */
    listCursors: async () => {
        const user = requireUser();
        requireRole(user, 'admin');

        const setting = await getSetting(CURSORS_LIST_KEY);
        return ok({ success: true, data: Array.isArray(setting?.value) ? setting.value : [] });
    },

    /**
     * POST /api/lms-update/cursors (protect + authorize('admin'))
     * → 201 { success: true, data: cursor[] }
     */
    addCursor: async (data) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const cursor = sanitizeCursor(data || {});
        if (!cursor.cssUrl) throw fail('CSS URL required.', 400);

        const setting = await getSetting(CURSORS_LIST_KEY);
        const list = Array.isArray(setting?.value) ? setting.value : [];
        if (list.some((item) => item?.cssUrl === cursor.cssUrl)) {
            return ok({ success: true, data: list });
        }

        const next = [...list, cursor].slice(0, 30);
        await upsertSetting(CURSORS_LIST_KEY, next, currentUserId());
        return ok({ success: true, data: next }, 201);
    },

    /**
     * DELETE /api/lms-update/cursors?cssUrl=... (protect + authorize('admin'))
     * → { success: true, data: cursor[] }
     */
    removeCursor: async (cssUrl) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const targetUrl = str(cssUrl).trim();
        const setting = await getSetting(CURSORS_LIST_KEY);
        const list = Array.isArray(setting?.value) ? setting.value : [];
        const next = list.filter((item) => item?.cssUrl !== targetUrl);
        await upsertSetting(CURSORS_LIST_KEY, next, currentUserId());

        const activeSetting = await getSetting(CURSOR_KEY);
        if (normalizeCursorSize(activeSetting?.value?.cssUrl) === targetUrl) {
            await upsertSetting(CURSOR_KEY, { name: '', cssUrl: '' }, currentUserId());
        }

        return ok({ success: true, data: next });
    },
};

// ---------------------------------------------------------------------------
// successStoryAPI — backend/routes/successStories.js
// ---------------------------------------------------------------------------

const MAX_STORY_IMAGE_SIZE = 5 * 1024 * 1024;

const toBoolean = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return fallback;
};

function isUploadableFile(value) {
    if (!value || typeof value !== 'object') return false;
    if (typeof File !== 'undefined' && value instanceof File) return true;
    if (typeof Blob !== 'undefined' && value instanceof Blob) return true;
    return false;
}

function parseStoryInput(data) {
    if (data instanceof FormData) {
        const fields = {};
        let imageFile = null;
        for (const [key, value] of data.entries()) {
            if (key === 'image') {
                if (isUploadableFile(value)) imageFile = value;
            } else {
                fields[key] = value;
            }
        }
        return { fields, imageFile };
    }

    const fields = { ...(data || {}) };
    const imageFile = isUploadableFile(fields.image) ? fields.image : null;
    if (imageFile) delete fields.image;
    return { fields, imageFile };
}

async function uploadStoryImageFile(imageFile) {
    if (imageFile.type && !imageFile.type.startsWith('image/')) {
        throw fail('Only image files are allowed', 400);
    }
    if (typeof imageFile.size === 'number' && imageFile.size > MAX_STORY_IMAGE_SIZE) {
        throw fail('Image must be smaller than 5 MB', 400);
    }
    const rawName = str(imageFile.name || 'story-image').trim() || 'story-image';
    const safeName = rawName.replace(/[^\w.-]+/g, '-').replace(/-+/g, '-') || 'story-image';
    const storagePath = `success-stories/${newId()}-${safeName}`;
    const { data: uploaded } = await uploadFile(storagePath, imageFile);
    return { url: uploaded.url, fileId: uploaded.path };
}

async function attachCreatedBy(stories) {
    const list = Array.isArray(stories) ? stories : [stories];
    const ids = [...new Set(list.map((s) => s?.createdBy).filter(Boolean))];
    if (!ids.length) return stories;

    const { data, error } = await supabase
        .from('users')
        .select('_id, name, role')
        .in('_id', ids);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    const byId = new Map((data || []).map((u) => [String(u._id), u]));
    for (const story of list) {
        if (!story) continue;
        story.createdBy = story.createdBy ? (byId.get(String(story.createdBy)) || null) : null;
    }
    return stories;
}

async function withLikeMeta(stories, userId) {
    const ids = stories.map((s) => s?._id).filter(Boolean);
    if (!ids.length) return [];

    const { data: likes, error } = await supabase
        .from('successstorylikes')
        .select('story, user')
        .in('story', ids);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }

    const countMap = new Map();
    const likedSet = new Set();
    for (const like of likes || []) {
        const storyId = String(like.story);
        countMap.set(storyId, (countMap.get(storyId) || 0) + 1);
        if (userId && String(like.user) === String(userId)) {
            likedSet.add(storyId);
        }
    }

    return stories.map((story) => ({
        ...story,
        likesCount: countMap.get(String(story._id)) || 0,
        likedByMe: likedSet.has(String(story._id)),
    }));
}

async function fetchStoryById(id) {
    const { data, error } = await supabase
        .from('successstories')
        .select('*')
        .eq('_id', str(id))
        .limit(1);
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    }
    return data?.[0] || null;
}

export const successStoryAPI = {
    /**
     * GET /api/success-stories (protect)
     * → { success: true, data: story[] }
     */
    getPublished: async () => {
        const user = requireUser();

        const { data: stories, error } = await supabase
            .from('successstories')
            .select('*')
            .eq('isPublished', true)
            .order('postDate', { ascending: false, nullsFirst: false })
            .order('createdAt', { ascending: false });
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }

        const rows = (stories || []).map((s) => ({ ...s }));
        await attachCreatedBy(rows);
        const data = await withLikeMeta(rows, user._id);
        return ok({ success: true, data });
    },

    /**
     * GET /api/success-stories/admin (protect + authorize('admin'))
     * → { success: true, data: story[] }
     */
    getAdmin: async () => {
        const user = requireUser();
        requireRole(user, 'admin');

        const { data: stories, error } = await supabase
            .from('successstories')
            .select('*')
            .order('postDate', { ascending: false, nullsFirst: false })
            .order('createdAt', { ascending: false });
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }

        const rows = (stories || []).map((s) => ({ ...s }));
        await attachCreatedBy(rows);
        const data = await withLikeMeta(rows, user._id);
        return ok({ success: true, data });
    },

    /**
     * GET /api/success-stories/:id (protect)
     * → { success: true, data: story }
     */
    getOne: async (id) => {
        const user = requireUser();
        const story = await fetchStoryById(id);

        if (!story || (!story.isPublished && user.role !== 'admin')) {
            throw fail('Success story not found', 404);
        }

        const row = { ...story };
        await attachCreatedBy(row);
        const [data] = await withLikeMeta([row], user._id);
        return ok({ success: true, data });
    },

    /**
     * POST /api/success-stories (protect + authorize('admin'))
     * → 201 { success: true, data: story }
     */
    create: async (data) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const { fields, imageFile } = parseStoryInput(data);
        const title = str(fields.title).trim();
        const shortDescription = str(fields.shortDescription).trim();
        const fullDescription = str(fields.fullDescription);

        if (!title) throw fail('Title is required', 400);
        if (!shortDescription) throw fail('Short description is required', 400);
        if (!fullDescription.trim()) throw fail('Full description is required', 400);
        if (!imageFile) throw fail('Featured image is required', 400);

        const uploaded = await uploadStoryImageFile(imageFile);
        const ts = nowISO();
        const row = {
            _id: newId(),
            title,
            shortDescription,
            fullDescription,
            image: uploaded.url,
            imageFileId: uploaded.fileId,
            postDate: ts,
            isPublished: toBoolean(fields.isPublished, true),
            createdBy: user._id,
            createdAt: ts,
            updatedAt: ts,
        };

        try {
            const { data: inserted, error } = await supabase
                .from('successstories')
                .insert(row)
                .select();
            if (error) {
                throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
            }
            return ok({ success: true, data: inserted?.[0] || row }, 201);
        } catch (err) {
            try { await deleteFile(uploaded.fileId); } catch { /* ignore cleanup error */ }
            throw err;
        }
    },

    /**
     * PUT /api/success-stories/:id (protect + authorize('admin'))
     * → { success: true, data: updated }
     */
    update: async (id, data) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const story = await fetchStoryById(id);
        if (!story) throw fail('Success story not found', 404);

        const { fields, imageFile } = parseStoryInput(data);
        const bodyData = { ...fields };
        delete bodyData._id;
        delete bodyData.createdAt;
        delete bodyData.createdBy;
        delete bodyData.image;
        delete bodyData.imageFileId;

        const hasExistingField = 'existingImage' in bodyData;
        const existingImage = bodyData.existingImage;
        delete bodyData.existingImage;

        let newUpload = null;
        if (imageFile) {
            newUpload = await uploadStoryImageFile(imageFile);
            bodyData.image = newUpload.url;
            bodyData.imageFileId = newUpload.fileId;
        } else if (hasExistingField) {
            bodyData.image = existingImage || '';
            if (!existingImage) bodyData.imageFileId = '';
        }

        if (bodyData.title !== undefined && !str(bodyData.title).trim()) {
            if (newUpload?.fileId) {
                try { await deleteFile(newUpload.fileId); } catch { /* ignore */ }
            }
            throw fail('Title is required', 400);
        }
        if (bodyData.shortDescription !== undefined && !str(bodyData.shortDescription).trim()) {
            if (newUpload?.fileId) {
                try { await deleteFile(newUpload.fileId); } catch { /* ignore */ }
            }
            throw fail('Short description is required', 400);
        }
        if (bodyData.fullDescription !== undefined && !str(bodyData.fullDescription).trim()) {
            if (newUpload?.fileId) {
                try { await deleteFile(newUpload.fileId); } catch { /* ignore */ }
            }
            throw fail('Full description is required', 400);
        }
        if (bodyData.title !== undefined) bodyData.title = str(bodyData.title).trim();
        if (bodyData.shortDescription !== undefined) bodyData.shortDescription = str(bodyData.shortDescription).trim();
        if (bodyData.isPublished !== undefined) {
            bodyData.isPublished = toBoolean(bodyData.isPublished, story.isPublished);
        }
        bodyData.updatedAt = nowISO();

        let updated;
        try {
            const { data: rows, error } = await supabase
                .from('successstories')
                .update(bodyData)
                .eq('_id', story._id)
                .select();
            if (error) {
                throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
            }
            updated = rows?.[0] || { ...story, ...bodyData };
        } catch (err) {
            if (newUpload?.fileId) {
                try { await deleteFile(newUpload.fileId); } catch { /* ignore cleanup error */ }
            }
            throw err;
        }

        const oldFileId = story.imageFileId;
        const removedOldImage = newUpload
            ? oldFileId && oldFileId !== newUpload.fileId
            : hasExistingField && !existingImage && oldFileId;
        if (removedOldImage && isStorageRef(oldFileId)) {
            try { await deleteFile(oldFileId); } catch { /* ignore legacy/missing file */ }
        }

        return ok({ success: true, data: updated });
    },

    /**
     * DELETE /api/success-stories/:id (protect + authorize('admin'))
     * → { success: true, message: 'Success story deleted' }
     */
    delete: async (id) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const story = await fetchStoryById(id);
        if (!story) throw fail('Success story not found', 404);

        const { error: likesErr } = await supabase
            .from('successstorylikes')
            .delete()
            .eq('story', story._id);
        if (likesErr) {
            throw fail(likesErr.message || 'Database request failed', likesErr.status || 400, { code: likesErr.code });
        }

        const { error: delErr } = await supabase
            .from('successstories')
            .delete()
            .eq('_id', story._id);
        if (delErr) {
            throw fail(delErr.message || 'Database request failed', delErr.status || 400, { code: delErr.code });
        }

        if (story.imageFileId && isStorageRef(story.imageFileId)) {
            try { await deleteFile(story.imageFileId); } catch { /* ignore legacy/missing file */ }
        }

        return ok({ success: true, message: 'Success story deleted' });
    },

    /**
     * POST /api/success-stories/:id/publish (protect + authorize('admin'))
     * → { success: true, data: updated }
     */
    setPublished: async (id, isPublished) => {
        const user = requireUser();
        requireRole(user, 'admin');

        const story = await fetchStoryById(id);
        if (!story) throw fail('Success story not found', 404);

        const nextPublished = toBoolean(isPublished, !story.isPublished);
        const { data: rows, error } = await supabase
            .from('successstories')
            .update({ isPublished: nextPublished, updatedAt: nowISO() })
            .eq('_id', story._id)
            .select();
        if (error) {
            throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
        }

        return ok({ success: true, data: rows?.[0] || { ...story, isPublished: nextPublished } });
    },

    /**
     * POST /api/success-stories/:id/like (protect)
     * → { success: true, data: { liked, likesCount } }
     */
    toggleLike: async (id) => {
        const user = requireUser();
        const story = await fetchStoryById(id);
        if (!story || (!story.isPublished && user.role !== 'admin')) {
            throw fail('Success story not found', 404);
        }

        const { data: existingRows, error: findErr } = await supabase
            .from('successstorylikes')
            .select('_id')
            .eq('story', story._id)
            .eq('user', user._id)
            .limit(1);
        if (findErr) {
            throw fail(findErr.message || 'Database request failed', findErr.status || 400, { code: findErr.code });
        }

        let liked;
        const existing = existingRows?.[0];
        if (existing) {
            const { error: delErr } = await supabase
                .from('successstorylikes')
                .delete()
                .eq('_id', existing._id);
            if (delErr) {
                throw fail(delErr.message || 'Database request failed', delErr.status || 400, { code: delErr.code });
            }
            liked = false;
        } else {
            const ts = nowISO();
            const { error: insErr } = await supabase
                .from('successstorylikes')
                .insert({
                    _id: newId(),
                    story: story._id,
                    user: user._id,
                    createdAt: ts,
                    updatedAt: ts,
                });
            // 23505 = unique violation (concurrent request already liked it)
            if (insErr && insErr.code !== '23505') {
                throw fail(insErr.message || 'Database request failed', insErr.status || 400, { code: insErr.code });
            }
            liked = true;
        }

        const { data: likesCount } = await runCount(
            supabase
                .from('successstorylikes')
                .select('*', { count: 'exact', head: true })
                .eq('story', story._id)
        );

        return ok({ success: true, data: { liked, likesCount } });
    },
};
