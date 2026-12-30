(function () {
  var shell = document.getElementById('certShell');
  var hint = document.getElementById('loadHint');
  var data = null;

  fetchCertificate()
    .then(function (d) {
      data = d;
      renderCertificate(shell, d);
      hint.textContent = '';
    })
    .catch(function () {
      hint.textContent = 'Certificate data load nahi hua. Server chal raha hai? Page refresh karein.';
    });

  document.getElementById('printBtn').addEventListener('click', function () { window.print(); });

  document.getElementById('pngBtn').addEventListener('click', function () {
    if (!data) return;
    var btn = this;
    btn.disabled = true;
    btn.textContent = 'Making PNG…';
    drawPng(data)
      .then(function (blob) {
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'certificate-' + (window.certificateFullName(data) || 'student').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') + '.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      })
      .catch(function () { alert('PNG nahi ban saka. Print / Save PDF use karein.'); })
      .finally(function () { btn.disabled = false; btn.textContent = '⬇ Download PNG'; });
  });

  function loadImage(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = reject;
      img.src = src;
    });
  }

  // Redraw the sample layout on a 3508x2480 canvas (A4 @ 300dpi).
  // 1cqw in the CSS layout = 35.08px here, so positions match the screen.
  function drawPng(d) {
    var jobs = [loadImage(d.background || 'assets/certificate-background.jpg'),
                loadImage('assets/navy-strip.png')];
    if (d.showLogos && d.logo1) jobs.push(loadImage(d.logo1).catch(function () { return null; })); else jobs.push(Promise.resolve(null));
    if (d.showLogos && d.logo2) jobs.push(loadImage(d.logo2).catch(function () { return null; })); else jobs.push(Promise.resolve(null));
    if (d.showQr) jobs.push(loadImage('assets/qr-code.png').catch(function () { return null; })); else jobs.push(Promise.resolve(null));
    if (d.signatureImage) jobs.push(loadImage(d.signatureImage).catch(function () { return null; })); else jobs.push(Promise.resolve(null));

    if (document.fonts && document.fonts.load) jobs.push(document.fonts.load('40px "Allison Script"').catch(function () { return null; }));
    return Promise.all(jobs).then(function (imgs) {
      var bg = imgs[0], strip = imgs[1], logo1 = imgs[2], logo2 = imgs[3], qr = imgs[4], sigImg = imgs[5];
      var W = 3508, H = 2480, U = W / 100;
      var heading = d.headingColor || '#0b3d6e';
      var accent = d.accentColor || '#f58220';
      var canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      var ctx = canvas.getContext('2d');
      var COND = '"Arial Narrow","Liberation Sans Narrow","DejaVu Sans Condensed",Arial,sans-serif';
      ctx.drawImage(bg, 0, 0, W, H);
      ctx.textBaseline = 'top';

      function fitText(text, x, y, size, weight, color, align, maxWidth, stretchY, centreY) {
        if (!text) return;
        var s = size;
        ctx.font = weight + ' ' + s + 'px ' + COND;
        while (ctx.measureText(text).width > maxWidth && s > size * 0.4) {
          s -= 4;
          ctx.font = weight + ' ' + s + 'px ' + COND;
        }
        if (centreY) y = y - s * 0.36;
        ctx.fillStyle = color;
        ctx.textAlign = align;
        if (stretchY) {
          ctx.save();
          ctx.translate(0, y);
          ctx.scale(1, stretchY);
          ctx.fillText(text, x, 0);
          ctx.restore();
        } else {
          ctx.fillText(text, x, y);
        }
      }

      fitText(d.institute, 91 * U, 2.3 * U, 4.35 * U, '800', heading, 'right', 78 * U);

      if (d.showSerial && (d.serialLabel || d.serialNumber)) {
        ctx.font = '400 ' + 1.75 * U + 'px ' + COND;
        ctx.fillStyle = '#222'; ctx.textAlign = 'left';
        var label = (d.serialLabel || '') + ' ';
        ctx.fillText(label, 10.3 * U, 7.6 * U);
        var lw = ctx.measureText(label).width;
        ctx.font = '700 ' + 1.75 * U + 'px ' + COND;
        ctx.fillText(d.serialNumber || '', 10.3 * U + lw, 7.6 * U);
        var vw = ctx.measureText(d.serialNumber || '').width;
        ctx.strokeStyle = '#555'; ctx.lineWidth = 4; ctx.setLineDash([10, 8]);
        ctx.beginPath();
        ctx.moveTo(10.3 * U + lw, 7.6 * U + 2.15 * U);
        ctx.lineTo(10.3 * U + lw + vw + 18, 7.6 * U + 2.15 * U);
        ctx.stroke(); ctx.setLineDash([]);
      }

      fitText(d.poweredBy, 91 * U, 7.3 * U, 2.25 * U, '600', heading, 'right', 55 * U);

      var logoX = 19.8 * U;
      [logo1, logo2].forEach(function (logo) {
        if (!logo) return;
        var h = 9.6 * U, w = h * logo.width / logo.height;
        ctx.drawImage(logo, logoX, 10.5 * U, w, h);
        logoX += w + 1.6 * U;
      });

      // CERTIFICATE title: user's PNG strip as background, no added colour.
      var bx = 45.7 * U, by = 10.7 * U, bw = 46.5 * U, bh = 9.6 * U;
      ctx.save();
      ctx.beginPath(); ctx.rect(bx, by, bw, bh); ctx.clip();
      ctx.drawImage(strip, bx, by, bw * 1.16, bh);
      ctx.restore();
      fitText(d.title, bx + bw - 1.4 * U, by + 0.7 * U, 5.5 * U, '800', '#ffffff', 'right', bw - 9.4 * U, 1.18);
      fitText(d.subtitle, bx + bw - 1.4 * U, by + 6.4 * U, 2.6 * U, '600', accent, 'right', bw - 9.4 * U, 1.18);

      fitText(d.presentedTo, 52 * U, 23 * U, 2.35 * U, '600', '#111111', 'center', 72 * U);
      fitText(window.certificateFullName(d), 52 * U, 30 * U, 6.8 * U, '800', d.nameColor || heading, 'center', 72 * U, 0, true);

      var skills = String(d.skills || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
      if (d.showSkills && skills.length) {
        var cols = skills.length <= 8 ? Math.ceil(skills.length / 2) : 4;
        var size = (skills.length > 12 ? 1.4 : skills.length > 8 ? 1.55 : 1.7) * U;
        ctx.font = '700 ' + size + 'px ' + COND;
        ctx.fillStyle = '#111'; ctx.textAlign = 'left';
        var gridX = cols === 3 ? 26 : cols <= 2 ? 33 : 20.5;
        var gridW = cols === 3 ? 52 : cols <= 2 ? 38 : 63.5;
        var colW = (gridW * U) / cols;
        var rows = Math.ceil(skills.length / cols);
        var startY = 38.7 * U - (rows * size + (rows - 1) * 1.2 * U) / 2;
        skills.forEach(function (s, i) {
          var x = gridX * U + (i % cols) * colW;
          var y = startY + Math.floor(i / cols) * (size + 1.2 * U);
          ctx.fillText('• ' + s, x, y, colW - 10);
        });
      }

      // Orange divider with 3 navy dots
      ctx.fillStyle = accent;
      ctx.fillRect(29 * U, 43.76 * U, 42 * U, 0.22 * U);
      ctx.fillStyle = '#0b3d6e';
      [29, 50, 71].forEach(function (x) {
        ctx.beginPath(); ctx.arc(x * U, 43.87 * U, 0.675 * U, 0, Math.PI * 2); ctx.fill();
      });

      // Description, centred, course/duration bold (no quotes)
      (function () {
        var size = 1.88 * U, maxW = 66 * U, cx = 52 * U, y = 45.3 * U;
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
        var lines = [], line = [];
        tokens.forEach(function (t) {
          if (line.length && widthOf(line.concat([t])) > maxW) { lines.push(line); line = [t]; }
          else line.push(t);
        });
        if (line.length) lines.push(line);
        lines.forEach(function (l) {
          var x = cx - widthOf(l) / 2;
          l.forEach(function (t) {
            ctx.font = (t.bold ? '700 ' : '400 ') + size + 'px ' + COND;
            ctx.fillStyle = t.bold ? '#111' : '#222';
            ctx.textAlign = 'left';
            ctx.fillText(t.word, x, y);
            x += ctx.measureText(t.word).width + size * 0.28;
          });
          y += size * 1.36;
        });
      })();

      // Date block
      fitText(d.dateLabel, 25 * U, 55.6 * U, 2 * U, '600', heading, 'center', 22 * U);
      ctx.fillStyle = accent;
      ctx.fillRect(14 * U, 59 * U, 22 * U, 0.22 * U);
      fitText(d.issueDate, 25 * U, 60 * U, 1.75 * U, '400', '#111111', 'center', 22 * U);

      // QR block
      if (qr) {
        var q = 11.2 * U, qx = W / 2 - q / 2, qy = 52.5 * U;
        ctx.fillStyle = '#fff'; ctx.fillRect(qx, qy, q, q);
        ctx.drawImage(qr, qx + 0.35 * U, qy + 0.35 * U, q - 0.7 * U, q - 0.7 * U);
        ctx.strokeStyle = '#0b3d6e'; ctx.lineWidth = 0.32 * U;
        ctx.strokeRect(qx, qy, q, q);
        fitText(d.verificationLabel, W / 2, qy + q + 0.55 * U, 1.12 * U, '700', '#111111', 'center', 12.6 * U);
      }

      // Signatory block
      var sx = 74 * U;
      fitText(d.signatoryName, sx, 55.4 * U, 2.45 * U, '800', heading, 'center', 25 * U);
      fitText(d.signatoryTitle, sx, 58.3 * U, 1.5 * U, '700', heading, 'center', 25 * U);
      ctx.fillStyle = accent;
      ctx.fillRect(61.5 * U, 60.35 * U, 25 * U, 0.22 * U);
      if (d.signatureText && d.signatureText.trim()) {
        ctx.font = '400 ' + 4.4 * U + 'px "Allison Script","Segoe Script",cursive';
        ctx.fillStyle = d.signatureColor || '#008000'; ctx.textAlign = 'center';
        ctx.save();
        ctx.translate(sx, 61.6 * U);
        ctx.rotate(-4 * Math.PI / 180);
        ctx.fillText(d.signatureText, 0, 0, 24 * U);
        ctx.restore();
      } else if (sigImg) {
        var sh = 4.6 * U, sw = Math.min(24 * U, sh * sigImg.width / sigImg.height);
        ctx.drawImage(sigImg, sx - sw / 2, 60.8 * U, sw, sh);
      }

      return new Promise(function (resolve, reject) {
        canvas.toBlob(function (blob) { blob ? resolve(blob) : reject(new Error('PNG failed')); }, 'image/png');
      });
    });
  }
})();
