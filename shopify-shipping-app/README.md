# Stocka Tarifas de Envío Chile — App Pública Shopify (Sin CCS / Shopify Basic)

Aplicación pública (**Listed en Shopify App Store**) para mostrar tarifas de envío chilenas exactas en Shopify Checkout **sin requerir Carrier-Calculated Shipping (CCS)**, compatible con todos los planes de Shopify (incluido **Shopify Basic**).

## Arquitectura (Sin CCS)
1. **16 Zonas Regionales Nativas (`CL-AP` a `CL-MA`)**: Al sincronizar, la app crea solo los tramos/precios únicos necesarios dentro de cada región vía GraphQL (`deliveryProfileUpdate` en lotes de ≤ 5 zonas).
2. **Delivery Customization Function (`cart.delivery-options.transform.run`)**: Se ejecuta dentro de Shopify Checkout en milisegundos. Lee los 4 metafields planos (`cfg`, `t`, `m1`, `m2` — todos `< 7 KB`, muy por debajo del tope de 10 KB), identifica la comuna (con normalización de tildes, alias chilenos y *fuzzy matching* regional), oculta tarifas no aplicables, renombra con nombre del courier + días hábiles y ordena según el perfil.
3. **Cart & Checkout Validation Function (`cart.validations.generate.run`)**: Valida comuna/cobertura únicamente en `CHECKOUT_COMPLETION` (nunca bloquea ediciones del carrito) y omite pedidos con retiro en tienda (`PICK_UP`).
4. **Theme App Extension (`stocka-comuna-selector`)**: Bloque desplegable opcional con las 346 comunas de Chile agrupadas en 16 regiones para pre-llenar el checkout desde el carrito.
5. **Actualización Manual Aprobada por Tienda**: Cuando Stocka publica un nuevo tarifario maestro (`scripts/publish_master_rates.mjs`), solo las tiendas cuyo perfil usa couriers modificados reciben alerta (`has_pending_update = true` + correo opcional). El comercio puede descargar su planilla `.xlsx`/`.csv` actualizada y presionar **"Actualizar tarifas en Shopify"** cuando decida aplicar los nuevos precios.

## Perfiles Estándar Incluidos
- `stocka_rm_plus_couriers`: Stocka en 36 comunas RM + Bluexpress, Starken y Chilexpress en el resto de Chile.
- `stocka_rm_only`: Solo despachos en las 36 comunas con cobertura Stocka RM (1 zona, 14–15 tarifas nativas totales).
- `couriers_only`: Bluexpress, Starken y Chilexpress en las 346 comunas de Chile.
- `stocka_all_plus_couriers`: Stocka + los 3 couriers en RM (Stocka primero) + 3 couriers en regiones.

Todos los perfiles incluyen **IVA (× 1,19) por defecto** y permiten configurar por tienda: modo IVA/Neto, redondeo (`$1`, `$10`, `$100`, `$500`), margen o subsidio (`%` o CLP fijo) y envío gratis condicional.

## Pasos de Despliegue y Publicación en Shopify App Store
1. **Aplicar Schema en Supabase:** Ejecutar `supabase/supabase_schema_shopify_shipping_app.sql` en el SQL Editor de Supabase.
2. **Publicar versión inicial del tarifario maestro:**
   ```bash
   npm run compile-rates
   node shopify-shipping-app/scripts/publish_master_rates.mjs --label "Tarifario Base Inicial"
   ```
3. **Crear App Pública en Shopify Partners:**
   - Ir a [Shopify Partners](https://partners.shopify.com) → Apps → Create App → elegir distribución **Public (Shopify App Store - Listed)**.
   - Copiar `Client ID` y `Client Secret` a `.env` y actualizar `client_id` + `application_url` en `shopify-shipping-app/shopify.app.toml`.
4. **Desplegar Extensiones (Functions + Theme Extension):**
   ```bash
   cd shopify-shipping-app
   npm install
   npx shopify app deploy
   ```
5. **Desplegar Backend Embebido (`server/index.mjs`):**
   - Subir a tu hosting Node.js HTTPS (Railway, Render, Fly.io, Cloud Run o VPS) con las variables de `.env.example`.
6. **Probar en Development Store (Plan Basic sin CCS):**
   - Instalar vía `/auth?shop=tu-dev-store.myshopify.com`, elegir perfil, hacer clic en **"Actualizar tarifas en Shopify"**, y probar checkout en Providencia, Buin, Algarrobo, Antofagasta y una comuna inválida.
7. **Enviar a Shopify App Store Review:**
   - Completar listado (capturas, video demo de checkout en plan Basic sin CCS, política de privacidad y Billing si aplica) y enviar a revisión.

## Pruebas Locales y Preview
```bash
# Ejecutar suite automatizada (compilador, límites < 10 KB, 346 comunas x 7 tramos x 4 perfiles, simulador Functions y Excel/CSV)
node --test shopify-shipping-app/tests/*.test.mjs

# Levantar interfaz embebida en modo preview local (http://localhost:3080)
ALLOW_DEV_PREVIEW=true node shopify-shipping-app/server/index.mjs
```
