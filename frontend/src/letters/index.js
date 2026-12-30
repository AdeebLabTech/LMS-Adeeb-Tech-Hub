import './letterScope.css';

import { renderLetterHead } from './letterHead';
import { renderInternshipOfferLetter } from './internshipOfferLetter';
import { renderJobOfferLetter } from './jobOfferLetter';
import { renderTeacherExperienceLetter } from './teacherExperienceLetter';
import { renderNotification } from './notification';

/** The five Adeeb letter templates, in the order the source app listed them. */
export const LETTER_TYPES = [
    'letter-head',
    'internship-offer-letter',
    'job-offer-letter',
    'techer-experience-letter',
    'notification',
];

export const LETTER_LABELS = {
    'letter-head': 'Letter Head',
    'internship-offer-letter': 'Internship Offer Letter',
    'job-offer-letter': 'Job Offer Letter',
    'techer-experience-letter': 'Experience Letter',
    notification: 'Notification',
};

const RENDERERS = {
    'letter-head': renderLetterHead,
    'internship-offer-letter': renderInternshipOfferLetter,
    'job-offer-letter': renderJobOfferLetter,
    'techer-experience-letter': renderTeacherExperienceLetter,
    notification: renderNotification,
};

/**
 * Render `data` into `mount` for the given letter type.
 * `mount` must be (or contain) an element with class `letter-shell`.
 */
export function renderLetter(type, data, mount) {
    const renderer = RENDERERS[type];
    if (!renderer) throw new Error(`Unknown letter type: ${type}`);
    if (!mount) throw new Error('Letter mount element is missing');
    renderer(data || {}, mount);
}

const cssPromises = new Map();

/**
 * Load `/letters/css/<type>.css` once and keep only that stylesheet active.
 * The source files redefine the same component classes per letter, so exactly
 * one letter stylesheet may be in the document at a time (same behaviour as
 * the original app, which swapped a single `<link id="letterCss">` href).
 *
 * Returns a promise that resolves when the stylesheet has been applied.
 */
export function ensureLetterCss(type) {
    const href = `/letters/css/${type}.css`;

    document.querySelectorAll('link[data-letter-css]').forEach((link) => {
        const other = link.getAttribute('data-letter-css');
        if (other !== type) {
            cssPromises.delete(`/letters/css/${other}.css`);
            link.remove();
        }
    });

    if (cssPromises.has(href)) return cssPromises.get(href);

    const promise = new Promise((resolve, reject) => {
        const existing = document.querySelector(`link[data-letter-css="${type}"]`);
        if (existing) {
            resolve();
            return;
        }
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.setAttribute('href', href);
        link.setAttribute('data-letter-css', type);
        link.onload = () => resolve();
        link.onerror = () => {
            cssPromises.delete(href);
            link.remove();
            reject(new Error(`Could not load letter stylesheet: ${href}`));
        };
        document.head.appendChild(link);
    });

    cssPromises.set(href, promise);
    return promise;
}

export { ASSET } from './shared';
