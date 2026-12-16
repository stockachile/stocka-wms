-- =============================================================================
-- PICKER SUPABASE MIGRATION: ESTADO DE CAJAS EN public.product_locations
-- =============================================================================
-- Añade box_status ('abierta' | 'cerrada' | 'inactiva') y trazabilidad de operador
-- en Picker Supabase para sincronización en tiempo real con el WMS Central.

BEGIN;

ALTER TABLE public.product_locations
  ADD COLUMN IF NOT EXISTS box_status TEXT NOT NULL DEFAULT 'abierta',
  ADD COLUMN IF NOT EXISTS status_updated_by TEXT,
  ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ;

UPDATE public.product_locations
SET box_status = CASE
  WHEN LOWER(COALESCE(box_status, '')) IN ('abierta', 'cerrada', 'inactiva') THEN LOWER(box_status)
  WHEN COALESCE(is_zero_stock, FALSE) = TRUE THEN 'inactiva'
  ELSE 'abierta'
END
WHERE box_status IS NULL
   OR LOWER(box_status) NOT IN ('abierta', 'cerrada', 'inactiva');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_picker_product_locations_box_status'
  ) THEN
    ALTER TABLE public.product_locations
      ADD CONSTRAINT chk_picker_product_locations_box_status
      CHECK (box_status IN ('abierta', 'cerrada', 'inactiva'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_picker_product_locations_sku_box_status
  ON public.product_locations (UPPER(TRIM(sku)), box_status);

GRANT ALL ON TABLE public.product_locations TO anon, authenticated, service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'product_locations'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.product_locations;
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'No se pudo agregar product_locations a supabase_realtime: %', SQLERRM;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
