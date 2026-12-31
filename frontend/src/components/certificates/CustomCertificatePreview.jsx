import { useEffect, useRef, useState } from 'react';
import { Download, Award } from 'lucide-react';
import './CertificateGenerator.css';
import {
    INTERN_ASSETS,
    STUDENT_ASSETS,
    certificateDescriptionParts,
    certificateFullName,
    downloadCustomCertificatePdf,
} from './renderCustomCertificate';

/** Shrink one-line elements inside `root` until they fit their container width. */
function runAutoFit(root) {
    if (!root) return;
    const nodes = root.querySelectorAll('[data-fit]');
    nodes.forEach((node) => {
        const base = Number(node.dataset.fit) || 2;
        const min = Number(node.dataset.fitMin) || base * 0.4;
        let size = base;
        node.style.fontSize = `${size}cqw`;
        let guard = 0;
        while (node.scrollWidth > node.clientWidth + 1 && size > min && guard < 50) {
            size *= 0.96;
            node.style.fontSize = `${size}cqw`;
            guard += 1;
        }
    });

    const desc = root.querySelector('.cert-desc');
    if (desc && root.clientWidth) {
        const maxLines = root.dataset.certKind === 'internship' ? 3 : 2;
        let dSize = root.dataset.certKind === 'internship' ? 1.6 : 1.6;
        desc.style.fontSize = `${dSize}cqw`;
        let guard = 0;
        while (guard < 40) {
            const lh = parseFloat(getComputedStyle(desc).lineHeight) || root.clientWidth * 0.028;
            if (desc.scrollHeight <= lh * maxLines + 2 || dSize <= 1.05) break;
            dSize *= 0.94;
            desc.style.fontSize = `${dSize}cqw`;
            guard += 1;
        }
    }
}

const DescriptionText = ({ data }) => (
    <>
        {certificateDescriptionParts(data).map((part, idx) =>
            part.bold ? <b key={idx}>{part.text}</b> : <span key={idx}>{part.text}</span>
        )}
    </>
);

const StudentCertificateCanvas = ({ data }) => {
    const heading = data.headingColor || '#0b3d6e';
    const accent = data.accentColor || '#f58220';
    const fullName = certificateFullName(data);
    const skills = String(data.skills || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    const cols = skills.length <= 8 ? Math.max(1, Math.ceil(skills.length / 2)) : 4;
    const skillBaseSize = skills.length > 12 ? 1.2 : skills.length > 8 ? 1.32 : 1.45;
    const gridStyle = {
        gridTemplateColumns: `repeat(${cols}, 1fr)`,
        ...(cols === 3 ? { left: '26cqw', right: '22cqw' } : cols <= 2 ? { left: '33cqw', right: '29cqw' } : {}),
    };

    return (
        <div
            className="certificate"
            style={{
                backgroundImage: `url('${String(data.background || STUDENT_ASSETS.background).replace(/'/g, '')}')`,
                '--accent': accent,
            }}
        >
            <div className="cert-institute" data-fit="3.7" style={{ color: heading }}>
                {data.institute || ''}
            </div>

            {data.showSerial && (data.serialLabel || data.serialNumber) && (
                <div className="cert-serial">
                    {data.serialLabel || ''} <span className="serial-value">{data.serialNumber || ''}</span>
                </div>
            )}

            {data.poweredBy && (
                <div className="cert-powered" data-fit="1.9" style={{ color: heading }}>
                    {data.poweredBy}
                </div>
            )}

            {data.showLogos && (data.logo1 || data.logo2) && (
                <div className="cert-logos">
                    {data.logo1 && <img src={data.logo1} alt="Logo" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
                    {data.logo2 && <img src={data.logo2} alt="Logo" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
                </div>
            )}

            <div className="cert-banner">
                <div className="banner-title" data-fit="4.65">{data.title || ''}</div>
                {data.subtitle && (
                    <div className="banner-subtitle" data-fit="2.2" style={{ color: accent }}>
                        {data.subtitle}
                    </div>
                )}
            </div>

            {data.presentedTo && (
                <div className="cert-presented" data-fit="2.0">{data.presentedTo}</div>
            )}

            <div className="cert-name" data-fit="5.75" style={{ color: data.nameColor || heading }}>
                {fullName}
            </div>

            {data.showSkills && skills.length > 0 && (
                <div className="cert-skills" style={gridStyle}>
                    {skills.map((s, idx) => (
                        <span key={idx} data-fit={skillBaseSize}>{s}</span>
                    ))}
                </div>
            )}

            <div className="cert-divider"><i /><i /><i /></div>

            <div className="cert-desc">
                <DescriptionText data={data} />
            </div>

            <div className="cert-date">
                <div className="date-label" style={{ color: heading }}>{data.dateLabel || ''}</div>
                <div className="date-line" />
                <div className="date-value">{data.issueDate || ''}</div>
            </div>

            {data.showQr && (
                <div className="cert-qr">
                    <img
                        src={STUDENT_ASSETS.qr}
                        alt="Verification QR code"
                        onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                    {data.verificationLabel && (
                        <div className="qr-label" data-fit="0.95">{data.verificationLabel}</div>
                    )}
                </div>
            )}

            <div className="cert-sign">
                <div className="sign-name" data-fit="1.65" style={{ color: heading }}>{data.signatoryName || ''}</div>
                <div className="sign-title" data-fit="1.02" style={{ color: heading }}>{data.signatoryTitle || ''}</div>
                <div className="sign-line" />
                {data.signatureText && data.signatureText.trim() && (
                    <div className="signature" style={{ color: data.signatureColor || '#008000' }}>
                        {data.signatureText}
                    </div>
                )}
            </div>
        </div>
    );
};

const InternCertificateCanvas = ({ data }) => {
    const heading = data.headingColor || '#1c2b39';
    const accent = data.accentColor || '#f58220';
    const fullName = certificateFullName(data);

    return (
        <div
            className="certificate"
            style={{ '--heading': heading, '--accent': accent }}
        >
            <img
                className="cert-bg"
                src={data.background || INTERN_ASSETS.background}
                alt=""
                onError={(e) => { e.currentTarget.style.display = 'none'; }}
            />

            {data.showSerial && (
                <div className="cert-serial">
                    <span>{data.serialLabel || ''} </span>
                    <span className="serial-value">{data.serialNumber || ''}</span>
                </div>
            )}

            {data.showLogos && (
                <div className="cert-logos">
                    {data.logo1 && <img src={data.logo1} alt="Logo" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
                    {data.logo2 && <img src={data.logo2} alt="Logo" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
                </div>
            )}

            <div className="cert-institute" data-fit="6.8" data-fit-min="1" style={{ color: heading }}>
                {data.institute || ''}
            </div>

            <div className="cert-tagline" data-fit="1.22" data-fit-min="0.7" style={{ color: accent }}>
                {data.tagline || ''}
            </div>

            <div className="cert-banner">
                <img
                    src={INTERN_ASSETS.banner}
                    alt=""
                    onError={(e) => { e.currentTarget.style.display = 'none'; }}
                />
                <div className="banner-text" data-fit="2.35" data-fit-min="1" style={{ color: accent }}>
                    {data.title || ''}
                </div>
            </div>

            <div className="cert-presented" data-fit="1.75" data-fit-min="0.9">
                {data.presentedTo || ''}
            </div>

            <div className="cert-name" data-fit="5.7" data-fit-min="1.5" style={{ color: data.nameColor || heading }}>
                {fullName}
            </div>

            <div className="cert-name-line" style={{ background: accent }} />

            <div className="cert-desc">
                <DescriptionText data={data} />
            </div>

            <div className="cert-date">
                <div className="date-label" style={{ color: heading }}>{data.dateLabel || ''}</div>
                <div className="date-line" style={{ background: accent }} />
                <div className="date-value" data-fit="1.35" data-fit-min="0.9">{data.issueDate || ''}</div>
            </div>

            {data.showQr && (
                <div className="cert-qr">
                    <img
                        src={INTERN_ASSETS.qr}
                        alt="QR Code"
                        style={{ borderColor: accent }}
                        onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                    <div className="qr-label" data-fit="0.98" data-fit-min="0.65">{data.verificationLabel || ''}</div>
                </div>
            )}

            <div className="cert-sign">
                <div className="sign-name" data-fit="1.7" data-fit-min="1" style={{ color: heading }}>{data.signatoryName || ''}</div>
                <div className="sign-title" data-fit="0.98" data-fit-min="0.65" style={{ color: heading }}>{data.signatoryTitle || ''}</div>
                <div className="sign-line" style={{ background: accent }} />
                {data.signatureText && data.signatureText.trim() && (
                    <div className="signature" style={{ color: data.signatureColor || '#008000' }}>
                        {data.signatureText}
                    </div>
                )}
            </div>
        </div>
    );
};

/**
 * Live A4 Landscape preview matching the user's `Exemple` certificate generators.
 *   kind = 'student'    -> Student Certificate of Achievement
 *   kind = 'internship' -> Adeeb Technology Hub Internship Certificate
 */
const CustomCertificatePreview = ({
    kind = 'student',
    data,
    className = '',
    onGenerate,
    generating = false,
    generateDisabled = false,
    generateLabel = 'Generate & Issue',
    generatingLabel = 'Issuing…',
}) => {
    const shellRef = useRef(null);
    const [exporting, setExporting] = useState(false);

    useEffect(() => {
        const el = shellRef.current;
        const raf = requestAnimationFrame(() => runAutoFit(el));
        const onResize = () => runAutoFit(el);
        window.addEventListener('resize', onResize);
        let ro;
        if (el && typeof ResizeObserver !== 'undefined') {
            ro = new ResizeObserver(() => runAutoFit(el));
            ro.observe(el);
        }
        if (document.fonts?.ready) {
            document.fonts.ready.then(() => runAutoFit(el)).catch(() => {});
        }
        return () => {
            cancelAnimationFrame(raf);
            window.removeEventListener('resize', onResize);
            ro?.disconnect();
        };
    }, [kind, data]);

    const handleDownloadPdf = async () => {
        setExporting(true);
        try {
            await downloadCustomCertificatePdf(kind, data);
        } catch (err) {
            console.error('PDF download failed:', err);
            window.alert('PDF download nahi hua. Dobara try karein.');
        } finally {
            setExporting(false);
        }
    };

    return (
        <div className={`rounded-2xl border border-gray-200 dark:border-gray-700 bg-gray-100/80 dark:bg-gray-900/60 p-3 sm:p-4 ${className}`}>
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                    <p className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-500 dark:text-gray-400">
                        Live Preview — {kind === 'internship' ? 'Internship Certificate' : 'Student Certificate'} (A4 Landscape)
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={handleDownloadPdf}
                        disabled={exporting}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wider text-white hover:bg-primary/90 disabled:opacity-50 transition-all"
                    >
                        <Download className="h-3 w-3" />
                        {exporting ? 'Generating…' : 'Download PDF'}
                    </button>
                    {onGenerate && (
                        <button
                            type="button"
                            onClick={onGenerate}
                            disabled={generating || generateDisabled}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wider text-white hover:bg-slate-700 disabled:opacity-50 transition-all"
                        >
                            <Award className="h-3 w-3" />
                            {generating ? generatingLabel : generateLabel}
                        </button>
                    )}
                </div>
            </div>

            <div className={kind === 'internship' ? 'intern-cert-scope' : 'student-cert-scope'}>
                <div className="custom-cert-shell" ref={shellRef} data-cert-kind={kind}>
                    {kind === 'internship' ? (
                        <InternCertificateCanvas data={data} />
                    ) : (
                        <StudentCertificateCanvas data={data} />
                    )}
                </div>
            </div>
        </div>
    );
};

export default CustomCertificatePreview;
