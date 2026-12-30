-- =============================================================================
-- 0004_certificates_template.sql
-- =============================================================================
-- Records which letter template produced the certificate PDF:
--     'letter-head'             -> Certificate of Completion / Internship Certificate
--     'internship-offer-letter' -> Offer Letter
--     'techer-experience-letter'-> Experience Letter
--
-- The intern/student portal uses it to show an assigned Offer Letter as soon as
-- it is issued (offer letters are handed out at the start of the internship, so
-- they must NOT wait for passoutDate), while completion certificates stay gated
-- until passoutDate arrives.
--
-- Run once in the Supabase SQL Editor (together with 0003 if that has not run).
-- =============================================================================

ALTER TABLE certificates ADD COLUMN IF NOT EXISTS "template" text;

COMMENT ON COLUMN certificates."template" IS
    'letter-head | internship-offer-letter | job-offer-letter | techer-experience-letter | notification';
