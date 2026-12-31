/**
 * Shared DOM helpers for the Adeeb letter renderers.
 *
 * Ported verbatim from `Exemple/public/js/*.js` (the standalone Adeeb Letters
 * app) with one change: every `assets/...` path is now absolute
 * (`/letters/assets/...`) so the renderers work from any route in the SPA
 * instead of only from the letters app's own document root.
 *
 * The renderers are plain DOM builders (no React) so the original markup and
 * the scoped CSS in `public/letters/css` stay pixel-identical to the source.
 */

export const ASSET = '/letters/assets';

export function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
}

/** Build a `<p>` from `[{ t, b?, i? }]` parts (bold/italic segments). */
export function rich(parts) {
    const p = el('p');
    parts.forEach((part) => {
        if (part.b) p.appendChild(el('b', '', part.t));
        else if (part.i) p.appendChild(el('i', '', part.t));
        else p.appendChild(document.createTextNode(part.t));
    });
    return p;
}

export function heading(text) {
    const h = el('h3');
    h.appendChild(el('u', '', text));
    return h;
}

/** `**bold**` markdown-lite, built with text nodes (never innerHTML). */
export function mdBold(parent, text) {
    String(text || '')
        .split(/\*\*([^*]+)\*\*/g)
        .forEach((chunk, idx) => {
            if (!chunk) return;
            if (idx % 2 === 1) parent.appendChild(el('b', '', chunk));
            else parent.appendChild(document.createTextNode(chunk));
        });
}

/** Brand header (logo + contact block + orange header bar). */
export function header(d) {
    const head = el('div', 'letter-header');
    const htop = el('div', 'header-top');

    const logo = el('img', 'logo');
    logo.src = `${ASSET}/logo-adeeb.png`;
    logo.alt = '';
    htop.appendChild(logo);

    const brand = el('div', 'brand');
    brand.appendChild(el('div', 'adeeb', d.brandName || ''));
    const tech = el('div', 'tech');
    tech.appendChild(el('span', 'orange', `${d.brandTech || ''} `));
    tech.appendChild(el('span', 'hub', d.brandHub || ''));
    brand.appendChild(tech);
    brand.appendChild(el('div', 'tag', d.tagline || ''));
    htop.appendChild(brand);

    const contact = el('div', 'contact');
    [
        [`${ASSET}/icon-phone.png`, d.phone || '', `https://wa.me/${String(d.phone || '').replace(/[^0-9]/g, '')}`],
        [`${ASSET}/icon-email.png`, d.email || '', `mailto:${d.email || ''}`],
        [`${ASSET}/icon-web.png`, d.website || '', `https://${String(d.website || '').replace(/^https?:\/\//, '')}`],
        [`${ASSET}/icon-location.png`, d.address || '', d.mapLink || ''],
    ].forEach((pair) => {
        const row = el('div', 'contact-row');
        const icWrap = el('span', 'ic-wrap');
        const ic = el('img', 'ic');
        ic.src = pair[0];
        ic.alt = '';
        icWrap.appendChild(ic);
        row.appendChild(icWrap);
        const link = el('a', '', pair[1]);
        link.href = pair[2];
        link.target = '_blank';
        link.rel = 'noopener';
        row.appendChild(link);
        contact.appendChild(row);
    });
    htop.appendChild(contact);

    head.appendChild(htop);
    const hbar = el('img', 'header-bar');
    hbar.src = `${ASSET}/header-bar.png`;
    hbar.alt = '';
    head.appendChild(hbar);
    return head;
}

/** NTN / Proprietor ... Date / Ref.No meta strip. */
export function metaRow(d) {
    const meta = el('div', 'meta-row');
    [['NTN:', d.ntn], ['Proprietor:', d.proprietor]].forEach((pair) => {
        const s = el('span');
        s.appendChild(el('b', '', `${pair[0]} `));
        s.appendChild(el('span', 'u', pair[1] || ''));
        meta.appendChild(s);
    });
    meta.appendChild(el('span', 'spacer'));
    [['Date:', d.letterDate], ['Ref.No:', d.refNo]].forEach((pair) => {
        const s = el('span');
        s.appendChild(el('b', '', `${pair[0]} `));
        s.appendChild(el('span', 'u', pair[1] || ''));
        meta.appendChild(s);
    });
    return meta;
}

/**
 * Standard page chrome: header + meta + `fill(content)` + QR + footer.
 * `plain` renders page 2 of a multi-page letter (no header/QR/footer).
 */
export function page(d, fill, plain) {
    const L = el('div', 'letter');
    if (!plain) L.appendChild(header(d));

    const C = el('div', `letter-content${plain ? ' plain-content' : ''}`);
    if (!plain) C.appendChild(metaRow(d));
    fill(C);
    L.appendChild(C);

    if (plain) return L;

    const qrRow = el('div', 'qr-row');
    qrRow.appendChild(el('div', 'ref', 'Reference No. Verification.'));
    const qr = el('img');
    qr.src = `${ASSET}/qr-code.png`;
    qr.alt = '';
    qrRow.appendChild(qr);
    L.appendChild(qrRow);

    const footer = el('img', 'letter-footer');
    footer.src = `${ASSET}/footer-services.png`;
    footer.alt = '';
    L.appendChild(footer);
    return L;
}

/** Stamp + signature block used by the experience / job offer letters. */
export function signBlock(d, { withStamp = false } = {}) {
    const right = el('div', 'sign-right');
    const sig = el('div', 'signature', d.signatureText || '');
    sig.style.color = d.signatureColor || '#008000';
    right.appendChild(sig);
    if (withStamp) {
        const stamp = el('img', 'stamp');
        stamp.src = `${ASSET}/stamp.png`;
        stamp.alt = '';
        right.appendChild(stamp);
    }
    right.appendChild(el('div', 'sign-line'));
    right.appendChild(el('div', 'nm', d.signatoryName || ''));
    right.appendChild(el('div', '', d.signatoryTitle || ''));
    right.appendChild(el('div', '', d.signatoryCompany || ''));
    return right;
}
