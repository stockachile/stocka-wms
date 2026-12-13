-- Add avatar column to picker_users for persisting user profile avatars (initials preset, Stox mascot preset, or custom uploaded image)
ALTER TABLE public.picker_users
    ADD COLUMN IF NOT EXISTS avatar TEXT;

-- Refresh PostgREST schema cache so Supabase JS client recognizes the new column immediately
NOTIFY pgrst, 'reload schema';
