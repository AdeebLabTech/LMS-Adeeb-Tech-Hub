import { useEffect, useRef, useState } from 'react';
import { ensureLetterCss, renderLetter } from './index';

/**
 * Renders an Adeeb letter into a `ref`ed `.letter-shell` element.
 *
 *   const { mountRef, ready, error } = useLetterPreview('letter-head', data);
 *   <div className="letter-scope letter-preview"><div className="letter-shell" ref={mountRef} /></div>
 *
 * `type` is a letter key (`letter-head`, `notification`, ...) and `data` is the
 * merged shared + per-letter object the renderers expect. Re-renders are
 * keyed on a JSON snapshot so callers can pass a fresh object every render.
 *
 * The last result is stored tagged with the snapshot key it belongs to, so a
 * template/data change reads as "not rendered yet" without resetting state
 * synchronously inside the effect.
 */
export function useLetterPreview(type, data) {
    const mountRef = useRef(null);
    const key = JSON.stringify(data ?? null);
    const [result, setResult] = useState({ key: null, error: null });

    useEffect(() => {
        let alive = true;

        (async () => {
            try {
                await ensureLetterCss(type);
                if (!alive || !mountRef.current) return;
                renderLetter(type, JSON.parse(key), mountRef.current);
                if (alive) setResult({ key, error: null });
            } catch (e) {
                console.error('Letter preview failed:', e);
                if (alive) setResult({ key, error: e });
            }
        })();

        return () => {
            alive = false;
        };
    }, [type, key]);

    const isCurrent = result.key === key;
    return {
        mountRef,
        ready: isCurrent && !result.error,
        error: isCurrent ? result.error : null,
    };
}

export default useLetterPreview;
