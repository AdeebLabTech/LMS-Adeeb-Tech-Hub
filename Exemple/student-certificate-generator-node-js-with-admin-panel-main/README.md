# Certificate Generator (Node.js)

A Node.js + Express web app that makes certificates in the same design as the
sample certificate (The Computer Courses Bahawalpur — Certificate of
Achievement), over your own background image. It has **2 pages**:

1. **Output page** — the ready certificate. Print it, save it as PDF, or download a PNG.
2. **Edit screen** — change **all** the certificate data yourself, with a live preview.

The app starts with the sample data (Ms. Maryam, Ser No. ATH-0364, Web
Development). Change everything from the Edit screen — no code editing needed.

## How to run

You need [Node.js](https://nodejs.org) installed (v18 or newer recommended).

```bash
cd certificate-generator-nodejs
npm install
npm start
```

Then open in your browser:

- Output page: http://localhost:3000/
- Edit screen: http://localhost:3000/edit

To use a different port: `PORT=4000 npm start` (Windows PowerShell: `$env:PORT=4000; npm start`).

## What you can change (Edit screen)

- Institute name, Powered By line, serial label + serial number
- Certificate title + subtitle (the navy banner), Presented To line, student name
- **Skills list** — one skill per line in the textarea (layout adjusts automatically)
- Course name, duration, and the full description text.
  In the description, `{course}`, `{duration}` and `{student}` are replaced
  automatically, and text inside `"quotes"` is shown bold.
- Date label + issue date
- QR code link/text (QR is generated on the server) + text under the QR
- Signatory name, title, and signature text (shown in script style),
  or upload a signature image
- Heading / student name / orange accent colours
- Show/hide: serial number, skills, logos, QR code
- Images: background, Logo 1, Logo 2, signature image
  (upload JPG/PNG/WebP, max 8 MB, or restore the originals)

Click **Save Data** and the data is saved on the server in
`data/certificate.json`, so it stays even after restarting.
**Reset to Sample** brings back the sample certificate data and original images.

## Printing / PDF

On the Output page click **Print / Save PDF**, then choose:

- Paper: **A4**
- Layout: **Landscape**
- Margins: **None**
- **Background graphics: ON** (very important, otherwise the background image will not print)

**Download PNG** gives a 3508 × 2480 px image (A4 at 300 dpi).

## Project structure

```
certificate-generator-nodejs/
├── server.js                  Express server + API + QR generation
├── package.json
├── data/
│   └── certificate.json       Saved certificate data (edit screen writes here)
└── public/
    ├── index.html             Page 1: Output
    ├── edit.html              Page 2: Edit screen
    ├── css/style.css          App + certificate + print styles
    ├── js/certificate.js      Shared certificate rendering (sample layout)
    ├── js/output.js           Output page + PNG download
    ├── js/edit.js             Edit form + live preview + image uploads
    └── assets/
        ├── certificate-background.jpg   Your certificate background
        ├── navy-strip.png              Navy strip (CERTIFICATE banner)
        ├── logo-adeeb.png              Adeeb Tech Lab logo
        └── logo-computer-courses.png   The Computer Courses logo
```

## API

| Route | What it does |
|---|---|
| `GET /` or `GET /output` | Output page |
| `GET /edit` | Edit screen |
| `GET /api/certificate` | Current certificate data (JSON) |
| `POST /api/certificate` | Save certificate data |
| `POST /api/certificate/reset` | Reset to sample defaults |
| `GET /api/qr?text=...` | QR code PNG for the given text/link |
| `POST /api/certificate/upload/:kind` | Upload image (`background`, `logo1`, `logo2`, `signature`) as `{ "imageData": "data:image/png;base64,..." }` |
| `POST /api/certificate/restore/:kind` | Restore original image for that kind |

## Push to GitHub

```bash
git init
git add .
git commit -m "Certificate generator in Node.js"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/certificate-generator-nodejs.git
git push -u origin main
```

`node_modules` and uploaded custom images are already in `.gitignore`.

## Limitations

- One certificate data set at a time (the last saved one). For many students,
  edit → save → print/download one by one.
- No login or database. Anyone who can open the site can edit, so run it on
  your own computer or a private network. For public hosting, add login first.
- The QR code only contains the link/text you type; online verification needs
  that page to exist on your website.
