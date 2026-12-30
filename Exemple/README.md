# Adeeb Letters (Merged)

Ek hi app mein 5 letters: **letter-head**, **internship-offer-letter**, **job-offer-letter**, **techer-experience-letter**, **notification**.

Upar buttons se letter select karein. Header (logo/name/tagline/contact), footer, QR, NTN, proprietor, signature aur signatory data **Shared Data** mein ek hi jagah hai — wahan change karne se sab letters mein auto change ho jata hai. Har letter ka apna data usi letter ke section mein edit hota hai.

## Run

```bash
npm install
npm start
```

- Output: http://localhost:3000/
- Edit: http://localhost:3000/edit

Print karte waqt A4 portrait, Background graphics ON rakhein. Data `data/data.json` mein save hota hai (shared + har letter alag). Reset se sample data wapas aa jata hai.

Notification notification mein shared signature ke saath ek aur team member ka signature/details bhi hai — wo sirf notification letter ka apna data hai, Shared Data mein nahi hai.
