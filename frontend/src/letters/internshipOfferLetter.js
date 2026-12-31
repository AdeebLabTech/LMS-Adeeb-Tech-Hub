import { el, rich, heading, page } from './shared';

/** internship-offer-letter.js — two page offer letter (page 2 = terms). */
export function renderInternshipOfferLetter(d, mount) {
    mount.innerHTML = '';

    const p1 = page(d, (C) => {
        C.appendChild(el('div', 'title', d.letterTitle || ''));

        const body = el('div', 'letter-body');
        const dear = el('p');
        dear.appendChild(document.createTextNode('Dear '));
        dear.appendChild(el('b', '', d.candidateName || ''));
        dear.appendChild(document.createTextNode(','));
        dear.appendChild(el('br'));
        dear.appendChild(document.createTextNode('We are pleased to offer you the position of '));
        dear.appendChild(el('b', '', d.position || ''));
        dear.appendChild(document.createTextNode(' at '));
        dear.appendChild(el('b', '', d.company || ''));
        dear.appendChild(document.createTextNode(' Digital Tech Expert Software House. We believe this internship will provide valuable learning opportunities while allowing you to contribute to our team.'));
        body.appendChild(dear);

        body.appendChild(heading('Internship Details'));
        body.appendChild(rich([{ t: `Duration: ${d.duration || ''} | ${d.hoursPerDay || ''} | ${d.paymentType || ''}`, b: true }]));
        body.appendChild(rich([{ t: 'Location: ', b: true }, { t: `${d.location || ''}.` }]));
        body.appendChild(heading('Acceptance'));
        body.appendChild(rich([
            { t: 'We look forward to having you on our team. Please sign and return a copy of this letter to our email ' },
            { t: d.acceptanceEmail || '', b: true },
            { t: ' to confirm your acceptance of this internship offer under the terms mentioned above.' },
        ]));
        body.appendChild(rich([{ t: `Welcome to ${d.company || ''} Digital Tech Expert Software House!`, i: true }]));
        body.appendChild(rich([{ t: 'Sincerely,' }]));
        C.appendChild(body);

        const ack = el('p', 'ack-heading');
        ack.appendChild(el('b', '', d.acknowledgeHeading || ''));
        C.appendChild(ack);

        const grid = el('div', 'sign-grid');
        const left = el('div', 'sign-col');
        left.appendChild(el('div', 'sig-space'));
        left.appendChild(el('div', 'sign-line'));
        const internNm = el('div', 'nm', d.internName || '');
        internNm.style.fontWeight = '800'; // intern name stays bold
        left.appendChild(internNm);
        left.appendChild(el('div', '', d.internTitle || ''));
        const dt = el('p', 'sig-line');
        dt.style.textAlign = 'left';
        dt.style.marginTop = '2.6cqw';
        dt.appendChild(el('b', '', `${d.internDateLabel || ''} `));
        dt.appendChild(el('span', 'date-line'));
        left.appendChild(dt);
        grid.appendChild(left);

        const right = el('div', 'sign-col');
        const sig = el('div', 'signature', d.signatureText || '');
        sig.style.color = d.signatureColor || '#008000';
        right.appendChild(sig);
        right.appendChild(el('div', 'sign-line'));
        const signatoryNm = el('div', 'nm', d.signatoryName || '');
        signatoryNm.style.fontWeight = '800'; // CEO / signatory name stays bold
        right.appendChild(signatoryNm);
        right.appendChild(el('div', '', d.signatoryTitle || ''));
        right.appendChild(el('div', '', d.signatoryCompany || ''));
        grid.appendChild(right);
        C.appendChild(grid);
    });
    mount.appendChild(p1);

    const p2 = page(d, (C) => {
        const terms = el('div', 'letter-body terms-body');
        terms.appendChild(heading('Terms & Conditions'));
        const ul = el('div', 'terms-list');
        ul.innerHTML = d.termsHtml || '';
        terms.appendChild(ul);
        C.appendChild(terms);
    }, true);
    p2.classList.add('page2');
    mount.appendChild(p2);
}
