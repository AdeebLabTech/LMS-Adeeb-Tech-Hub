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
      else p.appendChild(document.createTextNode(part.t));
    });
    return p;
  }


  window.renderers['job-offer-letter'] = function (d, mount) {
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

    C.appendChild(el('div', 'title', 'JOB OFFER LETTER'));

    var to = el('p', 'to');
    to.appendChild(el('b', '', 'To:')); to.appendChild(el('br'));
    to.appendChild(document.createTextNode((d.candidateName || '') + ',')); to.appendChild(el('br'));
    to.appendChild(document.createTextNode(d.candidateAddress || ''));
    C.appendChild(to);

    var dear = el('p'); dear.style.textAlign = 'left'; dear.style.marginBottom = '.4cqw';
    dear.appendChild(document.createTextNode('Dear '));
    dear.appendChild(el('b', '', d.candidateName || ''));
    dear.appendChild(document.createTextNode(','));
    C.appendChild(dear);

    C.appendChild(rich([
      { t: 'We are pleased to offer you the position of ' },
      { t: d.position || '', b: true },
      { t: ' at ' },
      { t: d.company || '', b: true },
      { t: ". We believe that your skills, qualifications and professional experience will contribute positively to our organisation's continued growth and success." }
    ]));
    C.appendChild(rich([{ t: (d.responsibilitiesHeading || '') + ' ', b: true }, { t: d.responsibilities || '' }]));
    C.appendChild(rich([
      { t: (d.contractHeading || '') + ' ', b: true },
      { t: 'This contract is valid for ' },
      { t: d.duration || '', b: true },
      { t: ', commencing from ' },
      { t: d.startDate || '', b: true },
      { t: ' and ending on ' },
      { t: (d.endDate || '') + '.', b: true },
      { t: ' The work arrangement ' + (d.workArrangement || '') + ' and mutual agreement. Compensation shall not be based on a fixed monthly salary but shall be project-based.' }
    ]));
    if (d.confidentiality) C.appendChild(rich([{ t: (d.confidentialityHeading || '') + ' ', b: true }, { t: String(d.confidentiality).replace(/^Confidentiality:\s*/, '') }]));
    var p5 = rich([
      { t: (d.acceptanceHeading || '') + ' ', b: true },
      { t: 'Please confirm your acceptance of this offer by signing and returning a copy of this letter by ' },
      { t: (d.acceptBy || '') + '.', b: true }
    ]);
    p5.style.marginBottom = '.4cqw';
    C.appendChild(p5);
    var sinc = el('p'); sinc.style.textAlign = 'left';
    sinc.appendChild(document.createTextNode('We look forward to welcoming you to our team and wish you a successful and rewarding career with '));
    sinc.appendChild(document.createTextNode(d.company || ''));
    sinc.appendChild(document.createTextNode('.'));
    sinc.appendChild(el('br'));
    sinc.appendChild(el('b', '', 'Yours sincerely,'));
    C.appendChild(sinc);

    var grid = el('div', 'accept-grid');
    var left = el('div', 'accept-left');
    var acc = el('p'); acc.style.textAlign = 'left';
    acc.appendChild(el('b', '', 'Employee Acceptance:'));
    left.appendChild(acc);
    var ack = el('p'); ack.style.textAlign = 'left';
    ack.appendChild(document.createTextNode('I, '));
    ack.appendChild(el('b', '', d.candidateName || ''));
    ack.appendChild(document.createTextNode(', acknowledge and accept the terms stated above.'));
    left.appendChild(ack);
    [['Signature:', true], ['Date:', true]].forEach(function (row) {
      var line = el('p', 'sig-line'); line.style.textAlign = 'left';
      line.appendChild(el('b', '', row[0] + ' '));
      line.appendChild(el('span', 'u', ' '));
      left.appendChild(line);
    });
    grid.appendChild(left);

    var right = el('div', 'sign-right');
    var sig = el('div', 'signature', d.signatureText || '');
    sig.style.color = d.signatureColor || '#008000';
    right.appendChild(sig);
    right.appendChild(el('div', 'sign-line'));
    right.appendChild(el('div', 'nm', d.signatoryName || ''));
    right.appendChild(el('div', '', d.signatoryTitle || ''));
    right.appendChild(el('div', '', d.signatoryCompany || ''));
    grid.appendChild(right);
    C.appendChild(grid);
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
