(function () {
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  window.certificateFullName = function (d) {
    var name = String(d.studentName || '').trim();
    var prefix = String(d.namePrefix || '').trim();
    if (prefix && !new RegExp('^' + prefix.replace('.', '\\.') + '\\s', 'i').test(name)) {
      return prefix + ' ' + name;
    }
    return name;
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

  window.fetchCertificate = function () {
    return fetch('/api/certificate').then(function (r) {
      if (!r.ok) throw new Error('load failed');
      return r.json();
    });
  };

  // One-line text measured in browser, shrunk until it fits (no clipping).
  var fitJobs = [];
  function fitFont(node, text, baseCqw, maxChars) {
    fitJobs.push({ node: node, text: text || '', base: baseCqw, maxChars: maxChars || 16 });
  }
  function runFitJobs(shell) {
    var W = shell.clientWidth;
    if (!W) return;
    fitJobs.forEach(function (job) {
      var node = job.node;
      if (!node.isConnected) return;
      var size = job.base;
      node.style.fontSize = size + 'cqw';
      var guard = 0;
      while (node.scrollWidth > node.clientWidth + 1 && size > 0.7 && guard < 60) {
        size *= Math.max(0.82, node.clientWidth / node.scrollWidth);
        node.style.fontSize = size + 'cqw';
        guard++;
      }
    });
    fitJobs = [];
  }

  function renderDescription(node, d) {
    window.certificateDescriptionParts(d).forEach(function (part) {
      if (!part.text) return;
      if (part.bold) node.appendChild(el('b', '', part.text));
      else node.appendChild(document.createTextNode(part.text));
    });
  }

  window.renderCertificate = function (shell, d) {
    fitJobs = [];
    shell.innerHTML = '';
    var cert = el('div', 'certificate');
    var heading = d.headingColor || '#1c2b39';
    var accent = d.accentColor || '#f58220';
    cert.style.setProperty('--heading', heading);
    cert.style.setProperty('--accent', accent);

    var bg = el('img', 'cert-bg');
    bg.src = d.background || 'assets/certificate-background.jpg';
    bg.alt = '';
    cert.appendChild(bg);

    if (d.showSerial) {
      var serial = el('div', 'cert-serial');
      serial.appendChild(el('span', '', (d.serialLabel || '') + ' '));
      serial.appendChild(el('span', 'serial-value', d.serialNumber || ''));
      cert.appendChild(serial);
    }

    if (d.showLogos) {
      var logos = el('div', 'cert-logos');
      [d.logo1, d.logo2].forEach(function (src) {
        if (!src) return;
        var img = el('img');
        img.src = src; img.alt = 'Logo';
        logos.appendChild(img);
      });
      cert.appendChild(logos);
    }

    var institute = el('div', 'cert-institute', d.institute || '');
    institute.style.color = heading;
    cert.appendChild(institute);
    fitFont(institute, d.institute, 10.4, 30);

    var tagline = el('div', 'cert-tagline', d.tagline || '');
    tagline.style.color = accent;
    cert.appendChild(tagline);
    fitFont(tagline, d.tagline, 1.45, 55);

    var banner = el('div', 'cert-banner');
    var bannerImg = el('img');
    bannerImg.src = 'assets/banner.png';
    bannerImg.alt = '';
    banner.appendChild(bannerImg);
    var bannerText = el('div', 'banner-text', d.title || '');
    bannerText.style.color = accent;
    banner.appendChild(bannerText);
    cert.appendChild(banner);
    fitFont(bannerText, d.title, 2.8, 30);

    var presented = el('div', 'cert-presented', d.presentedTo || '');
    cert.appendChild(presented);
    fitFont(presented, d.presentedTo, 2.1, 50);

    var fullName = window.certificateFullName(d);
    var name = el('div', 'cert-name', fullName);
    name.style.color = d.nameColor || heading;
    cert.appendChild(name);
    fitFont(name, fullName, 6.8, 30);

    var nameLine = el('div', 'cert-name-line');
    nameLine.style.background = accent;
    cert.appendChild(nameLine);

    var desc = el('div', 'cert-desc');
    renderDescription(desc, d);
    cert.appendChild(desc);

    var date = el('div', 'cert-date');
    var dateLabel = el('div', 'date-label', d.dateLabel || '');
    dateLabel.style.color = heading;
    date.appendChild(dateLabel);
    var dateLine = el('div', 'date-line');
    dateLine.style.background = accent;
    date.appendChild(dateLine);
    var dateValue = el('div', 'date-value', d.issueDate || '');
    date.appendChild(dateValue);
    cert.appendChild(date);
    fitFont(dateValue, d.issueDate, 1.85, 20);

    if (d.showQr) {
      var qr = el('div', 'cert-qr');
      var qrImg = el('img');
      qrImg.src = 'assets/qr-code.png';
      qrImg.alt = 'QR Code';
      qrImg.style.borderColor = accent;
      qr.appendChild(qrImg);
      var qrLabel = el('div', 'qr-label', d.verificationLabel || '');
      qr.appendChild(qrLabel);
      cert.appendChild(qr);
      fitFont(qrLabel, d.verificationLabel, 1.15, 24);
    }

    var sign = el('div', 'cert-sign');
    var signName = el('div', 'sign-name', d.signatoryName || '');
    signName.style.color = heading;
    sign.appendChild(signName);
    var signTitle = el('div', 'sign-title', d.signatoryTitle || '');
    signTitle.style.color = heading;
    sign.appendChild(signTitle);
    var signLine = el('div', 'sign-line');
    signLine.style.background = accent;
    sign.appendChild(signLine);
    if (d.signatureText && d.signatureText.trim()) {
      var sig = el('div', 'signature', d.signatureText);
      sig.style.color = d.signatureColor || '#008000';
      sign.appendChild(sig);
    }
    cert.appendChild(sign);
    fitFont(signName, d.signatoryName, 2.35, 26);
    fitFont(signTitle, d.signatoryTitle, 1.35, 34);

    shell.appendChild(cert);

    requestAnimationFrame(function () {
      runFitJobs(shell);
      // Description max 3 lines: shrink until it fits, never hits the QR.
      var size = 2.0, guard = 0;
      desc.style.fontSize = size + 'cqw';
      while (guard < 40) {
        var lh = parseFloat(getComputedStyle(desc).lineHeight) || desc.clientWidth * 0.028;
        if (desc.scrollHeight <= lh * 3 + 2) break;
        size *= 0.94;
        desc.style.fontSize = size + 'cqw';
        guard++;
      }
    });
  };
})();
