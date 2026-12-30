(function () {
  var shell = document.getElementById('certShell');
  var hint = document.getElementById('loadHint');
  var data = null;
  var COND = '"Arial Narrow", Arial, Helvetica, sans-serif';

  fetchCertificate()
    .then(function (d) {
      data = d;
      renderCertificate(shell, d);
      if (hint) hint.style.display = 'none';
    })
    .catch(function () {
      if (hint) hint.textContent = 'Data load nahi hua. Server chal raha hai? Page refresh karein.';
    });

  document.getElementById('printBtn').addEventListener('click', function () { window.print(); });
  document.getElementById('pngBtn').addEventListener('click', function () {
    if (!data) return;
    var btn = this;
    btn.disabled = true;
    drawPng(data)
      .then(function (blob) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'internship-certificate-' + (window.certificateFullName(data) || 'student')
          .replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') + '.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
      })
      .catch(function () { alert('PNG download nahi hua. Dobara try karein.'); })
      .finally(function () { btn.disabled = false; });
  });

  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = reject;
      img.src = src;
    });
  }

  // Canvas mirror of the screen layout. U = 1% of width (cqw).
  function drawPng(d) {
    var W = 3508, H = 2480, U = W / 100;
    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    var ctx = canvas.getContext('2d');
    var heading = d.headingColor || '#1c2b39';
    var accent = d.accentColor || '#f58220';

    var jobs = [loadImage(d.background || 'assets/certificate-background.jpg')];
    if (d.showLogos && d.logo1) jobs.push(loadImage(d.logo1).catch(function () { return null; })); else jobs.push(Promise.resolve(null));
    if (d.showLogos && d.logo2) jobs.push(loadImage(d.logo2).catch(function () { return null; })); else jobs.push(Promise.resolve(null));
    jobs.push(loadImage('assets/banner.png').catch(function () { return null; }));
    if (d.showQr) jobs.push(loadImage('assets/qr-code.png').catch(function () { return null; })); else jobs.push(Promise.resolve(null));
    if (document.fonts && document.fonts.load) {
      jobs.push(document.fonts.load('40px "Jaguar jugglers"').catch(function () { return null; }));
      jobs.push(document.fonts.load('40px "Poor Richard"').catch(function () { return null; }));
      jobs.push(document.fonts.load('40px "Allison Script"').catch(function () { return null; }));
    }

    return Promise.all(jobs).then(function (imgs) {
      var bg = imgs[0], logo1 = imgs[1], logo2 = imgs[2], banner = imgs[3], qrImg = imgs[4];
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, W, H);
      if (bg) ctx.drawImage(bg, 0, 0, W, H);
      ctx.textBaseline = 'top';

      function fitText(text, x, y, size, weight, color, align, maxWidth, font, spacing, centreY) {
        if (!text) return;
        var s = size;
        function setFont() {
          ctx.font = weight + ' ' + s + 'px ' + (font || COND);
          try { ctx.letterSpacing = (spacing || 0) + 'px'; } catch (e) {}
        }
        setFont();
        while (ctx.measureText(text).width > maxWidth && s > 8) { s *= 0.96; setFont(); }
        if (centreY) y = y - s * 0.42;
        ctx.fillStyle = color;
        ctx.textAlign = align;
        ctx.fillText(text, x, y);
        try { ctx.letterSpacing = '0px'; } catch (e) {}
      }

      if (d.showSerial) {
        ctx.font = '400 ' + 1.9 * U + 'px ' + COND;
        ctx.fillStyle = heading; ctx.textAlign = 'left';
        var label = (d.serialLabel || '') + ' ';
        ctx.fillText(label, 8.5 * U, 7.4 * U);
        var lw = ctx.measureText(label).width;
        ctx.font = '700 ' + 1.9 * U + 'px ' + COND;
        var val = d.serialNumber || '';
        ctx.fillText(val, 8.5 * U + lw, 7.4 * U);
        var vw = ctx.measureText(val).width;
        ctx.strokeStyle = '#555'; ctx.lineWidth = 0.16 * U;
        ctx.setLineDash([0.45 * U, 0.3 * U]);
        ctx.beginPath();
        ctx.moveTo(8.5 * U + lw - 0.5 * U, 9.55 * U);
        ctx.lineTo(8.5 * U + lw + vw + 0.5 * U, 9.55 * U);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (d.showLogos) {
        var ls = 8.4 * U, gap = 1.4 * U;
        var logos = [logo1, logo2].filter(Boolean);
        var totalW = logos.length * ls + (logos.length - 1) * gap;
        var lx = (W - totalW) / 2;
        logos.forEach(function (img) {
          ctx.drawImage(img, lx, 4.6 * U, ls, ls);
          lx += ls + gap;
        });
      }

      fitText(d.institute, W / 2, 12.6 * U, 10.4 * U, '400', heading, 'center', 94 * U,
        '"Jaguar jugglers", ' + COND, 0.02 * 10.4 * U);
      fitText(d.tagline, W / 2, 20.1 * U, 1.45 * U, '400', accent, 'center', 84 * U,
        COND, 0.13 * 1.45 * U);

      if (banner) {
        var bw = 40 * U, bh = bw * banner.height / banner.width;
        ctx.drawImage(banner, (W - bw) / 2, 23.0 * U, bw, bh);
        fitText(d.title, W / 2, 23.0 * U + bh / 2, 2.8 * U, '800', accent, 'center', 31 * U,
          COND, 0.05 * 2.8 * U, true);
      } else {
        fitText(d.title, W / 2, 23.5 * U, 2.8 * U, '800', accent, 'center', 60 * U, COND, 0, true);
      }

      fitText(d.presentedTo, W / 2, 30.0 * U, 2.1 * U, '400', heading, 'center', 72 * U,
        COND, 0.04 * 2.1 * U);

      fitText(window.certificateFullName(d), W / 2, 37.4 * U, 6.8 * U, '400',
        d.nameColor || heading, 'center', 76 * U, '"Poor Richard", Georgia, serif', 0, true);
      ctx.fillStyle = accent;
      ctx.fillRect(19 * U, 41.0 * U, 62 * U, 0.22 * U);

      // Description, centred, course/duration bold (no quotes), max 3 lines.
      (function () {
        var size = 1.9 * U, maxW = 77 * U, cx = W / 2, y = 42.5 * U;
        var tokens = [];
        window.certificateDescriptionParts(d).forEach(function (part) {
          part.text.split(/\s+/).filter(Boolean).forEach(function (word) {
            tokens.push({ word: word, bold: part.bold });
          });
        });
        function widthOf(list) {
          return list.reduce(function (sum, t) {
            ctx.font = (t.bold ? '700 ' : '400 ') + size + 'px ' + COND;
            return sum + ctx.measureText(t.word).width + size * 0.28;
          }, -size * 0.28);
        }
        function wrap() {
          var lines = [], line = [];
          tokens.forEach(function (t) {
            if (line.length && widthOf(line.concat([t])) > maxW) { lines.push(line); line = [t]; }
            else line.push(t);
          });
          if (line.length) lines.push(line);
          return lines;
        }
        var lines = wrap(), guard = 0;
        while (lines.length > 3 && guard < 40) { size *= 0.94; lines = wrap(); guard++; }
        lines.forEach(function (l) {
          var x = cx - widthOf(l) / 2;
          l.forEach(function (t) {
            ctx.font = (t.bold ? '700 ' : '400 ') + size + 'px ' + COND;
            ctx.fillStyle = t.bold ? '#111' : '#222';
            ctx.textAlign = 'left';
            ctx.fillText(t.word, x, y);
            x += ctx.measureText(t.word).width + size * 0.28;
          });
          y += size * 1.38;
        });
      })();

      // Date block
      fitText(d.dateLabel, 25 * U, 55.2 * U, 2.1 * U, '800', heading, 'center', 19 * U, COND, 0.05 * 2.1 * U);
      ctx.fillStyle = accent;
      ctx.fillRect(15.5 * U, 58.3 * U, 19 * U, 0.22 * U);
      fitText(d.issueDate, 25 * U, 59.25 * U, 1.85 * U, '400', '#111111', 'center', 19 * U);

      // QR block
      if (d.showQr && qrImg) {
        var q = 10.6 * U, qx = W / 2 - q / 2, qy = 51.8 * U;
        ctx.fillStyle = '#fff';
        ctx.fillRect(qx, qy, q, q);
        ctx.drawImage(qrImg, qx + 0.35 * U, qy + 0.35 * U, q - 0.7 * U, q - 0.7 * U);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 0.32 * U;
        ctx.strokeRect(qx, qy, q, q);
        fitText(d.verificationLabel, W / 2, qy + q + 0.55 * U, 1.15 * U, '700', '#111111', 'center', 12.6 * U);
      }

      // Signatory block
      var sx = 75.5 * U;
      fitText(d.signatoryName, sx, 55.0 * U, 2.35 * U, '800', heading, 'center', 24 * U);
      fitText(d.signatoryTitle, sx, 57.75 * U, 1.35 * U, '700', heading, 'center', 24 * U, COND, 0.05 * 1.35 * U);
      ctx.fillStyle = accent;
      ctx.fillRect(63.5 * U, 59.65 * U, 24 * U, 0.22 * U);
      if (d.signatureText && d.signatureText.trim()) {
        ctx.font = '400 ' + 4.4 * U + 'px "Allison Script","Segoe Script",cursive';
        ctx.fillStyle = d.signatureColor || '#008000';
        ctx.textAlign = 'center';
        ctx.save();
        ctx.translate(sx, 60.7 * U);
        ctx.rotate(-4 * Math.PI / 180);
        ctx.fillText(d.signatureText, 0, 0, 24 * U);
        ctx.restore();
      }

      return new Promise(function (resolve, reject) {
        canvas.toBlob(function (blob) { blob ? resolve(blob) : reject(new Error('PNG failed')); }, 'image/png');
      });
    });
  }
})();
