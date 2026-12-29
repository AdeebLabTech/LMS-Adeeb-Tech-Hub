/**
 * Canonical backend for REST, sockets and uploads.
 *
 * Local dev: Vite proxies /api → http://localhost:5000.
 * Production: the API lives on its own host, so the frontend points there
 * directly (cross-origin; the backend's CORS list allows adeebtechhub.online).
 *
 * Keep this in sync with frontend/.env(.production) VITE_API_URL.
 */
export const PRODUCTION_API = 'https://compact-lime-dogfish-44.hostingersite.com/api';

const isLocalHost = (host) => host === 'localhost' || host === '127.0.0.1';

/**
 * Localhost / dev: Vite proxy (/api) in dev mode, direct http://localhost:5000/api in prod builds.
 * Production: the deployed backend origin.
 */
export const getApiBaseUrl = () => {
    if (typeof window !== 'undefined') {
        const host = window.location.hostname;

        // Localhost / 127.0.0.1 — development
        if (isLocalHost(host)) {
            return import.meta.env.DEV ? '/api' : 'http://localhost:5000/api';
        }

        // Production deployment
        return PRODUCTION_API;
    }

    // SSR / build-time fallback
    if (import.meta.env.PROD) {
        return PRODUCTION_API;
    }

    return import.meta.env.DEV ? '/api' : 'http://localhost:5000/api';
};

/** Socket / uploads origin without /api suffix */
export const getBackendOrigin = () => {
    const base = getApiBaseUrl();
    if (base === '/api') {
        if (typeof window !== 'undefined' && isLocalHost(window.location.hostname)) {
            return 'http://localhost:5000';
        }
        // Same-origin: absolute origin when available (sockets need it), else relative.
        if (typeof window !== 'undefined' && window.location && window.location.origin) {
            return window.location.origin;
        }
        return '';
    }
    return base.replace(/\/api\/?$/, '');
};

/** Socket URL for io() connections */
export const getSocketURL = () => getBackendOrigin();
