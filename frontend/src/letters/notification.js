import { el, page } from './shared';

/** notification.js — internal notification / holiday notice. */
export function renderNotification(d, mount) {
    mount.innerHTML = '';

    const L = page(d, (C) => {
        if (d.letterTitle) C.appendChild(el('div', 'title', d.letterTitle));

        if (d.subject) {
            const subj = el('p', 'subject-line');
            subj.appendChild(document.createTextNode(`Subject: ${d.subject}`));
            C.appendChild(subj);
        }

        if (String(d.bodyHtml || '').replace(/<[^>]*>/g, '').trim() !== '') {
            const nbody = el('div', 'notification-body');
            nbody.innerHTML = d.bodyHtml;
            C.appendChild(nbody);
        }

        // Both signatures side by side, above Copy To
        const grid = el('div', 'sign-grid');

        // Shared signatory (right column in source: member is pushed first)
        const right = el('div', 'sign-col');
        const sig = el('div', 'signature', d.signatureText || '');
        sig.style.color = d.signatureColor || '#008000';
        right.appendChild(sig);
        right.appendChild(el('div', 'sign-line'));
        right.appendChild(el('div', 'nm', d.signatoryName || ''));
        right.appendChild(el('div', '', d.signatoryTitle || ''));
        right.appendChild(el('div', '', d.signatoryCompany || ''));

        // Team member signature — per-letter data only, NOT shared
        const member = el('div', 'sign-col');
        const msig = el('div', 'signature', d.memberSignatureText || '');
        msig.style.color = d.memberSignatureColor || '#008000';
        member.appendChild(msig);
        member.appendChild(el('div', 'sign-line'));
        member.appendChild(el('div', 'nm', d.memberName || ''));
        member.appendChild(el('div', '', d.memberTitle || ''));
        member.appendChild(el('div', '', d.memberCompany || ''));

        grid.appendChild(member);
        grid.appendChild(right);
        C.appendChild(grid);

        if (String(d.copyHtml || '').replace(/<[^>]*>/g, '').trim() !== '') {
            const copy = el('div', 'copy-to');
            copy.appendChild(el('div', 'copy-heading', 'Copy To:'));
            const clist = el('div', 'copy-list');
            clist.innerHTML = d.copyHtml;
            copy.appendChild(clist);
            C.appendChild(copy);
        }
    });

    mount.appendChild(L);
}
