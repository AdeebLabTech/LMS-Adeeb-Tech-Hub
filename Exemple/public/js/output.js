(function () {
  var data = null, tabs = null;
  function render(name) {
    if (!data) return;
    window.renderers[name](window.merged(data, name), document.getElementById('mount'));
  }
  tabs = window.setupTabs(new URLSearchParams(location.search).get('letter'), render);
  window.loadData().then(function (d) { data = d; render(tabs.get()); })
    .catch(function () { document.getElementById('mount').textContent = 'Letter load nahi ho saka. Server check karein.'; });
  document.getElementById('printBtn').addEventListener('click', function () { window.print(); });
})();
