window.LETTERS = ['letter-head', 'internship-offer-letter', 'job-offer-letter', 'techer-experience-letter', 'notification'];
window.loadData = function () {
  return fetch('/api/data').then(function (r) { if (!r.ok) throw new Error('load'); return r.json(); }).catch(function () { return fetch('/api/data').then(function (r) { return r.json(); }); });
};
window.merged = function (data, letter) {
  return Object.assign({}, data.shared, data.letters[letter] || {});
};
window.setupTabs = function (initial, onSelect) {
  var current = window.LETTERS.indexOf(initial) >= 0 ? initial : window.LETTERS[0];
  function select(name) {
    current = name;
    document.querySelectorAll('.tab-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === name);
    });
    document.getElementById('letterCss').href = 'css/' + name + '.css?v=16';
    onSelect(name);
  }
  document.querySelectorAll('.tab-btn').forEach(function (b) {
    b.addEventListener('click', function () { select(b.getAttribute('data-tab')); });
  });
  select(current);
  return { get: function () { return current; }, select: select };
};
