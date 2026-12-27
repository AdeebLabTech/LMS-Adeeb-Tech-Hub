/**
 * Unified Supabase-backed API hub.
 *
 * All 32 legacy axios API objects are re-exported here from their modular
 * Supabase implementations under `./api/`. Every method keeps its original
 * name, signature, axios-like `{ data }` return shape, and
 * `err.response.data.message` error shape so existing UI callers keep working
 * without changes.
 *
 * Server-only features that require Supabase Edge Functions (501) or Realtime:
 *   - Auth: `googleLogin`, `googleRegister`, `forgotPassword` OTP email delivery
 *   - Email: `emailAPI.send` (SMTP)
 *   - Google Drive: `getAuthUrl`, `upload`, `deleteFile`, `listFolderFiles`
 *   - Realtime (was socket.io / web-push): 26 files still import `socket.io-client`
 *   - Scheduled jobs (crons): monthly fee installments, certificate enrollment sync
 */

export { authAPI } from './api/auth';
export { userAPI } from './api/users';
export { courseAPI, enrollmentAPI } from './api/courses';
export { feeAPI } from './api/fees';
export { attendanceAPI, dailyTaskAPI } from './api/attendance';
export { assignmentAPI, testAPI, quizGameAPI } from './api/tests';
export { certificateAPI } from './api/certificates';
export { taskAPI } from './api/tasks';
export { notificationAPI, userNotificationAPI, statsAPI } from './api/notifications';
export { chatAPI } from './api/chat';
export { financeAPI, teacherFinanceAPI, paymentMethodAPI } from './api/finance';
export {
    settingsAPI,
    registrationPageAPI,
    helpSupportAPI,
    directoryAPI,
} from './api/settings';
export {
    adminWorkTaskAPI,
    liveClassAPI,
    internProjectAPI,
    teacherScreenAssignmentAPI,
} from './api/admin';
export {
    googleDriveAPI,
    reportAPI,
    emailAPI,
    lmsUpdateAPI,
    successStoryAPI,
} from './api/misc';
