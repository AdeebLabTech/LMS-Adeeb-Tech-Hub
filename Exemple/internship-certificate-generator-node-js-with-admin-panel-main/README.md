# Internship Certificate Generator (Node.js)

Adeeb Technology Lab ke **Internship Certificate** sample jaisa certificate
banane wala project. Do pages hain:

1. **Output page** — certificate tayyar nazar aata hai, Print / Save PDF aur
   Download PNG ke buttons ke saath.
2. **Edit screen** — sample ka sara data yahan se change kar sakte hain,
   live preview ke saath.

## Chalane ka tareeqa

```bash
cd internship-certificate-generator-nodejs
npm install
npm start
```

- **Page 1 — Output:** http://localhost:3000/
- **Page 2 — Edit Screen:** http://localhost:3000/edit

Port change karna ho to `PORT=4000 npm start` chalayein.

## Sample data (default)

- Ser No. **ATL-0651**, dono logos upar centre mein
- **ADEEB TECHNOLOGY HUB** (Jaguar jugglers font) +
  DIGITAL TECH EXPERT SOFTWARE HOUSE BAHAWALPUR (orange)
- Circuit banner par **INTERNSHIP CERTIFICATE**
- **MR. M. Hassan Bashir** (Poor Richard font, orange line ke upar)
- Internship **Web Development**, duration **3 months'**
- DATE **7 DECEMBER 2026**, QR code ONLINE VERIFICATION ke saath
- **SALMAN ADEEB YASIN** / CEO OF ADEEB TECHNOLOGY HUB, signature
  Allison Script font mein, green colour, halka sa rotate

## Edit screen se kya change hota hai

Institute, tagline, serial label/number, banner title, presented-to line,
name prefix dropdown (MS. female / MR. male), student name, course,
duration, poori description (`{course}` / `{duration}` / `{student}`
placeholders — course aur duration bold, quotes ke baghair), date, QR ke
neeche wala text, signatory name/title, signature text + **signature colour
picker** (default green), heading/name/accent colours, show/hide toggles
(serial, logos, QR), aur background/logo images upload ya restore.

Save karne par data `data/certificate.json` mein save ho jata hai.
**Reset to Sample** se sara data sample par wapas aa jata hai.

## Files

- `public/assets/certificate-background.jpg` — background image
- `public/assets/banner.png` — INTERNSHIP CERTIFICATE ke peechay circuit banner
- `public/assets/qr-code.png` — QR code (change karna ho to isi naam se
  nayi image rakh dein)
- `public/assets/logo-adeeb.png`, `public/assets/logo-academy.png` — logos
- `public/assets/fonts/` — Jaguar jugglers, Poor Richard, Allison Script

## Print / PNG

- **Print / Save PDF:** A4, Landscape, margins None, **Background graphics ON**
- **Download PNG:** 3508 × 2480 px

## Note

- Ek waqt mein ek certificate ka data save hota hai
  (edit → save → print, har student ke liye).
- Login/database nahi hai — apne computer ya private network par chalayein.
- Lamba naam/text khud chhota ho jata hai, kat-ta nahi.
