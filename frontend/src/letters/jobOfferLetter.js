import { el, rich, header, metaRow, signBlock } from './shared';

/** job-offer-letter.js — single page employment offer. */
export function renderJobOfferLetter(d, mount) {
    mount.innerHTML = '';
    const L = el('div', 'letter');
    L.appendChild(header(d));

    const C = el('div', 'letter-content');
    L.appendChild(C);
    C.appendChild(metaRow(d));

    C.appendChild(el('div', 'title', d.letterTitle || 'JOB OFFER LETTER'));

    const to = el('p', 'to');
    to.appendChild(el('b', '', 'To:'));
    to.appendChild(el('br'));
    to.appendChild(document.createTextNode(`${d.candidateName || ''},`));
    to.appendChild(el('br'));
    to.appendChild(document.createTextNode(d.candidateAddress || ''));
    C.appendChild(to);

    const dear = el('p');
    dear.style.textAlign = 'left';
    dear.style.marginBottom = '.4cqw';
    dear.appendChild(document.createTextNode('Dear '));
    dear.appendChild(el('b', '', d.candidateName || ''));
    dear.appendChild(document.createTextNode(','));
    C.appendChild(dear);

    C.appendChild(rich([
        { t: 'We are pleased to offer you the position of ' },
        { t: d.position || '', b: true },
        { t: ' at ' },
        { t: d.company || '', b: true },
        { t: ". We believe that your skills, qualifications and professional experience will contribute positively to our organisation's continued growth and success." },
    ]));
    C.appendChild(rich([{ t: `${d.responsibilitiesHeading || ''} `, b: true }, { t: d.responsibilities || '' }]));
    C.appendChild(rich([
        { t: `${d.contractHeading || ''} `, b: true },
        { t: 'This contract is valid for ' },
        { t: d.duration || '', b: true },
        { t: ', commencing from ' },
        { t: d.startDate || '', b: true },
        { t: ' and ending on ' },
        { t: `${d.endDate || ''}.`, b: true },
        { t: ` The work arrangement ${d.workArrangement || ''} and mutual agreement. Compensation shall not be based on a fixed monthly salary but shall be project-based.` },
    ]));

    if (d.confidentiality) {
        C.appendChild(rich([
            { t: `${d.confidentialityHeading || ''} `, b: true },
            { t: String(d.confidentiality).replace(/^Confidentiality:\s*/, '') },
        ]));
    }

    const p5 = rich([
        { t: `${d.acceptanceHeading || ''} `, b: true },
        { t: 'Please confirm your acceptance of this offer by signing and returning a copy of this letter by ' },
        { t: `${d.acceptBy || ''}.`, b: true },
    ]);
    p5.style.marginBottom = '.4cqw';
    C.appendChild(p5);

    const sinc = el('p');
    sinc.style.textAlign = 'left';
    sinc.appendChild(document.createTextNode('We look forward to welcoming you to our team and wish you a successful and rewarding career with '));
    sinc.appendChild(document.createTextNode(d.company || ''));
    sinc.appendChild(document.createTextNode('.'));
    sinc.appendChild(el('br'));
    sinc.appendChild(el('b', '', 'Yours sincerely,'));
    C.appendChild(sinc);

    const grid = el('div', 'accept-grid');
    // Keep the CEO signature at the bottom of the row so it never sits in
    // front of the "I, ... acknowledge" line.
    grid.style.alignItems = 'flex-end';

    const left = el('div', 'accept-left');
    const acc = el('p');
    acc.style.textAlign = 'left';
    acc.appendChild(el('b', '', 'Employee Acceptance:'));
    left.appendChild(acc);
    const ack = el('p');
    ack.style.textAlign = 'left';
    ack.appendChild(document.createTextNode('I, '));
    ack.appendChild(el('b', '', d.candidateName || ''));
    ack.appendChild(document.createTextNode(', acknowledge and accept the terms stated above.'));
    left.appendChild(ack);
    ['Signature:', 'Date:'].forEach((label) => {
        const line = el('p', 'sig-line');
        line.style.textAlign = 'left';
        line.appendChild(el('b', '', `${label} `));
        line.appendChild(el('span', 'u', ' '));
        left.appendChild(line);
    });
    grid.appendChild(left);

    grid.appendChild(signBlock(d));
    C.appendChild(grid);

    const qrRow = el('div', 'qr-row');
    // Pull the QR + "Reference No. Verification." ~2 lines up from the footer.
    qrRow.style.bottom = '15cqw';
    qrRow.appendChild(el('div', 'ref', 'Reference No. Verification.'));
    const qr = el('img');
    qr.src = '/letters/assets/qr-code.png';
    qr.alt = '';
    qrRow.appendChild(qr);
    L.appendChild(qrRow);

    const footer = el('img', 'letter-footer');
    footer.src = '/letters/assets/footer-services.png';
    footer.alt = '';
    L.appendChild(footer);

    mount.appendChild(L);
}
