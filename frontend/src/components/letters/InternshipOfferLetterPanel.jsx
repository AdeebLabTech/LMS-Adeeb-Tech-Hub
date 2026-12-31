import { useState } from 'react';
import { Download, FileText, SlidersHorizontal, Award } from 'lucide-react';
import { useLetterPreview } from '../../letters/useLetterPreview';
import { letterMountToPdf, downloadBlob } from '../../letters/pdf';
import { toMonthsDuration } from '../../utils/duration';
import { ButtonLoader } from '../ui/Loader';

/**
 * Every editable field of the internship offer letter, grouped for the
 * control panel. `full` spans both grid columns, `area` is a textarea,
 * `months` normalises the value to months on blur, `color` is a colour picker.
 */
const SECTIONS = [
    {
        title: 'Letter Content',
        fields: [
            { key: 'letterDate', label: 'Letter Date', date: true },
            { key: 'refNo', label: 'Ref No.' },
            { key: 'letterTitle', label: 'Letter Title', full: true },
            { key: 'candidateName', label: 'Candidate Name' },
            { key: 'position', label: 'Position' },
            // Plain text field — value is auto-filled with the intern's campus
            // city (Bahawalpur / Islamabad) but stays editable.
            { key: 'company', label: 'Company' },
            { key: 'duration', label: 'Duration', months: true },
            { key: 'hoursPerDay', label: 'Hours / Day' },
            { key: 'paymentType', label: 'Payment Type' },
            { key: 'location', label: 'Location' },
            { key: 'acceptanceEmail', label: 'Acceptance Email' },
            // acknowledgeHeading intentionally NOT editable here — the fixed
            // "Acknowledged & accepted by:" line stays as-is (change it only in Letter Pad).
        ],
    },
    // Header & Meta (brand, phone, email, address, NTN, proprietor) is NOT
    // editable here — those come from Letter Pad (Later Paid) and auto-update.
    {
        // Only the CEO / signatory side is editable here — the intern's name,
        // title and date line are auto-filled from the candidate data.
        title: 'Signature Block',
        fields: [
            { key: 'signatoryName', label: 'Signatory Name' },
            { key: 'signatoryTitle', label: 'Signatory Title' },
            { key: 'signatoryCompany', label: 'Signatory Company' },
            { key: 'signatureText', label: 'Signature Text' },
            { key: 'signatureColor', label: 'Signature Color', color: true },
        ],
    },
    // Terms & Conditions (Page 2) is NOT editable here — the admin maintains
    // it in Letter Pad (Later Paid), which applies to every letter.
];

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Letter date "25-Oct-2026" -> native date input value "2026-10-25". */
const dateToPicker = (v) => {
    const s = String(v || '').trim();
    const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
    if (m) {
        const mi = MONTH_ABBR.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
        if (mi >= 0) return `${m[3]}-${String(mi + 1).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
    }
    const d = new Date(s);
    if (s && !Number.isNaN(d.getTime())) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    return '';
};

/** Native date input value "2026-10-25" -> letter date "25-Oct-2026". */
const pickerToShort = (v) => {
    const [y, mo, d] = String(v || '').split('-').map(Number);
    if (!y || !mo || !d) return '';
    return `${String(d).padStart(2, '0')}-${MONTH_ABBR[mo - 1]}-${y}`;
};

const Field = ({ spec, value, onChange }) => (
    <div className="space-y-1.5">
        <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 ml-1">
            {spec.label}
        </label>
        {spec.color ? (
            <div className="flex items-center gap-2 rounded-2xl border border-gray-100 bg-gray-50 px-3 py-1.5">
                <input
                    type="color"
                    value={value || '#008000'}
                    onChange={(e) => onChange(e.target.value)}
                    className="h-8 w-10 cursor-pointer rounded border-0 bg-transparent p-0"
                />
                <input
                    type="text"
                    value={value ?? ''}
                    onChange={(e) => onChange(e.target.value)}
                    className="w-full bg-transparent text-sm font-bold uppercase text-gray-700 outline-none"
                />
            </div>
        ) : spec.date ? (
            <input
                type="date"
                value={dateToPicker(value)}
                onChange={(e) => e.target.value && onChange(pickerToShort(e.target.value))}
                className="w-full rounded-2xl border border-gray-100 bg-gray-50 px-3 py-2.5 text-sm font-bold text-gray-700 outline-none transition-all focus:border-primary focus:bg-white cursor-pointer [color-scheme:light]"
            />
        ) : spec.area ? (
            <textarea
                value={value ?? ''}
                onChange={(e) => onChange(e.target.value)}
                rows={5}
                className="w-full rounded-2xl border border-gray-100 bg-gray-50 px-4 py-3 text-sm font-medium text-gray-700 outline-none transition-all focus:border-primary focus:bg-white"
            />
        ) : (
            <input
                type="text"
                value={value ?? ''}
                onChange={(e) => onChange(e.target.value)}
                onBlur={(e) => spec.months && onChange(toMonthsDuration(e.target.value))}
                className="w-full rounded-2xl border border-gray-100 bg-gray-50 px-4 py-2.5 text-sm font-bold text-gray-700 outline-none transition-all focus:border-primary focus:bg-white"
            />
        )}
    </div>
);

/**
 * Live Internship Offer Letter panel (the original `Exemple` offer letter
 * generator) with full controls: every letter field is editable and the
 * A4 preview updates live. Used inside the Issue modal as the second
 * document choice alongside the certificate itself.
 *
 * Controlled: `data` + `onChange` so the parent keeps the edits and uses
 * them when generating/issuing the PDF.
 */
const InternshipOfferLetterPanel = ({
    data = {},
    onChange,
    onGenerate,
    generating = false,
    generateDisabled = false,
    generateLabel = 'Generate & Issue',
}) => {
    const [busy, setBusy] = useState(false);
    // Every group starts collapsed — click a heading to open it.
    const [openSections, setOpenSections] = useState({});

    const { mountRef, ready, error } = useLetterPreview('internship-offer-letter', data);

    const toggle = (title) => setOpenSections((prev) => ({ ...prev, [title]: !prev[title] }));

    const update = (key, value) => {
        const next = { ...data, [key]: value };
        // Keep the signature block name in sync with the candidate name.
        if (key === 'candidateName' && data.internName === data.candidateName) next.internName = value;
        onChange(next);
    };

    const handleDownload = async () => {
        setBusy(true);
        try {
            const blob = await letterMountToPdf(mountRef.current);
            const name = String(data.candidateName || 'intern').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-');
            downloadBlob(blob, `internship-offer-letter-${name}.pdf`);
        } catch (e) {
            console.error(e);
            window.alert('Offer Letter PDF download nahi hua. Dobara try karein.');
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-900/20 px-4 py-2.5">
                <p className="flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.2em] text-emerald-700 dark:text-emerald-400">
                    <FileText className="h-3.5 w-3.5" />
                    Internship Offer Letter — Live Preview
                </p>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={handleDownload}
                        disabled={busy || !ready}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-white hover:bg-slate-700 disabled:opacity-50 transition-all"
                    >
                        <ButtonLoader isLoading={busy} icon={<Download className="h-3 w-3" />}>
                            Download PDF
                        </ButtonLoader>
                    </button>
                    {onGenerate && (
                        <button
                            type="button"
                            onClick={() => onGenerate(mountRef.current)}
                            disabled={generating || generateDisabled || !ready}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-white hover:bg-primary/90 disabled:opacity-50 transition-all"
                        >
                            <ButtonLoader isLoading={generating} icon={<Award className="h-3 w-3" />}>
                                {generateLabel}
                            </ButtonLoader>
                        </button>
                    )}
                </div>
            </div>

            {/* Controls (left) + live preview (right) */}
            <div className="flex flex-col items-start gap-4 md:flex-row">
                {/* Editable controls — collapsible groups, live preview updates on every change */}
                <div className="w-full shrink-0 rounded-2xl border border-gray-100 bg-white p-4 dark:border-gray-700 dark:bg-gray-900/40 md:w-[300px] lg:w-[360px] xl:w-[380px]">
                    <div className="mb-3 flex items-center justify-between gap-2">
                        <p className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-[0.2em] text-gray-400">
                            <SlidersHorizontal className="h-3.5 w-3.5" />
                            Letter Controls
                        </p>
                        <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">
                            {ready ? 'A4 - ready' : 'Rendering...'}
                        </span>
                    </div>

                    <div className="space-y-3">
                        {SECTIONS.map((section) => {
                            const open = !!openSections[section.title];
                            return (
                                <div key={section.title} className="rounded-2xl border border-gray-100 bg-gray-50/60 p-3">
                                    <button
                                        type="button"
                                        onClick={() => toggle(section.title)}
                                        className="flex w-full items-center justify-between gap-2 text-left"
                                    >
                                        <span className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-500">
                                            {section.title}
                                        </span>
                                        <ChevronGlyph open={open} />
                                    </button>
                                    {open && (
                                        <div className="mt-3 grid grid-cols-1 gap-3">
                                            {section.fields.map((spec) => (
                                                <Field
                                                    key={spec.key}
                                                    spec={spec}
                                                    value={data[spec.key]}
                                                    onChange={(v) => update(spec.key, v)}
                                                />
                                            ))}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>

                {/* Live A4 preview — sticks while the controls scroll */}
                <div className="w-full min-w-0 flex-1 md:sticky md:top-0">
                    {error ? (
                        <div className="rounded-2xl border border-red-100 bg-red-50 p-4 text-xs font-medium text-red-600">
                            Could not render the offer letter: {error.message}
                        </div>
                    ) : (
                        <div className="letter-scope letter-preview overflow-hidden rounded-2xl bg-white shadow-sm">
                            <div className="letter-shell" ref={mountRef} />
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

const ChevronGlyph = ({ open }) => (
    <svg
        viewBox="0 0 24 24"
        className={`h-3.5 w-3.5 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
    >
        <polyline points="6 9 12 15 18 9" />
    </svg>
);

export default InternshipOfferLetterPanel;
