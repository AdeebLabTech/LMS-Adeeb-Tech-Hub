-- =============================================================================
-- 0001_init.sql — Initial PostgreSQL (Supabase) schema for the LMS
-- =============================================================================
-- Design notes:
--   * One table per MongoDB collection (30 tables). Table names are the
--     collection names, unquoted lowercase (e.g. "users", "certificaterequests").
--   * Primary key "_id" is TEXT holding the original MongoDB ObjectId hex
--     string (e.g. '507f1f77bcf86cd799439011'). No uuid/int generation, so
--     migrated documents keep their identity and refs keep working.
--   * Column names mirror the Mongoose field paths EXACTLY (camelCase, quoted)
--     so the frontend keeps reading the same keys. Nothing is renamed.
--   * Type mapping:
--       String -> text            Number -> double precision
--       Boolean -> boolean        Date    -> timestamptz
--       ObjectId (scalar) -> text (no FK; indexed instead)
--       arrays / [ObjectId] / [String] / Mixed / Map / nested plain objects /
--       subdocument arrays -> jsonb
--       enum -> text (+ CHECK only for short, clearly static lists)
--     mongoose timestamps:true -> "createdAt" + "updatedAt" timestamptz columns.
--   * NO foreign key constraints: migrated data may contain dangling refs.
--     Every ObjectId ref column gets an index named idx_<table>_<column>.
--   * RLS is enabled but deliberately OPEN (permissive FOR ALL policies) so the
--     app works immediately with the publishable/anon key.
--
-- >> TODO tighten RLS before production: replace the permissive "<table>_all"
--    policies with real role-based policies (auth.role(), app claims, etc.).
--
-- Run once in the Supabase SQL editor. Contains schema only — no data.
-- =============================================================================


-- =============================================================================
-- 1. CORE: users
-- =============================================================================
CREATE TABLE IF NOT EXISTS users (
    "_id"                       text NOT NULL PRIMARY KEY,
    "name"                      text,
    "email"                     text,
    "password"                  text,
    "passwordResetToken"        text,
    "passwordResetExpires"      timestamptz,
    "phone"                     text,
    "photo"                     text,
    "feeScreenshot"             text,
    "role"                      text,
    "rollNo"                    text,
    -- job-role fields
    "skills"                    text,
    "experience"                text,
    "portfolio"                 text,
    "teachingExperience"        text,
    "experienceDetails"         text,
    "preferredCity"             text,
    "preferredMode"             text,
    "cvUrl"                     text,
    "completedTasks"            double precision,
    "rating"                    double precision,
    "totalEarnings"             double precision,
    "bankName"                  text,
    "accountName"               text,
    "accountNumber"             text,
    "gameScore"                 double precision,
    "quizScore"                 double precision,
    "quizWins"                  double precision,
    "quizGames"                 double precision,
    "resumeUrl"                 text,
    "requirements"              text,
    "reason"                    text,
    "location"                  text,
    "preferences"               jsonb,   -- nested plain object (colorTheme, customTheme, notificationPopup, ...)
    "cnic"                      text,
    "fatherName"                text,
    "dob"                       timestamptz,
    "age"                       text,
    "gender"                    text,
    "education"                 text,
    "guardianName"              text,
    "guardianRelation"          text,
    "guardianPhone"             text,
    "guardianOccupation"        text,
    "address"                   text,
    "city"                      text,
    "country"                   text,
    "attendType"                text,
    "classTime"                 text,
    "heardAbout"                text,
    -- intern academic fields
    "degree"                    text,
    "university"                text,
    "department"                text,
    "semester"                  text,
    "rollNumber"                text,
    "cgpa"                      text,
    "majorSubjects"             text,
    "internshipDurationMonths"  double precision,
    -- teacher fields
    "specialization"            text,
    "qualification"             text,
    "isVerified"                boolean,
    "isActive"                  boolean,
    "registeredOld"             boolean,
    "postChecks"                jsonb,   -- nested plain object (welcome, offerLetter, ...)
    "verifiedAt"                timestamptz,
    "verifiedBy"                text,    -- ref User
    "pushSubscriptions"         jsonb,   -- [subdocs]
    "birthdayWishes"            jsonb,   -- [subdocs]
    "lastSeen"                  timestamptz,
    "discussionLastReadAt"      timestamptz,
    "createdAt"                 timestamptz,
    "updatedAt"                 timestamptz,
    CONSTRAINT chk_users_role CHECK ("role" IN ('admin','teacher','student','intern','job')),
    CONSTRAINT chk_users_internship_duration CHECK ("internshipDurationMonths" IN (3,6,12))
);

-- schema: userSchema.index({ email: 1, role: 1 }, { unique: true })
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_role ON users ("email", "role");
CREATE INDEX IF NOT EXISTS idx_users_email ON users ("email");
CREATE INDEX IF NOT EXISTS idx_users_rollno ON users ("rollNo");
CREATE INDEX IF NOT EXISTS idx_users_role ON users ("role");
CREATE INDEX IF NOT EXISTS idx_users_role_isverified ON users ("role", "isVerified");
CREATE INDEX IF NOT EXISTS idx_users_lastseen ON users ("lastSeen");
CREATE INDEX IF NOT EXISTS idx_users_passwordresettoken ON users ("passwordResetToken");
CREATE INDEX IF NOT EXISTS idx_users_verifiedby ON users ("verifiedBy");
CREATE INDEX IF NOT EXISTS idx_users_createdat ON users ("createdAt");

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY "users_all" ON users FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 2. counters (Counter model -> "counters"; roll-number / teacher-id generator)
-- =============================================================================
CREATE TABLE IF NOT EXISTS counters (
    "_id"       text NOT NULL PRIMARY KEY,
    "name"      text,
    "value"     double precision,
    "payload"   jsonb    -- catch-all for any undocumented fields in the backup
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_counters_name ON counters ("name");

ALTER TABLE counters ENABLE ROW LEVEL SECURITY;
CREATE POLICY "counters_all" ON counters FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 3. courses
-- =============================================================================
CREATE TABLE IF NOT EXISTS courses (
    "_id"               text NOT NULL PRIMARY KEY,
    "title"             text,
    "description"       text,
    "image"             text,
    "fee"               text,
    "originalPrice"     text,
    "durationMonths"    double precision,
    "city"              text,
    "teachers"          jsonb,   -- [ObjectId] ref User
    "jober"             text,    -- ObjectId ref User
    "targetAudience"    text,
    "location"          text,
    "maxStudents"       double precision,
    "enrolledCount"     double precision,
    "isActive"          boolean,
    "category"          text,
    "rating"            double precision,
    "bookLink"          text,
    "pausedTeachers"    jsonb,   -- [ObjectId] ref User
    "holidayDays"       jsonb,   -- [Number]
    "views"             double precision,
    "likes"             double precision,
    "likedBy"           jsonb,   -- [ObjectId] ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz,
    CONSTRAINT chk_courses_city CHECK ("city" IN ('Bahawalpur','Islamabad')),
    CONSTRAINT chk_courses_target_audience CHECK ("targetAudience" IN ('students','interns')),
    CONSTRAINT chk_courses_location CHECK ("location" IN ('islamabad','bahawalpur'))
);

CREATE INDEX IF NOT EXISTS idx_courses_jober ON courses ("jober");
CREATE INDEX IF NOT EXISTS idx_courses_teachers ON courses USING gin ("teachers" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_courses_paused_teachers ON courses USING gin ("pausedTeachers" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_courses_liked_by ON courses USING gin ("likedBy" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_courses_isactive ON courses ("isActive");
CREATE INDEX IF NOT EXISTS idx_courses_target_audience ON courses ("targetAudience", "isActive");
CREATE INDEX IF NOT EXISTS idx_courses_createdat ON courses ("createdAt");

ALTER TABLE courses ENABLE ROW LEVEL SECURITY;
CREATE POLICY "courses_all" ON courses FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 4. enrollments
-- =============================================================================
CREATE TABLE IF NOT EXISTS enrollments (
    "_id"                       text NOT NULL PRIMARY KEY,
    "user"                      text,    -- ObjectId ref User
    "course"                    text,    -- ObjectId ref Course
    "internshipDurationMonths"  double precision,
    "status"                    text,
    "enrollmentDate"            timestamptz,
    "feeStatus"                 text,
    "installments"              jsonb,   -- [subdocs]
    "isActive"                  boolean,
    "registrationDate"          timestamptz,
    "grade"                     text,
    "percentage"                double precision,
    "enrolledAt"                timestamptz,
    "completedAt"               timestamptz,
    "isPaused"                  boolean,
    "pausedAt"                  timestamptz,
    "pausedPeriods"             jsonb,   -- [{from,to}]
    "createdAt"                 timestamptz,
    "updatedAt"                 timestamptz,
    CONSTRAINT chk_enrollments_internship_duration CHECK ("internshipDurationMonths" IN (3,6,12)),
    CONSTRAINT chk_enrollments_status CHECK ("status" IN ('pending','enrolled','completed','suspended')),
    CONSTRAINT chk_enrollments_fee_status CHECK ("feeStatus" IN ('pending','partial','verified','overdue'))
);

-- schema: unique compound index { user, course }
CREATE UNIQUE INDEX IF NOT EXISTS idx_enrollments_user_course ON enrollments ("user", "course");
CREATE INDEX IF NOT EXISTS idx_enrollments_user ON enrollments ("user");
CREATE INDEX IF NOT EXISTS idx_enrollments_course ON enrollments ("course");
CREATE INDEX IF NOT EXISTS idx_enrollments_status ON enrollments ("status");
CREATE INDEX IF NOT EXISTS idx_enrollments_fee_status ON enrollments ("feeStatus");
CREATE INDEX IF NOT EXISTS idx_enrollments_registration_date ON enrollments ("registrationDate");
CREATE INDEX IF NOT EXISTS idx_enrollments_enrolled_at ON enrollments ("enrolledAt");

ALTER TABLE enrollments ENABLE ROW LEVEL SECURITY;
CREATE POLICY "enrollments_all" ON enrollments FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 5. fees
-- =============================================================================
CREATE TABLE IF NOT EXISTS fees (
    "_id"               text NOT NULL PRIMARY KEY,
    "user"              text,    -- ObjectId ref User
    "course"            text,    -- ObjectId ref Course
    "totalFee"          double precision,
    "paidAmount"        double precision,
    "installments"      jsonb,   -- [subdocs]
    "status"            text,
    "rollNoAssigned"    boolean,
    "planCleared"       boolean,
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz,
    CONSTRAINT chk_fees_status CHECK ("status" IN ('pending','partial','paid','verified'))
);

CREATE INDEX IF NOT EXISTS idx_fees_user ON fees ("user");
CREATE INDEX IF NOT EXISTS idx_fees_course ON fees ("course");
CREATE INDEX IF NOT EXISTS idx_fees_user_course ON fees ("user", "course");
CREATE INDEX IF NOT EXISTS idx_fees_status ON fees ("status");

ALTER TABLE fees ENABLE ROW LEVEL SECURITY;
CREATE POLICY "fees_all" ON fees FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 6. assignments
-- =============================================================================
CREATE TABLE IF NOT EXISTS assignments (
    "_id"               text NOT NULL PRIMARY KEY,
    "course"            text,    -- ObjectId ref Course
    "title"             text,
    "description"       text,
    "internProjectRef"  jsonb,   -- { project: ObjectId ref InternProject, linkKey }
    "dueDate"           timestamptz,
    "totalMarks"        double precision,
    "assignTo"          text,
    "assignedUsers"     jsonb,   -- [ObjectId] ref User
    "submissions"       jsonb,   -- [subdocs]
    "publishDate"       timestamptz,
    "createdBy"         text,    -- ObjectId ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz,
    CONSTRAINT chk_assignments_assign_to CHECK ("assignTo" IN ('all','selected','none'))
);

CREATE INDEX IF NOT EXISTS idx_assignments_course ON assignments ("course");
CREATE INDEX IF NOT EXISTS idx_assignments_course_createdat ON assignments ("course", "createdAt");
CREATE INDEX IF NOT EXISTS idx_assignments_createdby ON assignments ("createdBy");
CREATE INDEX IF NOT EXISTS idx_assignments_assigned_users ON assignments USING gin ("assignedUsers" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_assignments_intern_project_ref_project
    ON assignments (("internProjectRef" ->> 'project'));
CREATE INDEX IF NOT EXISTS idx_assignments_duedate ON assignments ("dueDate");

ALTER TABLE assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY "assignments_all" ON assignments FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 7. tests
-- =============================================================================
CREATE TABLE IF NOT EXISTS tests (
    "_id"               text NOT NULL PRIMARY KEY,
    "course"            text,    -- ObjectId ref Course
    "title"             text,
    "description"       text,
    "dueDate"           timestamptz,
    "scheduledAt"       timestamptz,
    "questions"         jsonb,   -- [subdocs]
    "totalMarks"        double precision,
    "duration"          double precision,
    "assignTo"          text,
    "assignedUsers"     jsonb,   -- [ObjectId] ref User
    "isActive"          boolean,
    "submissions"       jsonb,   -- [subdocs]
    "createdBy"         text,    -- ObjectId ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz,
    CONSTRAINT chk_tests_assign_to CHECK ("assignTo" IN ('all','selected','none'))
);

CREATE INDEX IF NOT EXISTS idx_tests_course ON tests ("course");
CREATE INDEX IF NOT EXISTS idx_tests_course_createdat ON tests ("course", "createdAt");
CREATE INDEX IF NOT EXISTS idx_tests_createdby ON tests ("createdBy");
CREATE INDEX IF NOT EXISTS idx_tests_assigned_users ON tests USING gin ("assignedUsers" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_tests_duedate ON tests ("dueDate");

ALTER TABLE tests ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tests_all" ON tests FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 8. attendances
-- =============================================================================
CREATE TABLE IF NOT EXISTS attendances (
    "_id"           text NOT NULL PRIMARY KEY,
    "course"        text,    -- ObjectId ref Course
    "date"          timestamptz,
    "records"       jsonb,   -- [subdocs]
    "isLocked"      boolean,
    "isHoliday"     boolean,
    "lockedAt"      timestamptz,
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

-- schema: unique compound index { course, date }
CREATE UNIQUE INDEX IF NOT EXISTS idx_attendances_course_date ON attendances ("course", "date");
CREATE INDEX IF NOT EXISTS idx_attendances_course ON attendances ("course");
CREATE INDEX IF NOT EXISTS idx_attendances_date ON attendances ("date");

ALTER TABLE attendances ENABLE ROW LEVEL SECURITY;
CREATE POLICY "attendances_all" ON attendances FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 9. dailytasks
-- =============================================================================
CREATE TABLE IF NOT EXISTS dailytasks (
    "_id"           text NOT NULL PRIMARY KEY,
    "user"          text,    -- ObjectId ref User
    "course"        text,    -- ObjectId ref Course
    "content"       text,
    "workLink"      text,
    "date"          timestamptz,
    "marks"         double precision,
    "feedback"      text,
    "gradedBy"      text,    -- ObjectId ref User
    "gradedAt"      timestamptz,
    "status"        text,
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz,
    CONSTRAINT chk_dailytasks_status CHECK ("status" IN ('submitted','graded','verified','rejected'))
);

CREATE INDEX IF NOT EXISTS idx_dailytasks_course ON dailytasks ("course", "createdAt");
CREATE INDEX IF NOT EXISTS idx_dailytasks_user ON dailytasks ("user", "createdAt");
CREATE INDEX IF NOT EXISTS idx_dailytasks_gradedby ON dailytasks ("gradedBy");
CREATE INDEX IF NOT EXISTS idx_dailytasks_status ON dailytasks ("status");
CREATE INDEX IF NOT EXISTS idx_dailytasks_date ON dailytasks ("date");

ALTER TABLE dailytasks ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dailytasks_all" ON dailytasks FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 10. certificates
-- =============================================================================
CREATE TABLE IF NOT EXISTS certificates (
    "_id"               text NOT NULL PRIMARY KEY,
    "user"              text,    -- ObjectId ref User
    "course"            text,    -- ObjectId ref Course (null for teacher certs)
    "rollNo"            text,
    "skills"            text,
    "duration"          text,
    "passoutDate"       text,
    "certificateLink"   text,
    "type"              text,    -- student | internship | teacher (auto-generated)
    "selectedCourses"   jsonb,   -- [String]
    "issuedAt"          timestamptz,
    "issuedBy"          text,    -- ObjectId ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz
);

-- schema: unique { user, course } (sparse in Mongo; NULL course rows stay
-- distinct in Postgres, which is more permissive and cannot block migration)
CREATE UNIQUE INDEX IF NOT EXISTS idx_certificates_user_course ON certificates ("user", "course");
CREATE INDEX IF NOT EXISTS idx_certificates_user ON certificates ("user");
CREATE INDEX IF NOT EXISTS idx_certificates_course ON certificates ("course");
CREATE INDEX IF NOT EXISTS idx_certificates_rollno ON certificates ("rollNo");
CREATE INDEX IF NOT EXISTS idx_certificates_issuedby ON certificates ("issuedBy");

ALTER TABLE certificates ENABLE ROW LEVEL SECURITY;
CREATE POLICY "certificates_all" ON certificates FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 11. certificaterequests
-- =============================================================================
CREATE TABLE IF NOT EXISTS certificaterequests (
    "_id"           text NOT NULL PRIMARY KEY,
    "user"          text,    -- ObjectId ref User
    "course"        text,    -- ObjectId ref Course
    "teacher"       text,    -- ObjectId ref User
    "status"        text,
    "skills"        text,
    "duration"      text,
    "notes"         text,
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz,
    CONSTRAINT chk_certificaterequests_status CHECK ("status" IN ('pending','issued','rejected'))
);

-- schema: unique { user, course }
CREATE UNIQUE INDEX IF NOT EXISTS idx_certificaterequests_user_course ON certificaterequests ("user", "course");
CREATE INDEX IF NOT EXISTS idx_certificaterequests_user ON certificaterequests ("user");
CREATE INDEX IF NOT EXISTS idx_certificaterequests_course ON certificaterequests ("course");
CREATE INDEX IF NOT EXISTS idx_certificaterequests_teacher ON certificaterequests ("teacher");
CREATE INDEX IF NOT EXISTS idx_certificaterequests_status ON certificaterequests ("status");

ALTER TABLE certificaterequests ENABLE ROW LEVEL SECURITY;
CREATE POLICY "certificaterequests_all" ON certificaterequests FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 12. liveclasses
-- =============================================================================
CREATE TABLE IF NOT EXISTS liveclasses (
    "_id"               text NOT NULL PRIMARY KEY,
    "title"             text,
    "link"              text,
    "description"       text,
    "visibility"        text,
    "createdBy"         text,    -- ObjectId ref User
    "course"            text,    -- ObjectId ref Course
    "isActive"          boolean,
    "startTime"         timestamptz,
    "endTime"           timestamptz,
    "autoEndMinutes"    double precision,
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz,
    CONSTRAINT chk_liveclasses_visibility CHECK ("visibility" IN ('all','student','intern'))
);

CREATE INDEX IF NOT EXISTS idx_liveclasses_isactive_visibility ON liveclasses ("isActive", "visibility");
CREATE INDEX IF NOT EXISTS idx_liveclasses_createdby ON liveclasses ("createdBy");
CREATE INDEX IF NOT EXISTS idx_liveclasses_course ON liveclasses ("course");

ALTER TABLE liveclasses ENABLE ROW LEVEL SECURITY;
CREATE POLICY "liveclasses_all" ON liveclasses FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 13. quizgames
--    (no mongoose timestamps option — schema defines "createdAt" explicitly
--     with a 2h TTL; there is no "updatedAt" in this collection)
-- =============================================================================
CREATE TABLE IF NOT EXISTS quizgames (
    "_id"           text NOT NULL PRIMARY KEY,
    "course"        text,    -- ObjectId ref Course
    "test"          text,    -- ObjectId ref Test
    "testTitle"     text,
    "questions"     jsonb,   -- [subdocs]
    "mode"          text,
    "status"        text,
    "players"       jsonb,   -- [subdocs incl. Map answers]
    "winner"        text,    -- ObjectId ref User
    "isTie"         boolean,
    "startedAt"     timestamptz,
    "endedAt"       timestamptz,
    "createdAt"     timestamptz,
    CONSTRAINT chk_quizgames_mode CHECK ("mode" IN ('solo','duel')),
    CONSTRAINT chk_quizgames_status CHECK ("status" IN ('waiting','active','ended'))
);

CREATE INDEX IF NOT EXISTS idx_quizgames_course ON quizgames ("course");
CREATE INDEX IF NOT EXISTS idx_quizgames_test ON quizgames ("test");
CREATE INDEX IF NOT EXISTS idx_quizgames_winner ON quizgames ("winner");
CREATE INDEX IF NOT EXISTS idx_quizgames_status ON quizgames ("status");
CREATE INDEX IF NOT EXISTS idx_quizgames_createdat ON quizgames ("createdAt");

ALTER TABLE quizgames ENABLE ROW LEVEL SECURITY;
CREATE POLICY "quizgames_all" ON quizgames FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 14. notifications (site-wide broadcast notifications)
-- =============================================================================
CREATE TABLE IF NOT EXISTS notifications (
    "_id"               text NOT NULL PRIMARY KEY,
    "title"             text,
    "message"           text,
    "type"              text,   -- long/evolving enum (16 values) -> plain text
    "isHtml"            boolean,
    "showLifetime"      boolean,
    "startDate"         timestamptz,
    "endDate"           timestamptz,
    "isActive"          boolean,
    "targetAudience"    jsonb,  -- [String] enum
    "targetLocation"    jsonb,  -- [String] enum
    "createdBy"         text,   -- ObjectId ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz
);

CREATE INDEX IF NOT EXISTS idx_notifications_isactive_showlifetime ON notifications ("isActive", "showLifetime");
CREATE INDEX IF NOT EXISTS idx_notifications_target_audience ON notifications USING gin ("targetAudience" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_notifications_createdby ON notifications ("createdBy");
CREATE INDEX IF NOT EXISTS idx_notifications_startdate ON notifications ("startDate");
CREATE INDEX IF NOT EXISTS idx_notifications_enddate ON notifications ("endDate");

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY "notifications_all" ON notifications FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 15. usernotifications (per-user notification feed)
-- =============================================================================
CREATE TABLE IF NOT EXISTS usernotifications (
    "_id"           text NOT NULL PRIMARY KEY,
    "user"          text,    -- ObjectId ref User
    "title"         text,
    "message"       text,
    "type"          text,    -- long enum (12 values) -> plain text
    "relatedTask"   text,    -- ObjectId ref PaidTask
    "relatedUser"   text,    -- ObjectId ref User
    "isRead"        boolean,
    "readAt"        timestamptz,
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_usernotifications_user ON usernotifications ("user", "isRead", "createdAt");
CREATE INDEX IF NOT EXISTS idx_usernotifications_related_task ON usernotifications ("relatedTask");
CREATE INDEX IF NOT EXISTS idx_usernotifications_related_user ON usernotifications ("relatedUser");
CREATE INDEX IF NOT EXISTS idx_usernotifications_isread ON usernotifications ("isRead");

ALTER TABLE usernotifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY "usernotifications_all" ON usernotifications FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 16. globalmessages (admin + course + discussion chat)
-- =============================================================================
CREATE TABLE IF NOT EXISTS globalmessages (
    "_id"               text NOT NULL PRIMARY KEY,
    "sender"            text,    -- ObjectId ref User
    "recipient"         text,    -- ObjectId ref User
    "text"              text,
    "media"             jsonb,   -- [subdocs]
    "course"            text,    -- ObjectId ref Course
    "task"              text,    -- ObjectId ref PaidTask
    "isRead"            boolean,
    "isBot"             boolean,
    "options"           jsonb,   -- [{label,value}]
    "discussionRoom"    boolean,
    "reactions"         jsonb,   -- [subdocs]
    "replyTo"           text,    -- ObjectId ref GlobalMessage
    "poll"              jsonb,   -- {question, options[{text,votes[]}], createdBy}
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz
);

CREATE INDEX IF NOT EXISTS idx_globalmessages_sender ON globalmessages ("sender");
CREATE INDEX IF NOT EXISTS idx_globalmessages_recipient ON globalmessages ("recipient");
CREATE INDEX IF NOT EXISTS idx_globalmessages_course ON globalmessages ("course");
CREATE INDEX IF NOT EXISTS idx_globalmessages_task ON globalmessages ("task");
CREATE INDEX IF NOT EXISTS idx_globalmessages_replyto ON globalmessages ("replyTo");
CREATE INDEX IF NOT EXISTS idx_globalmessages_sender_recipient_course ON globalmessages ("sender", "recipient", "course");
CREATE INDEX IF NOT EXISTS idx_globalmessages_task_read ON globalmessages ("task", "sender", "recipient", "isRead");
CREATE INDEX IF NOT EXISTS idx_globalmessages_discussion_createdat ON globalmessages ("discussionRoom", "createdAt");
CREATE INDEX IF NOT EXISTS idx_globalmessages_reactions ON globalmessages USING gin ("reactions" jsonb_path_ops);

ALTER TABLE globalmessages ENABLE ROW LEVEL SECURITY;
CREATE POLICY "globalmessages_all" ON globalmessages FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 17. paidtasks
-- =============================================================================
CREATE TABLE IF NOT EXISTS paidtasks (
    "_id"               text NOT NULL PRIMARY KEY,
    "title"             text,
    "description"       text,
    "type"              text,
    "image"             text,
    "images"            jsonb,   -- [String]
    "budget"            text,
    "deadline"          timestamptz,
    "isLifetime"        boolean,
    "skills"            text,
    "category"          text,    -- long enum (25 values) -> plain text
    "manualStatus"      text,
    "status"            text,
    "applicants"        jsonb,   -- [subdocs]
    "assignedTo"        jsonb,   -- [ObjectId] ref User
    "assignedAt"        timestamptz,
    "submissions"       jsonb,   -- [subdocs]
    "paymentSent"       boolean,
    "paymentSentAt"     timestamptz,
    "feedback"          jsonb,   -- [subdocs]
    "paymentHistory"    jsonb,   -- [subdocs]
    "createdBy"         text,    -- ObjectId ref User
    "jobManager"        text,    -- ObjectId ref User
    "jobManagers"       jsonb,   -- [ObjectId] ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz,
    CONSTRAINT chk_paidtasks_type CHECK ("type" IN ('task','product')),
    CONSTRAINT chk_paidtasks_manual_status CHECK ("manualStatus" IN ('active','expired','completed','none')),
    CONSTRAINT chk_paidtasks_status CHECK ("status" IN ('open','assigned','submitted','completed'))
);

CREATE INDEX IF NOT EXISTS idx_paidtasks_status_createdat ON paidtasks ("status", "createdAt");
CREATE INDEX IF NOT EXISTS idx_paidtasks_createdby ON paidtasks ("createdBy");
CREATE INDEX IF NOT EXISTS idx_paidtasks_jobmanager ON paidtasks ("jobManager");
CREATE INDEX IF NOT EXISTS idx_paidtasks_assigned_to ON paidtasks USING gin ("assignedTo" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_paidtasks_job_managers ON paidtasks USING gin ("jobManagers" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_paidtasks_applicants_user ON paidtasks USING gin ("applicants" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_paidtasks_submissions_user ON paidtasks USING gin ("submissions" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_paidtasks_payment_history_user ON paidtasks USING gin ("paymentHistory" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_paidtasks_deadline ON paidtasks ("deadline");

ALTER TABLE paidtasks ENABLE ROW LEVEL SECURITY;
CREATE POLICY "paidtasks_all" ON paidtasks FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 18. internprojects
-- =============================================================================
CREATE TABLE IF NOT EXISTS internprojects (
    "_id"           text NOT NULL PRIMARY KEY,
    "title"         text,
    "description"   text,
    "counts"        jsonb,   -- Object (Mixed)
    "categories"    jsonb,   -- [String]
    "links"         jsonb,   -- Object (Mixed)
    "details"       jsonb,   -- Object (Mixed)
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_internprojects_title ON internprojects ("title");

ALTER TABLE internprojects ENABLE ROW LEVEL SECURITY;
CREATE POLICY "internprojects_all" ON internprojects FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 19. teacherscreenassignments
-- =============================================================================
CREATE TABLE IF NOT EXISTS teacherscreenassignments (
    "_id"           text NOT NULL PRIMARY KEY,
    "teacher"       text,    -- ObjectId ref User
    "screenId"      text,
    "assignedBy"    text,    -- ObjectId ref User
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

-- schema: unique { teacher, screenId }
CREATE UNIQUE INDEX IF NOT EXISTS idx_teacherscreenassignments_teacher_screenid
    ON teacherscreenassignments ("teacher", "screenId");
CREATE INDEX IF NOT EXISTS idx_teacherscreenassignments_teacher ON teacherscreenassignments ("teacher");
CREATE INDEX IF NOT EXISTS idx_teacherscreenassignments_screenid ON teacherscreenassignments ("screenId");
CREATE INDEX IF NOT EXISTS idx_teacherscreenassignments_assignedby ON teacherscreenassignments ("assignedBy");

ALTER TABLE teacherscreenassignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY "teacherscreenassignments_all" ON teacherscreenassignments FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 20. registrationpages
-- =============================================================================
CREATE TABLE IF NOT EXISTS registrationpages (
    "_id"           text NOT NULL PRIMARY KEY,
    "formType"      text,
    "announcement"  jsonb,   -- nested plain object
    "statusInfo"    jsonb,   -- nested plain object
    "typeBadge"     jsonb,   -- nested plain object
    "sections"      jsonb,   -- [subdocs]
    "updatedBy"     text,    -- ObjectId ref User
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz,
    CONSTRAINT chk_registrationpages_form_type CHECK ("formType" IN ('student','intern','job','teacher'))
);

-- schema: unique: true
CREATE UNIQUE INDEX IF NOT EXISTS idx_registrationpages_formtype ON registrationpages ("formType");
CREATE INDEX IF NOT EXISTS idx_registrationpages_updatedby ON registrationpages ("updatedBy");

ALTER TABLE registrationpages ENABLE ROW LEVEL SECURITY;
CREATE POLICY "registrationpages_all" ON registrationpages FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 21. helpsupports
-- =============================================================================
CREATE TABLE IF NOT EXISTS helpsupports (
    "_id"           text NOT NULL PRIMARY KEY,
    "highlights"    jsonb,   -- [subdocs]
    "sections"      jsonb,   -- [subdocs]
    "updatedBy"     text,    -- ObjectId ref User
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_helpsupports_updatedby ON helpsupports ("updatedBy");

ALTER TABLE helpsupports ENABLE ROW LEVEL SECURITY;
CREATE POLICY "helpsupports_all" ON helpsupports FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 22. successstories
-- =============================================================================
CREATE TABLE IF NOT EXISTS successstories (
    "_id"               text NOT NULL PRIMARY KEY,
    "title"             text,
    "shortDescription"  text,
    "fullDescription"   text,
    "image"             text,
    "imageFileId"       text,
    "postDate"          timestamptz,
    "isPublished"       boolean,
    "createdBy"         text,    -- ObjectId ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz
);

CREATE INDEX IF NOT EXISTS idx_successstories_published_postdate ON successstories ("isPublished", "postDate");
CREATE INDEX IF NOT EXISTS idx_successstories_createdby ON successstories ("createdBy");
CREATE INDEX IF NOT EXISTS idx_successstories_postdate ON successstories ("postDate");

ALTER TABLE successstories ENABLE ROW LEVEL SECURITY;
CREATE POLICY "successstories_all" ON successstories FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 23. successstorylikes
-- =============================================================================
CREATE TABLE IF NOT EXISTS successstorylikes (
    "_id"           text NOT NULL PRIMARY KEY,
    "story"         text,    -- ObjectId ref SuccessStory
    "user"          text,    -- ObjectId ref User
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

-- schema: unique { story, user } — one like per user per story
CREATE UNIQUE INDEX IF NOT EXISTS idx_successstorylikes_story_user ON successstorylikes ("story", "user");
CREATE INDEX IF NOT EXISTS idx_successstorylikes_story ON successstorylikes ("story");
CREATE INDEX IF NOT EXISTS idx_successstorylikes_user ON successstorylikes ("user");

ALTER TABLE successstorylikes ENABLE ROW LEVEL SECURITY;
CREATE POLICY "successstorylikes_all" ON successstorylikes FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 24. sharedreports (self-expiring PDF share links)
-- =============================================================================
CREATE TABLE IF NOT EXISTS sharedreports (
    "_id"           text NOT NULL PRIMARY KEY,
    "token"         text,
    "user"          text,    -- ObjectId ref User
    "fileName"      text,
    "contentType"   text,
    "fileData"      bytea,   -- mongoose Buffer -> binary
    "expiresAt"     timestamptz,
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

-- schema: unique: true
CREATE UNIQUE INDEX IF NOT EXISTS idx_sharedreports_token ON sharedreports ("token");
CREATE INDEX IF NOT EXISTS idx_sharedreports_user ON sharedreports ("user");
CREATE INDEX IF NOT EXISTS idx_sharedreports_expiresat ON sharedreports ("expiresAt");

ALTER TABLE sharedreports ENABLE ROW LEVEL SECURITY;
CREATE POLICY "sharedreports_all" ON sharedreports FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 25. paymentmethods
-- =============================================================================
CREATE TABLE IF NOT EXISTS paymentmethods (
    "_id"           text NOT NULL PRIMARY KEY,
    "bankName"      text,
    "accountName"   text,
    "accountNumber" text,
    "imageLink"     text,
    "color"         text,
    "isActive"      boolean,
    "order"         double precision,
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_paymentmethods_isactive ON paymentmethods ("isActive", "order");

ALTER TABLE paymentmethods ENABLE ROW LEVEL SECURITY;
CREATE POLICY "paymentmethods_all" ON paymentmethods FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 26. systemsettings
-- =============================================================================
CREATE TABLE IF NOT EXISTS systemsettings (
    "_id"           text NOT NULL PRIMARY KEY,
    "key"           text,
    "value"         jsonb,   -- Schema.Types.Mixed
    "description"   text,
    "updatedBy"     text,    -- ObjectId ref User
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz
);

-- schema: unique: true
CREATE UNIQUE INDEX IF NOT EXISTS idx_systemsettings_key ON systemsettings ("key");
CREATE INDEX IF NOT EXISTS idx_systemsettings_updatedby ON systemsettings ("updatedBy");

ALTER TABLE systemsettings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "systemsettings_all" ON systemsettings FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 27. financeprojects
-- =============================================================================
CREATE TABLE IF NOT EXISTS financeprojects (
    "_id"               text NOT NULL PRIMARY KEY,
    "sourceTask"        text,    -- ObjectId ref PaidTask (partial unique below)
    "name"              text,
    "clientName"        text,
    "clientPhone"       text,
    "clientTotal"       double precision,
    "purchaseCost"      double precision,
    "purchases"         jsonb,   -- [subdocs]
    "clientReceived"    double precision,
    "developers"        jsonb,   -- [subdocs]
    "companies"         jsonb,   -- [subdocs]
    "status"            text,
    "startDate"         timestamptz,
    "completionDate"    timestamptz,
    "description"       text,
    "assignedTeachers"  jsonb,   -- [ObjectId] ref User
    "createdBy"         text,    -- ObjectId ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz,
    CONSTRAINT chk_financeprojects_status CHECK ("status" IN ('processing','completed'))
);

-- schema: partial unique on sourceTask (only when it is a real ObjectId)
CREATE UNIQUE INDEX IF NOT EXISTS idx_financeprojects_source_task
    ON financeprojects ("sourceTask") WHERE "sourceTask" IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_financeprojects_createdby ON financeprojects ("createdBy");
CREATE INDEX IF NOT EXISTS idx_financeprojects_status ON financeprojects ("status");
CREATE INDEX IF NOT EXISTS idx_financeprojects_assigned_teachers
    ON financeprojects USING gin ("assignedTeachers" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_financeprojects_startdate ON financeprojects ("startDate");

ALTER TABLE financeprojects ENABLE ROW LEVEL SECURITY;
CREATE POLICY "financeprojects_all" ON financeprojects FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 28. financeentries
-- =============================================================================
CREATE TABLE IF NOT EXISTS financeentries (
    "_id"               text NOT NULL PRIMARY KEY,
    "type"              text,
    "title"             text,
    "amount"            double precision,
    "category"          text,
    "project"           text,    -- ObjectId ref FinanceProject
    "paymentFor"        text,
    "teamMemberId"      text,    -- ObjectId (no ref declared)
    "companyId"         text,    -- ObjectId (no ref declared)
    "description"       text,
    "transactionDate"   timestamptz,
    "createdBy"         text,    -- ObjectId ref User
    "createdAt"         timestamptz,
    "updatedAt"         timestamptz,
    CONSTRAINT chk_financeentries_type CHECK ("type" IN ('income','expense')),
    CONSTRAINT chk_financeentries_payment_for CHECK ("paymentFor" IN ('general','client','team_member','company'))
);

CREATE INDEX IF NOT EXISTS idx_financeentries_project ON financeentries ("project");
CREATE INDEX IF NOT EXISTS idx_financeentries_team_member ON financeentries ("teamMemberId");
CREATE INDEX IF NOT EXISTS idx_financeentries_company ON financeentries ("companyId");
CREATE INDEX IF NOT EXISTS idx_financeentries_createdby ON financeentries ("createdBy");
CREATE INDEX IF NOT EXISTS idx_financeentries_transaction_date ON financeentries ("transactionDate");
CREATE INDEX IF NOT EXISTS idx_financeentries_type ON financeentries ("type");

ALTER TABLE financeentries ENABLE ROW LEVEL SECURITY;
CREATE POLICY "financeentries_all" ON financeentries FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 29. googledriveconnections
-- =============================================================================
CREATE TABLE IF NOT EXISTS googledriveconnections (
    "_id"                   text NOT NULL PRIMARY KEY,
    "user"                  text,    -- ObjectId ref User (unique in schema)
    "encryptedRefreshToken" text,
    "googleEmail"           text,
    "connectedAt"           timestamptz,
    "createdAt"             timestamptz,
    "updatedAt"             timestamptz
);

-- schema: unique: true
CREATE UNIQUE INDEX IF NOT EXISTS idx_googledriveconnections_user ON googledriveconnections ("user");
CREATE INDEX IF NOT EXISTS idx_googledriveconnections_google_email ON googledriveconnections ("googleEmail");

ALTER TABLE googledriveconnections ENABLE ROW LEVEL SECURITY;
CREATE POLICY "googledriveconnections_all" ON googledriveconnections FOR ALL USING (true) WITH CHECK (true);


-- =============================================================================
-- 30. adminworktasks
-- =============================================================================
CREATE TABLE IF NOT EXISTS adminworktasks (
    "_id"           text NOT NULL PRIMARY KEY,
    "title"         text,
    "description"   text,
    "receivedFrom"  text,
    "assignedTo"    text,    -- plain String (person's name), NOT an ObjectId
    "sharedWith"    jsonb,   -- [ObjectId] ref User
    "receivedDate"  timestamptz,
    "dueDate"       timestamptz,
    "items"         jsonb,   -- [subdocs] (workItemSchema)
    "priority"      text,
    "status"        text,
    "completedAt"   timestamptz,
    "createdBy"     text,    -- ObjectId ref User
    "updatedBy"     text,    -- ObjectId ref User
    "createdAt"     timestamptz,
    "updatedAt"     timestamptz,
    CONSTRAINT chk_adminworktasks_priority CHECK ("priority" IN ('low','medium','high')),
    CONSTRAINT chk_adminworktasks_status CHECK ("status" IN ('pending','in_progress','completed','cancelled'))
);

CREATE INDEX IF NOT EXISTS idx_adminworktasks_status_duedate ON adminworktasks ("status", "dueDate");
CREATE INDEX IF NOT EXISTS idx_adminworktasks_createdat ON adminworktasks ("createdAt");
CREATE INDEX IF NOT EXISTS idx_adminworktasks_createdby ON adminworktasks ("createdBy");
CREATE INDEX IF NOT EXISTS idx_adminworktasks_updatedby ON adminworktasks ("updatedBy");
CREATE INDEX IF NOT EXISTS idx_adminworktasks_shared_with ON adminworktasks USING gin ("sharedWith" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_adminworktasks_duedate ON adminworktasks ("dueDate");
CREATE INDEX IF NOT EXISTS idx_adminworktasks_received_date ON adminworktasks ("receivedDate");

ALTER TABLE adminworktasks ENABLE ROW LEVEL SECURITY;
CREATE POLICY "adminworktasks_all" ON adminworktasks FOR ALL USING (true) WITH CHECK (true);

-- =============================================================================
-- END OF MIGRATION
-- TODO: tighten RLS before production — the *_all policies above are open by
-- design so the app runs immediately with the publishable key.
-- =============================================================================
