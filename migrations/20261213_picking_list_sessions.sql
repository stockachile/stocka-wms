-- =============================================================================
-- PICKER SUPABASE MIGRATION: PICKING LIST ONLINE COLLABORATIVE SESSIONS (12h)
-- Tabla: public.picking_list_sessions
-- =============================================================================
-- Permite crear sesiones de Picking List con vigencia de 12 horas, código corto
-- escaneable vía QR desde cualquier celular de usuario autorizado del Picker,
-- nombre editable con sugerencia basada en filtros, vista de Sesiones Activas
-- y sincronización bidireccional en tiempo real.

BEGIN;

CREATE TABLE IF NOT EXISTS public.picking_list_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    short_code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    branch_name TEXT NOT NULL DEFAULT 'Sucursal Ñuñoa',
    branch_key TEXT,
    created_by_name TEXT NOT NULL DEFAULT 'Operador',
    created_by_rut TEXT,
    filters_summary TEXT,
    filters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    only_pending BOOLEAN NOT NULL DEFAULT TRUE,
    sort_by TEXT NOT NULL DEFAULT 'location',
    order_numbers JSONB NOT NULL DEFAULT '[]'::jsonb,
    items JSONB NOT NULL DEFAULT '[]'::jsonb,
    total_orders INTEGER NOT NULL DEFAULT 0,
    total_skus INTEGER NOT NULL DEFAULT 0,
    total_units INTEGER NOT NULL DEFAULT 0,
    picked_units INTEGER NOT NULL DEFAULT 0,
    missing_skus INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'closed')),
    last_activity_by TEXT,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (timezone('utc'::text, now()) + INTERVAL '12 hours'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_pls_status_expires
    ON public.picking_list_sessions (status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_pls_branch_status_expires
    ON public.picking_list_sessions (branch_name, status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_pls_short_code
    ON public.picking_list_sessions (short_code);

CREATE OR REPLACE FUNCTION public.touch_picking_list_sessions_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at := timezone('utc'::text, now());
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_touch_picking_list_sessions_updated_at ON public.picking_list_sessions;
CREATE TRIGGER trg_touch_picking_list_sessions_updated_at
    BEFORE UPDATE ON public.picking_list_sessions
    FOR EACH ROW
    EXECUTE FUNCTION public.touch_picking_list_sessions_updated_at();

GRANT ALL ON TABLE public.picking_list_sessions TO anon, authenticated, service_role;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (
            SELECT 1
            FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime'
              AND schemaname = 'public'
              AND tablename = 'picking_list_sessions'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.picking_list_sessions;
        END IF;
    END IF;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'No se pudo agregar picking_list_sessions a supabase_realtime: %', SQLERRM;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
