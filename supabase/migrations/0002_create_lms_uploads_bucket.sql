-- =============================================================================
-- 0002_create_lms_uploads_bucket.sql
-- =============================================================================
-- Fixes: "new row violates row-level security policy" during registration.
--
-- The frontend uploads the required profile photo (and fee screenshot,
-- resume, assignment files, ...) to the `lms-uploads` bucket BEFORE the
-- users-row insert (frontend/src/services/api/auth.js -> uploadFile()).
-- The bucket did not exist and no storage.objects policies were defined,
-- so every upload was denied and registration aborted before the account
-- row was ever inserted.
--
-- Run once in the Supabase SQL Editor.
-- =============================================================================

-- 1. Create the public bucket (getPublicUrl() is used by the app).
insert into storage.buckets (id, name, public)
values ('lms-uploads', 'lms-uploads', true)
on conflict (id) do update set public = true;

-- 2. storage.objects policies. The app runs entirely on the publishable
--    key from the browser (no Supabase Auth), so both anon and
--    authenticated roles need full access to this bucket — consistent with
--    the deliberately-open table RLS in 0001_init.sql.

drop policy if exists "lms-uploads_select" on storage.objects;
create policy "lms-uploads_select"
on storage.objects for select
to anon, authenticated
using (bucket_id = 'lms-uploads');

drop policy if exists "lms-uploads_insert" on storage.objects;
create policy "lms-uploads_insert"
on storage.objects for insert
to anon, authenticated
with check (bucket_id = 'lms-uploads');

-- update is required because uploadFile() passes upsert: true.
drop policy if exists "lms-uploads_update" on storage.objects;
create policy "lms-uploads_update"
on storage.objects for update
to anon, authenticated
using (bucket_id = 'lms-uploads')
with check (bucket_id = 'lms-uploads');

drop policy if exists "lms-uploads_delete" on storage.objects;
create policy "lms-uploads_delete"
on storage.objects for delete
to anon, authenticated
using (bucket_id = 'lms-uploads');
