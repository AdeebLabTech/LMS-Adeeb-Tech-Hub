import { uploadFile } from '../services/api/_client';
import { ensureLetterCss, renderLetter } from './index';
import { letterMountToPdf, downloadBlob } from './pdf';
import { loadLetterDefaults } from './letterDefaults';
import { buildCertificateLetterData } from './certificateTemplates';

/**
 * Render `data` into a throw-away, off-screen A4 mount, wait for images, and
 * return a PDF Blob. Used by both upload and direct-download flows so Admin
 * and Intern portals always get identical A4 output.
 */
export async function renderLetterToPdfBlob({ type, data, mountEl = null }) {
    if (!type) throw new Error('No letter template selected');
    if (!data && !mountEl) throw new Error('Letter data is missing');

    const useLiveMount = Boolean(mountEl && mountEl.nodeType === 1 && mountEl.querySelector('.letter'));

    let scope = null;
    let shell = mountEl;

    if (!useLiveMount) {
        scope = document.createElement('div');
        scope.className = 'letter-scope letter-fixed';
        scope.setAttribute('aria-hidden', 'true');
        scope.style.cssText = 'position:fixed;top:0;left:0;width:820px;height:0;overflow:hidden;pointer-events:none;z-index:-1;';
        shell = document.createElement('div');
        shell.className = 'letter-shell';
        scope.appendChild(shell);
        document.body.appendChild(scope);
    }

    try {
        await ensureLetterCss(type);
        if (!useLiveMount) {
            renderLetter(type, data, shell);
        }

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

        return await letterMountToPdf(shell);
    } finally {
        scope?.remove();
    }
}

/**
 * Render `data` to a PDF and upload the file to Supabase Storage.
 *
 * @returns {Promise<string>} public URL of the stored PDF
 */
export async function generateCertificatePdfUrl({ type, data, userId, certType, mountEl = null }) {
    const blob = await renderLetterToPdfBlob({ type, data, mountEl });
    const safeId = String(userId || 'unknown').replace(/[^\w-]+/g, '_') || 'unknown';
    const path = `certificates/${safeId}/${certType || 'certificate'}-${Date.now()}.pdf`;
    const { data: uploaded } = await uploadFile(path, blob);
    return uploaded.url;
}

/**
 * Generate and download a fresh Internship Offer Letter PDF directly in the
 * browser using the exact same renderer and baseline fix as Admin "Download PDF".
 */
export async function downloadOfferLetterPdf({ user = {}, course = {}, certificate = null, filename = null }) {
    const defaults = await loadLetterDefaults().catch(() => undefined);
    const data = buildCertificateLetterData({
        certType: 'internship',
        template: 'internship-offer-letter',
        user,
        course,
        certificate: certificate || {},
        ...(defaults ? { defaults } : {}),
    });
    const blob = await renderLetterToPdfBlob({ type: 'internship-offer-letter', data });
    const safeName = String(course?.title || user?.name || 'intern')
        .replace(/[^\w\- ]+/g, '')
        .trim()
        .replace(/\s+/g, '-') || 'intern';
    downloadBlob(blob, filename || `offer-letter-${safeName}.pdf`);
}
