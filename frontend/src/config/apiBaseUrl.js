/**
 * Canonical live backend: same-origin only. /api is proxied to the live API
 * deployment by the hosting layer (see vercel.json rewrites). No external
 * backend origin — keep API, socket and upload traffic on this deployment.
 */
export const PRODUCTION_API = '/api';

const isLocalHost = (host) => host === 'localhost' || host === '127.0.0.1';

/**
 * Localhost / dev: Vite proxy (/api) in dev mode, direct http://localhost:5000/api in prod builds.
 * Production: same-origin /api.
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
