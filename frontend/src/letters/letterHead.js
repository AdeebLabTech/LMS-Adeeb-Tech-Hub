import { el, ASSET, header, signBlock } from './shared';

/** letter-head.js — generic letter page with a free-form HTML body. */
export function renderLetterHead(d, mount) {
    mount.innerHTML = '';
    const L = el('div', 'letter');
    L.appendChild(header(d));

    const C = el('div', 'letter-content');
    L.appendChild(C);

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
    C.appendChild(meta);

    C.appendChild(el('div', 'title', d.letterTitle || ''));
    const body = el('div', 'letter-body');
    body.innerHTML = d.bodyHtml || '';
    C.appendChild(body);

    const grid = el('div', 'accept-grid');
    grid.appendChild(signBlock(d));
    C.appendChild(grid);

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

    mount.appendChild(L);
}
