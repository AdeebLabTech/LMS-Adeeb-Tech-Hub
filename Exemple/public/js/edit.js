(function () {
  var data = null, tabs = null;
  var mount = document.getElementById('mount');
  var msg = document.getElementById('msg');
  function show(t, ok) { msg.textContent = t; msg.className = 'message ' + (ok ? 'ok' : 'err'); }
  function collect() {
    if (!data) return data;
    document.querySelectorAll('[data-shared]').forEach(function (i) {
      data.shared[i.getAttribute('data-shared')] = i.value;
    });
    document.getElementById('signatureColorHex').textContent = data.shared.signatureColor || '';
    var mh = document.getElementById('memberSignatureColorHex');
    if (mh && data.letters.notification) mh.textContent = data.letters.notification.memberSignatureColor || '';
    var name = tabs.get();
    if (!data.letters[name]) data.letters[name] = {};
    var section = document.querySelector('[data-section="' + name + '"]');
    section.querySelectorAll('[data-field]').forEach(function (i) {
      data.letters[name][i.getAttribute('data-field')] = i.value;
    });
    var be = document.getElementById('bodyEditor');
    if (be) data.letters['letter-head'].bodyHtml = be.innerHTML;
    var te = document.getElementById('termsEditor');
    if (te) data.letters['internship-offer-letter'].termsHtml = te.innerHTML;
    if (!data.letters.notification) data.letters.notification = {};
    var nbe = document.getElementById('notificationBodyEditor');
    if (nbe) data.letters.notification.bodyHtml = nbe.innerHTML;
    var nce = document.getElementById('notificationCopyEditor');
    if (nce) data.letters.notification.copyHtml = nce.innerHTML;
    return data;
  }
  var NOTIFICATION_DEFAULTS = {"letterTitle": "NOTIFICATION", "subject": "Holiday on 12th Rabi al-Awwal", "bodyHtml": "<p>It is hereby notified for the information of all students, interns, trainees, and staff members that The Computer Courses (Bahawalpur &amp; Islamabad Campuses) and Adeeb Technology Lab will remain closed today, Wednesday, August 26, 2026, on the occasion of 12th Rabi al-Awwal 1448 AH.</p><p>All classes, training programs, internship activities, and office operations will remain suspended for one day only and will resume according to the regular schedule from the next working day.</p><p>Students and interns are advised to stay in contact with their respective instructors, supervisors, and campus administration for any necessary updates regarding schedules and academic activities.</p><p>This notification is issued with the approval of the management of Adeeb Technology Lab.</p><p><b>Date:</b> 26 August, 2026.</p>", "copyHtml": "<ol><li>Campus Manager – Bahawalpur Campus</li><li>Campus Manager – Islamabad Campus</li><li>All Instructors and Trainers</li><li>Student Affairs Department</li><li>Notice Board / LMS Portal</li><li>Office Record</li></ol>", "letterDate": "26-Aug-2026", "refNo": "ATL-0747", "memberSignatureText": "", "memberSignatureColor": "#008000", "memberName": "Team Member", "memberTitle": "Campus Manager", "memberCompany": "Adeeb Technology Hub"};
  function fill() {
    if (!data.letters.notification || !data.letters.notification.letterTitle) data.letters.notification = Object.assign({}, NOTIFICATION_DEFAULTS, data.letters.notification || {});
    document.querySelectorAll('[data-shared]').forEach(function (i) {
      i.value = data.shared[i.getAttribute('data-shared')] || '';
    });
    document.getElementById('signatureColorHex').textContent = data.shared.signatureColor || '';
    var mh = document.getElementById('memberSignatureColorHex');
    if (mh && data.letters.notification) mh.textContent = data.letters.notification.memberSignatureColor || '';
    window.LETTERS.forEach(function (name) {
      var section = document.querySelector('[data-section="' + name + '"]');
      section.querySelectorAll('[data-field]').forEach(function (i) {
        i.value = (data.letters[name] || {})[i.getAttribute('data-field')] || '';
      });
    });
    var be = document.getElementById('bodyEditor');
    if (be) be.innerHTML = (data.letters['letter-head'] || {}).bodyHtml || '';
    var te = document.getElementById('termsEditor');
    if (te) te.innerHTML = (data.letters['internship-offer-letter'] || {}).termsHtml || '';
    var nbe = document.getElementById('notificationBodyEditor');
    if (nbe) nbe.innerHTML = (data.letters.notification || {}).bodyHtml || '';
    var nce = document.getElementById('notificationCopyEditor');
    if (nce) nce.innerHTML = (data.letters.notification || {}).copyHtml || '';
    render();
  }
  function render() {
    if (!data || !tabs) return;
    window.renderers[tabs.get()](window.merged(data, tabs.get()), mount);
  }
  function onSelect(name) {
    document.querySelectorAll('.letter-section').forEach(function (s) {
      s.hidden = s.getAttribute('data-section') !== name;
    });
    document.getElementById('sectionTitle').textContent = name;
    if (data) { collect(); render(); }
  }
  tabs = window.setupTabs(new URLSearchParams(location.search).get('letter'), onSelect);
  window.loadData().then(function (d) { data = d; fill(); })
    .catch(function () { show('Data load nahi ho saka.', false); });

  document.querySelectorAll('[data-shared], [data-field]').forEach(function (i) {
    i.addEventListener('input', function () { collect(); render(); });
    i.addEventListener('change', function () { collect(); render(); });
  });
  ['bodyEditor', 'termsEditor', 'notificationBodyEditor', 'notificationCopyEditor'].forEach(function (id) {
    var ed = document.getElementById(id);
    if (ed) ed.addEventListener('input', function () { collect(); render(); });
  });
  document.execCommand('styleWithCSS', false, true);
  function applyCmd(cmd, val) {
    document.execCommand(cmd, false, val || null);
    collect(); render();
  }
  document.querySelectorAll('[data-cmd]').forEach(function (btn) {
    btn.addEventListener('mousedown', function (e) {
      e.preventDefault();
      applyCmd(btn.getAttribute('data-cmd'), btn.getAttribute('data-val'));
    });
  });
  function bind(id, evt, fn) { var n = document.getElementById(id); if (n) n.addEventListener(evt, fn); }
  bind('blockSel', 'change', function () { if (this.value) applyCmd('formatBlock', this.value); this.value = ''; });
  bind('fontSel', 'change', function () { if (this.value) applyCmd('fontName', this.value); this.value = ''; });
  bind('fontSizeSel', 'change', function () { if (this.value) applyCmd('fontSize', this.value); this.value = ''; });
  bind('foreColor', 'input', function () { applyCmd('foreColor', this.value); });
  bind('backColor', 'input', function () { applyCmd('hiliteColor', this.value); });
  bind('quoteBtn', 'click', function () { applyCmd('formatBlock', 'BLOCKQUOTE'); });
  bind('linkBtn', 'click', function () { var u = prompt('Link likhein (https://...)'); if (u) applyCmd('createLink', u); });
  bind('tableBtn', 'click', function () {
    var rows = parseInt(prompt('Kitni rows?', '3'), 10) || 0;
    var cols = parseInt(prompt('Kitne columns?', '2'), 10) || 0;
    if (!rows || !cols) return;
    var html = '<table>';
    for (var r = 0; r < rows; r++) { html += '<tr>'; for (var c = 0; c < cols; c++) html += '<td>Text</td>'; html += '</tr>'; }
    applyCmd('insertHTML', html + '</table><p></p>');
  });
  document.getElementById('saveBtn').addEventListener('click', function () {
    fetch('/api/data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collect()) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (res.ok) { data = res.j; show('Save ho gaya. Shared data sab letters mein lag gaya hai.', true); }
        else show(res.j.error || 'Save nahi ho saka.', false);
      });
  });
  document.getElementById('resetBtn').addEventListener('click', function () {
    fetch('/api/reset', { method: 'POST' }).then(function (r) { return r.json(); })
      .then(function (d) { data = d; fill(); show('Sample data wapas aa gaya.', true); });
  });
})();
