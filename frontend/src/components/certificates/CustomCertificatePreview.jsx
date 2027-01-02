import { useEffect, useRef, useState } from 'react';
import { Download, Award } from 'lucide-react';
import './CertificateGenerator.css';
import {
    downloadCustomCertificatePdf,
    renderCustomCertificateCanvas,
} from './renderCustomCertificate';

/**
 * Live A4 Landscape preview rendered by the exact same 3508x2480 Canvas
 * engine (`renderCustomCertificateCanvas`) that generates the downloaded PDF.
 * This guarantees 100% identical fonts, sizes, spacing, QR code, and layout
 * across desktop, laptop, and exported PDFs.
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
    const canvasRef = useRef(null);
    const [exporting, setExporting] = useState(false);
    const [hasRendered, setHasRendered] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const timer = setTimeout(async () => {
            try {
                const offscreen = await renderCustomCertificateCanvas(kind, data);
                if (cancelled) return;
                const target = canvasRef.current;
                if (!target) return;
                if (target.width !== offscreen.width || target.height !== offscreen.height) {
                    target.width = offscreen.width;
                    target.height = offscreen.height;
                }
                const ctx = target.getContext('2d');
                ctx.clearRect(0, 0, target.width, target.height);
                ctx.drawImage(offscreen, 0, 0);
                setHasRendered(true);
            } catch (err) {
                console.error('Certificate preview render failed:', err);
            }
        }, 60);

        return () => {
            cancelled = true;
            clearTimeout(timer);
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

            <div className="relative w-full overflow-hidden rounded-md bg-white shadow-[0_10px_30px_rgba(10,42,74,0.22)] aspect-[297/210]">
                {!hasRendered && (
                    <div className="absolute inset-0 flex items-center justify-center text-xs font-bold uppercase tracking-wider text-gray-400">
                        Rendering preview…
                    </div>
                )}
                <canvas
                    ref={canvasRef}
                    className="block h-full w-full"
                    aria-label={kind === 'internship' ? 'Internship Certificate Preview' : 'Student Certificate Preview'}
                />
            </div>
        </div>
    );
};

export default CustomCertificatePreview;
