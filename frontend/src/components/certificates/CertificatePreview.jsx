import { AlertTriangle } from 'lucide-react';
import { useLetterPreview } from '../../letters/useLetterPreview';
import { buildCertificateLetterData } from '../../letters/certificateTemplates';
import { DEFAULTS } from '../../letters/letterDefaults';

/**
 * Live A4 preview of the certificate that will be generated.
 *
 * `certType` decides the wording (student / internship / teacher) and
 * `template` is the Adeeb letter layout it is drawn on - both are picked
 * automatically from the user's role, with the internship template left as an
 * admin choice.
 */
const CertificatePreview = ({
    certType,
    template,
    user = {},
    course = {},
    certificate = null,
    defaults = DEFAULTS,
    className = '',
}) => {
    const data = buildCertificateLetterData({ certType, template, user, course, certificate, defaults });
    const { mountRef, ready, error } = useLetterPreview(template, data);

    return (
        <div className={`rounded-2xl border border-gray-100 bg-gray-100/70 p-3 sm:p-4 ${className}`}>
            <div className="mb-2 flex items-center justify-between gap-2">
                <p className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-400">Live Preview</p>
                <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">
                    {ready ? 'A4' : 'Rendering...'}
                </span>
            </div>

            {error ? (
                <div className="flex items-start gap-2 rounded-xl border border-red-100 bg-red-50 p-3 text-xs font-medium text-red-600">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>Preview could not be rendered: {error.message}</span>
                </div>
            ) : (
                <div className="letter-scope letter-preview overflow-hidden rounded-xl bg-white shadow-sm">
                    <div className="letter-shell" ref={mountRef} />
                </div>
            )}
        </div>
    );
};

export default CertificatePreview;
