/**
 * Supabase-backed implementation of the `authAPI` contract exported from
 * `frontend/src/services/api.js`, faithfully reproducing
 * `backend/routes/auth.js` (Express/Mongoose reference, read-only).
 *
 * Every method keeps the exact name/signature of the axios client and returns
 * the exact `res.data` payload the old route returned (via ok()), or an
 * axios-like error (`err.response.data.message`) built with fail().
 *
 * Server-side concerns reproduced client-side:
 *   - `protect`                       → requireUser() + session _id lookup
 *   - bcrypt `matchPassword`          → bcryptjs compare for `$2…` hashes,
 *                                       plain `===` for everything else
 *   - `getSignedJwtToken()`           → mintToken(): btoa(_id + ':' + Date.now())
 *   - Counter.getNextRollNo()         → counters table read/increment/upsert
 *   - mongoose compound unique
 *     (email, role)                   → pre-insert check + Postgres 23505
 *   - syncLinkedProfile / linked-     → fetchLinkedUsers() (rollNo shared
 *     account updateMany                identity, email fallback) + row patches
 *   - node `crypto` sha256            → Web Crypto (OTP / reset-token hashes)
 *
 * Deliberately NOT reproduced (server-only):
 *   - SMTP email delivery (forgot-password)   → forwarded to the Express
 *                                             backend via _server.js; 501 only
 *                                             when the backend is unreachable
 *   - Google OAuth verification            → browser fetch() against Google's
 *                                             userinfo endpoint (no secret)
 *   - in-memory rate limiting, socket.io fan-out, Cloudinary deletes
 */

import { supabase } from '../../utils/supabase';
import bcrypt from 'bcryptjs';
import { ok, fail, requireUser, getSession, newId, nowISO, uploadFile } from './_client';
import { serverRequest } from './_server';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** PostgREST error → axios-like error (same shape run()/runOne() produce). */
const dbFail = (error, fallback = 'Database request failed') =>
    fail(error.message || fallback, error.status || 400, {
        code: error.code,
        details: error.details,
        hint: error.hint,
    });

/** The logged-in account's `_id` (register-for-admin only stores `id`). */
function sessionUserId() {
    const user = getSession().user;
    return user?._id || user?.id || null;
}

/** protect() replica: 401 'Not authorized' when there is no session. */
function requireSessionId() {
    requireUser();
    const id = sessionUserId();
    if (!id) throw fail('Not authorized', 401);
    return id;
}

/** mongoose `select: true` default excludes `password`; keep it that way. */
function publicUser(row) {
    if (!row) return row;
    const { password: _password, ...rest } = row;
    return rest;
}

/** Client-side session token (no server JWT available). */
const mintToken = (userId) => btoa(`${userId}:${Date.now()}`);

/** node `crypto.createHash('sha256')` equivalent for OTP/reset tokens. */
async function sha256Hex(value) {
    if (!globalThis.crypto?.subtle) {
        throw fail('Password reset requires a secure context (HTTPS)', 500);
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** backend/models/User.js matchPassword — bcrypt hashes vs plain text. */
async function matchPassword(storedPassword, enteredPassword) {
    if (!enteredPassword || !storedPassword) return false;
    const looksBcrypt = typeof storedPassword === 'string' && storedPassword.startsWith('$2');
    if (looksBcrypt) return bcrypt.compare(String(enteredPassword), storedPassword);
    return enteredPassword === storedPassword;
}

// --- row access -------------------------------------------------------------

async function findUserById(id) {
    const { data, error } = await supabase.from('users').select('*').eq('_id', id).limit(1);
    if (error) throw dbFail(error);
    return data?.[0] || null;
}

/**
 * `User.find({ email }).collation({ locale: 'en', strength: 2 })` —
 * case-insensitive so legacy mixed-case emails still resolve.
 */
async function findUsersByEmail(email) {
    const pattern = String(email).replace(/([\\%_])/g, '\\$1');
    const { data, error } = await supabase
        .from('users')
        .select('*')
        .ilike('email', pattern)
        .order('updatedAt', { ascending: false });
    if (error) throw dbFail(error);
    return data || [];
}

/** getLinkedAccountQuery(): shared rollNo, else lowercase email. */
async function fetchLinkedUsers(user) {
    const rollNo = user.rollNo?.toString().trim();
    let query = supabase.from('users').select('*');
    query = rollNo ? query.eq('rollNo', rollNo) : query.eq('email', String(user.email || '').trim().toLowerCase());
    const { data, error } = await query;
    if (error) throw dbFail(error);
    return data || [];
}

async function updateUserRow(id, patch) {
    const { data, error } = await supabase
        .from('users')
        .update({ ...patch, updatedAt: nowISO() })
        .eq('_id', id)
        .select();
    if (error) throw dbFail(error);
    return data?.[0] || null;
}

async function updateUsersByIds(ids, patch) {
    if (!ids.length) return 0;
    const { error } = await supabase
        .from('users')
        .update({ ...patch, updatedAt: nowISO() })
        .in('_id', ids);
    if (error) throw dbFail(error);
    return ids.length;
}

/** systemsettings lookup used by the bio-editing permission check. */
async function getSystemSetting(key) {
    const { data, error } = await supabase.from('systemsettings').select('key, value').eq('key', key).limit(1);
    if (error) throw dbFail(error);
    return data?.[0] || null;
}

// --- Counter model replica --------------------------------------------------

/**
 * Counter.getNextRollNo(): increment `counters` where name = 'rollNo'
 * (upsert when missing) and pad to 4 digits.
 */
async function getNextRollNo() {
    const { data, error } = await supabase.from('counters').select('*').eq('name', 'rollNo').limit(1);
    if (error) throw dbFail(error);

    const current = data?.[0];
    const next = (current?.value || 0) + 1;

    if (current) {
        const { error: updErr } = await supabase.from('counters').update({ value: next }).eq('_id', current._id);
        if (updErr) throw dbFail(updErr);
    } else {
        const { error: insErr } = await supabase.from('counters').insert({ _id: newId(), name: 'rollNo', value: next });
        if (insErr) throw dbFail(insErr);
    }

    return String(next).padStart(4, '0');
}

// --- Login/response shapes --------------------------------------------------

/** routes/auth.js buildAuthUserResponse() — the exact login payload. */
function buildAuthUserResponse(user) {
    return {
        id: user._id,
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        photo: user.photo,
        rollNo: user.rollNo,
        phone: user.phone,
        location: user.location,
        // Job fields
        skills: user.skills,
        experience: user.experience,
        portfolio: user.portfolio,
        completedTasks: user.completedTasks,
        rating: user.rating,
        // Teacher fields
        specialization: user.specialization,
        department: user.department,
        qualification: user.qualification,
        // Student/Intern fields
        cnic: user.cnic,
        dob: user.dob,
        age: user.age,
        gender: user.gender,
        education: user.education,
        guardianName: user.guardianName,
        guardianRelation: user.guardianRelation,
        guardianPhone: user.guardianPhone,
        guardianOccupation: user.guardianOccupation,
        address: user.address,
        city: user.city,
        country: user.country,
        attendType: user.attendType,
        heardAbout: user.heardAbout,
        feeScreenshot: user.feeScreenshot,
        // Common fields
        isVerified: user.isVerified,
        preferences: user.preferences,
        createdAt: user.createdAt,
    };
}

/** Role priority used when one email/password matches several accounts. */
const ROLE_PRIORITY = ['admin', 'teacher', 'student', 'intern', 'job'];

function pickUserByRolePriority(users) {
    return (
        users.find((u) => u.role === 'admin') ||
        users.find((u) => u.role === 'teacher') ||
        users.find((u) => u.role === 'student') ||
        users.find((u) => u.role === 'intern') ||
        users.find((u) => u.role === 'job') ||
        users.find((u) => ROLE_PRIORITY.includes(u.role)) ||
        users[0]
    );
}

// --- syncLinkedProfile ------------------------------------------------------

// Same field list as routes/auth.js SYNC_LINKED_FIELDS.
const SYNC_LINKED_FIELDS = [
    'name', 'phone', 'location', 'skills', 'experience', 'portfolio', 'teachingExperience',
    'experienceDetails', 'preferredCity', 'preferredMode', 'cvUrl', 'requirements', 'reason',
    'cnic', 'dob', 'age', 'gender', 'address', 'city', 'country', 'fatherName', 'photo',
    'education', 'guardianName', 'guardianRelation', 'guardianPhone', 'guardianOccupation',
    'degree', 'university', 'department', 'semester', 'rollNumber', 'cgpa', 'majorSubjects',
    'specialization', 'qualification', 'attendType', 'classTime', 'heardAbout', 'resumeUrl',
];

/**
 * Replicates routes/auth.js syncLinkedProfile(): propagate the newest photo
 * and the first non-empty value of every shared profile field (plus account
 * preferences) across all portals linked by rollNo/email.
 */
async function syncLinkedProfile(user) {
    if (!user) return null;

    const linked = await fetchLinkedUsers(user);
    if (!linked.length) return user;

    // Newest photo wins.
    const photoCandidates = linked
        .filter((account) => account.photo)
        .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const bestPhoto = photoCandidates.length ? photoCandidates[0].photo : null;
    if (bestPhoto && user.photo !== bestPhoto) {
        await updateUsersByIds(linked.map((a) => a._id), { photo: bestPhoto });
        user.photo = bestPhoto;
        linked.forEach((a) => { a.photo = bestPhoto; });
    }

    const update = {};
    for (const field of SYNC_LINKED_FIELDS) {
        const best = linked
            .map((account) => account[field])
            .find((value) => value !== undefined && value !== null && String(value).trim() !== '');
        if (best !== undefined) update[field] = best;
    }

    const prefPatch = {};
    const themeCandidate = linked.map((a) => a.preferences?.colorTheme).find(Boolean);
    if (themeCandidate) prefPatch.colorTheme = themeCandidate;
    const customThemeCandidate = linked.map((a) => a.preferences?.customTheme).find((v) => v && v.primary);
    if (customThemeCandidate) prefPatch.customTheme = customThemeCandidate;
    const dateFormatCandidate = linked.map((a) => a.preferences?.dateFormat).find(Boolean);
    if (dateFormatCandidate) prefPatch.dateFormat = dateFormatCandidate;
    const timeFormatCandidate = linked.map((a) => a.preferences?.timeFormat).find(Boolean);
    if (timeFormatCandidate) prefPatch.timeFormat = timeFormatCandidate;

    if (Object.keys(update).length || Object.keys(prefPatch).length) {
        for (const row of linked) {
            const patch = { ...update };
            if (Object.keys(prefPatch).length) {
                patch.preferences = { ...(row.preferences || {}), ...prefPatch };
            }
            await updateUserRow(row._id, patch);
        }
        Object.keys(update).forEach((key) => { user[key] = update[key]; });
        if (Object.keys(prefPatch).length) {
            user.preferences = { ...(user.preferences || {}), ...prefPatch };
        }
    }

    return user;
}

// ---------------------------------------------------------------------------
// Google OAuth (Identity Services token client → userinfo, no client secret)
// ---------------------------------------------------------------------------

const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const GOOGLE_TOKENINFO_URL = 'https://www.googleapis.com/oauth2/v3/tokeninfo';
// Roles that may be provisioned from a Google signup (never `admin`).
const GOOGLE_SIGNUP_ROLES = ['student', 'teacher', 'intern', 'job'];

/**
 * Exchange the Google access token minted by the GSI token client for the
 * account profile (`sub`, `email`, `name`, `picture`).
 *
 * A best-effort audience check runs first so a token issued to some other
 * OAuth client is rejected; Google's public endpoints are CORS-enabled and a
 * failure there never blocks sign-in — the userinfo call below is the
 * authority on whether the token is valid.
 */
async function fetchGoogleProfile(accessToken) {
    if (typeof accessToken !== 'string' || !accessToken.trim()) {
        throw fail('Google sign-in did not return an access token. Please try again.', 400);
    }

    try {
        const infoRes = await fetch(
            `${GOOGLE_TOKENINFO_URL}?access_token=${encodeURIComponent(accessToken)}`
        );
        if (infoRes.ok) {
            const info = await infoRes.json().catch(() => null);
            const clientId = import.meta.env?.VITE_GOOGLE_CLIENT_ID;
            if (info?.aud && clientId && info.aud !== clientId) {
                throw fail('This Google sign-in was not issued for this application.', 403);
            }
        }
    } catch (err) {
        // Only our own fail() errors (audience mismatch) propagate; network
        // hiccups fall through to the userinfo verification below.
        if (err?.response) throw err;
    }

    let res;
    try {
        res = await fetch(GOOGLE_USERINFO_URL, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
    } catch {
        throw fail('Could not reach Google to verify your account. Check your connection and try again.', 503);
    }

    if (res.status === 401 || res.status === 403) {
        throw fail('Your Google session has expired. Please try signing in again.', 401);
    }
    if (!res.ok) {
        throw fail('Google sign-in could not be verified right now. Please try again.', 502);
    }

    let profile;
    try {
        profile = await res.json();
    } catch {
        throw fail('Google returned an unexpected response. Please try again.', 502);
    }

    if (!profile?.sub || !profile?.email) {
        throw fail('This Google account did not share an email address with us.', 400, {
            scope: 'openid email profile',
        });
    }
    if (profile.email_verified === false) {
        throw fail('Please verify your email address with Google, then try again.', 400);
    }

    return profile;
}

/** Shared tail of googleLogin/googleRegister: session payload for `user`. */
async function finishGoogleSignIn(user, profile) {
    // Same revocation rule as login(): admins are never locked out here.
    if (user.role !== 'admin' && !user.isVerified) {
        throw fail('Your account has been suspended by admin. Please contact support.', 403, {
            isRevoked: true,
        });
    }

    const normalizedEmail = String(profile.email).trim().toLowerCase();
    const patch = { lastSeen: nowISO() };
    // Normalize legacy mixed-case emails (login() does the same).
    if (user.email && user.email !== normalizedEmail) patch.email = normalizedEmail;
    // Adopt the Google avatar only when the account has none yet.
    if (!user.photo && profile.picture) patch.photo = profile.picture;

    const updated = await updateUserRow(user._id, patch);
    const sessionUser = updated || { ...user, ...patch };

    await syncLinkedProfile(sessionUser);

    return ok({
        success: true,
        token: mintToken(sessionUser._id),
        user: buildAuthUserResponse(sessionUser),
        isNew: false,
    });
}

/**
 * Find (or create) the account behind a verified Google profile and sign in.
 *
 *   createIfMissing: false → googleLogin  → existing accounts only
 *   createIfMissing: true  → googleRegister → provisions the requested portal
 *                            (unique per (email, role), exactly like register())
 */
async function googleSignIn({ profile, requestedRole, createIfMissing }) {
    const email = String(profile.email).trim().toLowerCase();
    const accounts = await findUsersByEmail(email);

    const requested = typeof requestedRole === 'string' ? requestedRole.trim().toLowerCase() : '';
    const targetRole = createIfMissing
        ? GOOGLE_SIGNUP_ROLES.includes(requested)
            ? requested
            : 'student'
        : requested;

    // Signup signs into the exact portal it was clicked on (register() also
    // keys on (email, role)); plain login() uses the shared role priority.
    const existing = createIfMissing
        ? (targetRole ? accounts.find((u) => u.role === targetRole) : null)
        : pickUserByRolePriority(accounts);

    if (existing) return finishGoogleSignIn(existing, profile);

    if (!createIfMissing) {
        throw fail('No account is linked to this Google account. Please sign up first.', 404);
    }

    const userId = newId();
    const ts = nowISO();

    // Linked portals share one roll number; otherwise mint the next one.
    let assignedRollNo = accounts.find((a) => a.rollNo)?.rollNo || null;
    if (!assignedRollNo) assignedRollNo = await getNextRollNo();

    const userData = {
        _id: userId,
        name: String(profile.name || email.split('@')[0] || 'Google User').trim(),
        email,
        // Credentials stay with Google — no password is stored for this row.
        password: null,
        role: targetRole,
        isVerified: true, // same default as register(); admin can still revoke
        photo: profile.picture || null,
        rollNo: assignedRollNo,
        createdAt: ts,
        updatedAt: ts,
    };

    const { data: inserted, error: insertErr } = await supabase
        .from('users')
        .insert(userData)
        .select();

    if (insertErr) {
        // Concurrent signup won the (email, role) race → sign into that row.
        if (insertErr.code === '23505') {
            const raced = (await findUsersByEmail(email)).find((u) => u.role === targetRole);
            if (raced) return finishGoogleSignIn(raced, profile);
            throw fail(
                `Account already exists for this email as a ${targetRole}. Please try logging in.`,
                400
            );
        }
        throw dbFail(insertErr);
    }

    const created = inserted?.[0];

    // Roll number links this portal to any account the person already has.
    if (accounts.length) await updateUsersByIds(accounts.map((a) => a._id), { rollNo: assignedRollNo });
    // Propagate name/photo to linked accounts (never touches their passwords).
    await syncLinkedProfile(created);

    return ok({
        success: true,
        token: mintToken(created._id),
        user: buildAuthUserResponse(created),
        isNew: true,
    });
}

// ---------------------------------------------------------------------------
// authAPI — frontend/src/services/api.js contract
// ---------------------------------------------------------------------------

export const authAPI = {
    /**
     * POST /api/auth/register (multipart)
     * → 201 { success, message, isPending }        (non-admin)
     * → 201 { success, token, user:{ id, name, email, role, photo, rollNo } } (admin)
     */
    register: async (formData) => {
        const body = {};
        const files = {};
        if (typeof FormData !== 'undefined' && formData instanceof FormData) {
            formData.forEach((value, key) => {
                if (value && typeof value === 'object' && typeof value.name === 'string' && 'size' in value) {
                    files[key] = value;
                } else if (body[key] === undefined) {
                    body[key] = value;
                }
            });
        } else {
            Object.assign(body, formData || {});
        }

        const {
            name, email, password, phone, role, location,
            // Job fields
            skills, experience, portfolio,
            // Teacher fields
            specialization, department, cnic, qualification,
            // Student/Intern fields
            dob, age, gender, education, guardianName, guardianRelation, guardianPhone,
            guardianOccupation, address, city, country, attendType, heardAbout,
            fatherName, degree, university, semester, rollNumber, cgpa, majorSubjects,
            resumeUrl, requirements, reason,
            teachingExperience, experienceDetails, preferredCity, preferredMode,
        } = body;

        // mongoose required/minlength validations (same messages as the schema)
        if (!name || !String(name).trim()) throw fail('Name is required', 400);
        if (!email || !String(email).trim()) throw fail('Email is required', 400);
        if (typeof password !== 'string' || password.length < 4) {
            throw fail('Password must be at least 4 characters', 400);
        }

        const normalizedEmail = String(email).trim().toLowerCase();

        // Compound unique (email, role)
        const { data: existing, error: existingErr } = await supabase
            .from('users')
            .select('_id')
            .eq('email', normalizedEmail)
            .eq('role', role || 'student')
            .limit(1);
        if (existingErr) throw dbFail(existingErr);
        if (existing?.length) {
            throw fail(`Account already exists for this email as a ${role || 'student'}`, 400);
        }

        // Roll number: reuse the one already tied to this email, else generate.
        let assignedRollNo = null;
        const { data: withRoll, error: rollErr } = await supabase
            .from('users')
            .select('rollNo')
            .eq('email', normalizedEmail)
            .not('rollNo', 'is', null)
            .limit(1);
        if (rollErr) throw dbFail(rollErr);
        if (withRoll?.length) {
            assignedRollNo = withRoll[0].rollNo;
        } else {
            assignedRollNo = await getNextRollNo();
        }

        const userId = newId();
        const ts = nowISO();

        const userData = {
            _id: userId,
            name,
            email: normalizedEmail,
            password,
            phone,
            role: role || 'student',
            location,
            isVerified: true, // Users are verified by default, admin can revoke
            rollNo: assignedRollNo,
            createdAt: ts,
            updatedAt: ts,
        };

        // Fields synchronized across all roles for the same email
        const syncFields = ['name', 'phone', 'cnic', 'dob', 'age', 'gender',
            'address', 'city', 'country', 'fatherName', 'photo', 'rollNo'];
        const syncData = { password, rollNo: assignedRollNo };

        // Photo: upload the new file, otherwise reuse one from a linked portal.
        let photo = null;
        if (files.photo) {
            const { data: uploaded } = await uploadFile(
                `users/${userId}/photo_${Date.now()}_${files.photo.name}`, files.photo
            );
            photo = uploaded.url;
            userData.photo = photo;
            syncData.photo = photo;
        } else {
            const { data: photoRows, error: photoErr } = await supabase
                .from('users')
                .select('photo')
                .eq('email', normalizedEmail)
                .not('photo', 'is', null)
                .neq('photo', '')
                .order('updatedAt', { ascending: false })
                .limit(1);
            if (photoErr) throw dbFail(photoErr);
            if (photoRows?.length) {
                photo = photoRows[0].photo;
                userData.photo = photo;
                syncData.photo = photo;
            }
        }

        if (files.feeScreenshot) {
            const { data: uploaded } = await uploadFile(
                `users/${userId}/fee_${Date.now()}_${files.feeScreenshot.name}`, files.feeScreenshot
            );
            userData.feeScreenshot = uploaded.url;
        }

        // Synchronize shared fields present in the request body
        syncFields.forEach((field) => {
            if (body[field] !== undefined) syncData[field] = body[field];
        });

        // Role-specific fields (verbatim from the route)
        if (role === 'job') {
            userData.skills = skills;
            userData.experience = experience;
            userData.portfolio = portfolio;
            userData.cnic = cnic;
            userData.city = city;
            userData.qualification = qualification;
            userData.teachingExperience = teachingExperience;
            userData.experienceDetails = experienceDetails;
            userData.preferredCity = preferredCity;
            userData.preferredMode = preferredMode;
            userData.heardAbout = heardAbout;
            userData.fatherName = fatherName;
        }
        if (role === 'teacher') {
            userData.specialization = specialization;
            userData.department = department;
            userData.cnic = cnic;
            userData.qualification = qualification;
            userData.experience = experience;
            userData.dob = dob;
            userData.gender = gender;
            userData.address = address;
            userData.city = city;
            userData.country = country || 'Pakistan';
            userData.attendType = attendType;
            userData.fatherName = fatherName;
            userData.heardAbout = heardAbout;
        }
        if (role === 'student' || role === 'intern') {
            userData.cnic = cnic;
            userData.dob = dob;
            userData.age = age;
            userData.gender = gender;
            userData.education = education;
            userData.guardianName = guardianName;
            userData.guardianRelation = guardianRelation;
            userData.guardianPhone = guardianPhone;
            userData.guardianOccupation = guardianOccupation;
            userData.address = address;
            userData.city = city;
            userData.country = country || 'Pakistan';
            userData.attendType = attendType;
            userData.heardAbout = heardAbout;
            userData.fatherName = fatherName;
            userData.degree = degree;
            userData.university = university;
            userData.department = department; // Also used for interns
            userData.semester = semester;
            userData.rollNumber = rollNumber;
            userData.cgpa = cgpa;
            userData.majorSubjects = majorSubjects;
            if (skills) userData.skills = skills;
            userData.resumeUrl = resumeUrl;
            userData.requirements = requirements;
            userData.reason = reason;
            if (body.feeScreenshotUrl && !userData.feeScreenshot) {
                userData.feeScreenshot = body.feeScreenshotUrl;
            }
        }

        // Drop undefined keys so PostgREST only receives real values.
        Object.keys(userData).forEach((key) => {
            if (userData[key] === undefined) delete userData[key];
        });
        // Empty string is not a valid timestamptz (mongoose cast '' → null).
        if (userData.dob === '') userData.dob = null;

        const { data: inserted, error: insertErr } = await supabase
            .from('users')
            .insert(userData)
            .select();
        if (insertErr) {
            // Postgres unique violation on (email, role)
            if (insertErr.code === '23505') {
                throw fail(
                    `Account already exists for this email as a ${role || 'student'}. If you just registered, please try logging in.`,
                    400
                );
            }
            throw dbFail(insertErr);
        }
        const user = inserted?.[0];

        // Synchronize shared fields across every other portal of this person.
        const linked = await fetchLinkedUsers(user);
        const siblingIds = linked.map((a) => a._id).filter((id) => id !== user._id);
        if (siblingIds.length) await updateUsersByIds(siblingIds, syncData);

        // Non-admins: success message only (no token). The old route also
        // emailed the admin — that SMTP notification is skipped client-side.
        if (user.role !== 'admin') {
            return ok(
                {
                    success: true,
                    message:
                        'Registration successful! Your account is pending admin verification. You will be able to login once verified.',
                    isPending: true,
                },
                201
            );
        }

        return ok(
            {
                success: true,
                token: mintToken(user._id),
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    photo: user.photo,
                    rollNo: user.rollNo,
                },
            },
            201
        );
    },

    /**
     * POST /api/auth/login
     * → { success, token, user: buildAuthUserResponse(user) }
     */
    login: async (credentials) => {
        const { email, password } = credentials || {};

        if (!email || !password) {
            throw fail('Please provide email and password', 400);
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        const users = await findUsersByEmail(normalizedEmail);

        if (!users.length) {
            throw fail('The email address you entered is incorrect.', 401, { field: 'email' });
        }

        // Try every account until the password matches.
        const matchedUsers = [];
        for (const u of users) {
            if (await matchPassword(u.password, password)) matchedUsers.push(u);
        }

        if (!matchedUsers.length) {
            throw fail('The password you entered is incorrect.', 401, { field: 'password' });
        }

        // Role priority: preferredRole (if valid & matched) > admin > teacher >
        // student > intern > job — admin must never lose to another portal.
        const requestedRole =
            typeof credentials?.preferredRole === 'string' ? credentials.preferredRole.trim().toLowerCase() : '';
        const requestedMatch = requestedRole ? matchedUsers.find((u) => u.role === requestedRole) : null;

        let user = requestedMatch || pickUserByRolePriority(matchedUsers);

        if (!user) throw fail('Invalid credentials', 401);
        // Normalize legacy mixed-case emails to lowercase.
        if (user.email && user.email !== normalizedEmail) {
            user = (await updateUserRow(user._id, { email: normalizedEmail })) || user;
            user.email = normalizedEmail;
        }

        // Keep profile photo / shared fields consistent across linked portals.
        await syncLinkedProfile(user);

        // Admin accounts are never revoked by this check.
        if (user.role !== 'admin' && !user.isVerified) {
            throw fail('Your account has been suspended by admin. Please contact support.', 403, { isRevoked: true });
        }

        // Update last seen
        await updateUserRow(user._id, { lastSeen: new Date().toISOString() });
        user.lastSeen = new Date().toISOString();

        const token = mintToken(user._id);

        return ok({ success: true, token, user: buildAuthUserResponse(user) });
    },

    /**
     * POST /api/auth/google — { accessToken, role? }
     * → { success, token, user }  (existing accounts only; 404 when the Google
     *   email has no account yet so the UI can point at signup)
     */
    googleLogin: async (payload = {}) => {
        const profile = await fetchGoogleProfile(payload.accessToken);
        return googleSignIn({
            profile,
            requestedRole: payload.role,
            createIfMissing: false,
        });
    },

    /**
     * POST /api/auth/google/register — { accessToken, role }
     * → { success, token, user, isNew }  (find-or-create for that portal)
     */
    googleRegister: async (payload = {}) => {
        const profile = await fetchGoogleProfile(payload.accessToken);
        return googleSignIn({
            profile,
            requestedRole: payload.role,
            createIfMissing: true,
        });
    },

    /**
     * GET /api/auth/me (protect)
     * → { success: true, user }  (full doc, minus password — as mongoose
     *   returned it; null when the stored account no longer exists)
     */
    getMe: async () => {
        const id = requireSessionId();

        const user = await findUserById(id);
        if (user) await syncLinkedProfile(user);

        return ok({ success: true, user: publicUser(user) });
    },

    /**
     * PUT /api/auth/profile (protect, multipart photo optional)
     * → { success: true, user }
     */
    updateProfile: async (data) => {
        const id = requireSessionId();

        const currentUser = await findUserById(id);
        if (!currentUser) throw fail('User not found', 404);

        // Accept both FormData (profile pages) and plain objects (job pages).
        let body = {};
        let photoFile = null;
        if (typeof FormData !== 'undefined' && data instanceof FormData) {
            data.forEach((value, key) => {
                if (value && typeof value === 'object' && typeof value.name === 'string' && 'size' in value) {
                    if (key === 'photo') photoFile = value;
                } else if (body[key] === undefined) {
                    body[key] = value;
                }
            });
        } else {
            body = { ...(data || {}) };
        }

        const requestedEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

        // Global bio-editing permission (SystemSetting per role).
        if (currentUser.role !== 'admin') {
            const bioSetting = await getSystemSetting(`allowBioEditing_${currentUser.role}`);
            const isBioEditingAllowed = bioSetting ? bioSetting.value : false;
            const hasNoData = !currentUser.phone && !currentUser.city && !currentUser.address;

            if (!isBioEditingAllowed && !hasNoData) {
                // Profile editing is locked, but core account fields always stay
                // editable (name, phone, email, bank details).
                const filteredBody = {};
                if (body.name !== undefined) filteredBody.name = body.name;
                if (body.phone !== undefined) filteredBody.phone = body.phone;
                if (requestedEmail) filteredBody.email = requestedEmail;
                if (body.bankName !== undefined) filteredBody.bankName = body.bankName;
                if (body.accountName !== undefined) filteredBody.accountName = body.accountName;
                if (body.accountNumber !== undefined) filteredBody.accountNumber = body.accountNumber;
                body = filteredBody;
            }
        }

        const updates = { ...body };

        // Guardian fields are locked once they exist (non-admins).
        if (currentUser.role !== 'admin') {
            const hasGuardianData =
                currentUser.guardianName ||
                currentUser.guardianPhone ||
                currentUser.guardianOccupation ||
                currentUser.guardianRelation;
            if (hasGuardianData) {
                delete updates.guardianName;
                delete updates.guardianPhone;
                delete updates.guardianOccupation;
                delete updates.guardianRelation;
            }
        }

        if (requestedEmail) {
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedEmail)) {
                throw fail('Please enter a valid email address.', 400);
            }
            updates.email = requestedEmail;
        } else {
            delete updates.email;
        }

        // New photo → Supabase Storage (old Cloudinary assets are left in place).
        if (photoFile) {
            const { data: uploaded } = await uploadFile(
                `users/${currentUser._id}/photo_${Date.now()}_${photoFile.name}`, photoFile
            );
            updates.photo = uploaded.url;
        }

        // Never let the client touch these (mongoose also ignores _id/createdAt).
        ['role', 'isVerified', 'rollNo', 'password', '_id', 'createdAt'].forEach((field) => delete updates[field]);
        // Empty string is not a valid timestamptz (mongoose cast '' → null).
        if (updates.dob === '') updates.dob = null;

        const linkedAccounts = await fetchLinkedUsers(currentUser);
        const linkedAccountIds = linkedAccounts.map((a) => a._id);

        // Email must not collide with an account outside this person's portals.
        if (updates.email && updates.email !== currentUser.email) {
            const { data: conflicts, error: conflictErr } = await supabase
                .from('users')
                .select('_id')
                .eq('email', updates.email)
                .limit(500);
            if (conflictErr) throw dbFail(conflictErr);
            const conflictingAccount = (conflicts || []).find((c) => !linkedAccountIds.includes(c._id));
            if (conflictingAccount) {
                throw fail('This email is already linked to another account.', 409);
            }
        }

        const user = await updateUserRow(currentUser._id, updates);

        // Fields synchronized across all roles for the same email.
        const syncFields = [
            'name', 'phone', 'cnic', 'dob', 'age', 'gender',
            'address', 'city', 'country', 'fatherName', 'photo',
            'education', 'guardianName', 'guardianRelation', 'guardianPhone',
            'guardianOccupation', 'degree', 'university', 'department',
            'semester', 'rollNumber', 'cgpa', 'majorSubjects', 'specialization',
            'qualification', 'skills', 'experience', 'portfolio', 'teachingExperience',
            'experienceDetails', 'preferredCity', 'preferredMode', 'cvUrl',
            'requirements', 'reason', 'location', 'attendType', 'classTime',
            'heardAbout', 'resumeUrl', 'bankName', 'accountName', 'accountNumber',
        ];

        const syncData = {};
        syncFields.forEach((field) => {
            if (updates[field] !== undefined) syncData[field] = updates[field];
        });
        if (updates.email && updates.email !== currentUser.email) {
            syncData.email = updates.email;
        }

        // Synchronize across all other roles linked to this person.
        // (The old route also emitted a socket.io `user_updated` event here —
        // there is no server to fan that out client-side.)
        if (Object.keys(syncData).length) {
            const siblingIds = linkedAccountIds.filter((id) => id !== currentUser._id);
            if (siblingIds.length) await updateUsersByIds(siblingIds, syncData);
        }

        return ok({ success: true, user: publicUser(user) });
    },

    /**
     * POST /api/auth/forgot-password
     *
     * DB parts reproduced (find account, mint 6-digit OTP, store its sha256
     * with a 15-minute expiry). Delivery is forwarded to the Express backend,
     * which mails the OTP over SMTP; if the backend is unreachable the local
     * flow still writes the OTP and fails with 501.
     * Accounts that do not exist still get the generic success response
     * (no email would have been sent for them).
     */
    forgotPassword: async (data) => {
        const { email } = data || {};

        const genericSuccess = {
            success: true,
            message: 'If an account exists with this email, you will receive a password reset OTP shortly.',
        };

        if (typeof email !== 'string' || !email.trim()) {
            throw fail('Please provide your email address', 400);
        }

        const normalizedEmail = email.toLowerCase().trim();

        // SMTP delivery lives on the Express backend: it generates the OTP,
        // stores the same sha256 hash this flow's reset step reads, and mails
        // it. Forward the request so the email actually goes out.
        try {
            const response = await serverRequest('/auth/forgot-password', {
                method: 'POST',
                json: { email: normalizedEmail },
                auth: false,
                retryOnAuth: false,
            });
            return ok(response.data, response.status);
        } catch (error) {
            // Backend unreachable (status 0) → fall through to the local flow.
            if (!error.response || error.response.status !== 0) throw error;
        }

        const { data: rows, error } = await supabase
            .from('users')
            .select('_id, email')
            .eq('email', normalizedEmail)
            .order('updatedAt', { ascending: false })
            .limit(1);
        if (error) throw fail('Could not send reset email. Please try again or contact support.', 500);

        if (!rows?.length) return ok(genericSuccess);

        // Generate a 6-digit OTP (valid 15 minutes) and store only its hash.
        const otp = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
        const { error: saveErr } = await supabase
            .from('users')
            .update({
                passwordResetToken: await sha256Hex(otp),
                passwordResetExpires: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
                updatedAt: nowISO(),
            })
            .eq('_id', rows[0]._id);
        if (saveErr) throw fail('Could not send reset email. Please try again or contact support.', 500);

        // SMTP lives on the server — the OTP above cannot be delivered here.
        throw fail('Email delivery requires a server function', 501);
    },

    /**
     * POST /api/auth/reset-password-otp
     * → { success, message: 'Password reset for N linked portal account(s). …' }
     */
    resetPasswordWithOtp: async (data) => {
        const { email, otp, password } = data || {};

        if (typeof email !== 'string' || !email.trim() || typeof otp !== 'string' || !otp.trim()) {
            throw fail('Email and OTP are required', 400);
        }
        if (typeof password !== 'string' || !password.trim()) {
            throw fail('Please enter a new password', 400);
        }
        if (password.length < 4) throw fail('Password must be at least 4 characters', 400);
        if (password.length > 128) throw fail('Password is too long (max 128 characters)', 400);

        const normalizedEmail = email.toLowerCase().trim();
        const hashedOtp = await sha256Hex(otp.trim());

        const { data: rows, error } = await supabase
            .from('users')
            .select('*')
            .eq('email', normalizedEmail)
            .eq('passwordResetToken', hashedOtp)
            .not('passwordResetExpires', 'is', null)
            .gt('passwordResetExpires', new Date().toISOString())
            .limit(1);
        if (error) throw dbFail(error);

        if (!rows?.length) {
            throw fail('Invalid or expired OTP. Please request a new code.', 400);
        }

        const user = rows[0];
        const cleared = { password, passwordResetToken: null, passwordResetExpires: null };
        await updateUserRow(user._id, cleared);
        Object.assign(user, cleared);

        // Synchronize through the person's shared roll number/email and clear
        // the reset token on sibling accounts too.
        const linked = await fetchLinkedUsers(user);
        const siblings = linked.filter((a) => a._id !== user._id);
        if (siblings.length) {
            await updateUsersByIds(siblings.map((s) => s._id), cleared);
        }

        return ok({
            success: true,
            message: `Password reset for ${siblings.length + 1} linked portal account(s). Please login with your new password.`,
        });
    },

    /**
     * GET /api/auth/reset-password/:token
     * → { success, valid, message }
     */
    checkResetToken: async (token) => {
        const hashedToken = await sha256Hex(token);

        const { data, error } = await supabase
            .from('users')
            .select('_id')
            .eq('passwordResetToken', hashedToken)
            .not('passwordResetExpires', 'is', null)
            .gt('passwordResetExpires', new Date().toISOString())
            .limit(1);
        if (error) throw dbFail(error);

        const user = data?.length ? data[0] : null;

        return ok({
            success: true,
            valid: Boolean(user),
            message: user
                ? 'Reset link is valid.'
                : 'This reset link is invalid or has expired. Please request a new one.',
        });
    },

    /**
     * POST /api/auth/reset-password/:token
     * → { success, message: 'Password reset for N linked portal account(s). …' }
     */
    resetPassword: async (token, data) => {
        const { password } = data || {};

        if (typeof password !== 'string' || !password.trim()) {
            throw fail('Please enter a new password', 400);
        }
        if (password.length < 4) throw fail('Password must be at least 4 characters', 400);
        if (password.length > 128) throw fail('Password is too long (max 128 characters)', 400);

        const hashedToken = await sha256Hex(token);
        const { data: rows, error } = await supabase
            .from('users')
            .select('*')
            .eq('passwordResetToken', hashedToken)
            .not('passwordResetExpires', 'is', null)
            .gt('passwordResetExpires', new Date().toISOString())
            .limit(1);
        if (error) throw dbFail(error);

        if (!rows?.length) {
            throw fail('Invalid or expired reset link. Please request a new one.', 400);
        }

        const user = rows[0];
        const cleared = { password, passwordResetToken: null, passwordResetExpires: null };
        await updateUserRow(user._id, cleared);
        Object.assign(user, cleared);

        const linked = await fetchLinkedUsers(user);
        const siblings = linked.filter((a) => a._id !== user._id);
        if (siblings.length) {
            await updateUsersByIds(siblings.map((s) => s._id), cleared);
        }

        return ok({
            success: true,
            message: `Password reset for ${siblings.length + 1} linked portal account(s). Please login with your new password.`,
        });
    },

    /**
     * GET /api/auth/available-roles (protect)
     * → { success: true, roles: [...] }
     */
    getAvailableRoles: async () => {
        const id = requireSessionId();

        const currentUser = await findUserById(id);
        if (!currentUser) throw fail('User not found', 404);

        const linked = await fetchLinkedUsers(currentUser);
        const roles = linked.map((u) => u.role);

        return ok({ success: true, roles });
    },

    /**
     * POST /api/auth/switch-role (protect)
     * → { success, token, user: { id, _id, name, email, role, photo, rollNo,
     *                            phone, location, isVerified, preferences, createdAt } }
     */
    switchRole: async (data) => {
        const { targetRole } = data || {};
        if (!targetRole) throw fail('Target role is required', 400);

        const id = requireSessionId();
        const currentUser = await findUserById(id);
        if (!currentUser) throw fail('Current user not found', 404);

        const linked = await fetchLinkedUsers(currentUser);
        const targetUser = linked.find((u) => u.role === targetRole);
        if (!targetUser) {
            throw fail(`Access denied. You have not registered as a ${targetRole}.`, 403);
        }

        if (targetUser.role !== 'admin' && !targetUser.isVerified) {
            throw fail('Your account for this role has been suspended by admin.', 403, { isRevoked: true });
        }

        await syncLinkedProfile(targetUser);

        const token = mintToken(targetUser._id);

        return ok({
            success: true,
            token,
            user: {
                id: targetUser._id,
                _id: targetUser._id,
                name: targetUser.name,
                email: targetUser.email,
                role: targetUser.role,
                photo: targetUser.photo,
                rollNo: targetUser.rollNo,
                phone: targetUser.phone,
                location: targetUser.location,
                isVerified: targetUser.isVerified,
                preferences: targetUser.preferences,
                createdAt: targetUser.createdAt,
            },
        });
    },

    /**
     * PUT /api/auth/preferences/theme (protect)
     * → { success, preferences: { colorTheme, customTheme? } }
     */
    updateThemePreference: async (colorTheme, customTheme) => {
        const allowedThemes = ['orange', 'gold', 'olive', 'navy', 'lavender', 'rose-pink', 'pakistan-green', 'custom'];
        const theme = String(colorTheme || '').trim();
        if (!allowedThemes.includes(theme)) throw fail('Invalid theme selection', 400);

        const id = requireSessionId();
        const currentUser = await findUserById(id);
        if (!currentUser) throw fail('User not found', 404);

        let normalizedCustom = null;
        if (theme === 'custom') {
            const ct = customTheme || {};
            const isHex = (value) => /^#[0-9a-f]{6}$/i.test(String(value || ''));
            if (![ct.primary, ct.accent, ct.sidebar].every(isHex)) {
                throw fail('Custom theme colors must be valid hex colors', 400);
            }
            normalizedCustom = {
                primary: ct.primary.toUpperCase(),
                accent: ct.accent.toUpperCase(),
                sidebar: ct.sidebar.toUpperCase(),
            };
        }

        const linked = await fetchLinkedUsers(currentUser);
        for (const row of linked) {
            const prefs = { ...(row.preferences || {}), colorTheme: theme };
            if (normalizedCustom) prefs.customTheme = normalizedCustom;
            await updateUserRow(row._id, { preferences: prefs });
        }

        return ok({
            success: true,
            preferences: {
                colorTheme: theme,
                ...(normalizedCustom ? { customTheme: normalizedCustom } : {}),
            },
        });
    },

    /**
     * PUT /api/auth/preferences/notifications (protect)
     * → { success, notificationPopup: { enabled, snoozeUntil } }
     */
    updateNotificationPreference: async (data) => {
        const id = requireSessionId();
        const currentUser = await findUserById(id);
        if (!currentUser) throw fail('User not found', 404);

        const popupPatch = {};
        if (typeof data?.popupEnabled === 'boolean') {
            popupPatch.enabled = data.popupEnabled;
            // Turning it back on clears any temporary snooze.
            if (data.popupEnabled) popupPatch.snoozeUntil = null;
        }

        if (data && Object.prototype.hasOwnProperty.call(data, 'snoozeUntil')) {
            if (data.snoozeUntil === null) {
                popupPatch.snoozeUntil = null;
            } else {
                const snoozeDate = new Date(data.snoozeUntil);
                if (Number.isNaN(snoozeDate.getTime())) throw fail('Invalid snooze date', 400);
                popupPatch.snoozeUntil = snoozeDate.toISOString();
            }
        }

        if (!Object.keys(popupPatch).length) throw fail('Nothing to update', 400);

        const linked = await fetchLinkedUsers(currentUser);
        for (const row of linked) {
            const prefs = { ...(row.preferences || {}) };
            prefs.notificationPopup = { ...(prefs.notificationPopup || {}), ...popupPatch };
            await updateUserRow(row._id, { preferences: prefs });
        }

        const currentPopup = currentUser.preferences?.notificationPopup || {};
        const notificationPopup = {
            enabled:
                typeof data?.popupEnabled === 'boolean' ? data.popupEnabled : currentPopup.enabled !== false,
            snoozeUntil: Object.prototype.hasOwnProperty.call(popupPatch, 'snoozeUntil')
                ? popupPatch.snoozeUntil
                : currentPopup.snoozeUntil || null,
        };

        return ok({ success: true, notificationPopup });
    },

    /**
     * PUT /api/auth/preferences/format (protect)
     * → { success, dateFormat, timeFormat }
     */
    updateFormatPreference: async (data) => {
        const allowedDateFormats = ['DD MMM YYYY', 'MM/DD/YYYY', 'DD/MM/YYYY', 'YYYY-MM-DD'];
        const allowedTimeFormats = ['12-hour', '24-hour'];

        const id = requireSessionId();
        const currentUser = await findUserById(id);
        if (!currentUser) throw fail('User not found', 404);

        const update = {};
        if (data?.dateFormat && allowedDateFormats.includes(data.dateFormat)) {
            update.dateFormat = data.dateFormat;
        }
        if (data?.timeFormat && allowedTimeFormats.includes(data.timeFormat)) {
            update.timeFormat = data.timeFormat;
        }

        if (!Object.keys(update).length) throw fail('Nothing to update', 400);

        const linked = await fetchLinkedUsers(currentUser);
        for (const row of linked) {
            await updateUserRow(row._id, { preferences: { ...(row.preferences || {}), ...update } });
        }

        return ok({
            success: true,
            dateFormat: update.dateFormat || currentUser.preferences?.dateFormat || 'DD MMM YYYY',
            timeFormat: update.timeFormat || currentUser.preferences?.timeFormat || '12-hour',
        });
    },

    /**
     * PUT /api/auth/change-password (protect)
     * → { success, message: 'Password updated for N linked portal account(s)', token }
     */
    changePassword: async (data) => {
        const { currentPassword, newPassword } = data || {};

        if (typeof newPassword !== 'string' || newPassword.length < 4) {
            throw fail('New password must be at least 4 characters', 400);
        }
        if (newPassword.length > 128) {
            throw fail('Password is too long (max 128 characters)', 400);
        }

        const id = requireSessionId();
        const user = await findUserById(id);
        if (!user) throw fail('User not found', 404);

        if (currentPassword) {
            const isMatch = await matchPassword(user.password, currentPassword);
            if (!isMatch) throw fail('Current password is incorrect.', 401);
        }

        // Stored in the same format the old route wrote (plain text — password
        // hashing was disabled on the User model).
        await updateUserRow(user._id, { password: newPassword });
        user.password = newPassword;

        // Roll number is the shared identity across Student/Teacher/Intern/Job
        // portals, so the new password applies to every linked account.
        const linked = await fetchLinkedUsers(user);
        const siblings = linked.filter((a) => a._id !== user._id);
        if (siblings.length) {
            await updateUsersByIds(siblings.map((s) => s._id), { password: newPassword });
        }

        return ok({
            success: true,
            message: `Password updated for ${siblings.length + 1} linked portal account(s)`,
            token: mintToken(user._id),
        });
    },
};
