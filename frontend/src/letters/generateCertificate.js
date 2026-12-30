import { uploadFile } from '../services/api/_client';
import { ensureLetterCss, renderLetter } from './index';
import { letterMountToPdf } from './pdf';

/**
 * Render `data` into a throw-away, off-screen A4 mount, rasterise it to a PDF
 * and upload the file to Supabase Storage.
 *
 * The mount is created imperatively (instead of as React state) so it is
 * always at the viewport origin with no transformed/scrollable ancestors -
 * exactly what html2canvas needs for a clean capture - and is removed again
 * as soon as the PDF has been produced.
 *
 * @returns {Promise<string>} public URL of the stored PDF
 */
export async function generateCertificatePdfUrl({ type, data, userId, certType }) {
    if (!type) throw new Error('No letter template selected');
    if (!data) throw new Error('Letter data is missing');

    const scope = document.createElement('div');
    scope.className = 'letter-scope letter-fixed';
    scope.setAttribute('aria-hidden', 'true');
    scope.style.cssText = 'position:fixed;top:0;left:0;width:820px;height:0;overflow:hidden;pointer-events:none;z-index:-1;';
    const shell = document.createElement('div');
    shell.className = 'letter-shell';
    scope.appendChild(shell);
    document.body.appendChild(scope);

    try {
        await ensureLetterCss(type);
        renderLetter(type, data, shell);

        const images = Array.from(shell.querySelectorAll('img'));
        await Promise.all(
            images.map((img) =>
                img.complete
                    ? Promise.resolve()
                    : new Promise((resolve) => {
                        img.onload = resolve;
                        img.onerror = resolve;
                    })
            )
        );

        const blob = await letterMountToPdf(shell);

        const safeId = String(userId || 'unknown').replace(/[^\w-]+/g, '_') || 'unknown';
        const path = `certificates/${safeId}/${certType || 'certificate'}-${Date.now()}.pdf`;
        const { data: uploaded } = await uploadFile(path, blob);
        return uploaded.url;
    } finally {
        scope.remove();
    }
}
