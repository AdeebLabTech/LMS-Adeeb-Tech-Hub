const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data', 'data.json');
const DEFAULTS = JSON.parse(fs.readFileSync(path.join(__dirname, 'defaults.json'), 'utf8'));
const LETTERS = Object.keys(DEFAULTS.letters);
const HTML_FIELDS = ['bodyHtml', 'termsHtml', 'copyHtml'];

function sanitizeHtml(html) {
  return String(html || '')
    .replace(/<\/?(script|style|iframe|object|embed|form|input|button)[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*("javascript:[^"]*"|'javascript:[^']*')/gi, '$1="#"')
    .slice(0, 30000);
}
function cleanSection(defaults, input) {
  const out = Object.assign({}, defaults);
  if (!input || typeof input !== 'object') return out;
  for (const k of Object.keys(defaults)) {
    if (input[k] === undefined) continue;
    if (HTML_FIELDS.includes(k)) { out[k] = sanitizeHtml(input[k]); continue; }
    let v = String(input[k]).slice(0, 2000);
    if ((k === 'signatureColor' || k === 'memberSignatureColor') && !/^#[0-9a-fA-F]{6}$/.test(v)) v = defaults[k];
    out[k] = v;
  }
  return out;
}
function escHtml(t) {
  return String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function migrateNotification(input) {
  const n = input && input.letters && input.letters.notification;
  if (!n || typeof n !== 'object') return input;
  if (n.bodyHtml === undefined && (n.para1 || n.para2 || n.para3 || n.para4 || n.notificationDate)) {
    n.bodyHtml = ['para1', 'para2', 'para3', 'para4'].filter(k => n[k]).map(k => '<p>' + escHtml(n[k]) + '</p>').join('')
      + (n.notificationDate ? '<p><b>Date:</b> ' + escHtml(n.notificationDate) + '</p>' : '');
  }
  if (n.copyHtml === undefined && n.copyTo) {
    const items = String(n.copyTo).split('\n').map(l => l.trim()).filter(Boolean);
    n.copyHtml = items.length ? '<ol>' + items.map(i => '<li>' + escHtml(i) + '</li>').join('') + '</ol>' : '';
  }
  return input;
}
function clean(input) {
  input = migrateNotification(input);
  const out = { shared: cleanSection(DEFAULTS.shared, input && input.shared), letters: {} };
  for (const name of LETTERS) {
    out.letters[name] = cleanSection(DEFAULTS.letters[name], input && input.letters && input.letters[name]);
  }
  return out;
}
function readData() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return clean(raw);
  }
  catch (e) { return clean(DEFAULTS); }
}
function writeData(d) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2));
}

app.use(express.json({ limit: '8mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/data', (req, res) => res.json(readData()));
app.post('/api/data', (req, res) => {
  const d = clean(req.body || {});
  writeData(d);
  res.json(d);
});
app.post('/api/reset', (req, res) => {
  const d = clean(DEFAULTS);
  writeData(d);
  res.json(d);
});
app.get('/edit', (req, res) => res.sendFile(path.join(__dirname, 'public', 'edit.html')));
app.get('/output', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log('Adeeb Letters: http://localhost:' + PORT + '/  (edit: /edit)'));
