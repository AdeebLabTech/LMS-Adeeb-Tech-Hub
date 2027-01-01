import { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import { useSelector } from 'react-redux';
import {
    Search, Award, BookOpen, Users, CheckCircle, ChevronDown, ChevronRight, User, XCircle, FileText, ClipboardList, Calendar, Edit2, Trash2, Filter, X
} from 'lucide-react';
import Loader, { ButtonLoader } from '../../components/ui/Loader';
import Badge from '../../components/ui/Badge';
import Modal from '../../components/ui/Modal';
import CertificatePreview from '../../components/certificates/CertificatePreview';
import CustomCertificatePreview from '../../components/certificates/CustomCertificatePreview';
import CustomCertificateFields from '../../components/certificates/CustomCertificateFields';
import {
    buildCustomCertData,
    generateCustomCertificatePdfUrl,
} from '../../components/certificates/renderCustomCertificate';
import { courseAPI, enrollmentAPI, certificateAPI } from '../../services/api';
import {
    CERT_TYPES, certTypeForRole, defaultTemplateFor, buildCertificateLetterData,
} from '../../letters/certificateTemplates';
import { generateCertificatePdfUrl } from '../../letters/generateCertificate';
import { LETTER_LABELS } from '../../letters/index';
import { loadLetterDefaults, DEFAULTS as LETTER_DEFAULTS } from '../../letters/letterDefaults';
import { formatDate } from '../../utils/dateFormatter';
import { toMonthsDuration, toCertificateDuration, monthsCountText } from '../../utils/duration';
import InternshipOfferLetterPanel from '../../components/letters/InternshipOfferLetterPanel';
import AssignScreenButton from '../../components/admin/AssignScreenButton';
import PageHeader from '../../components/shared/PageHeader';
import Reveal from '../../components/shared/Reveal';
import AnimatedNumber from '../../components/ui/AnimatedNumber';


/**
 * Which of the three auto-generated certificates a row holds.
 * Legacy rows have no stored type, so fall back to "no course = teacher"
 * and finally to the holder's role.
 */
const isOfferLetterCert = (certificate) =>
    Boolean(certificate?.isOfferLetter) ||
    certificate?.template === 'internship-offer-letter' ||
    (typeof certificate?.certificateLink === 'string' && /\/offer-letter-/i.test(certificate.certificateLink));

const resolveCertType = (certificate, user) => {
    if (isOfferLetterCert(certificate)) return 'internship';
    if (certificate?.type) return certificate.type;
    if (certificate && !certificate.course) return 'teacher';
    return certTypeForRole(user?.role || user?.type);
};

/**
 * Certificate duration must always read as months ("3 Months") — a stored
 * date ("Jan 2025 - Mar 2025" / "2025-03-20") is converted into the real
 * month count. Returns '' when there is no date context to measure against.
 */
const certDurationMonths = (value, end) => toCertificateDuration(value, { end: end || null }) || '';

/** Course duration for a certificate: stored value -> durationMonths -> 3 Months. */
const courseDurationText = (course, end) =>
    certDurationMonths(course?.duration, end)
    || monthsCountText(course?.durationMonths)
    || '3 Months';

const CertificateManagement = () => {
    const { user } = useSelector((state) => state.auth);
    const [searchQuery, setSearchQuery] = useState('');
    const [selectedCities, setSelectedCities] = useState([]); // Array of strings
    const [enrollmentStatusFilter, setEnrollmentStatusFilter] = useState('all'); // 'all', 'active', 'completed'
    const [minVerifiedChallans, setMinVerifiedChallans] = useState(0); // 0 = all, N = N or more
    const [certificateStartDate, setCertificateStartDate] = useState('');
    const [certificateEndDate, setCertificateEndDate] = useState('');
    const [expandedCourses, setExpandedCourses] = useState([]);

    // Helper to get local date string YYYY-MM-DD
    const getLocalDateString = (date) => {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    };
    /**
     * Months a certificate should show:
     *  1. one month per VERIFIED fee challan (the certificate rule)
     *  2. an explicit month value
     *  3. the real months the student took (start -> passout date)
     * Never returns a date like "Jan 2025 - Mar 2025".
     */
    const resolveDurationFor = async (student, course, passoutDate, preferred, options = {}) => {
        try {
            const resolved = await certificateAPI.resolveDuration({
                userId: student?._id || student?.id || null,
                courseId: course?._id || course?.id || null,
                passoutDate,
                preferred: preferred || course?.duration || '',
                useVerifiedChallans: options.useVerifiedChallans !== false,
            });
            if (resolved) return resolved;
        } catch (error) {
            console.warn('⚠️ [CERT] Could not resolve completion duration:', error);
        }
        return courseDurationText(course, passoutDate);
    };

    const [confirmModal, setConfirmModal] = useState({ open: false, student: null, course: null, request: null });
    const [editCertModal, setEditCertModal] = useState({ open: false, certificate: null, student: null, course: null });
    const [courses, setCourses] = useState([]);
    const [teachers, setTeachers] = useState([]);
    const [requests, setRequests] = useState([]);
    const [platformCounts, setPlatformCounts] = useState({ students: 0, teachers: 0 });
    const [isLoading, setIsLoading] = useState(true);
    const [isIssuing, setIsIssuing] = useState(false);
    const [isGenerating, setIsGenerating] = useState(false);
    // Top-level filter: 'students' | 'interns' | 'teachers'.
    // The active value decides whose data is listed underneath.
    const [activeSection, setActiveSection] = useState('students'); // 'students' | 'interns' | 'teachers'

    // Issue modal document choice: the offer letter (default) or the certificate.
    const [issueDocType, setIssueDocType] = useState('certificate'); // 'offer-letter' | 'certificate'
    // Editable offer-letter data (controlled by InternshipOfferLetterPanel).
    const [issueOfferLetter, setIssueOfferLetter] = useState(null);
    const [editOfferLetter, setEditOfferLetter] = useState(null);
    const [teacherCertModal, setTeacherCertModal] = useState({ open: false, teacher: null });
    const [teacherCertData, setTeacherCertData] = useState({ rollNo: '', skills: '', duration: '', passoutDate: getLocalDateString(new Date()), selectedCourses: [] });
    const [isBackfilling, setIsBackfilling] = useState(false);

    // Letter Pad data (shared brand/signature/NTN defaults) + the template the
    // admin picked for the certificate being generated.
    const [letterDefaults, setLetterDefaults] = useState(LETTER_DEFAULTS);
    const [selectedTemplate, setSelectedTemplate] = useState(defaultTemplateFor('student'));

    // Modal Edit State
    const [editData, setEditData] = useState({
        rollNo: '',
        skills: '',
        duration: '',
        passoutDate: getLocalDateString(new Date())
    });

    // Custom Certificate Generator state (ported from Exemple folder)
    const [issueCustomCert, setIssueCustomCert] = useState(null);
    const [editCustomCert, setEditCustomCert] = useState(null);

    // Edit Certificate State
    const [editCertData, setEditCertData] = useState({
        rollNo: '',
        skills: '',
        duration: '',
        passoutDate: ''
    });

    useEffect(() => {
        fetchAllData();
    }, []);

    // Shared Adeeb letter data (brand, NTN, signature) used by every preview.
    useEffect(() => {
        let alive = true;
        loadLetterDefaults()
            .then((d) => { if (alive) setLetterDefaults(d); })
            .catch(() => { /* built-in defaults already in state */ });
        return () => { alive = false; };
    }, []);

    useEffect(() => {
        const handleDataChanged = () => fetchAllData({ silent: true });
        window.addEventListener('app-data-changed', handleDataChanged);
        return () => window.removeEventListener('app-data-changed', handleDataChanged);
    }, []);

    const fetchAllData = async ({ silent = false } = {}) => {
        if (!silent) setIsLoading(true);
        try {
            console.log('🔄 [CERT] Starting to fetch data...');
            console.log('👤 [CERT] User:', user);

            // Use allSettled so one failing endpoint (e.g. teachers for non-admin users)
            // doesn't blank out the whole page.
            const [requestsResult, coursesResult, teachersResult] = await Promise.allSettled([
                certificateAPI.getRequests(),
                certificateAPI.getCourses(),
                certificateAPI.getTeachers()
            ]);
            const requestsRes = requestsResult.status === 'fulfilled' ? requestsResult.value : null;
            const coursesRes = coursesResult.status === 'fulfilled' ? coursesResult.value : null;
            const teachersRes = teachersResult.status === 'fulfilled' ? teachersResult.value : null;

            console.log('✅ [CERT] Requests Response:', requestsRes);
            console.log('✅ [CERT] Courses Response:', coursesRes);

            const requestsData = requestsRes?.data?.requests || requestsRes?.data || [];
            console.log('📋 [CERT] Requests Data:', requestsData);
            setRequests(requestsData);

            // Handle both direct array and nested structure
            const coursesData = !coursesRes ? []
                : Array.isArray(coursesRes.data)
                    ? coursesRes.data
                    : (coursesRes.data.courses || []);

            console.log('📚 [CERT] Courses Data:', coursesData);

            const formattedCourses = coursesData.map(course => {
                const students = (course.students || []).map(s => ({
                    _id: s._id || s.id,
                    id: s._id || s.id,
                    name: s.name,
                    rollNo: s.rollNo,
                    photo: s.photo,
                    role: s.role,
                    cnic: s.cnic,
                    gender: s.gender,
                    type: s.role === 'intern' ? 'intern' : 'student',
                    enrollmentStatus: s.enrollmentStatus,
                    certificateIssued: s.certificateIssued || false,
                    certificate: s.certificate || null,
                    offerLetterIssued: s.offerLetterIssued || false,
                    offerLetter: s.offerLetter || null,
                    verifiedChallans: s.verifiedChallans || 0
                }));

                return {
                    id: course._id,
                    name: course.title,
                    description: course.description || '',
                    location: course.location || course.city || 'Unknown',
                    city: course.city || course.location || 'Unknown',
                    targetAudience: course.targetAudience || 'students',
                    duration: courseDurationText(course),
                    students: students
                };
            });

            console.log('✅ [CERT] Formatted Courses:', formattedCourses);
            formattedCourses.forEach(c => {
                c.students.forEach(s => {
                    console.log(`  👤 ${s.name}: verifiedChallans=${s.verifiedChallans}`);
                });
            });
            setCourses(formattedCourses);
            setPlatformCounts({
                students: coursesRes?.data?.totalPlatformStudents || 0,
                teachers: coursesRes?.data?.totalPlatformTeachers || teachersRes?.data?.teachers?.length || 0
            });
            setTeachers(teachersRes?.data?.teachers || []);
        } catch (error) {
            console.error('❌ [CERT] Error fetching data:', error);
            console.error('❌ [CERT] Error Status:', error.response?.status);
            console.error('❌ [CERT] Error Message:', error.response?.data?.message);
            console.error('❌ [CERT] Error Data:', error.response?.data);

            // More specific error messages
            if (error.response?.status === 401) {
                alert('Unauthorized: Your session has expired. Please login again.');
            } else if (error.response?.status === 403) {
                alert('Forbidden: You do not have permission to access this page. Only admins can manage certificates.');
            } else {
                alert(`Error loading certificate data: ${error.response?.data?.message || error.message || 'Unknown error'}`);
            }
        } finally {
            if (!silent) setIsLoading(false);
        }
    };

    const handleOpenApproveModal = async (request) => {
        const certType = certTypeForRole(request.user?.role);
        const passoutDate = getLocalDateString(new Date());
        // Real months the student took — never a date like "Jan 2025 - Mar 2025".
        const duration = await resolveDurationFor(request.user, request.course, passoutDate, request.duration);
        const skills = request.skills || request.course?.title || '';
        setConfirmModal({
            open: true,
            student: request.user,
            course: request.course,
            request: request
        });
        setIssueDocType('certificate');
        setIssueOfferLetter(buildCertificateLetterData({
            certType: 'internship',
            template: 'internship-offer-letter',
            user: request.user || {},
            course: request.course || {},
            certificate: { rollNo: request.user?.rollNo || '', duration, skills },
            defaults: letterDefaults,
        }));
        setSelectedTemplate(certType === 'internship' ? 'custom-internship' : 'custom-student');
        setEditData({
            rollNo: request.user?.rollNo || '',
            skills,
            duration,
            passoutDate
        });
        setIssueCustomCert(buildCustomCertData({
            kind: certType === 'internship' ? 'internship' : 'student',
            student: request.user || {},
            course: request.course || {},
            certificate: {
                rollNo: request.user?.rollNo || '',
                skills,
                duration,
                passoutDate,
            },
        }));
    };

    const handleIssueCertificate = async (mountEl = null) => {
        if (!confirmModal.student || !confirmModal.course) return;
        const liveMount = mountEl && mountEl.nodeType === 1 ? mountEl : null;

        const student = confirmModal.student;
        const course = confirmModal.course;
        const certType = certTypeForRole(student.role || student.type);
        const customKind = certType === 'internship' ? 'internship' : 'student';
        const isOfferLetter = issueDocType === 'offer-letter' && customKind === 'internship';

        // Add confirmation for completion certificates (they mark the course as
        // COMPLETED). Offer Letters issue directly without a confirm popup.
        if (!isOfferLetter) {
            const isApprove = !!confirmModal.request;
            const confirmMessage = isApprove
                ? `Generate the certificate PDF for ${student?.name} and APPROVE this request? This will mark the course as COMPLETED.`
                : `Generate the certificate PDF for ${student?.name} and ISSUE it? This will mark their enrollment as COMPLETED.`;

            if (!window.confirm(confirmMessage)) return;
        }

        setIsIssuing(true);
        try {
            const certData = issueCustomCert || buildCustomCertData({
                kind: customKind,
                student,
                course,
                certificate: {
                    rollNo: editData.rollNo,
                    duration: editData.duration || '',
                    skills: editData.skills,
                    passoutDate: editData.passoutDate,
                },
            });

            // 1. Render the chosen document -> PDF -> Supabase Storage
            let certificateLink;
            let template;
            if (isOfferLetter) {
                const offerData = issueOfferLetter || buildCertificateLetterData({
                    certType: 'internship',
                    template: 'internship-offer-letter',
                    user: student,
                    course,
                    certificate: {
                        rollNo: editData.rollNo,
                        duration: editData.duration || '',
                        skills: editData.skills,
                    },
                    defaults: letterDefaults,
                });
                certificateLink = await generateCertificatePdfUrl({
                    type: 'internship-offer-letter',
                    data: offerData,
                    userId: student._id || student.id,
                    certType: 'offer-letter',
                    mountEl: liveMount,
                });
                template = 'internship-offer-letter';
            } else {
                certificateLink = await generateCustomCertificatePdfUrl({
                    kind: customKind,
                    data: certData,
                    userId: student._id || student.id,
                });
                template = customKind === 'internship' ? 'custom-internship' : 'custom-student';
            }

            const savedRollNo = editData.rollNo || certData.serialNumber || student.rollNo || '';
            const savedSkills = customKind === 'internship'
                ? (certData.course || course.title || course.name || editData.skills)
                : (certData.skills || certData.course || course.title || course.name || editData.skills);
            const savedDuration = certDurationMonths(certData.duration || editData.duration || course?.duration, editData.passoutDate) || '';

            // 2. Store the generated file against the certificate record
            if (confirmModal.request) {
                await certificateAPI.approveRequest(confirmModal.request._id, {
                    rollNo: savedRollNo,
                    skills: savedSkills,
                    duration: savedDuration,
                    passoutDate: editData.passoutDate,
                    certificateLink,
                    type: certType,
                    template
                });
            } else {
                await certificateAPI.issue({
                    userId: student._id || student.id,
                    courseId: course._id || course.id,
                    rollNo: savedRollNo,
                    skills: savedSkills,
                    duration: savedDuration,
                    passoutDate: editData.passoutDate,
                    certificateLink,
                    type: certType,
                    template
                });
            }
            alert(`${isOfferLetter ? 'Offer Letter' : 'Certificate'} generated and issued successfully!`);
            fetchAllData();
        } catch (error) {
            console.error('Error issuing certificate:', error);
            alert(error.response?.data?.message || error.message || 'Failed to generate certificate');
        } finally {
            setIsIssuing(false);
            setConfirmModal({ open: false, student: null, course: null, request: null });
            setIssueCustomCert(null);
            setIssueOfferLetter(null);
            setIssueDocType('certificate');
        }
    };

    const handleRejectRequest = async (id) => {
        if (!window.confirm('Are you sure you want to reject this request?')) return;
        try {
            await certificateAPI.rejectRequest(id);
            fetchAllData();
        } catch (error) {
            console.error('Error rejecting request:', error);
        }
    };

    const handleOpenEditCertModal = async (student, course, targetDoc = null) => {
        const cert = targetDoc || student.certificate || student.offerLetter;
        if (!cert) return;
        const isOffer = isOfferLetterCert(cert);
        const resolvedType = resolveCertType(cert, student);
        const passoutDate = cert?.passoutDate ? getLocalDateString(new Date(cert.passoutDate)) : getLocalDateString(new Date());
        const skills = cert?.skills || course.title || course.name || '';
        // Course certificates always show months; teacher experience letters
        // keep their "Jan 2024 - Dec 2024" range (joining / ending dates).
        const duration = resolvedType === 'teacher'
            ? (cert?.duration || course.duration || '')
            : await resolveDurationFor(student, course, cert?.passoutDate || passoutDate, cert?.duration, {
                useVerifiedChallans: !isOffer,
            });
        const rollNo = cert?.rollNo || student.rollNo || '';

        setEditCertModal({ open: true, certificate: cert, student, course });
        setEditCertData({
            rollNo,
            skills,
            duration,
            passoutDate
        });

        if (isOffer) {
            setSelectedTemplate('internship-offer-letter');
            setEditCustomCert(null);
            setEditOfferLetter(buildCertificateLetterData({
                certType: 'internship',
                template: 'internship-offer-letter',
                user: student,
                course: course || {},
                certificate: { ...cert, rollNo, skills, duration },
                defaults: letterDefaults,
            }));
        } else if (resolvedType !== 'teacher') {
            setSelectedTemplate(resolvedType === 'internship' ? 'custom-internship' : 'custom-student');
            setEditOfferLetter(null);
            setEditCustomCert(buildCustomCertData({
                kind: resolvedType === 'internship' ? 'internship' : 'student',
                student,
                course,
                certificate: { ...cert, rollNo, skills, duration, passoutDate },
            }));
        } else {
            setSelectedTemplate(defaultTemplateFor('teacher'));
            setEditCustomCert(null);
            setEditOfferLetter(null);
        }
    };

    /**
     * Re-render the certificate PDF from the current details and swap the
     * stored file. Uses the Exemple Student/Internship generators for
     * students & interns, and the Experience Letter for teachers.
     */
    const handleRegenerateCertificate = async (mountEl = null) => {
        const cert = editCertModal.certificate;
        const student = editCertModal.student;
        if (!cert || !student) return;
        const liveMount = mountEl && mountEl.nodeType === 1 ? mountEl : null;

        setIsGenerating(true);
        try {
            const isOffer = isOfferLetterCert(cert);
            const certType = resolveCertType(cert, student);
            let certificateLink;
            let updatePayload;

            if (isOffer) {
                const offerData = editOfferLetter || buildCertificateLetterData({
                    certType: 'internship',
                    template: 'internship-offer-letter',
                    user: student,
                    course: editCertModal.course || {},
                    certificate: { ...cert, ...editCertData },
                    defaults: letterDefaults,
                });
                certificateLink = await generateCertificatePdfUrl({
                    type: 'internship-offer-letter',
                    data: offerData,
                    userId: cert.user || student._id || student.id,
                    certType: 'offer-letter',
                    mountEl: liveMount,
                });
                updatePayload = {
                    ...editCertData,
                    rollNo: offerData.refNo || editCertData.rollNo,
                    duration: certDurationMonths(offerData.duration || editCertData.duration, editCertData.passoutDate) || '',
                    skills: offerData.position || editCertData.skills,
                    passoutDate: null,
                    certificateLink,
                    type: 'internship',
                    template: 'internship-offer-letter',
                };
            } else if (certType !== 'teacher') {
                const customKind = certType === 'internship' ? 'internship' : 'student';
                const certData = editCustomCert || buildCustomCertData({
                    kind: customKind,
                    student,
                    course: editCertModal.course || {},
                    certificate: { ...cert, ...editCertData },
                });
                const template = customKind === 'internship' ? 'custom-internship' : 'custom-student';
                certificateLink = await generateCustomCertificatePdfUrl({
                    kind: customKind,
                    data: certData,
                    userId: cert.user || student._id || student.id,
                });
                updatePayload = {
                    ...editCertData,
                    duration: certDurationMonths(certData.duration || editCertData.duration, editCertData.passoutDate) || '',
                    skills: customKind === 'internship'
                        ? (certData.course || editCertData.skills)
                        : (certData.skills || certData.course || editCertData.skills),
                    certificateLink,
                    type: certType,
                    template,
                };
            } else {
                const template = selectedTemplate;
                const letterData = buildCertificateLetterData({
                    certType,
                    template,
                    user: student,
                    course: editCertModal.course || {},
                    certificate: { ...cert, ...editCertData },
                    defaults: letterDefaults,
                });
                certificateLink = await generateCertificatePdfUrl({
                    type: template,
                    data: letterData,
                    userId: cert.user || student._id || student.id,
                    certType,
                });
                updatePayload = { ...editCertData, certificateLink, type: certType, template };
            }

            await certificateAPI.update(cert._id, updatePayload);
            alert(isOffer ? 'Offer Letter regenerated successfully!' : 'Certificate regenerated successfully!');
            fetchAllData();
            setEditCertModal({ open: false, certificate: null, student: null, course: null });
            setEditCustomCert(null);
            setEditOfferLetter(null);
        } catch (error) {
            console.error('Error regenerating certificate:', error);
            alert(error.response?.data?.message || error.message || 'Failed to regenerate certificate');
        } finally {
            setIsGenerating(false);
        }
    };

    const handleOpenIssueModal = async (student, course, docType = null) => {
        const certType = certTypeForRole(student.role || student.type);
        const passoutDate = getLocalDateString(new Date());
        const rollNo = student.rollNo || '';
        const skills = course.title || course.name || '';
        const nextDocType = docType || (certType === 'internship' && !student.offerLetterIssued ? 'offer-letter' : 'certificate');
        // Months = verified fee challans. Offer letters show the planned
        // course duration instead (they are issued at the start).
        const duration = await resolveDurationFor(student, course, passoutDate, '', {
            useVerifiedChallans: nextDocType !== 'offer-letter',
        });
        setConfirmModal({ open: true, student, course });
        setIssueDocType(nextDocType);
        setIssueOfferLetter(buildCertificateLetterData({
            certType: 'internship',
            template: 'internship-offer-letter',
            user: student,
            course,
            certificate: { rollNo, duration, skills },
            defaults: letterDefaults,
        }));
        setSelectedTemplate(certType === 'internship' ? 'custom-internship' : 'custom-student');
        setEditData({ rollNo, skills, duration, passoutDate });
        setIssueCustomCert(buildCustomCertData({
            kind: certType === 'internship' ? 'internship' : 'student',
            student,
            course,
            certificate: { rollNo, skills, duration, passoutDate },
        }));
    };

    const handleDeleteCertificate = async (certificateId, docLabel = 'certificate') => {
        if (!window.confirm(`Are you sure you want to DELETE this ${docLabel}? Once deleted, you will be able to issue it again.`)) return;

        try {
            await certificateAPI.delete(certificateId);
            alert(`${docLabel === 'offer letter' ? 'Offer Letter' : 'Certificate'} deleted successfully!`);
            fetchAllData();
        } catch (error) {
            console.error('Error deleting certificate:', error);
            alert(error.response?.data?.message || 'Failed to delete certificate');
        }
    };

    const handleOpenTeacherCertModal = (teacher) => {
        setTeacherCertModal({ open: true, teacher });
        // Pre-select all assigned courses by default
        const allCourseNames = (teacher.assignedCourses || []).map(c => c.title);
        setSelectedTemplate(defaultTemplateFor('teacher'));
        setTeacherCertData({
            rollNo: '',  // Admin enters the unique number manually
            skills: teacher.specialization || 'Teaching',
            duration: '',
            passoutDate: getLocalDateString(new Date()),
            selectedCourses: allCourseNames
        });
    };

    const handleIssueTeacherCert = async () => {
        if (!teacherCertModal.teacher) return;
        if (!window.confirm(`Generate and issue the experience certificate to ${teacherCertModal.teacher.name}?`)) return;
        setIsIssuing(true);
        try {
            const teacher = teacherCertModal.teacher;
            const certType = 'teacher';
            const template = selectedTemplate;

            const letterData = buildCertificateLetterData({
                certType,
                template,
                user: teacher,
                course: {},
                certificate: {
                    rollNo: teacherCertData.rollNo,
                    skills: teacherCertData.skills,
                    duration: teacherCertData.duration,
                    passoutDate: teacherCertData.passoutDate,
                    selectedCourses: teacherCertData.selectedCourses,
                },
                defaults: letterDefaults,
            });

            const certificateLink = await generateCertificatePdfUrl({
                type: template,
                data: letterData,
                userId: teacher._id,
                certType,
            });

            await certificateAPI.issueTeacher({
                userId: teacher._id,
                rollNo: teacherCertData.rollNo,
                skills: teacherCertData.skills,
                duration: teacherCertData.duration,
                passoutDate: teacherCertData.passoutDate,
                certificateLink,
                type: certType,
                selectedCourses: teacherCertData.selectedCourses
            });
            alert('Teacher certificate generated and issued successfully!');
            fetchAllData();
            setTeacherCertModal({ open: false, teacher: null });
        } catch (error) {
            console.error('Error issuing teacher certificate:', error);
            alert(error.response?.data?.message || error.message || 'Failed to issue certificate');
        } finally {
            setIsIssuing(false);
        }
    };

    const handleBackfillTeacherIds = async () => {
        if (!window.confirm('This will assign unique t0001... IDs to all existing teachers that do not have one. Continue?')) return;
        setIsBackfilling(true);
        try {
            const res = await certificateAPI.backfillTeacherIds();
            alert(res.data.message);
            fetchAllData();
        } catch (error) {
            alert(error.response?.data?.message || 'Failed to backfill teacher IDs');
        } finally {
            setIsBackfilling(false);
        }
    };

    const toggleFilter = (value) => {
        setSelectedCities(prev =>
            prev.includes(value) ? prev.filter(v => v !== value) : [...prev, value]
        );
    };

    const clearFilters = () => {
        setSelectedCities([]);
        setSearchQuery('');
        setCertificateStartDate('');
        setCertificateEndDate('');
        setMinVerifiedChallans(0);
        setEnrollmentStatusFilter('all');
    };

    const matchesChallanFilter = (student) => {
        if (!minVerifiedChallans) return true;
        return (student?.verifiedChallans || 0) >= minVerifiedChallans;
    };

    const isDateRangeActive = !!certificateStartDate || !!certificateEndDate;
    const isCertificateInDateRange = (certificate) => {
        if (!isDateRangeActive) return true;
        if (!certificate?.issuedAt) return false;

        const issuedTime = new Date(certificate.issuedAt).getTime();
        if (Number.isNaN(issuedTime)) return false;

        if (certificateStartDate) {
            const startTime = new Date(`${certificateStartDate}T00:00:00`).getTime();
            if (issuedTime < startTime) return false;
        }

        if (certificateEndDate) {
            const endTime = new Date(`${certificateEndDate}T23:59:59`).getTime();
            if (issuedTime > endTime) return false;
        }

        return true;
    };

    // Whichever top filter is active decides the audience shown underneath.
    const audienceFilter = activeSection === 'interns' ? 'interns' : 'students';

    const filteredCourses = courses.filter(c => {
        const matchesSearch = (c.name || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
            c.students.some(s =>
                (s.name || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
                (s.rollNo || '').includes(searchQuery) ||
                (s.cnic || '').includes(searchQuery)
            );

        const matchesCity = selectedCities.length === 0 || selectedCities.includes(c.city || c.location);
        const matchesType = (c.targetAudience || 'students') === audienceFilter;

        // Filter students by enrollment status
        const filteredStudents = c.students.filter(s => {
            if (!matchesChallanFilter(s)) return false;
            if (!isCertificateInDateRange(s.certificate)) return false;
            if (isDateRangeActive) return s.certificateIssued;
            if (enrollmentStatusFilter === 'all') return true;
            if (enrollmentStatusFilter === 'completed') return s.enrollmentStatus === 'completed' || s.certificateIssued;
            if (enrollmentStatusFilter === 'active') return s.enrollmentStatus !== 'completed' && !s.certificateIssued;
            return true;
        });
        const hasStudents = filteredStudents.length > 0;

        return matchesSearch && matchesCity && matchesType && hasStudents;
    }).map(c => ({
        ...c,
        students: c.students.filter(s => {
            if (!matchesChallanFilter(s)) return false;
            if (!isCertificateInDateRange(s.certificate)) return false;
            if (isDateRangeActive) return s.certificateIssued;
            if (enrollmentStatusFilter === 'all') return true;
            if (enrollmentStatusFilter === 'completed') return s.enrollmentStatus === 'completed' || s.certificateIssued;
            if (enrollmentStatusFilter === 'active') return s.enrollmentStatus !== 'completed' && !s.certificateIssued;
            return true;
        })
    }));

    const filtersActive = searchQuery.trim() !== '' ||
        selectedCities.length > 0 ||
        enrollmentStatusFilter !== 'all' ||
        minVerifiedChallans > 0 ||
        isDateRangeActive;

    useEffect(() => {
        if (filtersActive) {
            setExpandedCourses(filteredCourses.map(c => c.id));
        } else {
            setExpandedCourses([]);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [searchQuery, selectedCities, enrollmentStatusFilter, minVerifiedChallans, certificateStartDate, certificateEndDate]);

    const toggleCourse = (id) => {
        setExpandedCourses(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
    };

    const filteredRequests = requests.filter(r => {
        if (isDateRangeActive) return false;
        const matchesSearch = (r.user?.name || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
            (r.course?.title || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
            (r.user?.cnic || '').includes(searchQuery);

        const matchesCity = selectedCities.length === 0 || selectedCities.includes(r.course?.city || r.course?.location);
        const matchesType = (r.course?.targetAudience || (r.user?.role === 'intern' ? 'interns' : 'students')) === audienceFilter;

        return matchesSearch && matchesCity && matchesType;
    });

    const filteredTeachers = teachers.filter(t => {
        const matchesSearch = !searchQuery ||
            t.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
            t.rollNo?.includes(searchQuery);

        if (!matchesSearch) return false;
        if (isDateRangeActive) return t.certificateIssued && isCertificateInDateRange(t.certificate);
        return true;
    });

    // Calculate unique students and certified students
    const uniqueStudents = new Set();
    const uniqueCertifiedStudents = new Set();
    courses.forEach(c => {
        c.students.forEach(s => {
            const id = s.id || s._id;
            uniqueStudents.add(id);
            if (s.certificateIssued) uniqueCertifiedStudents.add(id);
        });
    });

    const studentsCertifiedCount = uniqueCertifiedStudents.size;
    const studentsPendingCount = uniqueStudents.size - studentsCertifiedCount;

    const teachersCertifiedCount = teachers.filter(t => t.certificateIssued).length;
    const teachersPendingCount = teachers.length - teachersCertifiedCount;

    // Per-audience head-count for the top Students / Interns / Teachers filter.
    const countAudience = (audience) => {
        const ids = new Set();
        courses.forEach(c => {
            if ((c.targetAudience || 'students') !== audience) return;
            c.students.forEach(s => ids.add(s.id || s._id));
        });
        return ids.size;
    };
    const studentsTabCount = countAudience('students');
    const internsTabCount = countAudience('interns');

    if (isLoading) {
        return (
            <Loader message="Loading certificates data..." />
        );
    }

    // Certificate type is derived from the holder's role - never asked for.
    const issueCertType = confirmModal.student
        ? certTypeForRole(confirmModal.student.role || confirmModal.student.type)
        : 'student';

    const editCertType = editCertModal.student
        ? resolveCertType(editCertModal.certificate, editCertModal.student)
        : 'student';

    return (
        <div className="space-y-6">

            {/* Header */}
            <PageHeader
                title="Certificate Management"
                subtitle="Issue, edit, verify and filter student, intern and teacher certificates from one clean dashboard."
                icon={Award}
                actions={<AssignScreenButton screenId="certificate_management" />}
            />

            {/* Stats */}
            <Reveal delay={0.05}>
                <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
                    {[
                        { label: 'Student Assigned', value: studentsCertifiedCount, sub: `${studentsPendingCount} pending`, icon: CheckCircle, color: 'text-primary', bg: 'bg-primary/10' },
                        { label: 'Teacher Assigned', value: teachersCertifiedCount, sub: `${teachersPendingCount} pending`, icon: Users, color: 'text-blue-600 dark:text-blue-400', bg: 'bg-blue-50 dark:bg-blue-500/10' },
                        { label: 'Requests', value: requests.length, sub: 'pending approval', icon: ClipboardList, color: 'text-amber-600 dark:text-amber-400', bg: 'bg-amber-50 dark:bg-amber-500/10' },
                        { label: 'Total People', value: uniqueStudents.size + teachers.length, sub: 'in certificate pool', icon: User, color: 'text-emerald-600 dark:text-emerald-400', bg: 'bg-emerald-50 dark:bg-emerald-500/10' },
                    ].map((stat) => (
                        <div key={stat.label} className="rounded-xl border border-gray-200 bg-white px-3 py-3 dark:border-white/10 dark:bg-[#141418] sm:px-4">
                            <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0">
                                    <p className="truncate text-[11px] font-black uppercase tracking-wider text-gray-500 dark:text-gray-400">{stat.label}</p>
                                    <p className="mt-1 text-xl font-black tabular-nums text-gray-900 dark:text-white sm:text-2xl"><AnimatedNumber value={stat.value} /></p>
                                </div>
                                <div className={`hidden h-10 w-10 shrink-0 items-center justify-center rounded-xl sm:flex ${stat.bg}`}>
                                    <stat.icon className={`w-5 h-5 ${stat.color}`} />
                                </div>
                            </div>
                            <p className="mt-1.5 text-[10px] font-black uppercase tracking-widest text-gray-400 dark:text-gray-500">{stat.sub}</p>
                        </div>
                    ))}
                </div>
            </Reveal>

            {/* Section Toggle — Students | Interns | Teachers */}
            <Reveal delay={0.1}>
                <div className="flex gap-2 bg-white p-1.5 rounded-2xl w-full sm:w-fit border border-gray-100 shadow-sm">
                    {[
                        { id: 'students', label: 'Students', count: studentsTabCount, active: 'bg-primary text-white shadow-lg shadow-primary/20', badge: 'bg-primary/10 text-primary' },
                        { id: 'interns', label: 'Interns', count: internsTabCount, active: 'bg-emerald-600 text-white shadow-lg shadow-emerald-600/20', badge: 'bg-emerald-100 text-emerald-600' },
                        { id: 'teachers', label: 'Teachers', count: teachers.length, active: 'bg-blue-600 text-white shadow-lg shadow-blue-600/20', badge: 'bg-blue-100 text-blue-600' },
                    ].map((tab) => (
                        <button
                            key={tab.id}
                            onClick={() => setActiveSection(tab.id)}
                            className={`flex-1 sm:flex-none px-5 py-3 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all flex items-center justify-center gap-2 ${activeSection === tab.id ? tab.active : 'text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}
                        >
                            {tab.label}
                            {tab.count > 0 && (
                                <span className={`text-[10px] px-2 py-0.5 rounded-full font-black ${activeSection === tab.id ? 'bg-white/20 text-white' : tab.badge}`}>
                                    <AnimatedNumber value={tab.count} />
                                </span>
                            )}
                        </button>
                    ))}
                </div>
            </Reveal>

            {/* ── STUDENTS / INTERNS SECTION ── */}
            {(activeSection === 'students' || activeSection === 'interns') && (<>
                <div className="bg-white rounded-[2rem] p-4 sm:p-6 border border-gray-100 shadow-sm space-y-5">
                    <div className="flex items-center justify-between gap-3">
                        <div>
                            <p className="text-[10px] font-black text-primary uppercase tracking-[0.25em]">Smart Filters</p>
                            <h2 className="text-lg font-black text-gray-900">Find certificates faster</h2>
                        </div>
                        <div className="hidden sm:flex h-11 w-11 rounded-2xl bg-primary/5 text-primary items-center justify-center">
                            <Filter className="w-5 h-5" />
                        </div>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-4">
                        {/* Search */}
                        <div className="flex-1 relative">
                            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
                            <input
                                type="text"
                                placeholder="Search by course, student, roll no, CNIC..."
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                className="w-full pl-12 pr-4 py-3.5 bg-gray-50 border border-transparent focus:border-primary focus:bg-white rounded-2xl transition-all outline-none text-sm font-medium"
                            />
                        </div>

                        {/* Clear Button */}
                        {(selectedCities.length > 0 || searchQuery || isDateRangeActive || minVerifiedChallans > 0 || enrollmentStatusFilter !== 'all') && (
                            <button
                                onClick={clearFilters}
                                className="flex items-center justify-center gap-2 px-4 py-3 text-rose-500 hover:bg-rose-50 rounded-xl transition-all text-sm font-bold uppercase tracking-widest"
                            >
                                <X className="w-4 h-4" />
                                Clear
                            </button>
                        )}
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                        {/* City Filters */}
                        <div className="space-y-2">
                            <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">Location</p>
                            <div className="flex items-center gap-2 bg-gray-50 p-1.5 rounded-2xl">
                                {['Bahawalpur', 'Islamabad'].map((city) => (
                                    <button
                                        key={city}
                                        onClick={() => toggleFilter(city)}
                                        className={`flex-1 px-3 py-2 rounded-xl font-bold text-xs transition-all ${selectedCities.includes(city)
                                            ? 'bg-white text-primary shadow-md border border-primary/10'
                                            : 'text-gray-500 hover:text-gray-700 hover:bg-white/50'
                                            }`}
                                    >
                                        {city}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className="space-y-2">
                            <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">Status</p>
                            <div className="flex items-center gap-2 bg-gray-50 p-1.5 rounded-2xl">
                                {[
                                    { id: 'active', label: 'Active' },
                                    { id: 'completed', label: 'Completed' }
                                ].map((status) => (
                                    <button
                                        key={status.id}
                                        onClick={() => setEnrollmentStatusFilter(status.id)}
                                        className={`flex-1 px-3 py-2 rounded-xl font-bold text-xs transition-all ${enrollmentStatusFilter === status.id
                                            ? 'bg-white text-primary shadow-md border border-primary/10'
                                            : 'text-gray-500 hover:text-gray-700 hover:bg-white/50'
                                            }`}
                                    >
                                        {status.label}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className="space-y-2">
                            <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">Verified Challans</p>
                            <div className="flex items-center gap-2 bg-gray-50 p-1.5 rounded-2xl">
                                {[
                                    { value: 1, label: '1' },
                                    { value: 2, label: '2' },
                                    { value: 3, label: '3+' }
                                ].map((item) => (
                                    <button
                                        key={item.value}
                                        onClick={() => setMinVerifiedChallans(item.value)}
                                        className={`flex-1 px-2 py-2 rounded-xl font-bold text-xs transition-all ${minVerifiedChallans === item.value
                                            ? 'bg-white text-primary shadow-md border border-primary/10'
                                            : 'text-gray-500 hover:text-gray-700 hover:bg-white/50'
                                            }`}
                                    >
                                        {item.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-2">
                            <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">Start Date</p>
                            <input
                                type="date"
                                value={certificateStartDate}
                                onChange={(e) => setCertificateStartDate(e.target.value)}
                                className="w-full px-4 py-3 bg-gray-50 border border-transparent focus:border-primary focus:bg-white rounded-2xl transition-all outline-none text-sm font-bold text-gray-700"
                            />
                        </div>
                        <div className="space-y-2">
                            <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest ml-1">End Date</p>
                            <input
                                type="date"
                                value={certificateEndDate}
                                min={certificateStartDate || undefined}
                                onChange={(e) => setCertificateEndDate(e.target.value)}
                                className="w-full px-4 py-3 bg-gray-50 border border-transparent focus:border-primary focus:bg-white rounded-2xl transition-all outline-none text-sm font-bold text-gray-700"
                            />
                        </div>
                    </div>

                    {isDateRangeActive && (
                        <div className="rounded-2xl bg-primary/5 border border-primary/10 px-4 py-3 text-xs font-bold text-primary">
                            Showing only certificates assigned in selected date range.
                        </div>
                    )}
                </div>

                {/* Pending Requests Section */}
                {filteredRequests.length > 0 && (
                    <div className="space-y-4">
                        <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                            <ClipboardList className="w-5 h-5 text-amber-600" />
                            Pending Requests (<AnimatedNumber value={filteredRequests.length} />)
                        </h2>
                        {filteredRequests.map((request) => (
                            <motion.div
                                key={request._id}
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                className="bg-white rounded-3xl p-5 sm:p-6 border border-amber-100 flex flex-col md:flex-row items-center md:items-start justify-between gap-6 shadow-sm"
                            >
                                <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4 flex-1 text-center sm:text-left">
                                    <div className="w-20 h-20 rounded-2xl bg-gray-100 border border-gray-200 overflow-hidden shrink-0 shadow-inner">
                                        {request.user?.photo ? (
                                            <img src={request.user.photo} alt="" className="w-full h-full object-cover" />
                                        ) : (
                                            <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-gray-50 to-gray-100">
                                                <User className="w-10 h-10 text-gray-300" />
                                            </div>
                                        )}
                                    </div>
                                    <div className="flex-1">
                                        <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 mb-2">
                                            <h3 className="text-xl font-black text-gray-900 uppercase tracking-tighter">{request.user?.name}</h3>
                                            <Badge variant={request.user?.role === 'intern' ? 'warning' : 'info'} size="sm">
                                                {request.user?.role}
                                            </Badge>
                                        </div>
                                        <p className="text-sm text-primary font-black uppercase tracking-tight mb-2">{request.course?.title}</p>
                                        <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 mb-2">
                                            <Badge variant="info" size="xs">
                                                {request.course?.city || request.course?.location || 'Unknown'}
                                            </Badge>
                                            <Badge variant={(request.course?.targetAudience || (request.user?.role === 'intern' ? 'interns' : 'students')) === 'interns' ? 'purple' : 'success'} size="xs">
                                                {(request.course?.targetAudience || (request.user?.role === 'intern' ? 'interns' : 'students')) === 'interns' ? 'Intern' : 'Student'}
                                            </Badge>
                                        </div>
                                        <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Recommended by: {request.teacher?.name}</p>
                                    </div>
                                </div>

                                <div className="flex flex-col w-full md:w-auto items-center md:items-end gap-3 text-center md:text-right">
                                    <div className="text-[11px] font-bold text-gray-500 italic bg-amber-50 p-3 rounded-xl border border-amber-100/50 w-full md:max-w-[250px]">
                                        "{request.notes || 'No teacher notes provided'}"
                                    </div>
                                    <div className="flex flex-col sm:flex-row gap-2 w-full">
                                        <button
                                            onClick={() => handleRejectRequest(request._id)}
                                            className="flex-1 px-4 py-3 text-red-600 hover:bg-red-50 rounded-xl font-black uppercase tracking-widest text-[10px] transition-all flex items-center justify-center gap-2 border border-transparent hover:border-red-100"
                                        >
                                            <XCircle className="w-4 h-4" />
                                            Reject
                                        </button>
                                        <button
                                            onClick={() => handleOpenApproveModal(request)}
                                            className="flex-1 px-6 py-3 bg-primary hover:bg-primary text-white rounded-xl font-black uppercase tracking-widest text-[10px] transition-all shadow-lg shadow-primary/10 flex items-center justify-center gap-2 active:scale-95"
                                        >
                                            <Award className="w-4 h-4" />
                                            Approve & Issue
                                        </button>
                                    </div>
                                </div>
                            </motion.div>
                        ))}
                    </div>
                )}

                {requests.length > 0 && filteredRequests.length === 0 && (
                    <div className="bg-white rounded-2xl p-8 border border-gray-100 text-center">
                        <Filter className="w-10 h-10 text-gray-300 mx-auto mb-3" />
                        <p className="text-gray-500">No pending requests match your filters</p>
                    </div>
                )}

                {/* Courses with Students */}
                <div className="space-y-4">
                    <h2 className="text-lg font-bold text-gray-900 dark:text-white flex items-center gap-2">
                        <BookOpen className="w-5 h-5 text-primary" />
                        Courses & Certificates
                    </h2>

                    {courses.length === 0 ? (
                        <div className="bg-white dark:bg-gray-800 rounded-2xl p-12 border border-gray-100 dark:border-gray-700 text-center">
                            <BookOpen className="w-12 h-12 text-gray-300 dark:text-gray-600 mx-auto mb-4" />
                            <p className="text-gray-500 dark:text-gray-400 font-medium">No courses found</p>
                            <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Create some courses first to manage certificates</p>
                        </div>
                    ) : (
                        <>
                            {filteredCourses.map((course) => (
                                <motion.div
                                    key={course.id}
                                    className="card-hover bg-white dark:bg-gray-800 rounded-2xl border border-gray-100 dark:border-gray-700 overflow-hidden"
                                >
                                    <div
                                        onClick={() => toggleCourse(course.id)}
                                        className="flex items-center justify-between p-4 sm:p-5 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors"
                                    >
                                        <div className="flex items-center gap-4">
                                            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-primary/5 dark:bg-primary/10 flex items-center justify-center shrink-0 shadow-sm border border-primary/10 dark:border-primary/20">
                                                <BookOpen className="w-5 h-5 sm:w-6 sm:h-6 text-primary" />
                                            </div>
                                            <div className="min-w-0">
                                                <h3 className="font-black text-gray-900 dark:text-white line-clamp-1 uppercase tracking-tighter text-sm sm:text-base">{course.title || course.name}</h3>
                                                <div className="flex items-center gap-2 mt-0.5">
                                                    <Badge variant="info" size="xs">
                                                        {course.city}
                                                    </Badge>
                                                    <Badge variant={course.targetAudience === 'interns' ? 'purple' : 'success'} size="xs">
                                                        {course.targetAudience === 'interns' ? 'Intern' : 'Student'}
                                                    </Badge>
                                                </div>
                                            </div>
                                        </div>
                                        <ChevronDown className={`w-5 h-5 text-gray-400 dark:text-gray-500 transition-transform flex-shrink-0 ${expandedCourses.includes(course.id) ? 'rotate-180' : ''}`} />
                                    </div>

                                    {expandedCourses.includes(course.id) && (
                                        <div className="border-t border-gray-100 dark:border-gray-700 overflow-x-auto">
                                            <table className="w-full">
                                                <thead className="bg-gray-50/50 dark:bg-gray-700/50">
                                                    <tr>
                                                        <th className="px-6 py-3 text-left text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest">Student</th>
                                                        <th className="px-6 py-3 text-left text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest">Roll No</th>
                                                        <th className="px-6 py-3 text-left text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest">Challans</th>
                                                        <th className="px-6 py-3 text-left text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest">Status</th>
                                                        <th className="px-6 py-3 text-left text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest">Passout Date</th>
                                                        <th className="px-6 py-3 text-left text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest">Action</th>
                                                    </tr>
                                                </thead>
                                                <tbody className="divide-y divide-gray-50 dark:divide-gray-700">
                                                    {course.students.map((student) => (
                                                        <tr key={student.id} className="hover:bg-gray-50/50 dark:hover:bg-gray-700/30 transition-colors">
                                                            <td className="px-6 py-4">
                                                                <div className="flex items-center gap-3">
                                                                    <div className="w-10 h-10 rounded-full bg-gray-100 dark:bg-gray-700 border border-gray-100 dark:border-gray-600 overflow-hidden shrink-0">
                                                                        {student.photo ? (
                                                                            <img src={student.photo} alt="" className="w-full h-full object-cover" />
                                                                        ) : (
                                                                            <div className="w-full h-full flex items-center justify-center">
                                                                                <User className="w-5 h-5 text-gray-300 dark:text-gray-600" />
                                                                            </div>
                                                                        )}
                                                                    </div>
                                                                    <div>
                                                                        <p className="font-bold text-gray-900 dark:text-white text-sm">{student.name}</p>
                                                                        <Badge variant={student.type === 'intern' ? 'purple' : 'success'} className="text-[10px] py-0">
                                                                            {student.type === 'intern' ? 'Intern' : 'Student'}
                                                                        </Badge>
                                                                    </div>
                                                                </div>
                                                            </td>
                                                            <td className="px-6 py-4 font-mono text-xs font-bold text-gray-500 dark:text-gray-400">{student.rollNo}</td>
                                                            <td className="px-6 py-4 text-xs font-medium">
                                                                <div className="flex items-center gap-1.5">
                                                                    <span className={`inline-flex items-center justify-center min-w-[24px] h-6 px-2 rounded-full text-[11px] font-bold ${student.verifiedChallans > 0 ? 'bg-primary/10 text-primary' : 'bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500'}`}>
                                                                        {student.verifiedChallans || 0}
                                                                    </span>
                                                                </div>
                                                            </td>
                                                            <td className="px-6 py-4 text-xs font-medium">
                                                                {(student.role === 'intern' || student.type === 'intern' || student.offerLetterIssued) ? (
                                                                    <div className="space-y-1.5">
                                                                        {student.offerLetterIssued ? (
                                                                            <div className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                                                                                <CheckCircle className="w-3.5 h-3.5 shrink-0" />
                                                                                Offer Letter
                                                                            </div>
                                                                        ) : (
                                                                            <div className="text-gray-400 dark:text-gray-500 whitespace-nowrap">No Offer Letter</div>
                                                                        )}
                                                                        {student.certificateIssued ? (
                                                                            <div className="flex items-center gap-1 text-primary whitespace-nowrap">
                                                                                <CheckCircle className="w-3.5 h-3.5 shrink-0" />
                                                                                Certified
                                                                            </div>
                                                                        ) : (
                                                                            <div className="text-gray-400 dark:text-gray-500 whitespace-nowrap">Not Certified</div>
                                                                        )}
                                                                    </div>
                                                                ) : student.certificateIssued ? (
                                                                    <div className="flex items-center gap-1 text-primary whitespace-nowrap">
                                                                        <CheckCircle className="w-4 h-4" />
                                                                        Certified
                                                                    </div>
                                                                ) : (
                                                                    <div className="text-gray-400 dark:text-gray-500 whitespace-nowrap">Not Issued</div>
                                                                )}
                                                            </td>
                                                            <td className="px-6 py-4 text-xs text-gray-600 dark:text-gray-400">
                                                                {student.certificate?.passoutDate ? formatDate(student.certificate.passoutDate) : '-'}
                                                            </td>
                                                            <td className="px-6 py-4">
                                                                <div className="flex flex-col gap-1.5">
                                                                    {(student.role === 'intern' || student.type === 'intern' || student.offerLetterIssued) && (
                                                                        <div className="flex items-center gap-1.5">
                                                                            {student.offerLetterIssued ? (
                                                                                <>
                                                                                    <button
                                                                                        onClick={() => handleOpenEditCertModal(student, course, student.offerLetter)}
                                                                                        className="inline-flex items-center gap-1 px-2 py-1 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400 rounded-lg text-[11px] font-bold transition-all whitespace-nowrap"
                                                                                        title="Edit Offer Letter"
                                                                                    >
                                                                                        <FileText className="w-3.5 h-3.5" />
                                                                                        Edit Offer
                                                                                    </button>
                                                                                    <button
                                                                                        onClick={() => handleDeleteCertificate(student.offerLetter._id, 'offer letter')}
                                                                                        className="p-1.5 hover:bg-red-50 dark:hover:bg-red-900/30 text-red-600 dark:text-red-400 rounded-lg transition-all"
                                                                                        title="Delete Offer Letter"
                                                                                    >
                                                                                        <Trash2 className="w-3.5 h-3.5" />
                                                                                    </button>
                                                                                </>
                                                                            ) : (
                                                                                <button
                                                                                    onClick={() => handleOpenIssueModal(student, course, 'offer-letter')}
                                                                                    className="inline-flex items-center gap-1 px-2 py-1 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400 rounded-lg text-[11px] font-bold transition-all whitespace-nowrap"
                                                                                    title="Issue Offer Letter"
                                                                                >
                                                                                    <FileText className="w-3.5 h-3.5" />
                                                                                    Issue Offer
                                                                                </button>
                                                                            )}
                                                                        </div>
                                                                    )}
                                                                    <div className="flex items-center gap-1.5">
                                                                        {student.certificateIssued ? (
                                                                            <>
                                                                                <button
                                                                                    onClick={() => handleOpenEditCertModal(student, course, student.certificate)}
                                                                                    className="inline-flex items-center gap-1 px-2 py-1 hover:bg-blue-50 dark:hover:bg-blue-900/30 text-blue-600 dark:text-blue-400 rounded-lg text-[11px] font-bold transition-all whitespace-nowrap"
                                                                                    title="Edit Certificate"
                                                                                >
                                                                                    <Edit2 className="w-3.5 h-3.5" />
                                                                                    Edit Cert
                                                                                </button>
                                                                                <button
                                                                                    onClick={() => handleDeleteCertificate(student.certificate._id, 'certificate')}
                                                                                    className="p-1.5 hover:bg-red-50 dark:hover:bg-red-900/30 text-red-600 dark:text-red-400 rounded-lg transition-all"
                                                                                    title="Delete Certificate"
                                                                                >
                                                                                    <Trash2 className="w-3.5 h-3.5" />
                                                                                </button>
                                                                            </>
                                                                        ) : (
                                                                            <button
                                                                                onClick={() => handleOpenIssueModal(student, course, 'certificate')}
                                                                                className="inline-flex items-center gap-1 px-2 py-1 hover:bg-primary/10 dark:hover:bg-primary/20 text-primary rounded-lg text-[11px] font-bold transition-all whitespace-nowrap"
                                                                                title="Issue Certificate"
                                                                            >
                                                                                <Award className="w-3.5 h-3.5" />
                                                                                Issue Cert
                                                                            </button>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                            </td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    )}
                                </motion.div>
                            ))}

                            {filteredCourses.length === 0 && (
                                <div className="bg-white dark:bg-gray-800 rounded-2xl p-12 border border-gray-100 dark:border-gray-700 text-center">
                                    <BookOpen className="w-12 h-12 text-gray-300 dark:text-gray-600 mx-auto mb-4" />
                                    <p className="text-gray-500 dark:text-gray-400">No courses match your filters</p>
                                    {(searchQuery || selectedCities.length > 0 || isDateRangeActive) && (
                                        <button
                                            onClick={clearFilters}
                                            className="mt-2 text-primary hover:text-primary font-medium text-sm"
                                        >
                                            Clear all filters
                                        </button>
                                    )}
                                </div>
                            )}
                        </>
                    )}
                </div>
            </>)}

            {/* ── TEACHERS SECTION ── */}
            {activeSection === 'teachers' && (
                <div className="space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                        <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                            <Users className="w-5 h-5 text-blue-600" />
                            Teachers & Certificates
                        </h2>
                    </div>

                    {/* Teacher Search */}
                    <div className="bg-white rounded-2xl p-4 border border-gray-100 space-y-4">
                        <div className="flex items-center bg-gray-50 rounded-xl px-4 py-3 border border-transparent focus-within:border-blue-500/20 focus-within:bg-white transition-all">
                            <Search className="w-5 h-5 text-gray-400 mr-3" />
                            <input
                                type="text"
                                placeholder="Search by teacher name or ID..."
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                className="bg-transparent border-none outline-none w-full text-gray-700 placeholder:text-gray-400"
                            />
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-3">
                            <div>
                                <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Start Date</label>
                                <input
                                    type="date"
                                    value={certificateStartDate}
                                    onChange={(e) => setCertificateStartDate(e.target.value)}
                                    className="w-full px-4 py-3 bg-gray-50 border border-transparent focus:border-blue-500/20 focus:bg-white rounded-2xl transition-all outline-none text-sm font-bold text-gray-700"
                                />
                            </div>
                            <div>
                                <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1.5 ml-1">End Date</label>
                                <input
                                    type="date"
                                    value={certificateEndDate}
                                    min={certificateStartDate || undefined}
                                    onChange={(e) => setCertificateEndDate(e.target.value)}
                                    className="w-full px-4 py-3 bg-gray-50 border border-transparent focus:border-blue-500/20 focus:bg-white rounded-2xl transition-all outline-none text-sm font-bold text-gray-700"
                                />
                            </div>
                            {(searchQuery || isDateRangeActive) && (
                                <button
                                    onClick={clearFilters}
                                    className="self-end flex items-center justify-center gap-2 px-4 py-3 text-rose-500 hover:bg-rose-50 rounded-xl transition-all text-sm font-bold uppercase tracking-widest"
                                >
                                    <X className="w-4 h-4" />
                                    Clear
                                </button>
                            )}
                        </div>
                    </div>

                    {teachers.length === 0 ? (
                        <div className="bg-white rounded-2xl p-12 border border-gray-100 text-center">
                            <User className="w-12 h-12 text-gray-300 mx-auto mb-4" />
                            <p className="text-gray-500 font-medium">No teachers registered yet</p>
                        </div>
                    ) : (
                        <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
                            <div className="overflow-x-auto">
                                <table className="w-full">
                                    <thead className="bg-gray-50/50">
                                        <tr>
                                            <th className="px-6 py-4 text-left text-[10px] font-black text-gray-400 uppercase tracking-[0.2em]">Teacher Details</th>
                                            <th className="px-6 py-4 text-left text-[10px] font-black text-gray-400 uppercase tracking-[0.2em]">Teacher ID</th>
                                            <th className="px-6 py-4 text-left text-[10px] font-black text-gray-400 uppercase tracking-[0.2em]">Specialization</th>
                                            <th className="px-6 py-4 text-left text-[10px] font-black text-gray-400 uppercase tracking-[0.2em]">Status</th>
                                            <th className="px-6 py-4 text-left text-[10px] font-black text-gray-400 uppercase tracking-[0.2em]">Passout Date</th>
                                            <th className="px-6 py-4 text-left text-[10px] font-black text-gray-400 uppercase tracking-[0.2em]">Action</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-50">
                                        {filteredTeachers.map((teacher) => (
                                                <tr key={teacher._id} className="hover:bg-gray-50/50 transition-colors">
                                                    <td className="px-6 py-4">
                                                        <div className="flex items-center gap-3">
                                                            <div className="w-10 h-10 rounded-full bg-gradient-to-br from-orange-400 to-red-500 flex items-center justify-center overflow-hidden shrink-0">
                                                                {teacher.photo ? (
                                                                    <img src={teacher.photo} alt="" className="w-full h-full object-cover" />
                                                                ) : (
                                                                    <span className="text-white text-sm font-bold">{teacher.name?.charAt(0)}</span>
                                                                )}
                                                            </div>
                                                            <div>
                                                                <p className="font-bold text-gray-900 text-sm">{teacher.name}</p>
                                                                <p className="text-xs text-gray-400">{teacher.email}</p>
                                                            </div>
                                                        </div>
                                                    </td>
                                                    <td className="px-6 py-4 font-mono text-xs font-bold text-blue-600">
                                                        {teacher.rollNo || <span className="text-gray-300">—</span>}
                                                    </td>
                                                    <td className="px-6 py-4 text-xs text-gray-500">{teacher.specialization || '—'}</td>
                                                    <td className="px-6 py-4 text-xs font-medium">
                                                        {teacher.certificateIssued ? (
                                                            <div className="flex items-center gap-1 text-primary">
                                                                <CheckCircle className="w-4 h-4" />
                                                                Certified
                                                            </div>
                                                        ) : (
                                                            <div className="text-gray-400">Not Issued</div>
                                                        )}
                                                    </td>
                                                    <td className="px-6 py-4 text-xs text-gray-600">
                                                        {teacher.certificate?.passoutDate ? formatDate(teacher.certificate.passoutDate) : '—'}
                                                    </td>
                                                    <td className="px-6 py-4">
                                                        <div className="flex items-center gap-2">
                                                            {teacher.certificateIssued ? (
                                                                <>
                                                                    <button
                                                                        onClick={() => {
                                                                            setEditCertModal({ open: true, certificate: teacher.certificate, student: teacher, course: null });
                                                                            setSelectedTemplate(defaultTemplateFor(resolveCertType(teacher.certificate, teacher)));
                                                                            setEditCertData({
                                                                                rollNo: teacher.certificate?.rollNo || teacher.rollNo || '',
                                                                                skills: teacher.certificate?.skills || teacher.specialization || '',
                                                                                duration: teacher.certificate?.duration || '',
                                                                                passoutDate: teacher.certificate?.passoutDate ? new Date(teacher.certificate.passoutDate).toISOString().split('T')[0] : new Date().toISOString().split('T')[0]
                                                                            });
                                                                        }}
                                                                        className="p-2 hover:bg-blue-50 text-blue-600 rounded-lg transition-all"
                                                                        title="Edit Certificate"
                                                                    >
                                                                        <Edit2 className="w-5 h-5" />
                                                                    </button>
                                                                    <button
                                                                        onClick={() => handleDeleteCertificate(teacher.certificate._id)}
                                                                        className="p-2 hover:bg-red-50 text-red-600 rounded-lg transition-all"
                                                                        title="Delete Certificate"
                                                                    >
                                                                        <Trash2 className="w-5 h-5" />
                                                                    </button>
                                                                </>
                                                            ) : (
                                                                <button
                                                                    onClick={() => handleOpenTeacherCertModal(teacher)}
                                                                    className="p-2 hover:bg-blue-50 text-blue-600 rounded-lg transition-all"
                                                                    title="Issue Certificate"
                                                                >
                                                                    <Award className="w-5 h-5" />
                                                                </button>
                                                            )}
                                                        </div>
                                                    </td>
                                                </tr>
                                            ))
                                        }
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    )}
                </div>
            )}
            {/* Approve/Issue Modal — uses Exemple Student / Internship Certificate Generator */}
            <Modal
                isOpen={confirmModal.open}
                onClose={() => {
                    setConfirmModal({ open: false, student: null, course: null, request: null });
                    setIssueCustomCert(null);
                    setIssueOfferLetter(null);
                    setIssueDocType('certificate');
                }}
                title={
                    issueDocType === 'offer-letter' && issueCertType === 'internship'
                        ? 'Issue Offer Letter'
                        : confirmModal.request
                            ? `Approve ${issueCertType === 'internship' ? 'Internship' : 'Student'} Certificate`
                            : `Issue ${issueCertType === 'internship' ? 'Internship' : 'Student'} Certificate`
                }
                size="full"
            >
                {confirmModal.student && (() => {
                    const customKind = issueCertType === 'internship' ? 'internship' : 'student';
                    const isIssuingOffer = issueDocType === 'offer-letter' && customKind === 'internship';
                    const activeCertData = issueCustomCert || buildCustomCertData({
                        kind: customKind,
                        student: confirmModal.student,
                        course: confirmModal.course || confirmModal.request?.course || {},
                        certificate: {
                            rollNo: editData.rollNo,
                            duration: editData.duration || confirmModal.course?.duration || '',
                            skills: editData.skills,
                            passoutDate: editData.passoutDate,
                        },
                    });
                    return (
                        <div className="space-y-5">
                            <div className="relative overflow-hidden p-4 bg-gradient-to-br from-primary/10 via-primary/5 to-transparent rounded-2xl border border-primary/20">
                                <div className="flex flex-col sm:flex-row items-center gap-4 text-center sm:text-left">
                                    <div className="w-14 h-14 rounded-2xl bg-white dark:bg-gray-800 border-2 border-primary/20 flex items-center justify-center overflow-hidden shadow-inner shrink-0">
                                        {confirmModal.student.photo ? (
                                            <img src={confirmModal.student.photo} alt="" className="w-full h-full object-cover" />
                                        ) : (
                                            <User className="w-8 h-8 text-primary" />
                                        )}
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <p className="text-lg font-black text-primary uppercase tracking-tight leading-none mb-1">{confirmModal.student.name}</p>
                                        <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2">
                                            <Badge variant={isIssuingOffer ? 'success' : customKind === 'internship' ? 'purple' : 'success'} size="sm">
                                                {isIssuingOffer ? 'Offer Letter' : customKind === 'internship' ? 'Internship Certificate' : 'Student Certificate'}
                                            </Badge>
                                            <span className="text-[11px] font-bold text-gray-600 dark:text-gray-300">
                                                {confirmModal.course?.name || confirmModal.request?.course?.title}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                                {confirmModal.request?.notes && (
                                    <div className="mt-3 text-[11px] text-primary italic bg-white/60 dark:bg-gray-900/60 p-3 rounded-xl border border-primary/10 leading-relaxed">
                                        <span className="font-black uppercase tracking-widest text-[9px] block mb-1 opacity-50">Teacher Note:</span>
                                        "{confirmModal.request.notes}"
                                    </div>
                                )}
                            </div>

                            {isIssuingOffer ? (
                                <InternshipOfferLetterPanel
                                    data={issueOfferLetter || buildCertificateLetterData({
                                        certType: 'internship',
                                        template: 'internship-offer-letter',
                                        user: confirmModal.student,
                                        course: confirmModal.course || confirmModal.request?.course || {},
                                        certificate: {
                                            rollNo: editData.rollNo,
                                            duration: editData.duration || confirmModal.course?.duration || '',
                                            skills: editData.skills,
                                        },
                                        defaults: letterDefaults,
                                    })}
                                    onChange={setIssueOfferLetter}
                                    onGenerate={handleIssueCertificate}
                                    generating={isIssuing}
                                    generateDisabled={!(editData.rollNo || activeCertData.serialNumber)}
                                    generateLabel={confirmModal.student?.offerLetterIssued ? 'Update & Regenerate PDF' : 'Generate & Issue'}
                                />
                            ) : (
                                <div className="flex flex-col items-start gap-4 md:flex-row">
                                    <div className="w-full shrink-0 md:w-[320px] lg:w-[380px] xl:w-[420px]">
                                        <CustomCertificateFields
                                            kind={customKind}
                                            data={activeCertData}
                                            onChange={(next) => {
                                                setIssueCustomCert(next);
                                                setEditData((prev) => ({
                                                    ...prev,
                                                    duration: next.duration ?? prev.duration,
                                                    skills: customKind === 'internship' ? (next.course ?? prev.skills) : (next.skills || next.course || prev.skills),
                                                }));
                                            }}
                                            passoutDate={editData.passoutDate}
                                            onPassoutDateChange={(val) => setEditData((prev) => ({ ...prev, passoutDate: val }))}
                                        />
                                    </div>

                                    <div className="w-full min-w-0 flex-1 md:sticky md:top-0">
                                        <CustomCertificatePreview
                                            kind={customKind}
                                            data={activeCertData}
                                            onGenerate={handleIssueCertificate}
                                            generating={isIssuing}
                                            generateDisabled={!(editData.rollNo || activeCertData.serialNumber)}
                                            generateLabel={confirmModal.student?.certificateIssued ? 'Update & Regenerate PDF' : 'Generate & Issue'}
                                            generatingLabel={confirmModal.student?.certificateIssued ? 'Updating…' : 'Issuing…'}
                                        />
                                    </div>
                                </div>
                            )}
                        </div>
                    );
                })()}
            </Modal>

            {/* Edit Certificate / Offer Letter Modal */}
            <Modal
                isOpen={editCertModal.open}
                onClose={() => {
                    setEditCertModal({ open: false, certificate: null, student: null, course: null });
                    setEditCustomCert(null);
                    setEditOfferLetter(null);
                }}
                title={isOfferLetterCert(editCertModal.certificate) ? 'Edit Offer Letter' : 'Edit Certificate'}
                size={isOfferLetterCert(editCertModal.certificate) || editCertType !== 'teacher' ? 'full' : 'xl'}
            >
                {editCertModal.student && (() => {
                    const isEditOffer = isOfferLetterCert(editCertModal.certificate);
                    const isTeacherCert = !isEditOffer && editCertType === 'teacher';
                    const customKind = editCertType === 'internship' ? 'internship' : 'student';
                    const activeEditData = !isEditOffer && !isTeacherCert
                        ? (editCustomCert || buildCustomCertData({
                            kind: customKind,
                            student: editCertModal.student,
                            course: editCertModal.course || {},
                            certificate: { ...editCertModal.certificate, ...editCertData },
                        }))
                        : null;

                    return (
                        <div className="space-y-5">
                            <div className="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-2xl border border-blue-100 dark:border-blue-800/40">
                                <div className="flex items-center gap-4">
                                    <div className="w-12 h-12 rounded-full bg-white border border-blue-100 flex items-center justify-center overflow-hidden">
                                        {editCertModal.student.photo ? (
                                            <img src={editCertModal.student.photo} alt="" className="w-full h-full object-cover" />
                                        ) : (
                                            <User className="w-6 h-6 text-blue-300" />
                                        )}
                                    </div>
                                    <div>
                                        <p className="font-bold text-blue-900 dark:text-blue-200">{editCertModal.student.name}</p>
                                        <p className="text-xs text-blue-600 dark:text-blue-300">Roll No: {editCertModal.student.rollNo}</p>
                                    </div>
                                </div>
                            </div>

                            {isEditOffer ? (
                                <InternshipOfferLetterPanel
                                    data={editOfferLetter || buildCertificateLetterData({
                                        certType: 'internship',
                                        template: 'internship-offer-letter',
                                        user: editCertModal.student,
                                        course: editCertModal.course || {},
                                        certificate: { ...editCertModal.certificate, ...editCertData },
                                        defaults: letterDefaults,
                                    })}
                                    onChange={setEditOfferLetter}
                                    onGenerate={handleRegenerateCertificate}
                                    generating={isGenerating}
                                    generateLabel="Update & Regenerate PDF"
                                />
                            ) : !isTeacherCert ? (
                                <div className="flex flex-col items-start gap-4 md:flex-row">
                                    <div className="w-full shrink-0 md:w-[320px] lg:w-[380px] xl:w-[420px]">
                                        <CustomCertificateFields
                                            kind={customKind}
                                            data={activeEditData}
                                            onChange={(next) => {
                                                setEditCustomCert(next);
                                                setEditCertData((prev) => ({
                                                    ...prev,
                                                    duration: next.duration ?? prev.duration,
                                                    skills: customKind === 'internship' ? (next.course ?? prev.skills) : (next.skills || next.course || prev.skills),
                                                }));
                                            }}
                                            passoutDate={editCertData.passoutDate}
                                            onPassoutDateChange={(val) => setEditCertData((prev) => ({ ...prev, passoutDate: val }))}
                                        />
                                    </div>

                                    <div className="w-full min-w-0 flex-1 md:sticky md:top-0">
                                        <CustomCertificatePreview
                                            kind={customKind}
                                            data={activeEditData}
                                            onGenerate={handleRegenerateCertificate}
                                            generating={isGenerating}
                                            generateLabel="Update & Regenerate PDF"
                                            generatingLabel="Updating…"
                                        />
                                    </div>
                                </div>
                            ) : (
                                <>
                                    <div className="grid grid-cols-1 gap-4">
                                        <div className="hidden">
                                            <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Roll Number</label>
                                            <input
                                                type="text"
                                                value={editCertData.rollNo}
                                                onChange={(e) => setEditCertData({ ...editCertData, rollNo: e.target.value })}
                                                className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500/20 outline-none font-mono font-bold"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Skills/Course Title</label>
                                            <input
                                                type="text"
                                                value={editCertData.skills}
                                                onChange={(e) => setEditCertData({ ...editCertData, skills: e.target.value })}
                                                className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500/20 outline-none font-bold"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Duration</label>
                                            <input
                                                type="text"
                                                value={editCertData.duration}
                                                onChange={(e) => setEditCertData({ ...editCertData, duration: e.target.value })}
                                                onBlur={(e) => setEditCertData({ ...editCertData, duration: certDurationMonths(e.target.value, editCertData.passoutDate) })}
                                                className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500/20 outline-none font-bold"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Passout Date</label>
                                            <input
                                                type="date"
                                                value={editCertData.passoutDate}
                                                onChange={(e) => setEditCertData({ ...editCertData, passoutDate: e.target.value })}
                                                className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500/20 outline-none font-bold"
                                            />
                                        </div>
                                    </div>

                                    <CertificatePreview
                                        certType={editCertType}
                                        template={selectedTemplate}
                                        user={editCertModal.student}
                                        course={editCertModal.course || {}}
                                        certificate={{ ...editCertModal.certificate, ...editCertData }}
                                        defaults={letterDefaults}
                                    />
                                </>
                            )}

                            {isTeacherCert && (
                                <div className="flex flex-col sm:flex-row gap-3 pt-2">
                                    <button
                                        onClick={() => {
                                            setEditCertModal({ open: false, certificate: null, student: null, course: null });
                                            setEditCustomCert(null);
                                            setEditOfferLetter(null);
                                        }}
                                        className="flex-1 py-3 text-gray-500 font-bold hover:bg-gray-100 rounded-xl transition-all"
                                    >
                                        Cancel
                                    </button>
                                    <button
                                        onClick={handleRegenerateCertificate}
                                        disabled={isGenerating || isIssuing}
                                        className="flex-1 py-3 bg-primary hover:bg-primary/90 text-white font-bold rounded-xl transition-all shadow-lg shadow-primary/20 flex items-center justify-center gap-2 disabled:opacity-50 active:scale-[0.98]"
                                    >
                                        <ButtonLoader isLoading={isGenerating} icon={<FileText className="w-5 h-5" />}>
                                            Update &amp; Regenerate PDF
                                        </ButtonLoader>
                                    </button>
                                </div>
                            )}
                        </div>
                    );
                })()}
            </Modal>

            {/* Issue Teacher Certificate Modal */}
            <Modal
                isOpen={teacherCertModal.open}
                onClose={() => setTeacherCertModal({ open: false, teacher: null })}
                title="Issue Teacher Certificate"
                size="xl"
            >
                {teacherCertModal.teacher && (
                    <div className="space-y-6">
                        <div className="p-4 bg-blue-50 rounded-2xl border border-blue-100">
                            <div className="flex items-center gap-4">
                                <div className="w-12 h-12 rounded-full bg-gradient-to-br from-orange-400 to-red-500 flex items-center justify-center overflow-hidden">
                                    {teacherCertModal.teacher.photo ? (
                                        <img src={teacherCertModal.teacher.photo} alt="" className="w-full h-full object-cover" />
                                    ) : (
                                        <span className="text-white text-lg font-bold">{teacherCertModal.teacher.name?.charAt(0)}</span>
                                    )}
                                </div>
                                <div>
                                    <p className="font-bold text-blue-900">{teacherCertModal.teacher.name}</p>
                                    <p className="text-xs text-blue-600 font-mono">{teacherCertModal.teacher.rollNo || 'No ID assigned'}</p>
                                </div>
                            </div>
                            {/* Assigned courses checkboxes */}
                            {teacherCertModal.teacher.assignedCourses?.length > 0 && (
                                <div className="mt-3 pt-3 border-t border-blue-100">
                                    <p className="text-[10px] font-bold text-blue-400 uppercase tracking-widest mb-2">Courses to Include on Certificate</p>
                                    <div className="space-y-1.5 max-h-36 overflow-y-auto">
                                        {teacherCertModal.teacher.assignedCourses.map(c => {
                                            const isChecked = teacherCertData.selectedCourses.includes(c.title);
                                            return (
                                                <label key={c._id} className="flex items-center gap-2.5 cursor-pointer group">
                                                    <input
                                                        type="checkbox"
                                                        checked={isChecked}
                                                        onChange={() => {
                                                            setTeacherCertData(prev => ({
                                                                ...prev,
                                                                selectedCourses: isChecked
                                                                    ? prev.selectedCourses.filter(t => t !== c.title)
                                                                    : [...prev.selectedCourses, c.title]
                                                            }));
                                                        }}
                                                        className="w-4 h-4 rounded accent-blue-600"
                                                    />
                                                    <span className="text-sm font-medium text-blue-800 group-hover:text-blue-600 transition-colors">{c.title}</span>
                                                </label>
                                            );
                                        })}
                                    </div>
                                    {teacherCertData.selectedCourses.length === 0 && (
                                        <p className="text-xs text-amber-500 mt-1">⚠ No courses selected — certificate will show skills only</p>
                                    )}
                                </div>
                            )}
                        </div>


                        <div className="grid grid-cols-1 gap-4">
                            <div>
                                <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Unique ID / Certificate Number</label>
                                <input
                                    type="text"
                                    value={teacherCertData.rollNo}
                                    onChange={(e) => setTeacherCertData({ ...teacherCertData, rollNo: e.target.value })}
                                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500/20 outline-none font-mono font-bold"
                                    placeholder="Enter any unique number (e.g. 1001, T-25, etc.)"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Skills / Course Title</label>
                                <input
                                    type="text"
                                    value={teacherCertData.skills}
                                    onChange={(e) => setTeacherCertData({ ...teacherCertData, skills: e.target.value })}
                                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500/20 outline-none font-bold"
                                    placeholder="e.g. Teaching Web Development"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Duration</label>
                                <input
                                    type="text"
                                    value={teacherCertData.duration}
                                    onChange={(e) => setTeacherCertData({ ...teacherCertData, duration: e.target.value })}
                                    onBlur={(e) => setTeacherCertData({ ...teacherCertData, duration: toMonthsDuration(e.target.value) })}
                                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500/20 outline-none font-bold"
                                    placeholder="e.g. Jan 2024 - Dec 2024"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Passout / Issue Date</label>
                                <input
                                    type="date"
                                    value={teacherCertData.passoutDate}
                                    onChange={(e) => setTeacherCertData({ ...teacherCertData, passoutDate: e.target.value })}
                                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-blue-500/20 outline-none font-bold"
                                />
                                <p className="text-[11px] text-gray-400 mt-1">
                                    Teacher will see this certificate only after this date.
                                </p>
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-gray-400 uppercase tracking-widest mb-1.5 ml-1">Certificate Type</label>
                                <div className="flex flex-wrap items-center gap-2 p-3 bg-blue-50 border border-blue-100 rounded-xl">
                                    <Badge variant="info" size="sm">{CERT_TYPES.teacher.label}</Badge>
                                    <span className="text-[11px] font-medium text-blue-600">{LETTER_LABELS['techer-experience-letter']} template</span>
                                </div>
                            </div>
                        </div>

                        <CertificatePreview
                            certType="teacher"
                            template={selectedTemplate}
                            user={teacherCertModal.teacher}
                            course={{}}
                            certificate={{
                                rollNo: teacherCertData.rollNo,
                                skills: teacherCertData.skills,
                                duration: teacherCertData.duration,
                                passoutDate: teacherCertData.passoutDate,
                                selectedCourses: teacherCertData.selectedCourses,
                            }}
                            defaults={letterDefaults}
                        />

                        <div className="flex gap-3 pt-2">
                            <button
                                onClick={() => setTeacherCertModal({ open: false, teacher: null })}
                                className="flex-1 py-3 text-gray-500 font-bold hover:bg-gray-100 rounded-xl transition-all"
                            >
                                Cancel
                            </button>
                            <button
                                onClick={handleIssueTeacherCert}
                                disabled={isIssuing || !teacherCertData.rollNo}
                                className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl transition-all shadow-lg shadow-blue-900/10 flex items-center justify-center gap-2 disabled:opacity-50"
                            >
                                <ButtonLoader isLoading={isIssuing} icon={<Award className="w-5 h-5" />}>
                                    Generate &amp; Issue
                                </ButtonLoader>
                            </button>
                        </div>
                    </div>
                )}
            </Modal>
        </div>
    );
};

export default CertificateManagement;



