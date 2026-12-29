/**
 * HTTP bridge to the Express backend for server-only routes:
 * Google Drive OAuth/upload/delete/list, SMTP email, forgot-password delivery.
 *
 * Why a bridge is needed: the Supabase-backed service layer keeps only a local
 * placeholder token in the browser, while the backend's `protect` middleware
 * accepts JWTs signed with its JWT_SECRET. So before the first call we trade a
 * single-use nonce for a real backend JWT:
 *
 *   1. write sha256(nonce) into the signed-in user's `passwordResetToken` row
 *      through Supabase (proof we control that account's client session);
 *   2. POST /api/auth/session { userId, nonce } → { token } (valid 12h).
 *
 * The token is cached in localStorage until it expires and re-minted on 401.
 * Public routes (forgot-password) pass `auth: false` and skip the exchange.
 *
 * Every result is axios-compatible: `{ data, status }` on success and an error
 * carrying `err.response.data.message` / `.code` so existing UI code works.
 */
import { supabase } from '../../utils/supabase';
import { getApiBaseUrl } from '../../config/apiBaseUrl';
import { fail, getSession, nowISO } from './_client';

const TOKEN_KEY = 'serverToken';
const TOKEN_LEEWAY_MS = 60 * 1000;
const NONCE_TTL_MS = 5 * 60 * 1000;

// --- cached backend JWT ------------------------------------------------------

function readStoredToken() {
    try {
        return localStorage.getItem(TOKEN_KEY);
    } catch {
        return null;
    }
}

function storeToken(token) {
    try {
        if (token) localStorage.setItem(TOKEN_KEY, token);
        else localStorage.removeItem(TOKEN_KEY);
    } catch {
        // Storage unavailable (private mode) — the token simply won't persist.
    }
}

function tokenExpiresAt(token) {
    try {
        const payload = String(token).split('.')[1] || '';
        const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
        return Number(JSON.parse(json).exp) * 1000 || 0;
    } catch {
        return 0;
    }
}

const isUsableToken = (token) => Boolean(token)
    && tokenExpiresAt(token) - TOKEN_LEEWAY_MS > Date.now();

// --- nonce proof -------------------------------------------------------------

async function sha256Hex(value) {
    if (!globalThis.crypto?.subtle) {
        throw fail('Secure session requires a secure context (HTTPS)', 500);
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomNonce() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function mintServerToken() {
    const { user } = getSession();
    if (!user?._id) throw fail('Not authorized', 401);

    const nonce = randomNonce();
    const { error } = await supabase
        .from('users')
        .update({
            passwordResetToken: await sha256Hex(nonce),
            passwordResetExpires: new Date(Date.now() + NONCE_TTL_MS).toISOString(),
            updatedAt: nowISO(),
        })
        .eq('_id', user._id);
    if (error) {
        throw fail('Could not start a secure session. Please log in again.', 401, { code: error.code });
    }

    const response = await send('/auth/session', {
        method: 'POST',
        json: { userId: user._id, nonce },
        auth: false,
    });
    const token = response.data?.token;
    if (!token) throw fail('Could not start a secure session. Please log in again.', 401);
    storeToken(token);
    return token;
}

/** Valid cached backend JWT, minting a fresh one when missing or expired. */
export async function ensureServerToken() {
    const cached = readStoredToken();
    if (isUsableToken(cached)) return cached;
    return mintServerToken();
}

// --- transport ----------------------------------------------------------------

function parseBody(raw) {
    if (!raw) return {};
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

/**
 * XHR is used instead of fetch because it reports *upload* progress
 * (`upload.onprogress`), which the Drive upload UI needs for its progress bar.
 */
function send(path, { method = 'GET', json, formData, onUploadProgress, signal } = {}, token) {
    return new Promise((resolve, reject) => {
        const base = getApiBaseUrl().replace(/\/$/, '');
        const xhr = new XMLHttpRequest();
        xhr.open(method, `${base}${path.startsWith('/') ? path : `/${path}`}`, true);
        xhr.timeout = formData ? 180000 : 45000;

        if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        if (json !== undefined) xhr.setRequestHeader('Content-Type', 'application/json');

        let onAbort;
        if (signal) {
            onAbort = () => xhr.abort();
            signal.addEventListener('abort', onAbort, { once: true });
            xhr.addEventListener('loadend', () => signal.removeEventListener('abort', onAbort));
        }

        if (onUploadProgress && xhr.upload) {
            xhr.upload.onprogress = (event) => onUploadProgress({ loaded: event.loaded, total: event.total });
        }

        xhr.onload = () => {
            const body = parseBody(xhr.responseText);
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve({ data: body, status: xhr.status, statusText: 'OK' });
                return;
            }
            reject(fail(
                body.message || 'The server could not complete this request.',
                xhr.status,
                { code: body.code, ...body }
            ));
        };
        xhr.onerror = () => reject(fail(
            'Could not reach the server. Check your connection and try again.',
            0,
            { code: 'NETWORK_ERROR' }
        ));
        xhr.ontimeout = () => reject(fail('The server took too long to respond. Please try again.', 0, { code: 'TIMEOUT' }));
        xhr.onabort = () => reject(fail('Request cancelled.', 0, { code: 'ABORTED' }));

        xhr.send(formData || (json !== undefined ? JSON.stringify(json) : null));
    });
}

/**
 * Call a backend route and return an axios-compatible `{ data }`.
 *
 * @param {string} path  e.g. '/google-drive/upload'
 * @param {object} opts  { method, json, formData, onUploadProgress, signal,
 *                         auth=false for public routes, retryOnAuth=false to
 *                         skip the single token refresh }
 */
export async function serverRequest(path, opts = {}) {
    const { auth = true, retryOnAuth = true, ...rest } = opts;
    const token = auth ? await ensureServerToken() : undefined;

    try {
        return await send(path, rest, token);
    } catch (error) {
        // A stale/expired backend JWT: drop it, mint a fresh one, retry once.
        if (error.response?.status === 401 && auth && retryOnAuth) {
            storeToken(null);
            return send(path, rest, await ensureServerToken());
        }
        throw error;
    }
}
