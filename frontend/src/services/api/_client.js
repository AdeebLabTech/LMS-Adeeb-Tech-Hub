/**
 * Shared helpers for the Supabase-backed service layer.
 *
 * The frontend was written against axios: callers do `res.data` on success and
 * read `err.response?.data?.message` on failure. Every helper below returns /
 * throws that exact shape so the 167 existing UI files keep working unchanged.
 */
import { supabase } from '../../utils/supabase';

// --- axios-compatible shapes -------------------------------------------------

export const ok = (data, status = 200) => ({
    data,
    status,
    statusText: 'OK',
    headers: {},
    config: {},
});

/** Build an axios-like error: `err.response.data.message` is what UIs read. */
export const fail = (message, status = 400, extra = {}) => {
    const err = new Error(message);
    err.response = { status, data: { message, ...extra } };
    return err;
};

/**
 * Await any supabase query builder, translate PostgREST errors into
 * axios-like errors, and return `{ data }`.
 *
 *   const { data } = await run(supabase.from('users').select('*').eq('_id', id));
 */
export async function run(query) {
    const { data, error } = await query;
    if (error) {
        throw fail(
            error.message || 'Database request failed',
            error.status || 400,
            { code: error.code, details: error.details, hint: error.hint }
        );
    }
    return ok(data ?? []);
}

/** Like run(), but returns the first row or throws a 404-style error. */
export async function runOne(query, notFoundMessage = 'Not found') {
    const { data, error } = await query;
    if (error) {
        throw fail(error.message || 'Database request failed', error.status || 400,
            { code: error.code, details: error.details, hint: error.hint });
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw fail(notFoundMessage, 404);
    return ok(row);
}

/**
 * Exact-count query: returns `{ count }` without transferring rows.
 *   const { count } = await runCount(supabase.from('users').select('*', { count: 'exact', head: true }));
 */
export async function runCount(query) {
    const { count, error } = await query;
    if (error) throw fail(error.message || 'Database request failed', error.status || 400, { code: error.code });
    return ok(count ?? 0);
}

// --- current session ---------------------------------------------------------

/** Stored login (matches authSlice.js: checks both localStorage and sessionStorage). */
export function getSession() {
    try {
        const rawUser = localStorage.getItem('user') || sessionStorage.getItem('user');
        const token = localStorage.getItem('token') || sessionStorage.getItem('token');
        if (!rawUser) return { user: null, token };
        const user = JSON.parse(rawUser);
        // Normalize _id / id so legacy sessions and register() payloads work everywhere
        if (user && typeof user === 'object') {
            if (!user._id && user.id) user._id = user.id;
            if (!user.id && user._id) user.id = user._id;
        }
        return { user, token };
    } catch {
        return { user: null, token: null };
    }
}

/** Current user's `_id` (the old code's req.user._id). */
export function currentUserId() {
    const user = getSession().user;
    return user?._id || user?.id || null;
}

/** Throw if nobody is logged in (mirrors 401 from the old API). */
export function requireUser() {
    const { user } = getSession();
    if (!user) throw fail('Not authorized', 401);
    return user;
}

// --- mongoose-style populate -------------------------------------------------

function refKeyFor(field, table) {
    if (field.endsWith('Id')) return field.slice(0, -2); // courseId -> course
    if (field.endsWith('Ids')) return field.slice(0, -3) + 's';
    return table.replace(/s$/, ''); // fallback: courses -> course
}

/**
 * Replicates mongoose `.populate()` client-side. PostgREST can only embed via
 * foreign keys, and this schema deliberately has none — so referenced rows are
 * fetched in one batch per ref and attached under the populate name.
 *
 *   await attachRefs(rows, { userId: 'users', courseId: 'courses' });
 *   await attachRefs(rows, { courseId: { as: 'course', table: 'courses' } });
 *
 * Mutates and returns `rows` (single object or array).
 */
export async function attachRefs(rows, spec) {
    const list = Array.isArray(rows) ? rows : [rows];
    if (!list.length) return rows;

    for (const [field, cfg] of Object.entries(spec)) {
        const table = typeof cfg === 'string' ? cfg : cfg.table;
        const as = typeof cfg === 'string' ? refKeyFor(field, table) : cfg.as;

        const ids = [...new Set(list.map(r => r?.[field]).filter(Boolean))];
        if (!ids.length) {
            for (const r of list) if (r && as in r === false) r[as] = null;
            continue;
        }
        // Batch `.in('_id', ...)` calls so large lists never hit URL-length limits
        const CHUNK_SIZE = 100;
        const fetched = [];
        for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
            const chunk = ids.slice(i, i + CHUNK_SIZE);
            const { data, error } = await supabase.from(table).select('*').in('_id', chunk);
            if (error) throw fail(error.message || 'populate failed', 400, { code: error.code });
            if (data) fetched.push(...data);
        }

        const byId = new Map(fetched.map(d => [d._id, d]));
        for (const r of list) {
            if (!r) continue;
            r[as] = r[field] ? (byId.get(r[field]) ?? null) : null;
        }
    }
    return rows;
}

// --- misc --------------------------------------------------------------------

/** `?params` object -> supabase filter helpers live in each module; this is
 *  just a safe string coercion used where routes took free-text params. */
export const str = (v) => (v === undefined || v === null ? '' : String(v));

/** Random id for locally-created docs (Mongo ObjectId-shaped, 24 hex chars). */
export function newId() {
    return [...Array(24)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
}

/** ISO timestamp matching what mongoose wrote (createdAt/updatedAt). */
export const nowISO = () => new Date().toISOString();

// --- storage -----------------------------------------------------------------

const UPLOAD_BUCKET = 'lms-uploads';

/**
 * Upload a File/Blob to Supabase Storage and return the public URL.
 * Old backend stored these on Cloudinary/Drive; new uploads live here.
 *   const { data } = await uploadFile(`assignments/${id}/${file.name}`, file);
 *   data.url
 */
export async function uploadFile(path, file, { bucket = UPLOAD_BUCKET, upsert = true } = {}) {
    const { data, error } = await supabase.storage.from(bucket).upload(path, file, {
        upsert,
        cacheControl: '3600',
    });
    if (error) throw fail(error.message || 'Upload failed', 400, { code: error.code });
    const { data: pub } = supabase.storage.from(bucket).getPublicUrl(data.path);
    return ok({ url: pub.publicUrl, path: data.path });
}

/** Remove an uploaded file. Accepts either a storage path or a full URL. */
export async function deleteFile(pathOrUrl, { bucket = UPLOAD_BUCKET } = {}) {
    let path = pathOrUrl;
    try {
        const u = new URL(pathOrUrl);
        const marker = `/storage/v1/object/public/${bucket}/`;
        if (u.pathname.includes(marker)) path = decodeURIComponent(u.pathname.split(marker)[1]);
    } catch { /* not a URL -> assume it is already a path */ }
    const { error } = await supabase.storage.from(bucket).remove([path]);
    if (error) throw fail(error.message || 'Delete failed', 400, { code: error.code });
    return ok({ success: true });
}
