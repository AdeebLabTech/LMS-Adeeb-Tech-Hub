import DEFAULTS from './defaults.json';
import { LETTER_LABELS } from './index';
import { toMonthsDuration, toCertificateDuration, monthsCountText } from '../utils/duration';

/**
 * Maps the three auto-generated certificate types onto the Adeeb letter
 * templates and builds the renderer data from an LMS user + course.
 *
 *   student    -> letter-head (generated "Certificate of Completion" body)
 *   internship -> letter-head (default) or internship-offer-letter (admin pick)
 *   teacher    -> techer-experience-letter
 */

export const CERT_TYPES = {
    student: {
        id: 'student',
        label: 'Student Certificate',
        templates: ['letter-head'],
        defaultTemplate: 'letter-head',
        title: 'CERTIFICATE OF COMPLETION',
    },
    internship: {
        id: 'internship',
        label: 'Internship Certificate',
        templates: ['letter-head', 'internship-offer-letter'],
        defaultTemplate: 'letter-head',
        title: 'INTERNSHIP COMPLETION CERTIFICATE',
        // What the admin sees in the "Letter Template" dropdown for interns.
        templateLabels: {
            'letter-head': 'Internship Certificate',
            'internship-offer-letter': 'Offer Letter',
        },
    },
    teacher: {
        id: 'teacher',
        label: 'Teacher Job Experience',
        templates: ['job-offer-letter', 'techer-experience-letter'],
        defaultTemplate: 'techer-experience-letter',
        title: 'EXPERIENCE LETTER',
        templateLabels: {
            'job-offer-letter': 'Job Offer Letter',
            'techer-experience-letter': 'Experience Letter',
        },
    },
};

/** The certificate type is decided by the user's role - never asked for. */
export function certTypeForRole(role) {
    if (role === 'teacher') return 'teacher';
    if (role === 'intern') return 'internship';
    return 'student';
}

export function defaultTemplateFor(certType) {
    return CERT_TYPES[certType]?.defaultTemplate || 'letter-head';
}

/** Dropdown label for a template, preferring the cert type's own wording. */
export function templateLabelFor(certType, template) {
    return CERT_TYPES[certType]?.templateLabels?.[template] || LETTER_LABELS[template] || template;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const toDate = (value) => {
    if (!value) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    // Date-only strings are parsed as local days (new Date('YYYY-MM-DD') is UTC).
    const iso = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
};

/** "Oct 05, 2026" - used by the letter-head / job offer templates. */
export function fmtLong(value) {
    const d = toDate(value) || new Date();
    return `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, '0')}, ${d.getFullYear()}`;
}

/** "25-Oct-2026" - used by the experience / internship templates. */
export function fmtShort(value) {
    const d = toDate(value) || new Date();
    return `${String(d.getDate()).padStart(2, '0')}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;
}

const esc = (value) =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

/** Split an admin-entered duration like "Jan 2024 - Dec 2024" into two dates. */
function parseDurationRange(duration) {
    const raw = String(duration || '').trim();
    if (!raw) return null;
    const parts = raw.split(/\s*[-–—]\s*/).filter(Boolean);
    if (parts.length !== 2) return null;
    return { from: parts[0], to: parts[1] };
}

function certificateNo(certificate, user) {
    return String(certificate?.rollNo || user?.rollNo || '').trim();
}

function durationOf(certificate, course) {
    return toMonthsDuration(String(certificate?.duration || course?.duration || '').trim());
}

/**
 * Campus city of the person/course this letter is for: "Bahawalpur" or
 * "Islamabad" — whichever appears first in the user / certificate / course
 * fields. Used to auto-fill the company line ("Adeeb Technology Hub <city>").
 */
function campusCityOf(...sources) {
    for (const src of sources) {
        const m = String(src || '').match(/bahawalpur|islamabad/i);
        if (m) return m[0].charAt(0).toUpperCase() + m[0].slice(1).toLowerCase();
    }
    return '';
}

/**
 * Default company line for the Job Offer Letter: the Letter Pad signatory
 * company plus both campus cities ("Adeeb Technology Hub, Bahawalpur &
 * Islamabad") unless a city is already part of it.
 */
export function defaultCampusCompany(defaults = DEFAULTS) {
    const base = String({ ...((defaults && defaults.shared) || {}) }.signatoryCompany || '').trim()
        || 'Adeeb Technology Hub';
    return /(bahawalpur|islamabad)/i.test(base) ? base : `${base}, Bahawalpur & Islamabad`;
}

function studentBody({ name, rollNo, courseTitle, duration, issueDate }) {
    return [
        `<p>This is to certify that <b>${esc(name)}</b> bearing Roll No. <b>${esc(rollNo)}</b> has successfully completed the course <b>${esc(courseTitle)}</b> at Adeeb Technology Hub and has satisfied all requirements of the programme, including attendance, coursework and final assessment.</p>`,
        `<p><b>Course:</b> ${esc(courseTitle)}<br><b>Duration:</b> ${esc(duration || '—')}<br><b>Certificate No.:</b> ${esc(rollNo)}<br><b>Date of Issue:</b> ${esc(issueDate)}</p>`,
        `<p>We wish ${esc(name)} continued success in all future endeavours.</p>`,
    ].join('');
}

function internshipBody({ name, rollNo, courseTitle, duration, issueDate }) {
    return [
        `<p>This is to certify that <b>${esc(name)}</b> bearing Roll No. <b>${esc(rollNo)}</b> successfully completed the internship programme <b>${esc(courseTitle)}</b> with Adeeb Technology Hub.</p>`,
        `<p>During the internship the trainee demonstrated satisfactory performance, professional conduct and a sound understanding of the assigned responsibilities.</p>`,
        `<p><b>Internship:</b> ${esc(courseTitle)}<br><b>Duration:</b> ${esc(duration || '—')}<br><b>Certificate No.:</b> ${esc(rollNo)}<br><b>Date of Issue:</b> ${esc(issueDate)}</p>`,
    ].join('');
}

/**
 * Build the data object for `renderLetter(template, data, mount)`.
 *
 * @param {object} p
 * @param {'student'|'internship'|'teacher'} p.certType
 * @param {string} p.template     one of CERT_TYPES[certType].templates
 * @param {object} p.user         LMS user (name, rollNo, role, specialization...)
 * @param {object} [p.course]     course the certificate belongs to
 * @param {object} [p.certificate]existing certificate row (edit / regenerate)
 * @param {object} [p.defaults]   letter defaults (Letter Pad overrides)
 */
export function buildCertificateLetterData({
    certType,
    template,
    user = {},
    course = {},
    certificate = {},
    defaults = DEFAULTS,
} = {}) {
    const shared = { ...(defaults.shared || {}) };
    const base = { ...((defaults.letters || {})[template] || {}) };
    const name = user.name || '';
    const rollNo = certificateNo(certificate, user);
    const duration = durationOf(certificate, course);
    const today = new Date();
    const typeMeta = CERT_TYPES[certType] || CERT_TYPES.student;

    if (template === 'internship-offer-letter') {
        const courseTitle = course.title || course.name || certificate.skills || '';
        return {
            ...shared,
            ...base,
            letterTitle: base.letterTitle || 'INTERNSHIP OFFER LETTER',
            candidateName: name,
            position: courseTitle || 'Intern',
            // Company = company + the intern's own campus city, auto-detected
            // (Bahawalpur / Islamabad) from the user's registered campus.
            company: (() => {
                const companyBase = shared.signatoryCompany || 'Adeeb Technology Hub';
                const city = campusCityOf(
                    user.campusCity, user.cityToAttend, user.city, user.location,
                    certificate.campusCity, certificate.location,
                    course.location, course.city,
                );
                if (!city || companyBase.toLowerCase().includes(city.toLowerCase())) return companyBase;
                return `${companyBase} ${city}`;
            })(),
            duration: duration || '3 Months',
            hoursPerDay: base.hoursPerDay || '3 Hours/Day',
            paymentType: base.paymentType || 'Unpaid',
            location: (() => {
                const city = campusCityOf(
                    user.campusCity, user.cityToAttend, user.city, user.location,
                    certificate.campusCity, certificate.location,
                    course.location, course.city,
                );
                if (base.location) {
                    return city ? String(base.location).replace(/bahawalpur|islamabad/i, city) : base.location;
                }
                return `Adeeb Technology Hub, ${city || 'Bahawalpur'}`;
            })(),
            acceptanceEmail: shared.email || base.acceptanceEmail || '',
            letterDate: fmtShort(today),
            refNo: rollNo,
            // Fixed line above the signature block — always the classic text
            // unless the admin overrides it in Letter Pad.
            acknowledgeHeading: base.acknowledgeHeading || 'Acknowledged & accepted by:',
            internName: name,
            internTitle: `Intern – (${courseTitle || 'Trainee'})`,
            internDateLabel: base.internDateLabel || 'Date:',
        };
    }

    if (template === 'job-offer-letter') {
        const position = certificate.skills || user.specialization || 'Instructor';
        const range = parseDurationRange(duration);
        const startDate = certificate.startDate ? fmtShort(certificate.startDate) : (range ? range.from : fmtShort(certificate.passoutDate || user.createdAt || today));
        const endDate = certificate.endDate ? fmtShort(certificate.endDate) : (range ? range.to : fmtShort(today));
        const customResp = String(certificate.responsibilities || '').trim();
        return {
            ...shared,
            ...base,
            letterTitle: certificate.letterTitle || base.letterTitle || 'JOB OFFER LETTER',
            candidateName: name,
            candidateAddress: base.candidateAddress || user.address || user.city || user.location || '',
            position,
            company: String(certificate.company || '').trim() || defaultCampusCompany(defaults),
            ...(customResp ? { responsibilities: customResp } : {}),
            duration: duration || '6 Months',
            startDate,
            endDate,
            workArrangement: String(certificate.workArrangement || '').trim()
                || String(base.workArrangement || '').trim().replace(/\s+and\s+/gi, ', ')
                || 'Remote, Full-time',
            acceptBy: certificate.acceptBy
                ? fmtLong(certificate.acceptBy)
                : (base.acceptBy || fmtLong(today)),
            letterDate: certificate.letterDate ? fmtShort(certificate.letterDate) : fmtShort(today),
            refNo: rollNo,
        };
    }

    if (template === 'techer-experience-letter') {
        const courses = Array.isArray(certificate.selectedCourses)
            ? [...new Set(certificate.selectedCourses.filter(Boolean))]
            : [];
        const range = parseDurationRange(duration);
        const fallbackFrom = certificate.startDate ? fmtShort(certificate.startDate) : fmtShort(user.createdAt || today);
        const fallbackTo = certificate.endDate ? fmtShort(certificate.endDate) : fmtShort(certificate.passoutDate || certificate.issuedAt || today);
        const designation = certificate.skills || user.specialization || 'Instructor';
        const customResp = String(certificate.responsibilities || '').trim();
        return {
            ...shared,
            ...base,
            letterTitle: certificate.letterTitle || base.letterTitle || typeMeta.title,
            employeeName: name,
            company: String(certificate.company || '').trim() || defaultCampusCompany(defaults),
            designation,
            joiningDate: certificate.startDate ? fmtShort(certificate.startDate) : (range ? range.from : fallbackFrom),
            endingDate: certificate.endDate ? fmtShort(certificate.endDate) : (range ? range.to : fallbackTo),
            workMode: base.workMode || 'Remote',
            employmentType: base.employmentType || 'Full-time',
            responsibilities: customResp
                || (courses.length
                    ? `Training and teaching ${courses.join(', ')}.`
                    : (certificate.skills ? `Training and teaching ${certificate.skills}.` : 'Training, mentoring and assessing students.')),
            // Printed "Date:" follows the admin's Passout Date (the date the
            // teacher is allowed to see the letter on).
            letterDate: certificate.passoutDate
                ? fmtShort(certificate.passoutDate)
                : (certificate.letterDate ? fmtShort(certificate.letterDate) : fmtShort(today)),
            refNo: rollNo,
        };
    }

    // letter-head (student + internship certificates)
    const courseTitle = course.title || course.name || certificate.skills || '';
    const issueDate = fmtLong(today);
    // The certificate must never print a date where the duration belongs:
    // "Jan 2025 - Mar 2025" / "2025-03-20" -> the real month count.
    const bodyDuration = toCertificateDuration(certificate?.duration ?? course?.duration, {
        start: user.createdAt ?? null,
        end: certificate?.passoutDate ?? certificate?.issuedAt ?? null,
    }) || monthsCountText(course?.durationMonths) || '';
    const body = certType === 'internship'
        ? internshipBody({ name, rollNo, courseTitle, duration: bodyDuration, issueDate })
        : studentBody({ name, rollNo, courseTitle, duration: bodyDuration, issueDate });

    return {
        ...shared,
        ...base,
        letterTitle: typeMeta.title,
        letterDate: issueDate,
        refNo: rollNo,
        bodyHtml: body,
    };
}

export { DEFAULTS };
