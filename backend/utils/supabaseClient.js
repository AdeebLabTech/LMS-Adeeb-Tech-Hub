/**
 * Supabase client & ObjectId helpers for the LMS backend.
 *
 * Uses server-side credentials from backend/.env (SUPABASE_URL plus
 * SUPABASE_SECRET_KEY when available, falling back to SUPABASE_PUBLISHABLE_KEY
 * while RLS policies remain permissive).
 */
const crypto = require('crypto');
const dotenv = require('dotenv');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

dotenv.config({ path: path.join(__dirname, '..', '.env') });
dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL || '';
const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || '';
const supabaseKey = secretKey || publishableKey || '';

let supabase = null;
if (supabaseUrl && supabaseKey) {
    supabase = createClient(supabaseUrl, supabaseKey, {
        auth: {
            persistSession: false,
            autoRefreshToken: false,
            detectSessionInUrl: false,
        },
        global: {
            // New sb_publishable_ / sb_secret_ keys are not JWTs, so sending
            // them inside Authorization: Bearer can trigger 401 on some setups.
            headers: {
                apikey: supabaseKey,
            },
        },
    });
}

const isSupabaseConfigured = () => Boolean(supabaseUrl && supabaseKey);

const getSupabaseKeyMode = () => {
    if (secretKey) return 'secret';
    if (publishableKey) return 'publishable';
    return 'missing';
};

/**
 * Generate a 24-hex MongoDB-compatible ObjectId string (4-byte timestamp + 8 random bytes).
 */
function generateId() {
    const ts = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
    const rand = crypto.randomBytes(8).toString('hex');
    return ts + rand;
}

/**
 * Extract a plain string ID from strings, ObjectId-like instances, or populated docs.
 */
function toId(value) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return value;
    if (typeof value === 'object') {
        if (typeof value.toHexString === 'function') return value.toHexString();
        if (value._id !== undefined && value._id !== value) return toId(value._id);
        if (typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
            return value.toString();
        }
    }
    return String(value);
}

/**
 * MongoDB ObjectId validity check (24 hexadecimal characters).
 */
function isValidId(value) {
    if (value === null || value === undefined) return false;
    const str = toId(value);
    return typeof str === 'string' && /^[a-fA-F0-9]{24}$/.test(str);
}

/**
 * Lightweight connectivity check against Supabase PostgREST.
 */
async function checkSupabaseConnection() {
    if (!supabase) {
        return { ok: false, error: 'Missing SUPABASE_URL or Supabase API key in backend/.env' };
    }
    try {
        const { error } = await supabase
            .from('counters')
            .select('_id', { head: true, count: 'exact' })
            .limit(1);
        if (error) {
            return { ok: false, error: error.message || String(error) };
        }
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message || String(err) };
    }
}

module.exports = {
    supabase,
    supabaseUrl,
    isSupabaseConfigured,
    getSupabaseKeyMode,
    checkSupabaseConnection,
    generateId,
    isValidId,
    toId,
};
