const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA_FILE = path.join(ROOT, 'data', 'certificate.json');
const ASSETS_DIR = path.join(ROOT, 'public', 'assets');

// Default data matches the user's sample Internship Certificate.
// Everything below can be changed from the Edit screen (/edit).
const DEFAULTS = {
  "institute": "ADEEB TECHNOLOGY HUB",
  "tagline": "DIGITAL TECH EXPERT SOFTWARE HOUSE BAHAWALPUR",
  "serialLabel": "Ser No.",
  "serialNumber": "ATL-0651",
  "title": "INTERNSHIP CERTIFICATE",
  "presentedTo": "THIS CERTIFICATE IS PROUDLY PRESENTED TO",
  "namePrefix": "Mr.",
  "studentName": "M. Hassan Bashir",
  "course": "Web Development",
  "duration": "3 months'",
  "description": "On successfully completing the Internship in {course} of {duration} duration, at Adeeb Technology Hub, Digital Tech Expert Software House Bahawalpur with excellent performance throughout, the intern is appreciated for his commitment and contribution to the projects.",
  "dateLabel": "DATE",
  "issueDate": "7 DECEMBER 2026",
  "verificationLabel": "ONLINE VERIFICATION",
  "signatoryName": "SALMAN ADEEB YASIN",
  "signatoryTitle": "CEO OF ADEEB TECHNOLOGY HUB",
  "signatureText": "Salman Adeeb",
  "headingColor": "#1c2b39",
  "nameColor": "#1c2b39",
  "accentColor": "#f58220",
  "signatureColor": "#008000",
  "showSerial": true,
  "showLogos": true,
  "showQr": true,
  "background": "assets/certificate-background.jpg",
  "logo1": "assets/logo-adeeb.png",
  "logo2": "assets/logo-academy.png"
};

const TEXT_LIMITS = {
  institute: 90, tagline: 110, serialLabel: 30, serialNumber: 40,
  title: 60, presentedTo: 90, namePrefix: 10, studentName: 70,
  course: 90, duration: 40, description: 600,
  dateLabel: 30, issueDate: 50, verificationLabel: 60,
  signatoryName: 70, signatoryTitle: 80, signatureText: 60
};
const BOOL_FIELDS = ['showSerial', 'showLogos', 'showQr'];
const COLOR_FIELDS = ['headingColor', 'nameColor', 'accentColor', 'signatureColor'];
const ASSET_FIELDS = ['background', 'logo1', 'logo2'];
const UPLOADS = {
  background: { field: 'background', fallback: DEFAULTS.background },
  logo1: { field: 'logo1', fallback: DEFAULTS.logo1 },
  logo2: { field: 'logo2', fallback: DEFAULTS.logo2 }
};

function readData() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
  } catch (err) {
    return { ...DEFAULTS };
  }
}

function saveData(data) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function cleanData(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Invalid data.' };
  }
  const current = readData();
  const data = { ...current };
  for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
    if (input[field] !== undefined) {
      if (typeof input[field] !== 'string') return { error: field + ' must be text.' };
      data[field] = input[field].slice(0, limit);
      if (field !== 'description') data[field] = data[field].trim();
    }
  }
  for (const field of BOOL_FIELDS) {
    if (input[field] !== undefined) data[field] = Boolean(input[field]);
  }
  for (const field of COLOR_FIELDS) {
    if (input[field] !== undefined) {
      if (!/^#[0-9a-fA-F]{6}$/.test(String(input[field]))) {
        return { error: field + ' must be a colour like #1c2b39.' };
      }
      data[field] = String(input[field]).toLowerCase();
    }
  }
  // Image paths only change through upload / restore endpoints.
  for (const field of ASSET_FIELDS) data[field] = current[field];
  if (!data.institute.trim()) return { error: 'Institute name is required.' };
  if (['Ms.', 'Mr.', ''].indexOf(data.namePrefix) === -1) data.namePrefix = 'Mr.';
  if (!data.studentName.trim()) return { error: 'Student name is required.' };
  if (!data.course.trim()) return { error: 'Course name is required.' };
  return { data };
}

function removeCustom(kind) {
  for (const ext of ['jpg', 'png', 'webp']) {
    const file = path.join(ASSETS_DIR, 'custom-' + kind + '.' + ext);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
}

app.use(express.json({ limit: '12mb' }));
app.use(express.static(path.join(ROOT, 'public')));

app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));
app.get('/output', (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));
app.get('/edit', (req, res) => res.sendFile(path.join(ROOT, 'public', 'edit.html')));

app.get('/api/certificate', (req, res) => res.json(readData()));

app.post('/api/certificate', (req, res) => {
  const { data, error } = cleanData(req.body);
  if (error) return res.status(400).json({ error });
  saveData(data);
  res.json({ ok: true, data });
});

app.post('/api/certificate/reset', (req, res) => {
  Object.keys(UPLOADS).forEach(removeCustom);
  saveData({ ...DEFAULTS });
  res.json({ ok: true, data: { ...DEFAULTS } });
});

function handleUpload(kind, req, res) {
  const spec = UPLOADS[kind];
  if (!spec) return res.status(404).json({ error: 'Unknown image type.' });
  const { imageData } = req.body || {};
  if (typeof imageData !== 'string') return res.status(400).json({ error: 'No image received.' });
  const match = imageData.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return res.status(400).json({ error: 'Only JPG, PNG or WebP images are allowed.' });
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length === 0 || buffer.length > 8 * 1024 * 1024) {
    return res.status(400).json({ error: 'Image must be smaller than 8 MB.' });
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  removeCustom(kind);
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.writeFileSync(path.join(ASSETS_DIR, 'custom-' + kind + '.' + ext), buffer);
  const data = readData();
  data[spec.field] = 'assets/custom-' + kind + '.' + ext + '?v=' + Date.now();
  saveData(data);
  res.json({ ok: true, data });
}

function handleRestore(kind, req, res) {
  const spec = UPLOADS[kind];
  if (!spec) return res.status(404).json({ error: 'Unknown image type.' });
  removeCustom(kind);
  const data = readData();
  data[spec.field] = spec.fallback;
  saveData(data);
  res.json({ ok: true, data });
}

app.post('/api/certificate/upload/:kind', (req, res) => handleUpload(req.params.kind, req, res));
app.post('/api/certificate/restore/:kind', (req, res) => handleRestore(req.params.kind, req, res));

app.use((req, res) => res.status(404).send('Page not found. Go to / for output or /edit for the edit screen.'));

app.listen(PORT, () => {
  console.log('Internship Certificate Generator running at http://localhost:' + PORT);
  console.log('Output page:  http://localhost:' + PORT + '/');
  console.log('Edit screen:  http://localhost:' + PORT + '/edit');
});
