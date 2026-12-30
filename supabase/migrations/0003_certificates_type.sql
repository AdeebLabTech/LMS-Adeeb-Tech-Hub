-- =============================================================================
-- 0003_certificates_type.sql
-- =============================================================================
-- Adds the auto-generated certificate type so a row records which of the
-- three Adeeb certificates was produced:
--     'student'     -> letter-head        (Certificate of Completion)
--     'internship'  -> letter-head | internship-offer-letter
--     'teacher'     -> techer-experience-letter
--
-- The value is derived from the user's role at issue time, so existing rows
-- stay NULL and remain valid (readers fall back to the role).
--
-- Run once in the Supabase SQL Editor.
-- =============================================================================

ALTER TABLE certificates ADD COLUMN IF NOT EXISTS "type" text;

COMMENT ON COLUMN certificates."type" IS
    'student | internship | teacher - which auto-generated certificate this row holds';
