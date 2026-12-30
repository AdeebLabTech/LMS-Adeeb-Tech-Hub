(function () {
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }


  function rich(parts) {
    var p = el('p');
    parts.forEach(function (part) {
      if (part.b) p.appendChild(el('b', '', part.t));
      else if (part.i) p.appendChild(el('i', '', part.t));
      else p.appendChild(document.createTextNode(part.t));
    });
    return p;
  }
  function heading(text) {
    var h = el('h3');
    h.appendChild(el('u', '', text));
    return h;
  }
  // **bold** markdown-lite, safely built with text nodes (no innerHTML)
  function mdBold(parent, text) {
    String(text || '').split(/\*\*([^*]+)\*\*/g).forEach(function (chunk, idx) {
      if (!chunk) return;
      if (idx % 2 === 1) parent.appendChild(el('b', '', chunk));
      else parent.appendChild(document.createTextNode(chunk));
    });
  }

  function header(d) {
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
    return header;
  }

  function metaRow(d) {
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
    return meta;
  }

  function page(d, fill, plain) {
    var L = el('div', 'letter');
    if (!plain) L.appendChild(header(d));
    var C = el('div', 'letter-content' + (plain ? ' plain-content' : ''));
    if (!plain) C.appendChild(metaRow(d));
    fill(C);
    L.appendChild(C);
    if (plain) return L;
    var qrRow = el('div', 'qr-row');
    qrRow.appendChild(el('div', 'ref', 'Reference No. Verification.'));
    var qr = el('img'); qr.src = 'assets/qr-code.png'; qr.alt = '';
    qrRow.appendChild(qr);
    L.appendChild(qrRow);
    var footer = el('img', 'letter-footer'); footer.src = 'assets/footer-services.png'; footer.alt = '';
    L.appendChild(footer);
    return L;
  }

  window.renderers['holiday'] = function (d, mount) {
    mount.innerHTML = '';
    var p1 = page(d, function (C) {
      C.appendChild(el('div', 'title', d.letterTitle || ''));
      var body = el('div', 'letter-body');
      if ((d.subject || '') !== '') {
        var subj = el('p', 'subject');
        subj.appendChild(el('b', '', 'Subject: '));
        subj.appendChild(document.createTextNode(d.subject || ''));
        body.appendChild(subj);
      }
      [d.para1, d.para2, d.para3, d.para4].forEach(function (t) {
        if ((t || '') !== '') body.appendChild(el('p', '', t || ''));
      });
      if ((d.holidayDate || '') !== '') {
        var hd = el('p', 'holiday-date');
        hd.appendChild(el('b', '', 'Date: '));
        hd.appendChild(document.createTextNode(d.holidayDate || ''));
        body.appendChild(hd);
      }
      var copyLines = String(d.copyTo || '').split('\n').filter(function (l) { return l.trim() !== ''; });
      if (copyLines.length) {
        var copy = el('div', 'copy-to');
        copy.appendChild(el('div', 'copy-heading', 'Copy To:'));
        var ol = el('ol');
        copyLines.forEach(function (l) { ol.appendChild(el('li', '', l.trim())); });
        copy.appendChild(ol);
        body.appendChild(copy);
      }
      C.appendChild(body);
      var grid = el('div', 'accept-grid');
      // Second team member — per-letter data only, NOT shared
      var member = el('div', 'sign-col');
      var msig = el('div', 'signature', d.memberSignatureText || '');
      msig.style.color = d.memberSignatureColor || '#008000';
      member.appendChild(msig);
      member.appendChild(el('div', 'sign-line'));
      member.appendChild(el('div', 'nm', d.memberName || ''));
      member.appendChild(el('div', '', d.memberTitle || ''));
      member.appendChild(el('div', '', d.memberCompany || ''));
      grid.appendChild(member);
      // Shared signature
      var right = el('div', 'sign-col');
      var sig = el('div', 'signature', d.signatureText || '');
      sig.style.color = d.signatureColor || '#008000';
      right.appendChild(sig);
      right.appendChild(el('div', 'sign-line'));
      right.appendChild(el('div', 'nm', d.signatoryName || ''));
      right.appendChild(el('div', '', d.signatoryTitle || ''));
      right.appendChild(el('div', '', d.signatoryCompany || ''));
      right.appendChild(el('div', '', d.signatoryTagline || ''));
      grid.appendChild(right);
      C.appendChild(grid);
    });
    mount.appendChild(p1);
  };
})();
