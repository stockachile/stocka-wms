-- ============================================================================
-- WMS STOCKA — Revisión Diaria de Comercios en Torre de Control (EC / MK)
-- Fecha: 2026-12-22
-- Descripción:
--   Tabla compartida por fecha operativa (hora Chile YYYY-MM-DD) para marcar
--   cuando los pedidos de un comercio ya fueron revisados en:
--     - ecommerce_ok   (Ecommerce: Shopify, WooCommerce, Jumpseller, Tiendanube, Manual, etc.)
--     - marketplace_ok (Marketplace: Mercado Libre, Falabella, Paris, Ripley, Walmart, etc.)
--   Al cambiar de día en hora Chile inicia automáticamente limpia; mantiene
--   auditoría de quién y cuándo marcó cada check.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.wms_merchant_daily_reviews (
  review_date DATE NOT NULL,
  comercio_key TEXT NOT NULL,
  comercio TEXT NOT NULL,
  ecommerce_ok BOOLEAN NOT NULL DEFAULT false,
  ecommerce_checked_at TIMESTAMPTZ NULL,
  ecommerce_checked_by UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ecommerce_checked_by_name TEXT NULL,
  marketplace_ok BOOLEAN NOT NULL DEFAULT false,
  marketplace_checked_at TIMESTAMPTZ NULL,
  marketplace_checked_by UUID NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  marketplace_checked_by_name TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
  PRIMARY KEY (review_date, comercio_key)
);

COMMENT ON TABLE public.wms_merchant_daily_reviews IS
  'Checklist diario compartido de revisión de pedidos por comercio en Torre de Control (Ecommerce y Marketplace).';

CREATE INDEX IF NOT EXISTS idx_wms_merchant_daily_reviews_date
  ON public.wms_merchant_daily_reviews (review_date DESC);

ALTER TABLE public.wms_merchant_daily_reviews ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins leen revision diaria de comercios" ON public.wms_merchant_daily_reviews;
CREATE POLICY "Admins leen revision diaria de comercios"
  ON public.wms_merchant_daily_reviews
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
    )
  );

DROP POLICY IF EXISTS "Admins gestionan revision diaria de comercios" ON public.wms_merchant_daily_reviews;
CREATE POLICY "Admins gestionan revision diaria de comercios"
  ON public.wms_merchant_daily_reviews
  FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
    )
  );

GRANT ALL ON public.wms_merchant_daily_reviews TO postgres, service_role, authenticated;

NOTIFY pgrst, 'reload schema';
