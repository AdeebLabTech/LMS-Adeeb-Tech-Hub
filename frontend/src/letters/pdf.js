import html2canvas from 'html2canvas';
import jsPDF from 'jspdf';

/**
 * PDF output for the ported Adeeb letters.
 *
 * The letters are DOM + scoped CSS (container-query units), so the only
 * faithful way to get a vector-ish A4 file out of them in the browser is to
 * rasterise each `.letter` page with html2canvas and place it on an A4 page.
 */

const A4_W = 210; // mm
const A4_H = 297; // mm
/** Target raster width for a 300dpi A4 page (2480px). */
const TARGET_PX = 2480;
/** html2canvas's internal 1x1 GIF used by FontMetrics.parseMetrics(). */
const HTML2CANVAS_PROBE_IMG =
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * Tailwind Preflight sets `img { display: block; vertical-align: middle }`
 * globally. html2canvas measures font baselines by appending a hidden `<span>`
 * and 1x1 `<img>` directly to `document.body` — when Tailwind forces that probe
 * image onto a new line, EVERY text node renders shifted downward past borders
 * and underlines (NTN/Date lines, section headings, signatures).
 *
 * Scoped strictly to html2canvas's exact 1x1 probe image so no real image on
 * the page or inside the letter is affected.
 */
function withHtml2CanvasBaselineFix(fn) {
    const style = document.createElement('style');
    style.setAttribute('data-html2canvas-baseline-fix', '1');
    style.textContent = `img[src="${HTML2CANVAS_PROBE_IMG}"] { display: inline !important; max-width: none !important; width: 1px !important; height: 1px !important; }`;
    document.head.appendChild(style);
    return Promise.resolve()
        .then(fn)
        .finally(() => style.remove());
}

function scaleFor(width) {
    return Math.min(4, Math.max(2, TARGET_PX / Math.max(width, 1)));
}

async function rasterise(element) {
    const width = element.offsetWidth || element.getBoundingClientRect().width;
    const height = element.offsetHeight || element.getBoundingClientRect().height;
    if (!width || !height) throw new Error('Letter page has no size to capture');

    return withHtml2CanvasBaselineFix(() =>
        html2canvas(element, {
            scale: scaleFor(width),
            backgroundColor: '#ffffff',
            useCORS: true,
            allowTaint: false,
            logging: false,
            imageTimeout: 20000,
            width,
            height,
            windowWidth: window.innerWidth || width,
            windowHeight: window.innerHeight || height,
            scrollX: 0,
            scrollY: 0,
        })
    );
}

/**
 * Turn the `.letter` pages inside `mountEl` into a PDF Blob.
 * Multi-page letters (the internship offer letter) become multiple A4 pages.
 */
export async function letterMountToPdf(mountEl, { orientation = 'portrait' } = {}) {
    if (!mountEl) throw new Error('Nothing to export - letter is not rendered yet');

    if (document.fonts?.ready) {
        try {
            await document.fonts.ready;
        } catch {
            /* fonts.ready is best-effort */
        }
    }

    const pages = Array.from(mountEl.querySelectorAll('.letter'));
    const targets = pages.length ? pages : [mountEl];

    const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation, compress: true });
    const pageW = orientation === 'landscape' ? A4_H : A4_W;
    const pageH = orientation === 'landscape' ? A4_W : A4_H;

    for (let i = 0; i < targets.length; i += 1) {
        const canvas = await rasterise(targets[i]);
        if (i > 0) doc.addPage('a4', orientation);

        let imageW = pageW;
        let imageH = pageW * (canvas.height / canvas.width);
        if (imageH > pageH) {
            imageH = pageH;
            imageW = pageH * (canvas.width / canvas.height);
        }

        doc.addImage(
            canvas.toDataURL('image/jpeg', 0.96),
            'JPEG',
            (pageW - imageW) / 2,
            (pageH - imageH) / 2,
            imageW,
            imageH,
            undefined,
            'FAST'
        );
    }

    return doc.output('blob');
}

/** Trigger a browser download for a Blob. */
export function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
