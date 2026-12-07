-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN: VERIFICACIÓN INTELIGENTE DE DIRECCIONES (FASE 1 + FASE 2)
-- Agrega columnas de estado, diagnóstico, sugerencia y geolocalización en public.orders,
-- crea tabla de caché public.address_validation_cache (para ahorrar llamadas a IA/Maps),
-- e instala trigger para invalidar verificación obsoleta cuando cambia la dirección.
-- Fecha: 2026-12-07
-- =========================================================================================

-- 1. Columnas de validación de direcciones en public.orders
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS address_validation_status TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS address_validation_issues JSONB DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS address_validation_suggestion JSONB DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS address_validation_source TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS address_validated_at TIMESTAMPTZ DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS address_lat DOUBLE PRECISION DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS address_lng DOUBLE PRECISION DEFAULT NULL;

-- Comentarios descriptivos
COMMENT ON COLUMN public.orders.address_validation_status IS 'Estado de verificación de dirección: valid, warning, invalid, verified_manual, skipped';
COMMENT ON COLUMN public.orders.address_validation_issues IS 'Array JSONB de problemas detectados: [{ code, severity, message }]';
COMMENT ON COLUMN public.orders.address_validation_suggestion IS 'Sugerencia estructurada de corrección (reglas, IA o Google Maps)';
COMMENT ON COLUMN public.orders.address_validation_source IS 'Origen de la última validación: rules, ai, google_geocoding, ai+google_geocoding, manual';
COMMENT ON COLUMN public.orders.address_validated_at IS 'Timestamp de la última verificación de dirección';

-- Índice parcial para filtrar rápido pedidos con dirección inválida o en revisión
CREATE INDEX IF NOT EXISTS idx_orders_address_validation_issues
  ON public.orders (address_validation_status, created_at DESC)
  WHERE address_validation_status IN ('invalid', 'warning');

-- 2. Tabla de caché para verificaciones externas (Gemini/OpenAI + Google Geocoding)
CREATE TABLE IF NOT EXISTS public.address_validation_cache (
  address_hash TEXT PRIMARY KEY,
  raw_address TEXT NOT NULL DEFAULT '',
  raw_complement TEXT NOT NULL DEFAULT '',
  raw_city TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'warning',
  issues JSONB NOT NULL DEFAULT '[]'::jsonb,
  suggestion JSONB DEFAULT NULL,
  source TEXT NOT NULL DEFAULT 'rules',
  lat DOUBLE PRECISION DEFAULT NULL,
  lng DOUBLE PRECISION DEFAULT NULL,
  formatted_address TEXT DEFAULT NULL,
  location_type TEXT DEFAULT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '90 days')
);

CREATE INDEX IF NOT EXISTS idx_address_validation_cache_expires
  ON public.address_validation_cache (expires_at);

ALTER TABLE public.address_validation_cache ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow authenticated read address_validation_cache" ON public.address_validation_cache;
CREATE POLICY "Allow authenticated read address_validation_cache"
  ON public.address_validation_cache
  FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "Allow service_role full access address_validation_cache" ON public.address_validation_cache;
CREATE POLICY "Allow service_role full access address_validation_cache"
  ON public.address_validation_cache
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 3. Trigger: si un webhook o edición externa cambia dirección/complemento/comuna sin revalidar,
--    resetea los campos de validación para evitar estados obsoletos ("valid" falso).
CREATE OR REPLACE FUNCTION public.reset_address_validation_on_change()
RETURNS TRIGGER AS $$
BEGIN
  IF (
    COALESCE(TRIM(NEW.shipping_address), '') IS DISTINCT FROM COALESCE(TRIM(OLD.shipping_address), '')
    OR COALESCE(TRIM(NEW.shipping_complement), '') IS DISTINCT FROM COALESCE(TRIM(OLD.shipping_complement), '')
    OR COALESCE(TRIM(NEW.shipping_city), '') IS DISTINCT FROM COALESCE(TRIM(OLD.shipping_city), '')
  ) THEN
    -- Solo limpiar si este mismo UPDATE no está actualizando address_validated_at explícitamente
    IF NEW.address_validated_at IS NOT DISTINCT FROM OLD.address_validated_at THEN
      NEW.address_validation_status := NULL;
      NEW.address_validation_issues := NULL;
      NEW.address_validation_suggestion := NULL;
      NEW.address_validation_source := NULL;
      NEW.address_validated_at := NULL;
      NEW.address_lat := NULL;
      NEW.address_lng := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_reset_address_validation_on_change ON public.orders;
CREATE TRIGGER trg_reset_address_validation_on_change
  BEFORE UPDATE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.reset_address_validation_on_change();

NOTIFY pgrst, 'reload schema';
