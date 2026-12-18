-- ============================================================================
-- WMS STOCKA — Shopify Shipping Rates App (Sin CCS / Compatible Shopify Basic)
-- Schema de Perfiles de Tarifas, Versionamiento Maestro y Config por Tienda
-- Ejecutar en Supabase SQL Editor
-- ============================================================================

-- 1. Historial inmutable de versiones del tarifario maestro
CREATE TABLE IF NOT EXISTS public.shipping_rate_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version_number INTEGER GENERATED ALWAYS AS IDENTITY UNIQUE,
    label TEXT NOT NULL,                                 -- Ej: 'Tarifario Dic 2026 - Ajuste Bluexpress'
    source TEXT NOT NULL DEFAULT 'excel_upload',         -- 'excel_upload' | 'admin_edit' | 'courier_sync'
    rates_snapshot JSONB NOT NULL,                       -- Snapshot completo (346 comunas x 7 tramos x 4 couriers)
    content_hash TEXT NOT NULL,                          -- SHA-256 canónico para detectar cambios reales
    changed_couriers TEXT[] NOT NULL DEFAULT '{}',       -- Ej: ARRAY['bluexpress', 'starken']
    diff_summary JSONB NOT NULL DEFAULT '{}'::jsonb,     -- Resumen legible de comunas/precios modificados por courier
    is_current BOOLEAN NOT NULL DEFAULT false,
    created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT TIMEZONE('utc', NOW())
);

CREATE INDEX IF NOT EXISTS idx_shipping_rate_versions_current
    ON public.shipping_rate_versions (is_current)
    WHERE is_current = true;

-- 2. Catálogo de perfiles de tarifas reutilizables
CREATE TABLE IF NOT EXISTS public.shipping_rate_profiles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code TEXT NOT NULL UNIQUE,                           -- Ej: 'stocka_rm_plus_couriers'
    name TEXT NOT NULL,                                  -- Nombre comercial visible en la App Shopify
    description TEXT NOT NULL DEFAULT '',
    is_system BOOLEAN NOT NULL DEFAULT true,             -- true = perfil oficial de Stocka
    is_active BOOLEAN NOT NULL DEFAULT true,
    sort_order INTEGER NOT NULL DEFAULT 100,
    -- Reglas declarativas del perfil:
    -- {
    --   "rules": {
    --     "rm_stocka_covered": { "couriers": ["stocka"], "priority_order": ["stocka"] },
    --     "rm_non_stocka":     { "couriers": ["bluexpress","starken","chilexpress"], "priority_order": ["cheapest_first"] },
    --     "other_regions":     { "couriers": ["bluexpress","starken","chilexpress"], "priority_order": ["cheapest_first"] }
    --   },
    --   "pricing": {
    --     "tax_mode": "iva_included",
    --     "iva_rate": 0.19,
    --     "margin_type": "none",
    --     "margin_value": 0,
    --     "rounding_step": 10,
    --     "rounding_mode": "ceil",
    --     "over_max_weight_policy": "use_top_bracket",
    --     "free_shipping": {
    --       "enabled": false,
    --       "min_subtotal_clp": 50000,
    --       "scope": "rm_stocka_only",
    --       "hide_paid_when_free": false,
    --       "label": "Envío Gratis"
    --     }
    --   },
    --   "display": {
    --     "show_transit_days": true,
    --     "labels": {
    --       "stocka": "Despacho Stocka RM",
    --       "bluexpress": "Bluexpress Estándar",
    --       "starken": "Starken Domicilio",
    --       "chilexpress": "Chilexpress Express"
    --     },
    --     "no_coverage_message": "Lo sentimos, no contamos con cobertura de despacho para la comuna ingresada."
    --   }
    -- }
    config JSONB NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT TIMEZONE('utc', NOW()),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT TIMEZONE('utc', NOW())
);

-- 3. Tiendas instaladas en la App Pública "Stocka Tarifas de Envío" (Listed App Store)
CREATE TABLE IF NOT EXISTS public.shopify_shipping_shops (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    shop_domain TEXT NOT NULL UNIQUE,                    -- Ej: mitienda.myshopify.com
    access_token TEXT NOT NULL,                          -- Offline OAuth token de la app pública
    refresh_token TEXT,
    granted_scopes TEXT[] NOT NULL DEFAULT '{}',
    shop_name TEXT,
    shop_email TEXT,
    shop_plan_name TEXT,                                 -- Ej: 'basic', 'shopify', 'advanced', 'shopify_plus'
    currency_code TEXT NOT NULL DEFAULT 'CLP',
    billing_status TEXT NOT NULL DEFAULT 'active',       -- 'active' | 'trial' | 'frozen' | 'cancelled'
    billing_plan TEXT NOT NULL DEFAULT 'free',
    linked_comercio TEXT,                                -- Opcional: vínculo con comercio en WMS Stocka
    installed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT TIMEZONE('utc', NOW()),
    uninstalled_at TIMESTAMP WITH TIME ZONE,
    is_active BOOLEAN NOT NULL DEFAULT true,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT TIMEZONE('utc', NOW())
);

CREATE INDEX IF NOT EXISTS idx_shopify_shipping_shops_active
    ON public.shopify_shipping_shops (is_active)
    WHERE is_active = true;

-- 4. Configuración de tarifas y estado de sincronización por tienda Shopify
CREATE TABLE IF NOT EXISTS public.shopify_shipping_configs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    shop_id UUID NOT NULL UNIQUE REFERENCES public.shopify_shipping_shops(id) ON DELETE CASCADE,
    shop_domain TEXT NOT NULL UNIQUE,
    profile_id UUID NOT NULL REFERENCES public.shipping_rate_profiles(id),
    -- Overrides opcionales del comercio (IVA, margen, redondeo, envío gratis, etiquetas, exclusiones)
    custom_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Identificadores en Shopify (GraphQL GIDs)
    shopify_delivery_profile_id TEXT,                    -- gid://shopify/DeliveryProfile/...
    shopify_location_group_id TEXT,                      -- gid://shopify/DeliveryLocationGroup/...
    shopify_customization_id TEXT,                       -- gid://shopify/DeliveryCustomization/...
    shopify_validation_id TEXT,                          -- gid://shopify/Validation/...
    -- Control de versiones y notificación de actualización manual
    last_synced_version_id UUID REFERENCES public.shipping_rate_versions(id) ON DELETE SET NULL,
    last_synced_hash TEXT,
    last_synced_at TIMESTAMP WITH TIME ZONE,
    sync_status TEXT NOT NULL DEFAULT 'never_synced'
        CHECK (sync_status IN ('never_synced', 'syncing', 'synced', 'error')),
    sync_error TEXT,
    -- Notificación cuando proveedores actualizan tarifas (el comercio aprueba y presiona "Actualizar tarifas")
    has_pending_update BOOLEAN NOT NULL DEFAULT false,
    pending_version_id UUID REFERENCES public.shipping_rate_versions(id) ON DELETE SET NULL,
    pending_diff_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    pending_notified_at TIMESTAMP WITH TIME ZONE,
    notify_email_on_rate_change BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT TIMEZONE('utc', NOW()),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT TIMEZONE('utc', NOW())
);

CREATE INDEX IF NOT EXISTS idx_shopify_shipping_configs_pending
    ON public.shopify_shipping_configs (has_pending_update)
    WHERE has_pending_update = true;

-- 5. Bitácora de sincronizaciones y descargas
CREATE TABLE IF NOT EXISTS public.shopify_shipping_sync_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    shop_id UUID NOT NULL REFERENCES public.shopify_shipping_shops(id) ON DELETE CASCADE,
    shop_domain TEXT NOT NULL,
    version_id UUID REFERENCES public.shipping_rate_versions(id) ON DELETE SET NULL,
    profile_code TEXT NOT NULL,
    trigger_type TEXT NOT NULL DEFAULT 'manual_merchant' -- 'manual_merchant' | 'initial_setup' | 'profile_change'
        CHECK (trigger_type IN ('manual_merchant', 'initial_setup', 'profile_change', 'admin_forced')),
    status TEXT NOT NULL CHECK (status IN ('started', 'success', 'error')),
    zones_synced INTEGER NOT NULL DEFAULT 0,
    rates_synced INTEGER NOT NULL DEFAULT 0,
    metafield_bytes JSONB NOT NULL DEFAULT '{}'::jsonb,
    duration_ms INTEGER,
    error_message TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT TIMEZONE('utc', NOW())
);

CREATE INDEX IF NOT EXISTS idx_shopify_shipping_sync_logs_shop
    ON public.shopify_shipping_sync_logs (shop_domain, created_at DESC);

-- ============================================================================
-- RLS (Row Level Security)
-- ============================================================================
ALTER TABLE public.shipping_rate_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shipping_rate_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shopify_shipping_shops ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shopify_shipping_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shopify_shipping_sync_logs ENABLE ROW LEVEL SECURITY;

-- Lectura de perfiles y versiones para usuarios autenticados del WMS
DROP POLICY IF EXISTS "Authenticated read shipping_rate_profiles" ON public.shipping_rate_profiles;
CREATE POLICY "Authenticated read shipping_rate_profiles" ON public.shipping_rate_profiles
    FOR SELECT USING (auth.role() = 'authenticated' AND is_active = true);

DROP POLICY IF EXISTS "Admin manage shipping_rate_profiles" ON public.shipping_rate_profiles;
CREATE POLICY "Admin manage shipping_rate_profiles" ON public.shipping_rate_profiles
    FOR ALL USING (
        EXISTS (SELECT 1 FROM public.profiles WHERE profiles.id = auth.uid() AND profiles.role = 'admin')
    );

DROP POLICY IF EXISTS "Authenticated read shipping_rate_versions" ON public.shipping_rate_versions;
CREATE POLICY "Authenticated read shipping_rate_versions" ON public.shipping_rate_versions
    FOR SELECT USING (auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Admin manage shipping_rate_versions" ON public.shipping_rate_versions;
CREATE POLICY "Admin manage shipping_rate_versions" ON public.shipping_rate_versions
    FOR ALL USING (
        EXISTS (SELECT 1 FROM public.profiles WHERE profiles.id = auth.uid() AND profiles.role = 'admin')
    );

-- Las tablas shopify_shipping_* contienen access_token / configs sensibles: solo service_role y admin WMS
DROP POLICY IF EXISTS "Admin manage shopify_shipping_shops" ON public.shopify_shipping_shops;
CREATE POLICY "Admin manage shopify_shipping_shops" ON public.shopify_shipping_shops
    FOR ALL USING (
        EXISTS (SELECT 1 FROM public.profiles WHERE profiles.id = auth.uid() AND profiles.role = 'admin')
    );

DROP POLICY IF EXISTS "Admin manage shopify_shipping_configs" ON public.shopify_shipping_configs;
CREATE POLICY "Admin manage shopify_shipping_configs" ON public.shopify_shipping_configs
    FOR ALL USING (
        EXISTS (SELECT 1 FROM public.profiles WHERE profiles.id = auth.uid() AND profiles.role = 'admin')
    );

DROP POLICY IF EXISTS "Admin read shopify_shipping_sync_logs" ON public.shopify_shipping_sync_logs;
CREATE POLICY "Admin read shopify_shipping_sync_logs" ON public.shopify_shipping_sync_logs
    FOR SELECT USING (
        EXISTS (SELECT 1 FROM public.profiles WHERE profiles.id = auth.uid() AND profiles.role = 'admin')
    );

GRANT ALL ON public.shipping_rate_versions TO postgres, service_role;
GRANT ALL ON public.shipping_rate_profiles TO postgres, service_role;
GRANT ALL ON public.shopify_shipping_shops TO postgres, service_role;
GRANT ALL ON public.shopify_shipping_configs TO postgres, service_role;
GRANT ALL ON public.shopify_shipping_sync_logs TO postgres, service_role;

GRANT SELECT ON public.shipping_rate_versions TO authenticated;
GRANT SELECT ON public.shipping_rate_profiles TO authenticated;

-- ============================================================================
-- SEED: 4 Perfiles Estándar de Tarifas Stocka (IVA incluido x1.19 por defecto)
-- ============================================================================
INSERT INTO public.shipping_rate_profiles (code, name, description, is_system, is_active, sort_order, config)
VALUES
(
    'stocka_rm_plus_couriers',
    'Stocka RM + Couriers Nacionales',
    'Usa tarifa STOCKA para las 36 comunas con cobertura RM y ofrece Bluexpress, Starken y Chilexpress para comunas periféricas de RM y todas las demás regiones de Chile.',
    true, true, 10,
    '{
      "rules": {
        "rm_stocka_covered": { "couriers": ["stocka"], "priority_order": ["stocka"] },
        "rm_non_stocka":     { "couriers": ["bluexpress", "starken", "chilexpress"], "priority_order": ["cheapest_first"] },
        "other_regions":     { "couriers": ["bluexpress", "starken", "chilexpress"], "priority_order": ["cheapest_first"] }
      },
      "pricing": {
        "tax_mode": "iva_included",
        "iva_rate": 0.19,
        "margin_type": "none",
        "margin_value": 0,
        "rounding_step": 10,
        "rounding_mode": "ceil",
        "over_max_weight_policy": "use_top_bracket",
        "free_shipping": {
          "enabled": false,
          "min_subtotal_clp": 50000,
          "scope": "rm_stocka_only",
          "hide_paid_when_free": false,
          "label": "Envío Gratis"
        }
      },
      "display": {
        "show_transit_days": true,
        "labels": {
          "stocka": "Despacho Stocka (RM)",
          "bluexpress": "Bluexpress Estándar",
          "starken": "Starken Domicilio",
          "chilexpress": "Chilexpress Express"
        },
        "no_coverage_message": "Lo sentimos, actualmente no tenemos cobertura de despacho en la comuna ingresada."
      }
    }'::jsonb
),
(
    'stocka_rm_only',
    'Solo Despachos RM (Cobertura Stocka)',
    'Ofrece despachos exclusivamente en las 36 comunas de la Región Metropolitana con cobertura directa STOCKA. Bloquea otras comunas y regiones en el checkout.',
    true, true, 20,
    '{
      "rules": {
        "rm_stocka_covered": { "couriers": ["stocka"], "priority_order": ["stocka"] },
        "rm_non_stocka":     { "couriers": [], "priority_order": [] },
        "other_regions":     { "couriers": [], "priority_order": [] }
      },
      "pricing": {
        "tax_mode": "iva_included",
        "iva_rate": 0.19,
        "margin_type": "none",
        "margin_value": 0,
        "rounding_step": 10,
        "rounding_mode": "ceil",
        "over_max_weight_policy": "use_top_bracket",
        "free_shipping": {
          "enabled": false,
          "min_subtotal_clp": 50000,
          "scope": "rm_stocka_only",
          "hide_paid_when_free": true,
          "label": "Envío Gratis RM"
        }
      },
      "display": {
        "show_transit_days": true,
        "labels": {
          "stocka": "Despacho Stocka (RM)",
          "bluexpress": "Bluexpress Estándar",
          "starken": "Starken Domicilio",
          "chilexpress": "Chilexpress Express"
        },
        "no_coverage_message": "Lo sentimos, actualmente solo despachamos a comunas urbanas de la Región Metropolitana."
      }
    }'::jsonb
),
(
    'couriers_only',
    'Solo Couriers (Todo Chile)',
    'Ofrece Bluexpress, Starken y Chilexpress en las 346 comunas de Chile (incluyendo RM), ordenado automáticamente desde la alternativa más económica.',
    true, true, 30,
    '{
      "rules": {
        "rm_stocka_covered": { "couriers": ["bluexpress", "starken", "chilexpress"], "priority_order": ["cheapest_first"] },
        "rm_non_stocka":     { "couriers": ["bluexpress", "starken", "chilexpress"], "priority_order": ["cheapest_first"] },
        "other_regions":     { "couriers": ["bluexpress", "starken", "chilexpress"], "priority_order": ["cheapest_first"] }
      },
      "pricing": {
        "tax_mode": "iva_included",
        "iva_rate": 0.19,
        "margin_type": "none",
        "margin_value": 0,
        "rounding_step": 10,
        "rounding_mode": "ceil",
        "over_max_weight_policy": "use_top_bracket",
        "free_shipping": {
          "enabled": false,
          "min_subtotal_clp": 60000,
          "scope": "all",
          "hide_paid_when_free": false,
          "label": "Envío Gratis Estándar"
        }
      },
      "display": {
        "show_transit_days": true,
        "labels": {
          "stocka": "Despacho Stocka (RM)",
          "bluexpress": "Bluexpress Estándar",
          "starken": "Starken Domicilio",
          "chilexpress": "Chilexpress Express"
        },
        "no_coverage_message": "Lo sentimos, no encontramos cobertura de courier para la comuna ingresada."
      }
    }'::jsonb
),
(
    'stocka_all_plus_couriers',
    'Stocka + Couriers en RM (Cliente elige)',
    'En comunas RM con cobertura Stocka muestra la tarifa Stocka primero junto a Bluexpress, Starken y Chilexpress. En el resto del país ofrece los 3 couriers.',
    true, true, 40,
    '{
      "rules": {
        "rm_stocka_covered": { "couriers": ["stocka", "bluexpress", "starken", "chilexpress"], "priority_order": ["stocka", "cheapest_first"] },
        "rm_non_stocka":     { "couriers": ["bluexpress", "starken", "chilexpress"], "priority_order": ["cheapest_first"] },
        "other_regions":     { "couriers": ["bluexpress", "starken", "chilexpress"], "priority_order": ["cheapest_first"] }
      },
      "pricing": {
        "tax_mode": "iva_included",
        "iva_rate": 0.19,
        "margin_type": "none",
        "margin_value": 0,
        "rounding_step": 10,
        "rounding_mode": "ceil",
        "over_max_weight_policy": "use_top_bracket",
        "free_shipping": {
          "enabled": false,
          "min_subtotal_clp": 50000,
          "scope": "rm_stocka_only",
          "hide_paid_when_free": false,
          "label": "Envío Gratis (Stocka)"
        }
      },
      "display": {
        "show_transit_days": true,
        "labels": {
          "stocka": "Despacho Stocka (RM)",
          "bluexpress": "Bluexpress Estándar",
          "starken": "Starken Domicilio",
          "chilexpress": "Chilexpress Express"
        },
        "no_coverage_message": "Lo sentimos, actualmente no tenemos cobertura de despacho en la comuna ingresada."
      }
    }'::jsonb
)
ON CONFLICT (code) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    config = EXCLUDED.config,
    sort_order = EXCLUDED.sort_order,
    updated_at = TIMEZONE('utc', NOW());
