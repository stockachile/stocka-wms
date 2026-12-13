-- Self-registration & Admin approval workflow for public.picker_users
ALTER TABLE public.picker_users
    ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved',
    ADD COLUMN IF NOT EXISTS preferred_branch TEXT,
    ADD COLUMN IF NOT EXISTS approved_by TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

-- Ensure all existing legacy rows are explicitly marked as approved
UPDATE public.picker_users
SET status = 'approved'
WHERE status IS NULL OR BTRIM(status) = '';

CREATE INDEX IF NOT EXISTS idx_picker_users_status
    ON public.picker_users (status);

NOTIFY pgrst, 'reload schema';
