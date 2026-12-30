/**
 * Notification side-effects for the client-side Supabase service layer.
 *
 * The old Express routes (backend/routes/*.js) used to do three things after a
 * write: insert a `usernotifications` row (bell), emit a socket.io event
 * (real-time toast + list refresh), and send web-push. The frontend now writes
 * to Supabase directly, so this module restores the first two:
 *
 *   1. `notifyUsers(...)`  — bell rows + per-user socket events
 *   2. `broadcast(...)`    — socket event to every connected client
 *
 * Web-push still needs the server (VAPID private key) and is out of scope here.
 * Everything is fire-and-forget: notifications never break the main action.
 */
import { io } from 'socket.io-client';
import { getSocketURL } from '../../config/apiBaseUrl';
import { supabase } from '../../utils/supabase';
import { newId, nowISO } from './_client';

// Events the backend relay (server.js → `client_notification`) will deliver.
// Anything else falls back to `new_browser_notification`.
const ALLOWED_EVENTS = new Set([
    'new_browser_notification',
    'new_assignment',
    'new_submission',
    'new_daily_task',
    'new_test_submission',
    'attendance_updated',
    'fee_updated',
    'fee_submitted',
    'data_changed',
    'quiz_challenge',
    'quiz_challenge_closed',
]);

let notifySocket = null;

/** Shared socket used only for outgoing notification relays. */
function getNotifySocket() {
    if (!notifySocket) {
        notifySocket = io(getSocketURL(), {
            withCredentials: true,
            reconnection: true,
        });
        // The backend relay only accepts events after join_chat (room = userId).
        const join = () => {
            try {
                const raw = localStorage.getItem('user') || sessionStorage.getItem('user');
                const user = raw ? JSON.parse(raw) : null;
                const id = user && (user._id || user.id);
                if (id) notifySocket.emit('join_chat', String(id));
            } catch {
                /* not logged in yet — next reconnect will join */
            }
        };
        notifySocket.on('connect', join);
        join();
    }
    return notifySocket;
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function sanitizePayload(payload = {}) {
    const safe = {};
    const keys = [
        'title', 'message', 'body', 'url', 'type',
        'courseId', 'assignmentId', 'assignmentTitle', 'studentId', 'studentName',
        'courseTitle', 'resource', 'path', 'method', 'actorId', 'actorRole',
        'testId', 'testTitle', 'score', 'totalMarks', 'status', 'date',
        'gameId', 'hostId', 'hostName',
    ];
    for (const k of keys) {
        if (typeof payload[k] === 'string') safe[k] = str(payload[k], 500);
    }
    return safe;
}

function emitRelay({ event, rooms, payload }) {
    try {
        const socket = getNotifySocket();
        if (!socket.connected) return;
        socket.emit('client_notification', {
            event: ALLOWED_EVENTS.has(event) ? event : 'new_browser_notification',
            rooms: (rooms || []).map((r) => str(String(r), 64)).filter(Boolean).slice(0, 200),
            payload: sanitizePayload(payload),
        });
    } catch {
        /* socket unavailable — 2-min bell polling still covers delivery */
    }
}

/**
 * Persist bell rows and push a real-time event to each recipient.
 *
 * @param {Array<{user: string, title: string, message?: string, type?: string,
 *                url?: string, relatedTask?: string, relatedUser?: string}>} entries
 * @param {{event?: string, payload?: object}} [opts] extra socket payload
 *        (e.g. `{ event: 'new_assignment', payload: { courseId, title } }`)
 */
export async function notifyUsers(entries, opts = {}) {
    const list = (entries || []).filter((e) => e && e.user && e.title);
    if (!list.length) return;

    const now = nowISO();
    const rows = list.map((e) => ({
        _id: newId(),
        user: str(String(e.user), 64),
        title: str(e.title, 200),
        message: str(e.message || '', 2000),
        type: e.type || 'general',
        relatedTask: e.relatedTask ? str(String(e.relatedTask), 64) : null,
        relatedUser: e.relatedUser ? str(String(e.relatedUser), 64) : null,
        isRead: false,
        readAt: null,
        createdAt: now,
        updatedAt: now,
    }));

    try {
        const { error } = await supabase.from('usernotifications').insert(rows);
        if (error) console.warn('notifyUsers: bell row insert failed:', error.message);
    } catch (err) {
        console.warn('notifyUsers: bell row insert failed:', err);
    }

    emitRelay({
        event: opts.event || 'new_browser_notification',
        rooms: rows.map((r) => r.user),
        payload: {
            title: rows[0].title,
            message: rows[0].message,
            url: str(list[0].url || '', 300),
            ...(opts.payload || {}),
        },
    });
}

/** Socket event only — no bell row (matches old route behaviour). */
export function notifyRooms(event, rooms, payload = {}) {
    emitRelay({ event, rooms, payload });
}

/** Socket event to every connected client (announcements, global refresh). */
export function broadcast(event, payload = {}) {
    emitRelay({ event, rooms: ['*'], payload });
}
