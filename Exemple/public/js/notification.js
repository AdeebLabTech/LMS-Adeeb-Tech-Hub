(function () {
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  window.renderers['notification'] = function (d, mount) {
    mount.innerHTML = '';
    var L = el('div', 'letter');
    var header = el('div', 'letter-header');
    var htop = el('div', 'header-top');
    var logo = el('img', 'logo'); logo.src = 'assets/logo-adeeb.png'; logo.alt = '';
    htop.appendChild(logo);
    var brand = el('div', 'brand');
    brand.appendChild(el('div', 'adeeb', d.brandName || ''));
    var tech = el('div', 'tech');
    tech.appendChild(el('span', 'orange', (d.brandTech || '') + ' '));
    tech.appendChild(el('span', 'hub', d.brandHub || ''));
    brand.appendChild(tech);
    brand.appendChild(el('div', 'tag', d.tagline || ''));
    htop.appendChild(brand);
    var contact = el('div', 'contact');
    [['assets/icon-phone.png', d.phone || '', 'https://wa.me/' + String(d.phone || '').replace(/[^0-9]/g, '')],
     ['assets/icon-email.png', d.email || '', 'mailto:' + (d.email || '')],
     ['assets/icon-web.png', d.website || '', 'https://' + String(d.website || '').replace(/^https?:\/\//, '')],
     ['assets/icon-location.png', d.address || '', d.mapLink || '']].forEach(function (pair) {
      var row = el('div');
      var ic = el('img', 'ic'); ic.src = pair[0]; ic.alt = ''; row.appendChild(ic);
      var link = el('a', '', pair[1]); link.href = pair[2]; link.target = '_blank'; link.rel = 'noopener';
      row.appendChild(link);
      contact.appendChild(row);
    });
    htop.appendChild(contact);
    header.appendChild(htop);
    var hbar = el('img', 'header-bar'); hbar.src = 'assets/header-bar.png'; hbar.alt = '';
    header.appendChild(hbar);
    L.appendChild(header);
    var C = el('div', 'letter-content');
    L.appendChild(C);

    var meta = el('div', 'meta-row');
    [['NTN:', d.ntn], ['Proprietor:', d.proprietor]].forEach(function (pair) {
      var s = el('span'); s.appendChild(el('b', '', pair[0] + ' '));
      s.appendChild(el('span', 'u', pair[1] || '')); meta.appendChild(s);
    });
    meta.appendChild(el('span', 'spacer'));
    [['Date:', d.letterDate], ['Ref.No:', d.refNo]].forEach(function (pair) {
      var s = el('span'); s.appendChild(el('b', '', pair[0] + ' '));
      s.appendChild(el('span', 'u', pair[1] || '')); meta.appendChild(s);
    });
    C.appendChild(meta);

    if (d.letterTitle) C.appendChild(el('div', 'title', d.letterTitle));

    if (d.subject) {
      var subj = el('p', 'subject-line');
      subj.appendChild(document.createTextNode('Subject: ' + d.subject));
      C.appendChild(subj);
    }

    if (String(d.bodyHtml || '').replace(/<[^>]*>/g, '').trim() !== '') {
      var nbody = el('div', 'notification-body');
      nbody.innerHTML = d.bodyHtml;
      C.appendChild(nbody);
    }

    // Both signatures side by side, above Copy To
    var grid = el('div', 'sign-grid');
    // Shared Salman signature
    var right = el('div', 'sign-col');
    var sig = el('div', 'signature', d.signatureText || '');
    sig.style.color = d.signatureColor || '#008000';
    right.appendChild(sig);
    right.appendChild(el('div', 'sign-line'));
    right.appendChild(el('div', 'nm', d.signatoryName || ''));
    right.appendChild(el('div', '', d.signatoryTitle || ''));
    right.appendChild(el('div', '', d.signatoryCompany || ''));
    // Team member signature — per-letter data only, NOT shared
    var member = el('div', 'sign-col');
    var msig = el('div', 'signature', d.memberSignatureText || '');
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
      var copy = el('div', 'copy-to');
      copy.appendChild(el('div', 'copy-heading', 'Copy To:'));
      var clist = el('div', 'copy-list');
      clist.innerHTML = d.copyHtml;
      copy.appendChild(clist);
      C.appendChild(copy);
    }

    var qrRow = el('div', 'qr-row');
    qrRow.appendChild(el('div', 'ref', 'Reference No. Verification.'));
    var qr = el('img'); qr.src = 'assets/qr-code.png'; qr.alt = '';
    qrRow.appendChild(qr);
    L.appendChild(qrRow);
    var footer = el('img', 'letter-footer'); footer.src = 'assets/footer-services.png'; footer.alt = '';
    L.appendChild(footer);

    mount.appendChild(L);
  };
})();
