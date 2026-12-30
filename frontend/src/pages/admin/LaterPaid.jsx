import { useEffect, useState } from 'react';
import {
    FileText, Save, Printer, Download, CheckCircle, Type, Palette,
} from 'lucide-react';
import Loader, { ButtonLoader } from '../../components/ui/Loader';
import PageHeader from '../../components/shared/PageHeader';
import Reveal from '../../components/shared/Reveal';
import AssignScreenButton from '../../components/admin/AssignScreenButton';
import { LETTER_TYPES, LETTER_LABELS } from '../../letters/index';
import { useLetterPreview } from '../../letters/useLetterPreview';
import { loadLetterDefaults, saveLetterDefaults, DEFAULTS } from '../../letters/letterDefaults';
import { letterMountToPdf, downloadBlob, printLetterWindow } from '../../letters/pdf';

/** Fields that hold (possibly multi-line / HTML) content rather than one value. */
const HTML_FIELDS = ['bodyHtml', 'termsHtml', 'copyHtml', 'footerServices'];

const FIELD_LABELS = {
    bodyHtml: 'Body (HTML)',
    termsHtml: 'Terms (HTML)',
    copyHtml: 'Copy To (HTML)',
    footerServices: 'Footer Services',
    showQr: 'Show QR code',
    logoImage: 'Logo image',
    signatureText: 'Signature text',
    signatureColor: 'Signature colour',
    memberSignatureText: 'Member signature',
    memberSignatureColor: 'Member signature colour',
};

const labelFor = (key) =>
    FIELD_LABELS[key] ||
    key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

const Field = ({ fieldKey, value, onChange }) => {
    const label = labelFor(fieldKey);
    const isHtml = HTML_FIELDS.includes(fieldKey);
    const isColor = fieldKey.endsWith('Color');
    const isBool = typeof value === 'boolean';
    const isMultiline = isHtml || (typeof value === 'string' && value.includes('\n'));

    if (isBool) {
        return (
            <label className="flex items-center gap-3 rounded-2xl border border-gray-100 bg-gray-50 px-4 py-3 cursor-pointer">
                <input
                    type="checkbox"
                    checked={!!value}
                    onChange={(e) => onChange(e.target.checked)}
                    className="h-4 w-4 rounded accent-primary"
                />
                <span className="text-sm font-bold text-gray-700">{label}</span>
            </label>
        );
    }

    if (isColor) {
        return (
            <div className="space-y-1.5">
                <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 ml-1">{label}</label>
                <div className="flex items-center gap-3 rounded-2xl border border-gray-100 bg-gray-50 px-3 py-2.5">
                    <input
                        type="color"
                        value={/^#[0-9a-f]{6}$/i.test(String(value)) ? value : '#008000'}
                        onChange={(e) => onChange(e.target.value)}
                        className="h-8 w-10 cursor-pointer rounded border-0 bg-transparent p-0"
                    />
                    <input
                        type="text"
                        value={value || ''}
                        onChange={(e) => onChange(e.target.value)}
                        className="w-full bg-transparent text-sm font-bold text-gray-700 outline-none"
                    />
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-1.5">
            <label className="block text-[10px] font-black uppercase tracking-widest text-gray-400 ml-1 flex items-center gap-1.5">
                {isHtml && <Type className="h-3 w-3" />}
                {label}
            </label>
            {isMultiline ? (
                <textarea
                    value={value ?? ''}
                    onChange={(e) => onChange(e.target.value)}
                    rows={isHtml ? 6 : 3}
                    className="w-full rounded-2xl border border-gray-100 bg-gray-50 px-4 py-3 text-sm font-medium text-gray-700 outline-none transition-all focus:border-primary focus:bg-white"
                />
            ) : (
                <input
                    type="text"
                    value={value ?? ''}
                    onChange={(e) => onChange(e.target.value)}
                    className="w-full rounded-2xl border border-gray-100 bg-gray-50 px-4 py-3 text-sm font-medium text-gray-700 outline-none transition-all focus:border-primary focus:bg-white"
                />
            )}
        </div>
    );
};

/**
 * "Later Paid" - the Letter Pad.
 *
 * Edits the shared Adeeb letter data (brand, NTN, signature) plus each
 * letter's own fields, with a live A4 preview, PDF download and print.
 * Data is persisted in the `letter_defaults` system setting and falls back to
 * the shipped Exemple defaults.
 */
const LaterPaid = () => {
    const [data, setData] = useState(null);
    const [tab, setTab] = useState(LETTER_TYPES[0]);
    const [isSaving, setIsSaving] = useState(false);
    const [isExporting, setIsExporting] = useState(false);
    const [status, setStatus] = useState(null);

    useEffect(() => {
        let alive = true;
        loadLetterDefaults()
            .then((d) => { if (alive) setData(d); })
            .catch(() => { if (alive) setData(DEFAULTS); });
        return () => { alive = false; };
    }, []);

    const merged = data ? { ...(data.shared || {}), ...((data.letters || {})[tab] || {}) } : null;
    const { mountRef, ready, error } = useLetterPreview(tab, merged);

    const updateShared = (key, value) =>
        setData((d) => ({ ...d, shared: { ...(d.shared || {}), [key]: value } }));

    const updateLetter = (key, value) =>
        setData((d) => ({
            ...d,
            letters: {
                ...(d.letters || {}),
                [tab]: { ...((d.letters || {})[tab] || {}), [key]: value },
            },
        }));

    const handleSave = async () => {
        setIsSaving(true);
        setStatus(null);
        try {
            await saveLetterDefaults(data);
            setStatus({ ok: true, text: 'Letter Pad saved.' });
        } catch (e) {
            setStatus({ ok: false, text: e.response?.data?.message || e.message || 'Save failed' });
        } finally {
            setIsSaving(false);
        }
    };

    const handleDownload = async () => {
        setIsExporting(true);
        setStatus(null);
        try {
            const blob = await letterMountToPdf(mountRef.current);
            downloadBlob(blob, `adeeb-${tab}.pdf`);
            setStatus({ ok: true, text: 'PDF downloaded.' });
        } catch (e) {
            console.error(e);
            setStatus({ ok: false, text: e.message || 'Could not build the PDF' });
        } finally {
            setIsExporting(false);
        }
    };

    if (!data) return <Loader message="Loading Letter Pad..." />;

    const sharedKeys = Object.keys(data.shared || {});
    const letterKeys = Object.keys((data.letters || {})[tab] || {});

    return (
        <div className="space-y-6">
            <PageHeader
                title="Later Paid"
                subtitle="Letter Pad - edit, preview, download and print every Adeeb letter from one screen."
                icon={FileText}
                actions={<AssignScreenButton screenId="letter_pad" />}
            />

            {/* Letter tabs */}
            <Reveal delay={0.05}>
                <div className="flex flex-wrap gap-2 rounded-2xl border border-gray-100 bg-white p-1.5 shadow-sm">
                    {LETTER_TYPES.map((type) => (
                        <button
                            key={type}
                            onClick={() => setTab(type)}
                            className={`flex-1 sm:flex-none px-4 py-3 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all ${
                                tab === type
                                    ? 'bg-primary text-white shadow-lg shadow-primary/20'
                                    : 'text-gray-500 hover:text-gray-700 hover:bg-gray-50'
                            }`}
                        >
                            {LETTER_LABELS[type]}
                        </button>
                    ))}
                </div>
            </Reveal>

            {status && (
                <div
                    className={`flex items-center gap-2 rounded-2xl border px-4 py-3 text-xs font-bold ${
                        status.ok
                            ? 'border-primary/20 bg-primary/5 text-primary'
                            : 'border-red-100 bg-red-50 text-red-600'
                    }`}
                >
                    <CheckCircle className="h-4 w-4" />
                    {status.text}
                </div>
            )}

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                {/* Editors */}
                <Reveal delay={0.1}>
                    <div className="space-y-5">
                        <div className="rounded-[2rem] border border-gray-100 bg-white p-4 sm:p-6 shadow-sm">
                            <p className="text-[10px] font-black uppercase tracking-[0.25em] text-primary">Shared</p>
                            <h3 className="mb-4 text-lg font-black text-gray-900">Brand &amp; Signatory</h3>
                            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                                {sharedKeys.map((key) => (
                                    <Field
                                        key={key}
                                        fieldKey={key}
                                        value={data.shared[key]}
                                        onChange={(v) => updateShared(key, v)}
                                    />
                                ))}
                            </div>
                        </div>

                        <div className="rounded-[2rem] border border-gray-100 bg-white p-4 sm:p-6 shadow-sm">
                            <p className="text-[10px] font-black uppercase tracking-[0.25em] text-primary">Letter</p>
                            <h3 className="mb-4 text-lg font-black text-gray-900">{LETTER_LABELS[tab]}</h3>
                            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                                {letterKeys.map((key) => (
                                    <div key={key} className={key === 'bodyHtml' || key === 'termsHtml' || key === 'copyHtml' ? 'sm:col-span-2' : ''}>
                                        <Field
                                            fieldKey={key}
                                            value={data.letters[tab][key]}
                                            onChange={(v) => updateLetter(key, v)}
                                        />
                                    </div>
                                ))}
                            </div>
                        </div>

                        <div className="flex flex-wrap gap-3">
                            <button
                                onClick={handleSave}
                                disabled={isSaving}
                                className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-2xl bg-primary px-6 py-3.5 text-[10px] font-black uppercase tracking-widest text-white shadow-lg shadow-primary/20 transition-all active:scale-[0.98] disabled:opacity-50"
                            >
                                <ButtonLoader isLoading={isSaving} icon={<Save className="h-4 w-4" />}>
                                    Save Letter Pad
                                </ButtonLoader>
                            </button>
                            <button
                                onClick={handleDownload}
                                disabled={isExporting || !ready}
                                className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-2xl border border-gray-200 bg-white px-6 py-3.5 text-[10px] font-black uppercase tracking-widest text-gray-600 transition-all hover:border-primary hover:text-primary disabled:opacity-50"
                            >
                                <ButtonLoader isLoading={isExporting} icon={<Download className="h-4 w-4" />}>
                                    Download PDF
                                </ButtonLoader>
                            </button>
                            <button
                                onClick={() => printLetterWindow(tab, mountRef.current)}
                                disabled={!ready}
                                className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 rounded-2xl border border-gray-200 bg-white px-6 py-3.5 text-[10px] font-black uppercase tracking-widest text-gray-600 transition-all hover:border-primary hover:text-primary disabled:opacity-50"
                            >
                                <Printer className="h-4 w-4" />
                                Print
                            </button>
                        </div>
                    </div>
                </Reveal>

                {/* Preview */}
                <Reveal delay={0.15}>
                    <div className="lg:sticky lg:top-6">
                        <div className="rounded-[2rem] border border-gray-100 bg-white p-4 sm:p-6 shadow-sm">
                            <div className="mb-3 flex items-center justify-between gap-2">
                                <p className="flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.25em] text-gray-400">
                                    <Palette className="h-3 w-3" /> Preview
                                </p>
                                <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">
                                    {ready ? 'A4 - ready' : 'Rendering...'}
                                </span>
                            </div>

                            {error ? (
                                <div className="rounded-2xl border border-red-100 bg-red-50 p-4 text-xs font-medium text-red-600">
                                    Could not render this letter: {error.message}
                                </div>
                            ) : (
                                <div className="letter-scope letter-preview overflow-hidden rounded-2xl bg-white shadow-sm">
                                    <div className="letter-shell" ref={mountRef} />
                                </div>
                            )}
                        </div>
                    </div>
                </Reveal>
            </div>
        </div>
    );
};

export default LaterPaid;
