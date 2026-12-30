import DEFAULTS from './defaults.json';
import { settingsAPI } from '../services/api';

/** System-setting key that stores the Letter Pad's shared + per-letter data. */
export const LETTER_DEFAULTS_KEY = 'letter_defaults';

/**
 * Read the saved Letter Pad data, falling back to the shipped defaults
 * (a verbatim copy of Exemple/defaults.json).
 */
export async function loadLetterDefaults() {
    try {
        const res = await settingsAPI.getAll();
        const stored = res?.data?.[LETTER_DEFAULTS_KEY];
        if (stored && stored.shared && stored.letters) return stored;
    } catch (e) {
        console.warn('Could not load saved letter defaults, using built-in defaults', e);
    }
    return DEFAULTS;
}

/** Persist the Letter Pad data (admin only - enforced by settingsAPI). */
export async function saveLetterDefaults(data) {
    return settingsAPI.update(LETTER_DEFAULTS_KEY, data);
}

export { DEFAULTS };
