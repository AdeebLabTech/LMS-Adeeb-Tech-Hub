// Shared certificate rendering (output page + edit live preview).
// Layout matches the user's sample certificate. All user text is inserted
// with textContent, so typed HTML shows as plain text (no injection).
(function () {
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Description supports {course}, {duration} and {student} placeholders.
  // Quoted parts are shown bold, like in the sample.
  window.certificateFullName = function (d) {
    var name = String(d.studentName || '').trim();
    var prefix = String(d.namePrefix || '').trim();
    if (prefix && !new RegExp('^' + prefix.replace('.', '\\.') + '\\s', 'i').test(name)) {
      return prefix + ' ' + name;
    }
    return name;
  };

  window.certificateDescription = function (d) {
    return String(d.description || '')
      .replace(/\{course\}/g, d.course || '')
      .replace(/\{duration\}/g, d.duration || '')
      .replace(/\{student\}/g, window.certificateFullName(d));
  };

  // Course/duration bold hote hain, quotes ke baghair.
  window.certificateDescriptionParts = function (d) {
    var raw = String(d.description || '')
      .replace(/"\{course\}"/g, '{course}')
      .replace(/"\{duration\}"/g, '{duration}')
      .replace(/"\{student\}"/g, '{student}');
    var values = {
      '{course}': d.course || '',
      '{duration}': d.duration || '',
      '{student}': window.certificateFullName(d)
    };
    return raw.split(/(\{course\}|\{duration\}|\{student\})/g)
      .filter(function (part) { return part !== ''; })
      .map(function (part) {
        return values.hasOwnProperty(part)
          ? { text: values[part], bold: true }
          : { text: part, bold: false };
      });
  };

  function renderDescription(node, d) {
    window.certificateDescriptionParts(d).forEach(function (part) {
      if (!part.text) return;
      if (part.bold) node.appendChild(el('b', '', part.text));
      else node.appendChild(document.createTextNode(part.text));
    });
  }

  // One-line text is measured in the browser after rendering and shrunk
  // until it fits its box. This keeps alignment correct even when the
  // computer has no Arial Narrow and falls back to a wider font.
  var fitJobs = [];
  function fitFont(node, text, base, charsAtBase) {
    node.style.fontSize = base + 'cqw';
    fitJobs.push({ node: node, base: base });
  }
  function runFitJobs(cert) {
    fitJobs.forEach(function (job) {
      var node = job.node, size = job.base;
      while (node.scrollWidth > node.clientWidth + 1 && size > job.base * 0.4) {
        size *= 0.96;
        node.style.fontSize = size + 'cqw';
      }
    });
    fitJobs = [];
    // Description must stay within two lines so it never reaches the QR.
    var desc = cert.querySelector('.cert-desc');
    if (desc) {
      var dSize = 1.88, maxH = cert.clientWidth * 0.056;
      while (desc.clientHeight > maxH && dSize > 1.1) {
        dSize *= 0.95;
        desc.style.fontSize = dSize + 'cqw';
      }
    }
  }

  window.renderCertificate = function (container, d) {
    container.innerHTML = '';
    var heading = d.headingColor || '#0b3d6e';
    var accent = d.accentColor || '#f58220';
    var cert = el('div', 'certificate');
    cert.style.backgroundImage = "url('" + String(d.background || 'assets/certificate-background.jpg').replace(/'/g, '') + "')";
    cert.style.setProperty('--accent', accent);

    var institute = el('div', 'cert-institute', d.institute || '');
    institute.style.color = heading;
    fitFont(institute, d.institute, 4.35, 34);
    cert.appendChild(institute);

    if (d.showSerial && (d.serialLabel || d.serialNumber)) {
      var serial = el('div', 'cert-serial');
      serial.appendChild(document.createTextNode((d.serialLabel || '') + ' '));
      serial.appendChild(el('span', 'serial-value', d.serialNumber || ''));
      cert.appendChild(serial);
    }

    if (d.poweredBy) {
      var powered = el('div', 'cert-powered', d.poweredBy);
      powered.style.color = heading;
      fitFont(powered, d.poweredBy, 2.25, 38);
      cert.appendChild(powered);
    }

    if (d.showLogos && (d.logo1 || d.logo2)) {
      var logos = el('div', 'cert-logos');
      [d.logo1, d.logo2].forEach(function (src) {
        if (!src) return;
        var img = el('img');
        img.src = src;
        img.alt = 'Logo';
        logos.appendChild(img);
      });
      cert.appendChild(logos);
    }

    var banner = el('div', 'cert-banner');
    var bTitle = el('div', 'banner-title', d.title || '');
    fitFont(bTitle, d.title, 5.5, 11);
    banner.appendChild(bTitle);
    if (d.subtitle) {
      var bSub = el('div', 'banner-subtitle', d.subtitle);
      bSub.style.color = accent;
      fitFont(bSub, d.subtitle, 2.6, 15);
      banner.appendChild(bSub);
    }
    cert.appendChild(banner);

    if (d.presentedTo) {
      var presented = el('div', 'cert-presented', d.presentedTo);
      fitFont(presented, d.presentedTo, 2.35, 42);
      cert.appendChild(presented);
    }

    var fullName = window.certificateFullName(d);
    var name = el('div', 'cert-name', fullName);
    name.style.color = d.nameColor || heading;
    fitFont(name, fullName, 6.8, 16);
    cert.appendChild(name);

    var skills = String(d.skills || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    if (d.showSkills && skills.length) {
      var grid = el('div', 'cert-skills');
      // 6 skills -> 3 upar 3 neeche, 8 skills -> 4 upar 4 neeche.
      var cols = skills.length <= 8 ? Math.ceil(skills.length / 2) : 4;
      grid.style.gridTemplateColumns = 'repeat(' + cols + ', 1fr)';
      // Kam columns hon to grid centre mein rakhein, side par na phailay.
      if (cols === 3) { grid.style.left = '26cqw'; grid.style.right = '22cqw'; }
      else if (cols <= 2) { grid.style.left = '33cqw'; grid.style.right = '29cqw'; }
      if (skills.length > 12) grid.style.fontSize = '1.4cqw';
      else if (skills.length > 8) grid.style.fontSize = '1.55cqw';
      skills.forEach(function (s) {
        var span = el('span', '', s);
        fitFont(span, s, skills.length > 12 ? 1.4 : skills.length > 8 ? 1.55 : 1.7, 20);
        grid.appendChild(span);
      });
      cert.appendChild(grid);
    }

    var divider = el('div', 'cert-divider');
    divider.appendChild(el('i')); divider.appendChild(el('i')); divider.appendChild(el('i'));
    cert.appendChild(divider);

    var desc = el('div', 'cert-desc');
    renderDescription(desc, d);
    cert.appendChild(desc);

    var date = el('div', 'cert-date');
    var dateLabel = el('div', 'date-label', d.dateLabel || '');
    dateLabel.style.color = heading;
    date.appendChild(dateLabel);
    date.appendChild(el('div', 'date-line'));
    date.appendChild(el('div', 'date-value', d.issueDate || ''));
    cert.appendChild(date);

    if (d.showQr) {
      var qr = el('div', 'cert-qr');
      var qrImg = el('img');
      qrImg.src = 'assets/qr-code.png';
      qrImg.alt = 'Verification QR code';
      qr.appendChild(qrImg);
      if (d.verificationLabel) {
        var qrLabel = el('div', 'qr-label', d.verificationLabel);
        fitFont(qrLabel, d.verificationLabel, 1.12, 20);
        qr.appendChild(qrLabel);
      }
      cert.appendChild(qr);
    }

    var sign = el('div', 'cert-sign');
    var signName = el('div', 'sign-name', d.signatoryName || '');
    signName.style.color = heading;
    fitFont(signName, d.signatoryName, 2.45, 20);
    sign.appendChild(signName);
    var signTitle = el('div', 'sign-title', d.signatoryTitle || '');
    signTitle.style.color = heading;
    fitFont(signTitle, d.signatoryTitle, 1.5, 30);
    sign.appendChild(signTitle);
    sign.appendChild(el('div', 'sign-line'));
    // Dono option: text box mein kuch likha ho to typed signature,
    // box khaali ho to PNG signature image show hogi.
    if (d.signatureText && d.signatureText.trim()) {
      var sigText = el('div', 'signature', d.signatureText);
      sigText.style.color = d.signatureColor || '#008000';
      sign.appendChild(sigText);
    } else if (d.signatureImage) {
      var sigImg = el('img', 'signature-img');
      sigImg.src = d.signatureImage;
      sigImg.alt = 'Signature';
      sign.appendChild(sigImg);
    }
    cert.appendChild(sign);

    container.appendChild(cert);
    runFitJobs(cert);
  };

  window.fetchCertificate = function () {
    return fetch('/api/certificate').then(function (r) {
      if (!r.ok) throw new Error('Could not load certificate data.');
      return r.json();
    });
  };
})();
