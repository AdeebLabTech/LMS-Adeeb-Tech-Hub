const express = require('express');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA_FILE = path.join(ROOT, 'data', 'certificate.json');
const ASSETS_DIR = path.join(ROOT, 'public', 'assets');

// Default data matches the user's sample certificate. Everything below can
// be changed from the Edit screen (/edit).
const DEFAULTS = {
  institute: 'THE COMPUTER COURSES BAHAWALPUR',
  poweredBy: 'AFFILIATION WITH ADEEB TECHNOLOGY HUB',
  serialLabel: 'Ser No.',
  serialNumber: 'ATH-0364',
  title: 'CERTIFICATE',
  subtitle: 'OF ACHIEVEMENT',
  presentedTo: 'THIS CERTIFICATE IS PROUDLY PRESENTED TO',
  namePrefix: 'MS.',
  studentName: 'MARYAM',
  skills: 'Dynamic Website\nStatic Website\nElementor\nWordpress\nHTML/CSS\nBlogger\nWIX\nResponsive',
  course: 'Web Development',
  duration: '3 Months',
  description: 'On successfully completing the entire course of {course} in {duration} with excellent performance throughout, issued by The Computer Courses Bahawalpur software house.',
  dateLabel: 'DATE',
  issueDate: '01 DECEMBER 2026',
  verificationUrl: 'https://www.AdeebTechLab.com/verify/ATH-0364',
  verificationLabel: 'ONLINE VERIFICATION',
  signatoryName: 'SALMAN ADEEB YASIN',
  signatoryTitle: 'CEO OF ADEEB TECHNOLOGY HUB',
  signatureText: 'Salman Adeeb',
  headingColor: '#0b3d6e',
  nameColor: '#0b3d6e',
  accentColor: '#f58220',
  signatureColor: '#008000',
  showSerial: true,
  showSkills: true,
  showLogos: true,
  showQr: true,
  background: 'assets/certificate-background.jpg',
  logo1: 'assets/logo-adeeb.png',
  logo2: 'assets/logo-computer-courses.png',
  signatureImage: ''
};

const TEXT_LIMITS = {
  institute: 90, poweredBy: 90, serialLabel: 30, serialNumber: 40,
  title: 40, subtitle: 50, presentedTo: 90, namePrefix: 10, studentName: 70,
  skills: 600, course: 90, duration: 40, description: 500,
  dateLabel: 30, issueDate: 50, verificationUrl: 300, verificationLabel: 60,
  signatoryName: 70, signatoryTitle: 80, signatureText: 60
};
const BOOL_FIELDS = ['showSerial', 'showSkills', 'showLogos', 'showQr'];
const COLOR_FIELDS = ['headingColor', 'nameColor', 'accentColor', 'signatureColor'];
const ASSET_FIELDS = ['background', 'logo1', 'logo2', 'signatureImage'];
// Upload kinds -> data field + default file to restore to.
const UPLOADS = {
  background: { field: 'background', fallback: DEFAULTS.background },
  logo1: { field: 'logo1', fallback: DEFAULTS.logo1 },
  logo2: { field: 'logo2', fallback: DEFAULTS.logo2 },
  signature: { field: 'signatureImage', fallback: '' }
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
      if (field !== 'skills' && field !== 'description') data[field] = data[field].trim();
    }
  }
  for (const field of BOOL_FIELDS) {
    if (input[field] !== undefined) data[field] = Boolean(input[field]);
  }
  for (const field of COLOR_FIELDS) {
    if (input[field] !== undefined) {
      if (!/^#[0-9a-fA-F]{6}$/.test(String(input[field]))) {
        return { error: field + ' must be a colour like #0b3d6e.' };
      }
      data[field] = String(input[field]).toLowerCase();
    }
  }
  // Image paths only change through upload / restore endpoints.
  for (const field of ASSET_FIELDS) data[field] = current[field];
  if (!data.institute.trim()) return { error: 'Institute name is required.' };
  if (['MS.', 'MR.', ''].indexOf(data.namePrefix) === -1) data.namePrefix = 'MS.';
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

// QR code PNG generated on the server from the editable verification text.
app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').slice(0, 300);
  if (!text) return res.status(400).send('text is required');
  try {
    const png = await QRCode.toBuffer(text, { type: 'png', width: 640, margin: 1, errorCorrectionLevel: 'M' });
    res.type('png').set('Cache-Control', 'no-store').send(png);
  } catch (err) {
    res.status(500).send('QR generation failed');
  }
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
// Backwards-compatible background endpoints.
app.post('/api/certificate/background', (req, res) => handleUpload('background', req, res));
app.post('/api/certificate/background/restore', (req, res) => handleRestore('background', req, res));

app.use((req, res) => res.status(404).send('Page not found. Go to / for output or /edit for the edit screen.'));

app.listen(PORT, () => {
  console.log('Certificate Generator running at http://localhost:' + PORT);
  console.log('Output page:  http://localhost:' + PORT + '/');
  console.log('Edit screen:  http://localhost:' + PORT + '/edit');
});
