-- ============================================================================
-- WMS STOCKA — Asignación Operativa de Comercios a Usuarios Admin (Torre de Control)
-- Fecha: 2026-12-21
-- Descripción:
--   1. Agrega assigned_admin_user_id y assigned_admin_updated_at en
--      public.comercios_adicional_config (independiente del KAM comercial).
--   2. Agrega admin_badge_color en public.profiles para personalizar el
--      distintivo visual de cada usuario administrador en Torre de Control.
-- ============================================================================

ALTER TABLE public.comercios_adicional_config
  ADD COLUMN IF NOT EXISTS assigned_admin_user_id UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_admin_updated_at TIMESTAMPTZ NULL;

COMMENT ON COLUMN public.comercios_adicional_config.assigned_admin_user_id IS
  'Usuario administrador (public.profiles.id) asignado operativamente al comercio en Torre de Control (independiente del KAM comercial).';

COMMENT ON COLUMN public.comercios_adicional_config.assigned_admin_updated_at IS
  'Fecha y hora de la última asignación o reasignación del usuario operativo en Torre de Control.';

CREATE INDEX IF NOT EXISTS idx_comercios_adicional_config_assigned_admin
  ON public.comercios_adicional_config (assigned_admin_user_id)
  WHERE assigned_admin_user_id IS NOT NULL;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS admin_badge_color TEXT NULL;

COMMENT ON COLUMN public.profiles.admin_badge_color IS
  'Color hexadecimal opcional del distintivo visual del usuario administrador en Torre de Control y módulos operativos.';

NOTIFY pgrst, 'reload schema';
