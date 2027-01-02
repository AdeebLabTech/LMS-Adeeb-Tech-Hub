import { el, rich, page, signBlock } from './shared';

/** techer-experience-letter.js — teacher / employee experience certificate. */
export function renderTeacherExperienceLetter(d, mount) {
    mount.innerHTML = '';

    const p1 = page(d, (C) => {
        C.appendChild(el('div', 'title', d.letterTitle || ''));

        const body = el('div', 'letter-body');
        body.appendChild(rich([
            { t: 'This is to certify that ' },
            { t: d.employeeName || '', b: true },
            { t: ' worked with ' },
            { t: d.company || '', b: true },
            { t: ' as a ' },
            { t: d.designation || '', b: true },
            { t: ' from ' },
            { t: d.joiningDate || '', b: true },
            { t: ' to ' },
            { t: d.endingDate || '', b: true },
            { t: `. During this period, the individual worked ${d.workMode || ''}, on a ${d.employmentType || ''} basis, according to the company's requirements. Compensation was work-based or project-based rather than a fixed monthly salary, as mutually agreed upon.` },
        ]));
        body.appendChild(rich([{ t: 'Responsibilities ' }, { t: d.responsibilities || '' }]));
        body.appendChild(rich([
            { t: 'Throughout his tenure, ' },
            { t: d.employeeName || '', b: true },
            { t: ' consistently demonstrated excellent technical skills, professionalism, dedication and commitment to his assigned responsibilities. His performance was highly valued by our team.' },
        ]));
        body.appendChild(rich([
            { t: 'We sincerely appreciate his valuable contributions to our company and wish him continued success in his future professional endeavours.' },
        ]));
        C.appendChild(body);

        const grid = el('div', 'accept-grid');
        grid.appendChild(signBlock(d, { withStamp: true }));
        C.appendChild(grid);
    });

    // Pull the QR + "Reference No. Verification." ~1 line up from the footer.
    const qrRow = p1.querySelector('.qr-row');
    if (qrRow) qrRow.style.bottom = '13cqw';

    mount.appendChild(p1);
}
