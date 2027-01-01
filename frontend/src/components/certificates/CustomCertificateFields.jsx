import { useState } from 'react';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { formatCertIssueDate } from './renderCustomCertificate';
import { toCertificateDuration } from '../../utils/duration';

/**
 * Editable form fields for the Student & Internship Certificate Generators
 * used inside Admin Panel -> Certificates (Issue / Approve / Edit modals).
 */
const CustomCertificateFields = ({
    kind = 'student',
    data,
    onChange,
    passoutDate,
    onPassoutDateChange,
}) => {
    const [showAdvanced, setShowAdvanced] = useState(false);
    const isIntern = kind === 'internship';

    const update = (field, value) => onChange({ ...data, [field]: value });

    /**
     * Duration must always read as months ("3 Months") — typing a date
     * ("Jan 2025 - Mar 2025" / "2025-03-20") converts it to the real month
     * count measured up to the certificate / passout date.
     */
    const normalizeDuration = (value) =>
        toCertificateDuration(value, { end: passoutDate || data?.issueDate || null }) || '';

    const handleDateChange = (isoDate) => {
        onPassoutDateChange?.(isoDate);
        if (isoDate) {
            onChange({ ...data, issueDate: formatCertIssueDate(`${isoDate}T00:00:00`) });
        }
    };

    const prefixOptions = isIntern ? ['Mr.', 'Ms.', ''] : ['MR.', 'MS.', ''];

    return (
        <div className="space-y-4 rounded-2xl border border-gray-100 bg-white p-4 dark:border-gray-700 dark:bg-gray-900/40">
            <p className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-[0.2em] text-gray-400">
                <SlidersHorizontal className="h-3.5 w-3.5" />
                {isIntern ? 'Internship Controls' : 'Certificate Controls'}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* Prefix */}
                <div className="space-y-1">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">
                        Prefix
                    </label>
                    <select
                        value={data.namePrefix ?? ''}
                        onChange={(e) => update('namePrefix', e.target.value)}
                        className="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 focus:border-primary rounded-xl outline-none font-bold text-sm dark:text-white"
                    >
                        {prefixOptions.map((opt) => (
                            <option key={opt || 'none'} value={opt}>
                                {opt || '(None)'}
                            </option>
                        ))}
                    </select>
                </div>

                {/* Student / Intern Name */}
                <div className="space-y-1">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">
                        {isIntern ? 'Intern Name' : 'Student Name'}
                    </label>
                    <input
                        type="text"
                        value={data.studentName || ''}
                        onChange={(e) => update('studentName', e.target.value)}
                        className="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 focus:border-primary rounded-xl outline-none font-bold text-sm dark:text-white"
                        placeholder={isIntern ? 'Intern full name' : 'Student full name'}
                    />
                </div>

                {/* Serial Number */}
                <div className="space-y-1">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">
                        Serial No.
                    </label>
                    <input
                        type="text"
                        value={data.serialNumber || ''}
                        onChange={(e) => update('serialNumber', e.target.value)}
                        className="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 focus:border-primary rounded-xl outline-none font-mono font-bold text-sm dark:text-white"
                        placeholder={isIntern ? 'ATL-0651' : 'ATH-0364'}
                    />
                </div>

                {/* Duration */}
                <div className="space-y-1">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">
                        Duration
                    </label>
                    <input
                        type="text"
                        value={data.duration || ''}
                        onChange={(e) => update('duration', e.target.value)}
                        onBlur={(e) => update('duration', normalizeDuration(e.target.value))}
                        className="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 focus:border-primary rounded-xl outline-none font-bold text-sm dark:text-white"
                        placeholder={isIntern ? "3 months'" : '3 Months'}
                    />
                </div>

                {/* Course / Internship */}
                <div className="space-y-1 sm:col-span-2">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">
                        {isIntern ? 'Internship Title' : 'Course Title'}
                    </label>
                    <input
                        type="text"
                        value={data.course || ''}
                        onChange={(e) => update('course', e.target.value)}
                        className="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 focus:border-primary rounded-xl outline-none font-bold text-sm dark:text-white"
                        placeholder="Web Development"
                    />
                </div>

                {/* Single Date Picker — updates both Passout Date and Certificate Date (English month) */}
                <div className="space-y-1 sm:col-span-2">
                    <div className="flex items-center justify-between gap-2">
                        <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">
                            Certificate / Passout Date
                        </label>
                        {data.issueDate && (
                            <span className="text-[10px] font-black uppercase tracking-wider text-primary">
                                {data.issueDate}
                            </span>
                        )}
                    </div>
                    <input
                        type="date"
                        value={passoutDate || ''}
                        onChange={(e) => handleDateChange(e.target.value)}
                        className="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 focus:border-primary rounded-xl outline-none font-bold text-sm dark:text-white cursor-pointer [color-scheme:light] dark:[color-scheme:dark]"
                    />
                </div>
            </div>

            {/* Skills list (Student Certificate only) */}
            {!isIntern && (
                <div className="space-y-1">
                    <div className="flex items-center justify-between">
                        <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">
                            Skills List (one per line)
                        </label>
                        <label className="flex items-center gap-1.5 text-[11px] font-bold text-gray-600 dark:text-gray-300 cursor-pointer">
                            <input
                                type="checkbox"
                                checked={Boolean(data.showSkills)}
                                onChange={(e) => update('showSkills', e.target.checked)}
                                className="rounded accent-primary"
                            />
                            Show Skills
                        </label>
                    </div>
                    <textarea
                        rows={3}
                        value={data.skills || ''}
                        onChange={(e) => {
                            const nextSkills = e.target.value;
                            onChange({
                                ...data,
                                skills: nextSkills,
                                showSkills: nextSkills.trim().length > 0 ? data.showSkills || true : false,
                            });
                        }}
                        className="w-full px-3 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 focus:border-primary rounded-xl outline-none font-medium text-sm dark:text-white"
                        placeholder={'Dynamic Website\nStatic Website\nHTML/CSS\nWordPress'}
                    />
                </div>
            )}

            {/* Expandable Customize Section */}
            <div className="rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
                <button
                    type="button"
                    onClick={() => setShowAdvanced((v) => !v)}
                    className="w-full flex items-center justify-between px-3.5 py-2.5 bg-gray-50 dark:bg-gray-800/70 text-xs font-black uppercase tracking-wider text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
                >
                    <span className="flex items-center gap-2">
                        <SlidersHorizontal className="w-3.5 h-3.5 text-primary" />
                        Customize Signature, Colors &amp; Visibility
                    </span>
                    <ChevronDown className={`w-4 h-4 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} />
                </button>

                {showAdvanced && (
                    <div className="p-3.5 space-y-3 bg-white dark:bg-gray-900">
                        <div className="grid grid-cols-1 gap-3">
                            <div>
                                <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1">
                                    Signatory Name
                                </label>
                                <input
                                    type="text"
                                    value={data.signatoryName || ''}
                                    onChange={(e) => update('signatoryName', e.target.value)}
                                    className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-xs font-bold dark:text-white outline-none"
                                />
                            </div>
                            <div>
                                <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1">
                                    Signatory Title
                                </label>
                                <input
                                    type="text"
                                    value={data.signatoryTitle || ''}
                                    onChange={(e) => update('signatoryTitle', e.target.value)}
                                    className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-xs font-bold dark:text-white outline-none"
                                />
                            </div>
                            <div>
                                <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1">
                                    Signature Text
                                </label>
                                <input
                                    type="text"
                                    value={data.signatureText || ''}
                                    onChange={(e) => update('signatureText', e.target.value)}
                                    className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg text-xs font-bold dark:text-white outline-none"
                                />
                            </div>
                        </div>

                        <div className="grid grid-cols-2 gap-3">
                            {[
                                ['headingColor', 'Heading'],
                                ['nameColor', 'Name'],
                                ['accentColor', 'Accent'],
                                ['signatureColor', 'Signature'],
                            ].map(([field, label]) => (
                                <label key={field} className="flex items-center gap-2 text-xs font-bold text-gray-600 dark:text-gray-300">
                                    <input
                                        type="color"
                                        value={data[field] || '#000000'}
                                        onChange={(e) => update(field, e.target.value)}
                                        className="w-8 h-8 rounded border border-gray-300 cursor-pointer bg-white"
                                    />
                                    <span>{label}</span>
                                </label>
                            ))}
                        </div>

                        <div className="flex flex-wrap gap-4 pt-1">
                            {[
                                ['showSerial', 'Show Serial No.'],
                                ['showLogos', 'Show Logos'],
                                ['showQr', 'Show QR Code'],
                            ].map(([field, label]) => (
                                <label key={field} className="flex items-center gap-2 text-xs font-bold text-gray-600 dark:text-gray-300 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={Boolean(data[field])}
                                        onChange={(e) => update(field, e.target.checked)}
                                        className="w-4 h-4 rounded accent-primary"
                                    />
                                    {label}
                                </label>
                            ))}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default CustomCertificateFields;
