import jsPDF from 'jspdf';
import { uploadFile } from '../../services/api/_client';
import { toMonthsDuration, toCertificateDuration, monthsCountText } from '../../utils/duration';

/**
 * Shared helpers + 3508x2480 (A4 Landscape @ 300dpi) Canvas renderers
 * ported directly from the user's `Exemple` certificate generators:
 *   - Student    -> The Computer Courses Bahawalpur (CERTIFICATE OF ACHIEVEMENT)
 *   - Internship -> Adeeb Technology Hub (INTERNSHIP CERTIFICATE)
 */

const MONTHS_UPPER = [
    'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
    'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER',
];

export const STUDENT_ASSETS = {
    background: '/certificates/student/certificate-background.jpg',
    navyStrip: '/certificates/student/navy-strip.png',
    logo1: '/certificates/student/logo-adeeb.png',
    logo2: '/certificates/student/logo-computer-courses.png',
    qr: '/certificates/student/qr-code.png',
};

export const INTERN_ASSETS = {
    background: '/certificates/internship/certificate-background.jpg',
    banner: '/certificates/internship/banner.png',
    logo1: '/certificates/internship/logo-adeeb.png',
    logo2: '/certificates/internship/logo-academy.png',
    qr: '/certificates/internship/qr-code.png',
};

export function formatCertIssueDate(dateInput) {
    if (!dateInput) return formatCertIssueDate(new Date());
    const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (Number.isNaN(d.getTime())) return String(dateInput).toUpperCase();
    return `${String(d.getDate()).padStart(2, '0')} ${MONTHS_UPPER[d.getMonth()]} ${d.getFullYear()}`;
}

function isFemale(gender) {
    return /^f(emale)?$/i.test(String(gender || '').trim());
}

function formatSerial(prefix, rawRollNo) {
    const clean = String(rawRollNo || '').trim().replace(/^(ATH|ATL)-/i, '');
    return clean ? `${prefix}-${clean}` : '';
}

export function certificateFullName(d = {}) {
    const name = String(d.studentName || '').trim();
    const prefix = String(d.namePrefix || '').trim();
    if (prefix && !new RegExp(`^${prefix.replace('.', '\\.')}\\s`, 'i').test(name)) {
        return `${prefix} ${name}`;
    }
    return name;
}

export function certificateDescriptionParts(d = {}) {
    const raw = String(d.description || '')
        .replace(/"\{course\}"/g, '{course}')
        .replace(/"\{duration\}"/g, '{duration}')
        .replace(/"\{student\}"/g, '{student}');
    const values = {
        '{course}': d.course || '',
        '{duration}': toMonthsDuration(d.duration) || '',
        '{student}': certificateFullName(d),
    };
    return raw
        .split(/(\{course\}|\{duration\}|\{student\})/g)
        .filter((part) => part !== '')
        .map((part) =>
            Object.prototype.hasOwnProperty.call(values, part)
                ? { text: values[part], bold: true }
                : { text: part, bold: false }
        );
}

/** Preset skills lists keyed by course title pattern for Student Certificates. */
export const DEFAULT_COURSE_SKILLS = [
    {
        match: /basic\s*computer/i,
        skills: [
            'Computer Application',
            'Windows & Software Installation',
            'MS Office',
            'Internet & Email',
            'Typing Skills',
            'Internet Browsing',
        ],
    },
];

function getPresetSkillsForCourse(courseTitle) {
    const title = String(courseTitle || '').trim();
    if (!title) return '';
    const preset = DEFAULT_COURSE_SKILLS.find((item) => item.match.test(title));
    return preset ? preset.skills.join('\n') : '';
}

function cleanSkillItem(text) {
    return String(text || '')
        .replace(/^[\s•·\-*–—]+/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Extract bullet/numbered list points from under a "Skills" heading inside a
 * course description (supports both RichTextEditor HTML and plain text).
 */
export function extractSkillsFromDescription(description) {
    const raw = String(description || '').trim();
    if (!raw) return '';

    const isSkillsHeading = (text) => {
        const t = String(text || '').replace(/\s+/g, ' ').trim();
        return Boolean(t) && t.length <= 60 && /\bskills?\b/i.test(t);
    };

    if (/<[a-z][\s\S]*>/i.test(raw) && typeof DOMParser !== 'undefined') {
        try {
            const doc = new DOMParser().parseFromString(raw, 'text/html');
            const headings = Array.from(doc.body.querySelectorAll('h1, h2, h3, h4, h5, h6, strong, b'));
            const skillsHeading = headings.find((el) => {
                if (el.tagName === 'STRONG' || el.tagName === 'B') {
                    const parent = el.parentElement;
                    if (!parent || parent !== doc.body && !/^P|DIV$/i.test(parent.tagName)) return false;
                    return parent.textContent.trim().length <= 60 && isSkillsHeading(el.textContent);
                }
                return isSkillsHeading(el.textContent);
            });

            if (skillsHeading) {
                const startEl =
                    (skillsHeading.tagName === 'STRONG' || skillsHeading.tagName === 'B') &&
                    skillsHeading.parentElement &&
                    skillsHeading.parentElement !== doc.body
                        ? skillsHeading.parentElement
                        : skillsHeading;

                const items = [];
                let node = startEl.nextElementSibling;
                while (node) {
                    if (/^H[1-6]$/i.test(node.tagName)) break;
                    if (/^(UL|OL)$/i.test(node.tagName)) {
                        node.querySelectorAll('li').forEach((li) => {
                            const cleaned = cleanSkillItem(li.textContent);
                            if (cleaned) items.push(cleaned);
                        });
                    } else if (/^(P|DIV)$/i.test(node.tagName)) {
                        const text = node.textContent.trim();
                        if (!text) {
                            node = node.nextElementSibling;
                            continue;
                        }
                        if (items.length > 0 && /:\s*$/.test(text)) break;
                        const cleaned = cleanSkillItem(text);
                        if (cleaned) items.push(cleaned);
                    }
                    node = node.nextElementSibling;
                }

                if (items.length > 0) return items.join('\n');
            }
        } catch {
            /* fall back to plain-text parsing */
        }
    }

    // Plain-text fallback
    const lines = raw.replace(/<[^>]+>/g, '\n').split(/\r?\n/);
    const idx = lines.findIndex((line) => isSkillsHeading(line.replace(/:.*$/, '')));
    if (idx === -1) return '';

    const items = [];
    const sameLineAfterColon = lines[idx].split(':').slice(1).join(':').trim();
    if (sameLineAfterColon) {
        sameLineAfterColon
            .split(/[,•|]+/)
            .map(cleanSkillItem)
            .filter(Boolean)
            .forEach((s) => items.push(s));
    }

    for (let i = idx + 1; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) {
            if (items.length > 0) break;
            continue;
        }
        if (items.length > 0 && /:\s*$/.test(line) && !/^[•·\-*]/.test(line)) break;
        const cleaned = cleanSkillItem(line);
        if (cleaned) items.push(cleaned);
    }

    return items.join('\n');
}

/** Auto-fill Student Certificate data from the selected LMS student + course. */
export function buildStudentCertData({ student = {}, course = {}, certificate = {}, overrides = {} } = {}) {
    const courseTitle = overrides.course ?? course.title ?? course.name ?? certificate?.skills ?? '';
    // Duration must always read as months ("3 Months") — a stored date
    // ("Jan 2025 - Mar 2025") is converted to the real month count.
    const duration = toCertificateDuration(overrides.duration ?? certificate?.duration ?? course.duration, {
        start: overrides.start ?? student.createdAt ?? student.enrollmentDate ?? null,
        end: overrides.passoutDate ?? certificate?.passoutDate ?? certificate?.issuedAt ?? null,
    }) || monthsCountText(course.durationMonths) || '3 Months';
    const rawRoll = overrides.rollNo ?? certificate?.rollNo ?? student.rollNo ?? '';
    const passoutDate = overrides.passoutDate ?? certificate?.passoutDate ?? new Date();
    const prefix = isFemale(student.gender) ? 'MS.' : 'MR.';

    // Priority — the COURSE is the source of truth: when the admin updates the
    // skills list in the course description, every certificate must show it.
    // The value saved on the certificate row is only a fallback (used when the
    // course has no description / no Skills section):
    // 1. Skills extracted LIVE from the course description's "Skills" heading
    // 2. Real saved multi-item skills list (newline/comma separated) on the certificate
    // 3. Built-in course preset list (e.g., Basic Computer (IT))
    // 4. Existing single-value certificate.skills fallback
    const rawSkills = String(certificate?.skills || '').trim();
    const hasSavedSkillsList = rawSkills.includes('\n') || rawSkills.includes(',');
    const descriptionSkills = extractSkillsFromDescription(course?.description);
    const presetSkills = getPresetSkillsForCourse(courseTitle);

    let skillsLines = '';
    if (descriptionSkills) {
        skillsLines = descriptionSkills;
    } else if (hasSavedSkillsList) {
        skillsLines = rawSkills.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean).join('\n');
    } else if (presetSkills) {
        skillsLines = presetSkills;
    } else if (rawSkills) {
        skillsLines = rawSkills;
    }

    return {
        kind: 'student',
        institute: 'THE COMPUTER COURSES BAHAWALPUR',
        poweredBy: 'AFFILIATION WITH ADEEB TECHNOLOGY HUB',
        serialLabel: 'Ser No.',
        serialNumber: formatSerial('ATH', rawRoll),
        title: 'CERTIFICATE',
        subtitle: 'OF ACHIEVEMENT',
        presentedTo: 'THIS CERTIFICATE IS PROUDLY PRESENTED TO',
        namePrefix: prefix,
        studentName: String(student.name || '').trim().toUpperCase(),
        skills: skillsLines,
        course: courseTitle,
        description:
            'On successfully completing the entire course of {course} in {duration} with excellent performance throughout, issued by The Computer Courses Bahawalpur software house.',
        dateLabel: 'DATE',
        issueDate: formatCertIssueDate(passoutDate),
        verificationLabel: 'ONLINE VERIFICATION',
        signatoryName: 'SALMAN ADEEB YASIN',
        signatoryTitle: 'CEO OF ADEEB TECHNOLOGY HUB',
        signatureText: 'Salman Adeeb',
        headingColor: '#0b3d6e',
        nameColor: '#0b3d6e',
        accentColor: '#f58220',
        signatureColor: '#008000',
        showSerial: true,
        showSkills: Boolean(skillsLines),
        showLogos: true,
        showQr: true,
        background: STUDENT_ASSETS.background,
        logo1: STUDENT_ASSETS.logo1,
        logo2: STUDENT_ASSETS.logo2,
        ...overrides,
        // Set after `...overrides` so a raw date override is still normalised.
        duration,
    };
}

/** Auto-fill Internship Certificate data from the selected LMS intern + course. */
export function buildInternCertData({ student = {}, course = {}, certificate = {}, overrides = {} } = {}) {
    const courseTitle = overrides.course ?? course.title ?? course.name ?? certificate?.skills ?? '';
    // Duration must always read as months ("3 Months") — a stored date
    // ("Jan 2025 - Mar 2025") is converted to the real month count.
    const duration = toCertificateDuration(overrides.duration ?? certificate?.duration ?? course.duration, {
        start: overrides.start ?? student.createdAt ?? student.enrollmentDate ?? null,
        end: overrides.passoutDate ?? certificate?.passoutDate ?? certificate?.issuedAt ?? null,
    }) || monthsCountText(course.durationMonths) || '3 Months';
    const rawRoll = overrides.rollNo ?? certificate?.rollNo ?? student.rollNo ?? '';
    const passoutDate = overrides.passoutDate ?? certificate?.passoutDate ?? new Date();
    const female = isFemale(student.gender);
    const prefix = female ? 'Ms.' : 'Mr.';
    const pronoun = female ? 'her' : 'his';

    return {
        kind: 'internship',
        institute: 'ADEEB TECHNOLOGY HUB',
        tagline: 'DIGITAL TECH EXPERT SOFTWARE HOUSE BAHAWALPUR',
        serialLabel: 'Ser No.',
        serialNumber: formatSerial('ATL', rawRoll),
        title: 'INTERNSHIP CERTIFICATE',
        presentedTo: 'THIS CERTIFICATE IS PROUDLY PRESENTED TO',
        namePrefix: prefix,
        studentName: String(student.name || '').trim(),
        course: courseTitle,
        description: `On successfully completing the Internship in {course} of {duration} duration, at Adeeb Technology Hub, Digital Tech Expert Software House Bahawalpur with excellent performance throughout, the intern is appreciated for ${pronoun} commitment and contribution to the projects.`,
        dateLabel: 'DATE',
        issueDate: formatCertIssueDate(passoutDate),
        verificationLabel: 'ONLINE VERIFICATION',
        signatoryName: 'SALMAN ADEEB YASIN',
        signatoryTitle: 'CEO OF ADEEB TECHNOLOGY HUB',
        signatureText: 'Salman Adeeb',
        headingColor: '#1c2b39',
        nameColor: '#1c2b39',
        accentColor: '#f58220',
        signatureColor: '#008000',
        showSerial: true,
        showLogos: true,
        showQr: true,
        background: INTERN_ASSETS.background,
        logo1: INTERN_ASSETS.logo1,
        logo2: INTERN_ASSETS.logo2,
        ...overrides,
        // Set after `...overrides` so a raw date override is still normalised.
        duration,
    };
}

export function buildCustomCertData({ kind, student, course, certificate }) {
    return kind === 'internship'
        ? buildInternCertData({ student, course, certificate })
        : buildStudentCertData({ student, course, certificate });
}

// ---------------------------------------------------------------------------
// High-DPI (3508x2480) Canvas renderers
// ---------------------------------------------------------------------------

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
    });
}

function loadFontSafe(spec) {
    if (!document.fonts?.load) return Promise.resolve(null);
    return document.fonts.load(spec).catch(() => null);
}

/** Draw Student Certificate onto a 3508x2480 canvas. */
export async function drawStudentCertificateCanvas(d) {
    const [bg, strip, logo1, logo2, qr] = await Promise.all([
        loadImage(d.background || STUDENT_ASSETS.background).catch(() => null),
        loadImage(STUDENT_ASSETS.navyStrip).catch(() => null),
        d.showLogos && d.logo1 ? loadImage(d.logo1).catch(() => null) : Promise.resolve(null),
        d.showLogos && d.logo2 ? loadImage(d.logo2).catch(() => null) : Promise.resolve(null),
        d.showQr ? loadImage(STUDENT_ASSETS.qr).catch(() => null) : Promise.resolve(null),
        loadFontSafe('40px "Allison Script"'),
    ]);

    const W = 3508;
    const H = 2480;
    const U = W / 100;
    const heading = d.headingColor || '#0b3d6e';
    const accent = d.accentColor || '#f58220';
    const COND = '"Arial Narrow","Liberation Sans Narrow","DejaVu Sans Condensed",Arial,sans-serif';

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    if (bg) ctx.drawImage(bg, 0, 0, W, H);
    ctx.textBaseline = 'top';

    const fitText = (text, x, y, size, weight, color, align, maxWidth, stretchY, centreY) => {
        if (!text) return;
        let s = size;
        ctx.font = `${weight} ${s}px ${COND}`;
        while (ctx.measureText(text).width > maxWidth && s > size * 0.4) {
            s -= 4;
            ctx.font = `${weight} ${s}px ${COND}`;
        }
        const drawY = centreY ? y - s * 0.36 : y;
        ctx.fillStyle = color;
        ctx.textAlign = align;
        if (stretchY) {
            ctx.save();
            ctx.translate(0, drawY);
            ctx.scale(1, stretchY);
            ctx.fillText(text, x, 0);
            ctx.restore();
        } else {
            ctx.fillText(text, x, drawY);
        }
    };

    fitText(d.institute, 91 * U, 3.3 * U, 3.7 * U, '800', heading, 'right', 78 * U);

    if (d.showSerial && (d.serialLabel || d.serialNumber)) {
        ctx.font = `400 ${1.48 * U}px ${COND}`;
        ctx.fillStyle = '#222';
        ctx.textAlign = 'left';
        const label = `${d.serialLabel || ''} `;
        ctx.fillText(label, 10.3 * U, 7.2 * U);
        const lw = ctx.measureText(label).width;
        ctx.font = `700 ${1.48 * U}px ${COND}`;
        ctx.fillText(d.serialNumber || '', 10.3 * U + lw, 7.2 * U);
        const vw = ctx.measureText(d.serialNumber || '').width;
        ctx.strokeStyle = '#555';
        ctx.lineWidth = 4;
        ctx.setLineDash([10, 8]);
        ctx.beginPath();
        ctx.moveTo(10.3 * U + lw, 7.2 * U + 1.85 * U);
        ctx.lineTo(10.3 * U + lw + vw + 18, 7.2 * U + 1.85 * U);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    fitText(d.poweredBy, 91 * U, 7.1 * U, 1.9 * U, '600', heading, 'right', 55 * U);

    let logoX = 19.8 * U;
    [logo1, logo2].forEach((logo) => {
        if (!logo) return;
        const h = 9.6 * U;
        const w = (h * logo.width) / logo.height;
        ctx.drawImage(logo, logoX, 10.5 * U, w, h);
        logoX += w + 1.6 * U;
    });

    const bx = 46.7 * U;
    const by = 10.7 * U;
    const bw = 46.5 * U;
    const bh = 9.6 * U;
    if (strip) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(bx, by, bw, bh);
        ctx.clip();
        ctx.drawImage(strip, bx, by, bw * 1.16, bh);
        ctx.restore();
    } else {
        ctx.fillStyle = heading;
        ctx.fillRect(bx, by, bw, bh);
    }
    const titleH = 4.65 * 1.02 * 1.18 * U;
    const subH = 2.2 * 1.15 * 1.18 * U;
    const bannerTop = by + (bh - (titleH + subH)) / 2;
    fitText(d.title, bx + bw - 1.4 * U, bannerTop, 4.65 * U, '800', '#ffffff', 'right', bw - 9.4 * U, 1.18);
    fitText(d.subtitle, bx + bw - 1.4 * U, bannerTop + titleH, 2.2 * U, '600', accent, 'right', bw - 9.4 * U, 1.18);

    fitText(d.presentedTo, 50 * U, 23 * U, 1.65 * U, '600', '#111111', 'center', 72 * U);
    fitText(certificateFullName(d), 50 * U, 30 * U, 4.8 * U, '800', d.nameColor || heading, 'center', 72 * U, 0, true);

    const skills = String(d.skills || '').split('\n').map((s) => s.trim()).filter(Boolean);
    if (d.showSkills && skills.length) {
        const cols = skills.length <= 8 ? Math.ceil(skills.length / 2) : 4;
        const size = (skills.length > 12 ? 1.2 : skills.length > 8 ? 1.32 : 1.45) * U;
        ctx.font = `700 ${size}px ${COND}`;
        ctx.fillStyle = '#111';
        ctx.textAlign = 'left';
        const gridX = cols === 3 ? 26 : cols <= 2 ? 33 : 20.5;
        const gridW = cols === 3 ? 52 : cols <= 2 ? 38 : 63.5;
        const colW = (gridW * U) / cols;
        const rows = Math.ceil(skills.length / cols);
        const startY = 38.7 * U - (rows * size + (rows - 1) * 1.2 * U) / 2;
        skills.forEach((s, i) => {
            const x = gridX * U + (i % cols) * colW;
            const y = startY + Math.floor(i / cols) * (size + 1.2 * U);
            ctx.fillText(`• ${s}`, x, y, colW - 10);
        });
    }

    ctx.fillStyle = accent;
    ctx.fillRect(29 * U, 43.76 * U, 42 * U, 0.22 * U);
    ctx.fillStyle = '#0b3d6e';
    [29, 50, 71].forEach((x) => {
        ctx.beginPath();
        ctx.arc(x * U, 43.87 * U, 0.675 * U, 0, Math.PI * 2);
        ctx.fill();
    });

    // Centered description with bold placeholders
    (() => {
        let size = 1.6 * U;
        const maxW = 66 * U;
        const cx = 52 * U;
        let y = 45.3 * U;
        const tokens = [];
        certificateDescriptionParts(d).forEach((part) => {
            part.text.split(/\s+/).filter(Boolean).forEach((word) => {
                tokens.push({ word, bold: part.bold });
            });
        });
        const widthOf = (list) =>
            list.reduce((sum, t) => {
                ctx.font = `${t.bold ? '700' : '400'} ${size}px ${COND}`;
                return sum + ctx.measureText(t.word).width + size * 0.28;
            }, -size * 0.28);
        const wrap = () => {
            const lines = [];
            let line = [];
            tokens.forEach((t) => {
                if (line.length && widthOf(line.concat([t])) > maxW) {
                    lines.push(line);
                    line = [t];
                } else {
                    line.push(t);
                }
            });
            if (line.length) lines.push(line);
            return lines;
        };
        let lines = wrap();
        let guard = 0;
        while (lines.length > 2 && size > 1.1 * U && guard < 30) {
            size *= 0.95;
            lines = wrap();
            guard += 1;
        }
        lines.forEach((l) => {
            let x = cx - widthOf(l) / 2;
            l.forEach((t) => {
                ctx.font = `${t.bold ? '700' : '400'} ${size}px ${COND}`;
                ctx.fillStyle = t.bold ? '#111' : '#222';
                ctx.textAlign = 'left';
                ctx.fillText(t.word, x, y);
                x += ctx.measureText(t.word).width + size * 0.28;
            });
            y += size * 1.36;
        });
    })();

    fitText(d.dateLabel, 25 * U, 57.8 * U, 1.65 * U, '600', heading, 'center', 22 * U);
    ctx.fillStyle = accent;
    ctx.fillRect(14 * U, 60.32 * U, 22 * U, 0.22 * U);
    fitText(d.issueDate, 25 * U, 61.24 * U, 1.2 * U, '400', '#111111', 'center', 22 * U);

    if (qr) {
        const q = 11.2 * U;
        const qx = W / 2 - q / 2;
        const qy = 54.7 * U;
        ctx.fillStyle = '#fff';
        ctx.fillRect(qx, qy, q, q);
        ctx.drawImage(qr, qx + 0.35 * U, qy + 0.35 * U, q - 0.7 * U, q - 0.7 * U);
        ctx.strokeStyle = '#0b3d6e';
        ctx.lineWidth = 0.22 * U;
        ctx.strokeRect(qx, qy, q, q);
        fitText(d.verificationLabel, W / 2, qy + q + 0.55 * U, 0.95 * U, '700', '#111111', 'center', 12.6 * U);
    }

    const sx = 74 * U;
    fitText(d.signatoryName, sx, 57.6 * U, 1.65 * U, '800', heading, 'center', 25 * U);
    fitText(d.signatoryTitle, sx, 59.48 * U, 1.02 * U, '700', heading, 'center', 25 * U);
    ctx.fillStyle = accent;
    ctx.fillRect(61.5 * U, 61.05 * U, 25 * U, 0.22 * U);
    if (d.signatureText && d.signatureText.trim()) {
        ctx.font = `400 ${3.0 * U}px "Allison Script","Segoe Script",cursive`;
        ctx.fillStyle = d.signatureColor || '#008000';
        ctx.textAlign = 'center';
        ctx.save();
        ctx.translate(sx, 60.77 * U);
        ctx.rotate((-4 * Math.PI) / 180);
        ctx.fillText(d.signatureText, 0, 0, 24 * U);
        ctx.restore();
    }

    return canvas;
}

/** Draw Internship Certificate onto a 3508x2480 canvas. */
export async function drawInternCertificateCanvas(d) {
    const [bg, logo1, logo2, banner, qrImg] = await Promise.all([
        loadImage(d.background || INTERN_ASSETS.background).catch(() => null),
        d.showLogos && d.logo1 ? loadImage(d.logo1).catch(() => null) : Promise.resolve(null),
        d.showLogos && d.logo2 ? loadImage(d.logo2).catch(() => null) : Promise.resolve(null),
        loadImage(INTERN_ASSETS.banner).catch(() => null),
        d.showQr ? loadImage(INTERN_ASSETS.qr).catch(() => null) : Promise.resolve(null),
        loadFontSafe('40px "Jaguar jugglers"'),
        loadFontSafe('40px "Poor Richard"'),
        loadFontSafe('40px "Allison Script"'),
    ]);

    const W = 3508;
    const H = 2480;
    const U = W / 100;
    const heading = d.headingColor || '#1c2b39';
    const accent = d.accentColor || '#f58220';
    const COND = '"Arial Narrow", Arial, Helvetica, sans-serif';

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    if (bg) ctx.drawImage(bg, 0, 0, W, H);
    ctx.textBaseline = 'top';

    const fitText = (text, x, y, size, weight, color, align, maxWidth, font, spacing, centreY) => {
        if (!text) return;
        let s = size;
        const setFont = () => {
            ctx.font = `${weight} ${s}px ${font || COND}`;
            try { ctx.letterSpacing = `${spacing || 0}px`; } catch { /* unsupported */ }
        };
        setFont();
        while (ctx.measureText(text).width > maxWidth && s > 8) {
            s *= 0.96;
            setFont();
        }
        const drawY = centreY ? y - s * 0.42 : y;
        ctx.fillStyle = color;
        ctx.textAlign = align;
        ctx.fillText(text, x, drawY);
        try { ctx.letterSpacing = '0px'; } catch { /* unsupported */ }
    };

    if (d.showSerial) {
        ctx.font = `400 ${1.6 * U}px ${COND}`;
        ctx.fillStyle = heading;
        ctx.textAlign = 'left';
        const label = `${d.serialLabel || ''} `;
        ctx.fillText(label, 8.5 * U, 7.4 * U);
        const lw = ctx.measureText(label).width;
        ctx.font = `700 ${1.6 * U}px ${COND}`;
        const val = d.serialNumber || '';
        ctx.fillText(val, 8.5 * U + lw, 7.4 * U);
        const vw = ctx.measureText(val).width;
        ctx.strokeStyle = '#555';
        ctx.lineWidth = 0.16 * U;
        ctx.setLineDash([0.45 * U, 0.3 * U]);
        ctx.beginPath();
        ctx.moveTo(8.5 * U + lw - 0.5 * U, 9.25 * U);
        ctx.lineTo(8.5 * U + lw + vw + 0.5 * U, 9.25 * U);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    if (d.showLogos) {
        const ls = 8.4 * U;
        const gap = 1.4 * U;
        const logos = [logo1, logo2].filter(Boolean);
        const totalW = logos.length * ls + Math.max(0, logos.length - 1) * gap;
        let lx = (W - totalW) / 2;
        logos.forEach((img) => {
            ctx.drawImage(img, lx, 4.6 * U, ls, ls);
            lx += ls + gap;
        });
    }

    // y = CSS `top: 13cqw` + half-leading of `line-height: 1.05` at 6.8cqw
    fitText(d.institute, W / 2, 13.2 * U, 6.8 * U, '400', heading, 'center', 94 * U, `"Jaguar jugglers", ${COND}`, 0.02 * 6.8 * U);
    fitText(d.tagline, W / 2, 19.8 * U, 1.22 * U, '400', accent, 'center', 84 * U, COND, 0.13 * 1.22 * U);

    if (banner) {
        const bw = 40 * U;
        const bh = (bw * banner.height) / banner.width;
        ctx.drawImage(banner, (W - bw) / 2, 23.0 * U, bw, bh);
        fitText(d.title, W / 2, 23.0 * U + bh / 2, 2.35 * U, '800', accent, 'center', 28 * U, COND, 0.05 * 2.35 * U, true);
    } else {
        fitText(d.title, W / 2, 23.5 * U, 2.35 * U, '800', accent, 'center', 60 * U, COND, 0, true);
    }

    fitText(d.presentedTo, W / 2, 30.0 * U, 1.75 * U, '400', heading, 'center', 72 * U, COND, 0.04 * 1.75 * U);
    fitText(certificateFullName(d), W / 2, 37.4 * U, 5.7 * U, '400', d.nameColor || heading, 'center', 76 * U, '"Poor Richard", Georgia, serif', 0, true);
    ctx.fillStyle = accent;
    ctx.fillRect(19 * U, 41.0 * U, 62 * U, 0.14 * U);

    (() => {
        let size = 1.6 * U;
        const maxW = 77 * U;
        const cx = W / 2;
        let y = 42.5 * U;
        const tokens = [];
        certificateDescriptionParts(d).forEach((part) => {
            part.text.split(/\s+/).filter(Boolean).forEach((word) => {
                tokens.push({ word, bold: part.bold });
            });
        });
        const widthOf = (list) =>
            list.reduce((sum, t) => {
                ctx.font = `${t.bold ? '700' : '400'} ${size}px ${COND}`;
                return sum + ctx.measureText(t.word).width + size * 0.28;
            }, -size * 0.28);
        const wrap = () => {
            const lines = [];
            let line = [];
            tokens.forEach((t) => {
                if (line.length && widthOf(line.concat([t])) > maxW) {
                    lines.push(line);
                    line = [t];
                } else {
                    line.push(t);
                }
            });
            if (line.length) lines.push(line);
            return lines;
        };
        let lines = wrap();
        let guard = 0;
        while (lines.length > 3 && guard < 40) {
            size *= 0.94;
            lines = wrap();
            guard += 1;
        }
        lines.forEach((l) => {
            let x = cx - widthOf(l) / 2;
            l.forEach((t) => {
                ctx.font = `${t.bold ? '700' : '400'} ${size}px ${COND}`;
                ctx.fillStyle = t.bold ? '#111' : '#222';
                ctx.textAlign = 'left';
                ctx.fillText(t.word, x, y);
                x += ctx.measureText(t.word).width + size * 0.28;
            });
            y += size * 1.38;
        });
    })();

    fitText(d.dateLabel, 25 * U, 55.2 * U, 1.48 * U, '800', heading, 'center', 19 * U, COND, 0.05 * 1.48 * U);
    ctx.fillStyle = accent;
    ctx.fillRect(15.5 * U, 57.6 * U, 19 * U, 0.14 * U);
    fitText(d.issueDate, 25 * U, 58.45 * U, 1.35 * U, '400', '#111111', 'center', 19 * U);

    if (d.showQr && qrImg) {
        const q = 10.6 * U;
        const qx = W / 2 - q / 2;
        const qy = 51.8 * U;
        ctx.fillStyle = '#fff';
        ctx.fillRect(qx, qy, q, q);
        ctx.drawImage(qrImg, qx + 0.35 * U, qy + 0.35 * U, q - 0.7 * U, q - 0.7 * U);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 0.14 * U;
        ctx.strokeRect(qx, qy, q, q);
        fitText(d.verificationLabel, W / 2, qy + q + 0.55 * U, 0.98 * U, '700', '#111111', 'center', 12.6 * U);
    }

    const sx = 75.5 * U;
    fitText(d.signatoryName, sx, 55.0 * U, 1.7 * U, '800', heading, 'center', 24 * U);
    fitText(d.signatoryTitle, sx, 57.0 * U, 0.98 * U, '700', heading, 'center', 24 * U, COND, 0.05 * 0.98 * U);
    ctx.fillStyle = accent;
    ctx.fillRect(63.5 * U, 58.8 * U, 24 * U, 0.14 * U);
    if (d.signatureText && d.signatureText.trim()) {
        ctx.font = `400 ${3.0 * U}px "Allison Script","Segoe Script",cursive`;
        ctx.fillStyle = d.signatureColor || '#008000';
        ctx.textAlign = 'center';
        ctx.save();
        ctx.translate(sx, 58.4 * U);
        ctx.rotate((-4 * Math.PI) / 180);
        ctx.fillText(d.signatureText, 0, 0, 24 * U);
        ctx.restore();
    }

    return canvas;
}

export async function renderCustomCertificateCanvas(kind, data) {
    return kind === 'internship'
        ? drawInternCertificateCanvas(data)
        : drawStudentCertificateCanvas(data);
}

/**
 * Download the certificate as a true A4 Landscape (297x210mm) PDF —
 * no print dialog, the file saves straight to downloads.
 */
export async function downloadCustomCertificatePdf(kind, data) {
    const canvas = await renderCustomCertificateCanvas(kind, data);
    const imgData = canvas.toDataURL('image/jpeg', 0.94);

    const doc = new jsPDF({
        orientation: 'landscape',
        unit: 'mm',
        format: 'a4',
        compress: true,
    });
    doc.addImage(imgData, 'JPEG', 0, 0, 297, 210, undefined, 'FAST');

    const safeName = certificateFullName(data) || 'student';
    const fileName = `${kind === 'internship' ? 'internship-' : ''}certificate-${safeName
        .replace(/[^\w\- ]+/g, '')
        .trim()
        .replace(/\s+/g, '-')}.pdf`;
    doc.save(fileName);
}

/**
 * Render the 3508x2480 certificate to an A4 Landscape PDF and upload it to
 * Supabase Storage (`lms-uploads/certificates/<userId>/...pdf`).
 */
export async function generateCustomCertificatePdfUrl({ kind, data, userId }) {
    const canvas = await renderCustomCertificateCanvas(kind, data);
    const imgData = canvas.toDataURL('image/jpeg', 0.94);

    const doc = new jsPDF({
        orientation: 'landscape',
        unit: 'mm',
        format: 'a4',
        compress: true,
    });
    doc.addImage(imgData, 'JPEG', 0, 0, 297, 210, undefined, 'FAST');
    const blob = doc.output('blob');

    const safeId = String(userId || 'unknown').replace(/[^\w-]+/g, '_') || 'unknown';
    const path = `certificates/${safeId}/${kind || 'student'}-${Date.now()}.pdf`;
    const { data: uploaded } = await uploadFile(path, blob);
    return uploaded.url;
}
