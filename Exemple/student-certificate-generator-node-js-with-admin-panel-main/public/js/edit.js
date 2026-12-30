(function () {
  var TEXT_FIELDS = ['institute', 'poweredBy', 'serialLabel', 'serialNumber',
    'title', 'subtitle', 'presentedTo', 'namePrefix', 'studentName', 'skills', 'course',
    'duration', 'description', 'dateLabel', 'issueDate', 'verificationUrl',
    'verificationLabel', 'signatoryName', 'signatoryTitle', 'signatureText'];
  var COLOR_FIELDS = ['headingColor', 'nameColor', 'accentColor', 'signatureColor'];
  var BOOL_FIELDS = ['showSerial', 'showSkills', 'showLogos', 'showQr'];
  var ASSET_FIELDS = ['background', 'logo1', 'logo2', 'signatureImage'];
  var preview = document.getElementById('previewShell');
  var message = document.getElementById('message');
  var bgMessage = document.getElementById('bgMessage');
  var assets = {};

  function $(id) { return document.getElementById(id); }

  function collect() {
    var d = {};
    TEXT_FIELDS.forEach(function (f) { d[f] = $(f).value; });
    COLOR_FIELDS.forEach(function (f) { d[f] = $(f).value; });
    BOOL_FIELDS.forEach(function (f) { d[f] = $(f).checked; });
    ASSET_FIELDS.forEach(function (f) { d[f] = assets[f] || ''; });
    return d;
  }

  function fill(d) {
    ASSET_FIELDS.forEach(function (f) { assets[f] = d[f] || ''; });
    TEXT_FIELDS.forEach(function (f) { $(f).value = d[f] || ''; });
    // Purana saved data: naam ke start se MS./MR. utha kar dropdown mein daal dein.
    if (!d.namePrefix) {
      var m = /^(MS\.|MR\.)\s+/i.exec(d.studentName || '');
      if (m) {
        $('namePrefix').value = m[1].toUpperCase();
        $('studentName').value = (d.studentName || '').slice(m[0].length);
      } else {
        $('namePrefix').value = 'MS.';
      }
    }
    COLOR_FIELDS.forEach(function (f) {
      $(f).value = d[f] || (f === 'signatureColor' ? '#008000' : '#0b3d6e');
      $(f + 'Text').textContent = $(f).value;
    });
    BOOL_FIELDS.forEach(function (f) { $(f).checked = Boolean(d[f]); });
    renderCertificate(preview, collect());
  }

  function show(box, text, ok) {
    box.textContent = text;
    box.className = 'message ' + (ok ? 'ok' : 'err');
  }

  TEXT_FIELDS.concat(COLOR_FIELDS, BOOL_FIELDS).forEach(function (f) {
    $(f).addEventListener('input', function () {
      if (COLOR_FIELDS.indexOf(f) !== -1) $(f + 'Text').textContent = $(f).value;
      renderCertificate(preview, collect());
    });
  });

  fetchCertificate()
    .then(fill)
    .catch(function () { show(message, 'Data load nahi hua. Server chal raha hai? Page refresh karein.', false); });

  $('editForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = $('saveBtn');
    btn.disabled = true;
    fetch('/api/certificate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(collect())
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error(res.j.error || 'Save nahi hua.');
        fill(res.j.data);
        show(message, '✅ Save ho gaya! Ab Output page par naya data show hoga.', true);
      })
      .catch(function (err) { show(message, '❌ ' + err.message, false); })
      .finally(function () { btn.disabled = false; });
  });

  $('resetBtn').addEventListener('click', function () {
    if (!confirm('Sara data sample certificate par wapas kar dein? Images bhi original ho jayengi.')) return;
    fetch('/api/certificate/reset', { method: 'POST' })
      .then(function (r) { return r.json(); })
      .then(function (j) { fill(j.data); show(message, '↺ Sample data wapas aa gaya hai.', true); })
      .catch(function () { show(message, '❌ Reset nahi hua.', false); });
  });

  document.querySelectorAll('[data-upload]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var kind = btn.getAttribute('data-upload');
      var file = $('file-' + kind).files[0];
      if (!file) { show(bgMessage, 'Pehle ek image select karein.', false); return; }
      if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
        show(bgMessage, 'Sirf JPG, PNG ya WebP image allowed hai.', false); return;
      }
      if (file.size > 8 * 1024 * 1024) {
        show(bgMessage, 'Image 8 MB se chhoti honi chahiye.', false); return;
      }
      btn.disabled = true;
      var reader = new FileReader();
      reader.onload = function () {
        fetch('/api/certificate/upload/' + kind, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ imageData: reader.result })
        })
          .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
          .then(function (res) {
            if (!res.ok) throw new Error(res.j.error || 'Upload nahi hua.');
            ASSET_FIELDS.forEach(function (f) { assets[f] = res.j.data[f] || ''; });
            renderCertificate(preview, collect());
            show(bgMessage, '✅ Image change ho gayi hai. Output page par bhi yehi lagegi.', true);
          })
          .catch(function (err) { show(bgMessage, '❌ ' + err.message, false); })
          .finally(function () { btn.disabled = false; });
      };
      reader.onerror = function () { btn.disabled = false; show(bgMessage, '❌ Image read nahi hui.', false); };
      reader.readAsDataURL(file);
    });
  });

  document.querySelectorAll('[data-restore]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var kind = btn.getAttribute('data-restore');
      fetch('/api/certificate/restore/' + kind, { method: 'POST' })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          ASSET_FIELDS.forEach(function (f) { assets[f] = j.data[f] || ''; });
          renderCertificate(preview, collect());
          show(bgMessage, '↺ Original image wapas aa gayi hai.', true);
        })
        .catch(function () { show(bgMessage, '❌ Restore nahi hua.', false); });
    });
  });
})();
