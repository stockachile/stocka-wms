// js/tracking_widget_customizer.js - Panel de Personalización de Tracking para Sellers
import supabase from './supabase.js';

// Valores por defecto
function getDefaultConfig(commerceName) {
  return {
    primary_color: '#5c24ff',
    background_color: 'transparent',
    brand_name: commerceName || '',
    logo_url: '',
    support_wa: '',
    support_email: '',
    show_picking: true,
    show_courier_link: true
  };
}

// Generar token único para la configuración de tracking del comercio
function getTrackingConfigToken(commerceName) {
  const norm = String(commerceName || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_-]/g, '');
  return ('tw_cfg_' + norm).slice(0, 64);
}

// Cargar configuración guardada
export async function loadTrackingWidgetConfig(commerceName) {
  const normName = (commerceName || '').trim();
  let localData = null;
  try {
    const raw = localStorage.getItem('stocka_tw_config_' + normName);
    if (raw) localData = JSON.parse(raw);
  } catch (e) {}

  try {
    const tokenKey = getTrackingConfigToken(normName);
    let { data, error } = await supabase
      .from('qr_codes')
      .select('id, description')
      .eq('token', tokenKey)
      .eq('status', 'active')
      .maybeSingle();

    if (!data && !error) {
      const res2 = await supabase
        .from('qr_codes')
        .select('id, description')
        .eq('type', 'system_badge')
        .ilike('title', normName)
        .eq('status', 'active')
        .maybeSingle();
      if (res2 && res2.data) data = res2.data;
    }

    if (data && data.description) {
      const parsed = JSON.parse(data.description);
      return { ...getDefaultConfig(normName), ...parsed, id: data.id };
    }
  } catch (err) {
    console.warn("Aviso consultando configuración de tracking en Supabase:", err);
  }

  return localData ? { ...getDefaultConfig(normName), ...localData } : getDefaultConfig(normName);
}

// Guardar configuración
export async function saveTrackingWidgetConfig(commerceName, config) {
  const normName = (commerceName || '').trim();
  try {
    localStorage.setItem('stocka_tw_config_' + normName, JSON.stringify(config));
  } catch (e) {}

  try {
    const tokenKey = getTrackingConfigToken(normName);

    let { data: existing } = await supabase
      .from('qr_codes')
      .select('id')
      .eq('token', tokenKey)
      .maybeSingle();

    if (!existing) {
      const res2 = await supabase
        .from('qr_codes')
        .select('id')
        .eq('type', 'system_badge')
        .ilike('title', normName)
        .maybeSingle();
      if (res2 && res2.data) existing = res2.data;
    }

    const cleanConfig = { ...config };
    delete cleanConfig.id;

    if (existing && existing.id) {
      const { error } = await supabase
        .from('qr_codes')
        .update({
          token: tokenKey,
          type: 'system_badge',
          title: normName,
          description: JSON.stringify(cleanConfig),
          status: 'active',
          updated_at: new Date().toISOString()
        })
        .eq('id', existing.id);
      if (error) throw error;
    } else {
      const { error } = await supabase
        .from('qr_codes')
        .insert([{
          token: tokenKey,
          type: 'system_badge',
          title: normName,
          description: JSON.stringify(cleanConfig),
          status: 'active'
        }]);
      if (error) throw error;
    }
    return { success: true };
  } catch (err) {
    console.error("Error guardando configuración de tracking:", err);
    throw err;
  }
}

// Renderizar la vista principal del personalizador
export async function renderTrackingWidgetCustomizer() {
  const appContent = document.getElementById('app-content');
  if (!appContent) return;

  const currentCompany = window.currentCompany || window.currentUserProfile?.comercio || window.currentUserProfile?.company_name || '';
  const assignedComercios = currentCompany
    .split(',')
    .map(c => c.trim())
    .filter(c => c && c.toLowerCase() !== 'no asignado');

  if (assignedComercios.length === 0) {
    appContent.innerHTML = `
      <div class="alert alert-warning" style="display: block; margin: 2rem;">
        <i class="ri-error-warning-line"></i> No tienes comercios asociados para personalizar el portal de tracking.
      </div>
    `;
    return;
  }

  if (!window.activeTrackingCommerce || !assignedComercios.includes(window.activeTrackingCommerce)) {
    window.activeTrackingCommerce = assignedComercios[0];
  }

  appContent.innerHTML = `
    <div style="display: flex; justify-content: center; align-items: center; min-height: 350px;">
      <div style="text-align: center;">
        <i class="ri-loader-4-line ri-spin" style="font-size: 2.5rem; color: var(--color-primary);"></i>
        <p style="margin-top: 1rem; color: var(--color-text-muted);">Cargando personalizador de tracking...</p>
      </div>
    </div>
  `;

  const config = await loadTrackingWidgetConfig(window.activeTrackingCommerce);
  renderCustomizerUI(appContent, assignedComercios, config);
}

function renderCustomizerUI(container, comerciosList, initialConfig) {
  let state = { ...initialConfig };

  const commerceOptions = comerciosList.map(c => 
    `<option value="${escapeHtml(c)}" ${c === window.activeTrackingCommerce ? 'selected' : ''}>${escapeHtml(c)}</option>`
  ).join('');

  container.innerHTML = `
    <div class="tw-customizer-wrap" id="tracking-customizer-app" style="max-width: 1400px; margin: 0 auto; padding: 1.5rem 0.5rem 3rem 0.5rem;">
      
      <!-- Top Title and Selector Header -->
      <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg, 12px); padding: 1.5rem; margin-bottom: 1.25rem; box-shadow: var(--shadow-sm);">
        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 1rem;">
          <div>
            <div style="display: inline-flex; align-items: center; gap: 0.5rem; background: rgba(92, 36, 255, 0.1); color: #5c24ff; padding: 0.3rem 0.75rem; border-radius: 99px; font-size: 0.8rem; font-weight: 700; margin-bottom: 0.5rem;">
              <i class="ri-palette-line"></i> White-Label Customizer
            </div>
            <h2 style="font-size: 1.5rem; font-weight: 800; color: var(--color-text-main); margin: 0;">Portal de Seguimiento para tu Tienda</h2>
            <p style="color: var(--color-text-muted); font-size: 0.9rem; margin-top: 0.25rem;">
              Personaliza los colores, logotipo, mensajes y botones del tracking para que se integre 100% al diseño de tu web (Shopify, WooCommerce, Jumpseller, etc.).
            </p>
          </div>
          
          <div style="display: flex; align-items: center; gap: 0.75rem;">
            <label style="font-weight: 700; font-size: 0.85rem; color: var(--color-text-main);">Tienda:</label>
            <select id="tw-select-commerce" class="form-input" style="padding: 0.5rem 1rem; font-weight: 600; min-width: 220px; border-radius: 8px;">
              ${commerceOptions}
            </select>
          </div>
        </div>

        <!-- Quick 3-Steps Workflow Banner -->
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 0.85rem; margin-top: 1.25rem; padding-top: 1.25rem; border-top: 1px solid var(--color-border);">
          <div style="display: flex; align-items: flex-start; gap: 0.75rem; background: rgba(92, 36, 255, 0.04); border: 1px solid rgba(92, 36, 255, 0.14); border-radius: 10px; padding: 0.85rem 1rem;">
            <div style="width: 28px; height: 28px; border-radius: 50%; background: #5c24ff; color: #fff; font-weight: 800; font-size: 0.82rem; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">1</div>
            <div>
              <div style="font-weight: 800; font-size: 0.85rem; color: var(--color-text-main);">Personaliza tu Diseño</div>
              <div style="font-size: 0.76rem; color: var(--color-text-muted); line-height: 1.35; margin-top: 2px;">Elige tu color corporativo, logo y canales de soporte viendo la vista previa en vivo.</div>
            </div>
          </div>
          <div style="display: flex; align-items: flex-start; gap: 0.75rem; background: rgba(16, 185, 129, 0.05); border: 1px solid rgba(16, 185, 129, 0.18); border-radius: 10px; padding: 0.85rem 1rem;">
            <div style="width: 28px; height: 28px; border-radius: 50%; background: #10b981; color: #fff; font-weight: 800; font-size: 0.82rem; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">2</div>
            <div>
              <div style="font-weight: 800; font-size: 0.85rem; color: var(--color-text-main);">Guarda tu Configuración</div>
              <div style="font-size: 0.76rem; color: var(--color-text-muted); line-height: 1.35; margin-top: 2px;">Presiona <strong>"Guardar Configuración"</strong> para aplicarla automáticamente a todos tus pedidos.</div>
            </div>
          </div>
          <div style="display: flex; align-items: flex-start; gap: 0.75rem; background: rgba(37, 99, 235, 0.05); border: 1px solid rgba(37, 99, 235, 0.18); border-radius: 10px; padding: 0.85rem 1rem;">
            <div style="width: 28px; height: 28px; border-radius: 50%; background: #2563eb; color: #fff; font-weight: 800; font-size: 0.82rem; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">3</div>
            <div>
              <div style="font-weight: 800; font-size: 0.85rem; color: var(--color-text-main);">Instálalo en tu Tienda</div>
              <div style="font-size: 0.76rem; color: var(--color-text-muted); line-height: 1.35; margin-top: 2px;">Copia el código HTML y pégalo en una página de tu web siguiendo la guía paso a paso de abajo.</div>
            </div>
          </div>
        </div>
      </div>

      <!-- Main 2-Columns Layout: Form Controls (Left) & Live Preview (Right) -->
      <div style="display: grid; grid-template-columns: minmax(360px, 1.1fr) minmax(380px, 1.2fr); gap: 1.5rem; align-items: start;">
        
        <!-- Left: Configuration Controls -->
        <div style="display: flex; flex-direction: column; gap: 1.25rem;">
          
          <!-- Card 1: Colors & Visual Identity -->
          <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: 12px; padding: 1.5rem; box-shadow: var(--shadow-sm);">
            <h3 style="font-size: 1.05rem; font-weight: 800; color: var(--color-text-main); margin-bottom: 1.25rem; display: flex; align-items: center; gap: 0.5rem;">
              <i class="ri-paint-brush-line" style="color: var(--color-primary);"></i> 1. Identidad Visual y Colores
            </h3>

            <!-- Color Primario -->
            <div class="form-group" style="margin-bottom: 1.25rem;">
              <label class="form-label" style="font-weight: 700;">Color Primario de tu Marca (Botones y Pasos):</label>
              <div style="display: flex; align-items: center; gap: 0.75rem;">
                <input type="color" id="tw-color-picker" value="${state.primary_color || '#5c24ff'}" style="width: 46px; height: 42px; border: 1px solid var(--color-border); border-radius: 8px; cursor: pointer; padding: 2px;">
                <input type="text" id="tw-color-hex" value="${state.primary_color || '#5c24ff'}" maxlength="7" class="form-input" style="font-family: monospace; font-weight: 700; width: 130px;">
                <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                  <button type="button" class="tw-preset-btn" data-color="#5c24ff" title="Stocka Púrpura" style="background: #5c24ff; width: 26px; height: 26px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.2); cursor: pointer;"></button>
                  <button type="button" class="tw-preset-btn" data-color="#e11d48" title="Rosa Fucsia" style="background: #e11d48; width: 26px; height: 26px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.2); cursor: pointer;"></button>
                  <button type="button" class="tw-preset-btn" data-color="#059669" title="Esmeralda" style="background: #059669; width: 26px; height: 26px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.2); cursor: pointer;"></button>
                  <button type="button" class="tw-preset-btn" data-color="#2563eb" title="Azul Royal" style="background: #2563eb; width: 26px; height: 26px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.2); cursor: pointer;"></button>
                  <button type="button" class="tw-preset-btn" data-color="#0f172a" title="Negro Ébano" style="background: #0f172a; width: 26px; height: 26px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.2); cursor: pointer;"></button>
                  <button type="button" class="tw-preset-btn" data-color="#ea580c" title="Naranja" style="background: #ea580c; width: 26px; height: 26px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.2); cursor: pointer;"></button>
                </div>
              </div>
              <span style="font-size: 0.75rem; color: var(--color-text-muted); display: block; margin-top: 0.35rem;">Define el color del botón "Consultar Estado", insignias y pasos activos.</span>
            </div>

            <!-- Fondo del Widget -->
            <div class="form-group" style="margin-bottom: 1.25rem;">
              <label class="form-label" style="font-weight: 700;">Color de Fondo del Widget:</label>
              <div style="display: flex; gap: 0.75rem; flex-wrap: wrap;">
                <label style="display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.5rem 0.85rem; border: 1px solid var(--color-border); border-radius: 8px; cursor: pointer; background: var(--color-surface); font-size: 0.85rem; font-weight: 600;">
                  <input type="radio" name="tw-bg-choice" value="transparent" ${state.background_color === 'transparent' ? 'checked' : ''}>
                  <span>Transparente (Recomendado para Shopify)</span>
                </label>
                <label style="display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.5rem 0.85rem; border: 1px solid var(--color-border); border-radius: 8px; cursor: pointer; background: var(--color-surface); font-size: 0.85rem; font-weight: 600;">
                  <input type="radio" name="tw-bg-choice" value="#ffffff" ${state.background_color === '#ffffff' ? 'checked' : ''}>
                  <span>Blanco Puro</span>
                </label>
                <label style="display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.5rem 0.85rem; border: 1px solid var(--color-border); border-radius: 8px; cursor: pointer; background: var(--color-surface); font-size: 0.85rem; font-weight: 600;">
                  <input type="radio" name="tw-bg-choice" value="#f8fafc" ${state.background_color === '#f8fafc' ? 'checked' : ''}>
                  <span>Gris Suave (#f8fafc)</span>
                </label>
              </div>
            </div>

            <!-- Nombre de Marca -->
            <div class="form-group" style="margin-bottom: 1.25rem;">
              <label class="form-label" style="font-weight: 700;">Nombre Comercial de tu Tienda:</label>
              <input type="text" id="tw-brand-name" value="${escapeHtml(state.brand_name || '')}" class="form-input" placeholder="Ej: Joyas Gloss Crystal">
              <span style="font-size: 0.75rem; color: var(--color-text-muted); display: block; margin-top: 0.35rem;">Se mostrará en el encabezado de seguimiento para tus clientes.</span>
            </div>

            <!-- URL del Logotipo -->
            <div class="form-group" style="margin-bottom: 0;">
              <label class="form-label" style="font-weight: 700;">URL del Logotipo de tu Tienda (PNG / SVG transparente):</label>
              <input type="url" id="tw-logo-url" value="${escapeHtml(state.logo_url || '')}" class="form-input" placeholder="https://mitienda.cl/cdn/logo.png">
              <span style="font-size: 0.75rem; color: var(--color-text-muted); display: block; margin-top: 0.35rem; line-height: 1.4;">
                Aparecerá en la parte superior del portal.<br>
                💡 <strong>¿Cómo obtener el link en Shopify?</strong> Ve a <em>Contenido → Archivos</em>, sube tu logo y haz clic en el ícono de <strong>Copiar enlace</strong>.
              </span>
            </div>
          </div>

          <!-- Card 2: Support Channels -->
          <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: 12px; padding: 1.5rem; box-shadow: var(--shadow-sm);">
            <h3 style="font-size: 1.05rem; font-weight: 800; color: var(--color-text-main); margin-bottom: 1.25rem; display: flex; align-items: center; gap: 0.5rem;">
              <i class="ri-customer-service-2-line" style="color: #10b981;"></i> 2. Canales de Atención Directa
            </h3>

            <!-- WhatsApp de Soporte -->
            <div class="form-group" style="margin-bottom: 1.25rem;">
              <label class="form-label" style="font-weight: 700;">WhatsApp de Atención a Clientes (Opcional):</label>
              <div style="display: flex; align-items: center; gap: 0.5rem;">
                <span style="padding: 0.75rem; background: #ecfdf5; color: #059669; border: 1px solid #a7f3d0; border-radius: 8px; font-weight: 700; font-size: 0.9rem;">
                  <i class="ri-whatsapp-fill"></i> +56
                </span>
                <input type="tel" id="tw-support-wa" value="${escapeHtml(state.support_wa || '')}" class="form-input" placeholder="912345678" style="flex: 1;">
              </div>
              <span style="font-size: 0.75rem; color: var(--color-text-muted); display: block; margin-top: 0.35rem;">
                Añadirá un botón verde destacado <em>"¿Dudas con tu pedido? Chatea con nosotros por WhatsApp"</em> en la pantalla de consulta.
              </span>
            </div>

            <!-- Email de Soporte -->
            <div class="form-group" style="margin-bottom: 0;">
              <label class="form-label" style="font-weight: 700;">Email de Contacto / Post-Venta:</label>
              <input type="email" id="tw-support-email" value="${escapeHtml(state.support_email || '')}" class="form-input" placeholder="soporte@mitienda.cl">
            </div>
          </div>

          <!-- Card 3: Display Toggles -->
          <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: 12px; padding: 1.5rem; box-shadow: var(--shadow-sm);">
            <h3 style="font-size: 1.05rem; font-weight: 800; color: var(--color-text-main); margin-bottom: 1.25rem; display: flex; align-items: center; gap: 0.5rem;">
              <i class="ri-toggle-line" style="color: #6366f1;"></i> 3. Preferencias de Visualización
            </h3>

            <div style="display: flex; flex-direction: column; gap: 1rem;">
              <label style="display: flex; align-items: center; justify-content: space-between; cursor: pointer; padding: 0.5rem 0;">
                <div>
                  <div style="font-weight: 700; font-size: 0.9rem; color: var(--color-text-main);">Mostrar Detalle de Preparación en Bodega</div>
                  <div style="font-size: 0.78rem; color: var(--color-text-muted);">Muestra el acordeón con el empaque, unidades verificadas y sucursal de armado.</div>
                </div>
                <input type="checkbox" id="tw-show-picking" ${state.show_picking !== false ? 'checked' : ''} style="width: 20px; height: 20px; accent-color: var(--color-primary); cursor: pointer;">
              </label>

              <label style="display: flex; align-items: center; justify-content: space-between; cursor: pointer; padding: 0.5rem 0; border-top: 1px solid var(--color-border);">
                <div>
                  <div style="font-weight: 700; font-size: 0.9rem; color: var(--color-text-main);">Botón de Rastreo Courier Externo</div>
                  <div style="font-size: 0.78rem; color: var(--color-text-muted);">Permite al cliente hacer clic para ver el seguimiento en Starken, Blue Express o Chilexpress.</div>
                </div>
                <input type="checkbox" id="tw-show-courier" ${state.show_courier_link !== false ? 'checked' : ''} style="width: 20px; height: 20px; accent-color: var(--color-primary); cursor: pointer;">
              </label>
            </div>
          </div>

          <!-- Save Button -->
          <div style="display: flex; gap: 1rem;">
            <button type="button" id="btn-save-tw-settings" class="btn btn-primary" style="flex: 1; padding: 0.9rem 1.5rem; font-size: 1rem; font-weight: 800; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem; box-shadow: var(--shadow-md);">
              <i class="ri-save-3-line"></i> Guardar Configuración de Tracking
            </button>
          </div>

        </div>

        <!-- Right: Real-time Live Preview & Code Generator -->
        <div style="position: sticky; top: 90px; display: flex; flex-direction: column; gap: 1.25rem;">
          
          <!-- Live Preview Window -->
          <div style="background: #ffffff; border: 1px solid #cbd5e1; border-radius: 14px; overflow: hidden; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.1);">
            
            <!-- Window Header (Mac style browser bar) -->
            <div style="background: #f1f5f9; padding: 0.65rem 1rem; border-bottom: 1px solid #e2e8f0; display: flex; align-items: center; gap: 0.5rem;">
              <span style="width: 10px; height: 10px; border-radius: 50%; background: #ef4444; display: inline-block;"></span>
              <span style="width: 10px; height: 10px; border-radius: 50%; background: #f59e0b; display: inline-block;"></span>
              <span style="width: 10px; height: 10px; border-radius: 50%; background: #10b981; display: inline-block;"></span>
              <span id="tw-preview-url-bar" style="margin-left: 0.5rem; background: #ffffff; padding: 0.25rem 0.75rem; border-radius: 6px; border: 1px solid #e2e8f0; font-size: 0.75rem; font-family: monospace; color: #64748b; flex: 1;">
                mitienda.cl/pages/seguimiento-de-tu-pedido
              </span>
              <span style="font-size: 0.75rem; font-weight: 700; color: #5c24ff; background: #ede9fe; padding: 2px 8px; border-radius: 99px;">
                Vista Previa en Vivo
              </span>
            </div>

            <!-- Preview Canvas (Simulated Tracking Widget) -->
            <div id="tw-preview-canvas" style="padding: 1.5rem; background: ${state.background_color === 'transparent' ? '#ffffff' : state.background_color}; min-height: 440px; transition: all 0.3s ease;">
              
              <!-- Brand Logo / Name Preview -->
              <div id="tw-prev-logo-wrap" style="text-align: center; margin-bottom: 1rem; ${state.logo_url ? '' : 'display: none;'}">
                <img id="tw-prev-logo-img" src="${escapeHtml(state.logo_url || '')}" alt="Logo" style="max-height: 42px; max-width: 200px; object-fit: contain; margin: 0 auto;">
              </div>

              <!-- Header Preview -->
              <div style="text-align: center; margin-bottom: 1.5rem;">
                <div id="tw-prev-badge" style="display: inline-flex; align-items: center; gap: 0.35rem; background: rgba(92, 36, 255, 0.1); color: ${state.primary_color || '#5c24ff'}; padding: 0.25rem 0.65rem; border-radius: 99px; font-size: 0.72rem; font-weight: 700; text-transform: uppercase;">
                  <i class="ri-radar-line"></i> <span id="tw-prev-badge-text">${escapeHtml(state.brand_name || 'Mi Tienda Online')}</span>
                </div>
                <h4 style="font-size: 1.2rem; font-weight: 800; color: #0f172a; margin: 0.4rem 0 0.2rem 0;">Seguimiento de tu Pedido</h4>
                <p id="tw-prev-subtitle" style="font-size: 0.78rem; color: #64748b; margin: 0;">
                  Consulta el estado en vivo de tu compra en ${escapeHtml(state.brand_name || 'nuestra tienda')}.
                </p>
              </div>

              <!-- Search Card Preview -->
              <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 1.25rem; box-shadow: 0 4px 12px rgba(0,0,0,0.03); margin-bottom: 1.25rem;">
                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; margin-bottom: 0.85rem;">
                  <div>
                    <label style="font-size: 0.75rem; font-weight: 700; color: #334155; margin-bottom: 4px; display: block;">Número de Pedido</label>
                    <input type="text" value="#BIT11048374" readonly style="width: 100%; padding: 0.45rem 0.75rem; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 0.8rem; background: #f8fafc;">
                  </div>
                  <div>
                    <label style="font-size: 0.75rem; font-weight: 700; color: #334155; margin-bottom: 4px; display: block;">Correo de Compra</label>
                    <input type="email" value="cliente@correo.com" readonly style="width: 100%; padding: 0.45rem 0.75rem; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 0.8rem; background: #f8fafc;">
                  </div>
                </div>
                <button type="button" id="tw-prev-btn-search" style="width: 100%; padding: 0.65rem; background: ${state.primary_color || '#5c24ff'}; color: #ffffff; border: none; border-radius: 8px; font-weight: 800; font-size: 0.85rem; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 0.4rem; transition: background 0.2s ease;">
                  <i class="ri-search-line"></i> Consultar Estado
                </button>
              </div>

              <!-- Stepper Preview Result (Nuevo Diseño Ejecutivo v2 con Ilustración 3D) -->
              <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; overflow: hidden; box-shadow: 0 6px 18px rgba(15,23,42,0.05);">
                <div id="tw-prev-top-bar" style="height: 3.5px; background: ${state.primary_color || '#5c24ff'};"></div>
                <div style="padding: 1rem 1.1rem;">
                  <div style="display: grid; grid-template-columns: 1fr 122px; gap: 0.85rem; align-items: center; margin-bottom: 0.85rem;">
                    <div style="min-width: 0;">
                      <div style="display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.3rem;">
                        <span id="tw-prev-order-num" style="font-family: monospace; font-size: 0.92rem; font-weight: 900; color: ${state.primary_color || '#5c24ff'};">#BIT11048374</span>
                        <span id="tw-prev-status-badge" style="background: #eff6ff; color: #2563eb; border: 1px solid #bfdbfe; padding: 2px 7px; border-radius: 99px; font-size: 0.65rem; font-weight: 800;">
                          En Camino
                        </span>
                      </div>
                      <div style="font-size: 0.86rem; font-weight: 800; color: #0f172a; line-height: 1.25; margin-bottom: 0.25rem;">
                        ¡Tu pedido va en camino a Providencia!
                      </div>
                      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 0.4rem 0.55rem;">
                        <div style="display: flex; justify-content: space-between; font-size: 0.64rem; font-weight: 700; margin-bottom: 0.25rem;">
                          <span id="tw-prev-stage-label" style="color: ${state.primary_color || '#5c24ff'};">Etapa 3 de 4 · En ruta</span>
                          <span style="color: #64748b;">76%</span>
                        </div>
                        <div style="height: 5px; border-radius: 99px; background: #e2e8f0; overflow: hidden;">
                          <div id="tw-prev-progress-fill" style="width: 76%; height: 100%; background: ${state.primary_color || '#5c24ff'}; border-radius: 99px;"></div>
                        </div>
                      </div>
                    </div>
                    <div style="aspect-ratio: 4 / 3; border-radius: 10px; overflow: hidden; border: 1px solid #e2e8f0; background: #f5f3ff;">
                      <img src="./img/order-status/en_transito.jpg?v=1" alt="En tránsito" style="width: 100%; height: 100%; object-fit: cover; display: block;">
                    </div>
                  </div>

                  <!-- 4 Tarjetas del Stepper Mini -->
                  <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.35rem; margin-bottom: 0.85rem;">
                    <div style="padding: 0.45rem 0.4rem; border-radius: 8px; border: 1px solid rgba(16,185,129,0.35); background: rgba(16,185,129,0.04); text-align: center;">
                      <div style="width: 20px; height: 20px; border-radius: 50%; background: #10b981; color: #fff; display: inline-flex; align-items: center; justify-content: center; font-size: 0.7rem;">
                        <i class="ri-check-line"></i>
                      </div>
                      <div style="font-size: 0.63rem; font-weight: 700; color: #0f172a; margin-top: 2px;">1. Confirmado</div>
                    </div>
                    <div style="padding: 0.45rem 0.4rem; border-radius: 8px; border: 1px solid rgba(16,185,129,0.35); background: rgba(16,185,129,0.04); text-align: center;">
                      <div style="width: 20px; height: 20px; border-radius: 50%; background: #10b981; color: #fff; display: inline-flex; align-items: center; justify-content: center; font-size: 0.7rem;">
                        <i class="ri-check-line"></i>
                      </div>
                      <div style="font-size: 0.63rem; font-weight: 700; color: #0f172a; margin-top: 2px;">2. Bodega</div>
                    </div>
                    <div id="tw-prev-step3-card" style="padding: 0.45rem 0.4rem; border-radius: 8px; border: 1.5px solid ${state.primary_color || '#5c24ff'}; background: rgba(92,36,255,0.06); text-align: center;">
                      <div id="tw-prev-step3-circle" style="width: 20px; height: 20px; border-radius: 50%; background: ${state.primary_color || '#5c24ff'}; color: #fff; display: inline-flex; align-items: center; justify-content: center; font-size: 0.7rem;">
                        <i class="ri-truck-line"></i>
                      </div>
                      <div style="font-size: 0.63rem; font-weight: 800; color: #0f172a; margin-top: 2px;">3. En Ruta</div>
                    </div>
                    <div style="padding: 0.45rem 0.4rem; border-radius: 8px; border: 1px solid #e2e8f0; background: #f8fafc; text-align: center;">
                      <div style="width: 20px; height: 20px; border-radius: 50%; background: #ffffff; border: 1.5px solid #cbd5e1; color: #94a3b8; display: inline-flex; align-items: center; justify-content: center; font-size: 0.7rem;">
                        <i class="ri-map-pin-user-line"></i>
                      </div>
                      <div style="font-size: 0.63rem; font-weight: 600; color: #94a3b8; margin-top: 2px;">4. Entrega</div>
                    </div>
                  </div>

                  <!-- Courier + Mapa Zona Mini -->
                  <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 9px; padding: 0.55rem 0.75rem; display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; font-size: 0.75rem; flex-wrap: wrap;">
                    <div style="display: flex; align-items: center; gap: 0.5rem;">
                      <span><i class="ri-truck-line" style="color: #64748b;"></i> <strong>STARKEN</strong></span>
                      <span style="color: #94a3b8;">·</span>
                      <span style="color: #475569;"><i class="ri-map-pin-2-line"></i> Zona Providencia</span>
                    </div>
                    <div id="tw-prev-courier-btn-wrap" style="${state.show_courier_link !== false ? '' : 'display: none;'}">
                      <span id="tw-prev-courier-btn" style="background: ${state.primary_color || '#5c24ff'}; color: #fff; padding: 3px 9px; border-radius: 6px; font-size: 0.69rem; font-weight: 700;">
                        Rastreo Oficial
                      </span>
                    </div>
                  </div>

                  <!-- Direct Support Channels Preview (WhatsApp & Email) -->
                  <div id="tw-prev-support-wrap" style="margin-top: 0.75rem; display: flex; flex-direction: column; gap: 0.4rem; align-items: center; justify-content: center;">
                    <div id="tw-prev-wa-wrap" style="${state.support_wa ? '' : 'display: none;'}">
                      <span style="display: inline-flex; align-items: center; gap: 0.35rem; background: #25d366; color: #ffffff; padding: 0.42rem 0.95rem; border-radius: 99px; font-weight: 700; font-size: 0.73rem; box-shadow: 0 2px 6px rgba(37,211,102,0.2);">
                        <i class="ri-whatsapp-line" style="font-size: 0.92rem;"></i> ¿Dudas? Chatea con nosotros por WhatsApp
                      </span>
                    </div>
                    <div id="tw-prev-email-wrap" style="${state.support_email ? '' : 'display: none;'}">
                      <span style="display: inline-flex; align-items: center; gap: 0.35rem; background: #ffffff; color: #334155; border: 1px solid #cbd5e1; padding: 0.38rem 0.9rem; border-radius: 99px; font-weight: 600; font-size: 0.72rem; box-shadow: 0 1px 3px rgba(0,0,0,0.04);">
                        <i id="tw-prev-email-icon" class="ri-mail-line" style="font-size: 0.85rem; color: ${state.primary_color || '#5c24ff'};"></i> <span id="tw-prev-email-text">${escapeHtml(state.support_email || '')}</span>
                      </span>
                    </div>
                  </div>
                </div>
              </div>

            </div>
          </div>

          <!-- Bottom: Code Generator & Direct Link Box -->
          <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: 12px; padding: 1.25rem; box-shadow: var(--shadow-sm);">
            <!-- Option A: HTML Embed Code -->
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.6rem; flex-wrap: wrap; gap: 0.5rem;">
              <div>
                <span style="font-weight: 800; font-size: 0.95rem; color: var(--color-text-main); display: flex; align-items: center; gap: 0.4rem;">
                  <i class="ri-code-s-slash-line" style="color: #5c24ff;"></i> Opción A: Código HTML para Insertar en tu Web (Recomendado)
                </span>
                <span style="font-size: 0.75rem; color: var(--color-text-muted); display: block; margin-top: 2px;">
                  Incrusta el buscador de pedidos directamente dentro de una página de tu tienda online.
                </span>
              </div>
              <button type="button" id="btn-copy-tw-code" class="btn btn-primary" style="padding: 0.45rem 0.95rem; font-size: 0.8rem; font-weight: 700; border-radius: 6px; display: inline-flex; align-items: center; gap: 0.35rem;">
                <i class="ri-file-copy-line"></i> Copiar Código HTML
              </button>
            </div>
            
            <textarea id="tw-generated-code" readonly style="width: 100%; height: 105px; font-family: monospace; font-size: 0.74rem; background: #0f172a; color: #38bdf8; border: 1px solid #334155; border-radius: 8px; padding: 0.75rem; resize: none;"></textarea>

            <!-- Option B: Direct Standalone Link -->
            <div style="margin-top: 1.1rem; padding-top: 1rem; border-top: 1px solid var(--color-border);">
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem; flex-wrap: wrap; gap: 0.5rem;">
                <div>
                  <span style="font-weight: 800; font-size: 0.9rem; color: var(--color-text-main); display: flex; align-items: center; gap: 0.4rem;">
                    <i class="ri-links-line" style="color: #10b981;"></i> Opción B: Enlace Directo Listo para Compartir
                  </span>
                  <span style="font-size: 0.75rem; color: var(--color-text-muted); display: block; margin-top: 2px;">
                    Ideal para poner en el menú superior, pie de página, bio de Instagram, WhatsApp o correos de confirmación.
                  </span>
                </div>
              </div>
              <div style="display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap;">
                <input type="text" id="tw-direct-link-input" readonly class="form-input" style="flex: 1; min-width: 200px; font-family: monospace; font-size: 0.76rem; background: #f8fafc; color: #334155; padding: 0.5rem 0.75rem;">
                <button type="button" id="btn-copy-tw-link" class="btn btn-outline" style="padding: 0.48rem 0.85rem; font-size: 0.78rem; font-weight: 700; border-radius: 6px; display: inline-flex; align-items: center; gap: 0.35rem; white-space: nowrap;">
                  <i class="ri-link"></i> Copiar Enlace
                </button>
                <a id="btn-open-tw-link" href="#" target="_blank" rel="noopener noreferrer" class="btn btn-outline" style="padding: 0.48rem 0.85rem; font-size: 0.78rem; font-weight: 700; border-radius: 6px; display: inline-flex; align-items: center; gap: 0.35rem; text-decoration: none; white-space: nowrap; color: #5c24ff; border-color: rgba(92,36,255,0.3); background: rgba(92,36,255,0.04);">
                  <i class="ri-external-link-line"></i> Probar Portal
                </a>
              </div>
            </div>
          </div>

        </div>

      </div>

      <!-- Full-Width Step-by-Step Installation & Usage Guide -->
      <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: 14px; padding: 1.5rem; margin-top: 1.75rem; box-shadow: var(--shadow-sm);">
        <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 1rem; margin-bottom: 1.15rem;">
          <div>
            <h3 style="font-size: 1.15rem; font-weight: 800; color: var(--color-text-main); margin: 0; display: flex; align-items: center; gap: 0.5rem;">
              <i class="ri-book-open-line" style="color: #5c24ff;"></i> Guía Paso a Paso: ¿Cómo instalarlo y cómo funciona?
            </h3>
            <p style="font-size: 0.84rem; color: var(--color-text-muted); margin: 0.25rem 0 0 0;">
              Selecciona la plataforma de tu tienda online para ver las instrucciones exactas de instalación:
            </p>
          </div>
          <!-- Platform Selector Tabs -->
          <div style="display: flex; gap: 0.45rem; flex-wrap: wrap; background: #f1f5f9; padding: 0.3rem; border-radius: 10px;">
            <button type="button" class="tw-guide-tab active" data-guide-tab="shopify" style="padding: 0.45rem 0.9rem; border-radius: 7px; border: none; font-size: 0.8rem; font-weight: 700; cursor: pointer; background: #ffffff; color: #0f172a; box-shadow: 0 1px 3px rgba(0,0,0,0.08); display: inline-flex; align-items: center; gap: 0.35rem;">
              <i class="ri-shopping-bag-3-line" style="color: #059669;"></i> Shopify
            </button>
            <button type="button" class="tw-guide-tab" data-guide-tab="woocommerce" style="padding: 0.45rem 0.9rem; border-radius: 7px; border: none; font-size: 0.8rem; font-weight: 700; cursor: pointer; background: transparent; color: #475569; display: inline-flex; align-items: center; gap: 0.35rem;">
              <i class="ri-wordpress-line" style="color: #7c3aed;"></i> WooCommerce / WordPress
            </button>
            <button type="button" class="tw-guide-tab" data-guide-tab="jumpseller" style="padding: 0.45rem 0.9rem; border-radius: 7px; border: none; font-size: 0.8rem; font-weight: 700; cursor: pointer; background: transparent; color: #475569; display: inline-flex; align-items: center; gap: 0.35rem;">
              <i class="ri-store-2-line" style="color: #2563eb;"></i> Jumpseller / Tiendanube
            </button>
            <button type="button" class="tw-guide-tab" data-guide-tab="usage" style="padding: 0.45rem 0.9rem; border-radius: 7px; border: none; font-size: 0.8rem; font-weight: 700; cursor: pointer; background: transparent; color: #475569; display: inline-flex; align-items: center; gap: 0.35rem;">
              <i class="ri-question-answer-line" style="color: #ea580c;"></i> ¿Cómo lo usan tus clientes?
            </button>
          </div>
        </div>

        <!-- Tab 1: Shopify -->
        <div class="tw-guide-panel" id="tw-guide-shopify" style="display: block;">
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 1rem;">
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #059669; background: #ecfdf5; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 1</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Crea una página en Shopify</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                En el panel de tu tienda Shopify, entra en el menú izquierdo a <strong>Tienda online → Páginas</strong> y haz clic en el botón <strong>"Agregar página"</strong>. Ponle de título <em>"Seguimiento de tu Pedido"</em>.
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #059669; background: #ecfdf5; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 2</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Activa el modo HTML (&lt;&gt;)</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                En el cuadro de Contenido, haz clic en el botón <strong><code>&lt;&gt;</code> (Mostrar HTML)</strong> ubicado en la esquina superior derecha de la barra de herramientas del editor.
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #059669; background: #ecfdf5; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 3</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Pega el código y guarda</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                Pega el <strong>Código HTML (Opción A)</strong> que copiaste más arriba dentro del recuadro en blanco y presiona <strong>"Guardar"</strong>. ¡Tu página ya tendrá el buscador activo!
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #059669; background: #ecfdf5; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 4</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Agrégalo al Menú de tu Tienda</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                Ve a <strong>Tienda online → Navegación</strong>, selecciona tu <em>Menú principal</em> o <em>Menú inferior (Footer)</em>, haz clic en <strong>Agregar elemento de menú</strong> y vincula la página que acabas de crear.
              </p>
            </div>
          </div>
        </div>

        <!-- Tab 2: WooCommerce / WordPress -->
        <div class="tw-guide-panel" id="tw-guide-woocommerce" style="display: none;">
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 1rem;">
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #7c3aed; background: #f3e8ff; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 1</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Añade una nueva Página</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                En tu panel de <strong>WordPress</strong>, dirígete a <strong>Páginas → Añadir nueva</strong> y asígnale un nombre como <em>"Seguimiento de Pedidos"</em>.
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #7c3aed; background: #f3e8ff; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 2</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Inserta un bloque HTML</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                Si usas el editor de bloques (Gutenberg) o <strong>Elementor</strong>, agrega un bloque o widget de tipo <strong>"HTML Personalizado"</strong> (<em>Custom HTML</em>).
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #7c3aed; background: #f3e8ff; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 3</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Pega el código y publica</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                Pega el <strong>Código HTML (Opción A)</strong> dentro del bloque, haz clic en <strong>"Publicar"</strong> y luego agrégalo a tu menú en <strong>Apariencia → Menús</strong>.
              </p>
            </div>
          </div>
        </div>

        <!-- Tab 3: Jumpseller / Tiendanube -->
        <div class="tw-guide-panel" id="tw-guide-jumpseller" style="display: none;">
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 1rem;">
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #2563eb; background: #dbeafe; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 1</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Ve a la sección de Páginas</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                En <strong>Jumpseller</strong> entra a <em>Temas → Páginas</em> (o en <strong>Tiendanube</strong> ve a <em>Mi Tienda → Páginas</em>) y crea una nueva página llamada <em>"Seguimiento de Pedido"</em>.
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #2563eb; background: #dbeafe; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 2</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Pega el Código HTML o usa el Enlace</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                Haz clic en el ícono de código fuente <strong><code>&lt;&gt;</code> HTML</strong> del editor y pega el <strong>Código HTML (Opción A)</strong>. Si tu plan no permite iframes, usa el <strong>Enlace Directo (Opción B)</strong> en tu menú de navegación.
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; font-weight: 800; color: #2563eb; background: #dbeafe; padding: 3px 9px; border-radius: 99px; margin-bottom: 0.5rem;">PASO 3</div>
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem;">Publícalo en tu Navegación</div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                Guarda los cambios y añade el acceso directo en el encabezado o pie de página de tu tienda para que tus compradores consulten sus envíos 24/7.
              </p>
            </div>
          </div>
        </div>

        <!-- Tab 4: How Customers Use It & Key Benefits -->
        <div class="tw-guide-panel" id="tw-guide-usage" style="display: none;">
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 1rem;">
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem; display: flex; align-items: center; gap: 0.4rem;">
                <i class="ri-shield-check-line" style="color: #059669; font-size: 1.1rem;"></i> 1. Consulta Segura (2 Factores)
              </div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                Tu comprador ingresa su <strong>Número de Pedido</strong> (ej: <code>#1045</code>) y el <strong>Correo Electrónico</strong> con el que realizó la compra. Esto protege la privacidad de tus clientes.
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem; display: flex; align-items: center; gap: 0.4rem;">
                <i class="ri-radar-line" style="color: #5c24ff; font-size: 1.1rem;"></i> 2. Estado en Tiempo Real
              </div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                El portal muestra automáticamente las 4 etapas (<strong>Confirmado, Preparación en Bodega, En Despacho y Entregado</strong>), junto con el courier asignado, código de seguimiento y fotos de entrega cuando aplique.
              </p>
            </div>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 1rem;">
              <div style="font-weight: 800; font-size: 0.9rem; color: #0f172a; margin-bottom: 0.35rem; display: flex; align-items: center; gap: 0.4rem;">
                <i class="ri-refresh-line" style="color: #2563eb; font-size: 1.1rem;"></i> 3. Cambios sin Reinstalar
              </div>
              <p style="font-size: 0.8rem; color: #475569; line-height: 1.45; margin: 0;">
                Cada vez que modifiques tus colores, logo o WhatsApp aquí y presiones <strong>"Guardar Configuración de Tracking"</strong>, tu portal se actualizará al instante para todos tus pedidos.
              </p>
            </div>
          </div>
        </div>
      </div>

    </div>
  `;

  // Attach interactive listeners
  attachCustomizerEvents(container, state);
}

function attachCustomizerEvents(container, state) {
  const colorPicker = container.querySelector('#tw-color-picker');
  const colorHex = container.querySelector('#tw-color-hex');
  const brandInput = container.querySelector('#tw-brand-name');
  const logoInput = container.querySelector('#tw-logo-url');
  const waInput = container.querySelector('#tw-support-wa');
  const emailInput = container.querySelector('#tw-support-email');
  const pickingCb = container.querySelector('#tw-show-picking');
  const courierCb = container.querySelector('#tw-show-courier');
  const bgRadios = container.querySelectorAll('input[name="tw-bg-choice"]');
  const commerceSelect = container.querySelector('#tw-select-commerce');
  const saveBtn = container.querySelector('#btn-save-tw-settings');
  const copyBtn = container.querySelector('#btn-copy-tw-code');
  const copyLinkBtn = container.querySelector('#btn-copy-tw-link');
  const openLinkBtn = container.querySelector('#btn-open-tw-link');
  const directLinkInput = container.querySelector('#tw-direct-link-input');

  // Guide Tabs switching
  const guideTabs = container.querySelectorAll('.tw-guide-tab');
  const guidePanels = container.querySelectorAll('.tw-guide-panel');
  guideTabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const target = tab.getAttribute('data-guide-tab');
      guideTabs.forEach(t => {
        const isActive = t === tab;
        t.classList.toggle('active', isActive);
        t.style.background = isActive ? '#ffffff' : 'transparent';
        t.style.color = isActive ? '#0f172a' : '#475569';
        t.style.boxShadow = isActive ? '0 1px 3px rgba(0,0,0,0.08)' : 'none';
      });
      guidePanels.forEach(panel => {
        panel.style.display = panel.id === `tw-guide-${target}` ? 'block' : 'none';
      });
    });
  });

  function updateStateAndPreview() {
    state.primary_color = colorHex.value.trim() || '#5c24ff';
    state.brand_name = brandInput.value.trim();
    state.logo_url = logoInput.value.trim();
    state.support_wa = waInput.value.trim();
    state.support_email = emailInput.value.trim();
    state.show_picking = pickingCb.checked;
    state.show_courier_link = courierCb.checked;

    const selBg = container.querySelector('input[name="tw-bg-choice"]:checked');
    state.background_color = selBg ? selBg.value : 'transparent';

    // 1. Update Preview Buttons & Elements
    const prevBtn = container.querySelector('#tw-prev-btn-search');
    if (prevBtn) prevBtn.style.background = state.primary_color;

    const prevTopBar = container.querySelector('#tw-prev-top-bar');
    if (prevTopBar) prevTopBar.style.background = state.primary_color;

    const prevOrderNum = container.querySelector('#tw-prev-order-num');
    if (prevOrderNum) prevOrderNum.style.color = state.primary_color;

    const prevStageLabel = container.querySelector('#tw-prev-stage-label');
    if (prevStageLabel) prevStageLabel.style.color = state.primary_color;

    const prevProgressFill = container.querySelector('#tw-prev-progress-fill');
    if (prevProgressFill) prevProgressFill.style.background = state.primary_color;

    const prevStep3Card = container.querySelector('#tw-prev-step3-card');
    if (prevStep3Card) {
      prevStep3Card.style.borderColor = state.primary_color;
      prevStep3Card.style.background = state.primary_color + '10';
    }

    const prevStep3 = container.querySelector('#tw-prev-step3-circle');
    if (prevStep3) {
      prevStep3.style.background = state.primary_color;
      prevStep3.style.color = '#ffffff';
    }

    const prevCourierBtn = container.querySelector('#tw-prev-courier-btn');
    if (prevCourierBtn) prevCourierBtn.style.background = state.primary_color;

    const prevBadge = container.querySelector('#tw-prev-badge');
    if (prevBadge) prevBadge.style.color = state.primary_color;

    const prevBadgeText = container.querySelector('#tw-prev-badge-text');
    if (prevBadgeText) prevBadgeText.textContent = state.brand_name || 'Mi Tienda Online';

    const prevSub = container.querySelector('#tw-prev-subtitle');
    if (prevSub) prevSub.textContent = `Consulta el estado en vivo de tu compra en ${state.brand_name || 'nuestra tienda'}.`;

    // 2. Background Canvas
    const canvas = container.querySelector('#tw-preview-canvas');
    if (canvas) {
      canvas.style.background = state.background_color === 'transparent' ? '#ffffff' : state.background_color;
    }

    // 3. Logo Preview
    const logoWrap = container.querySelector('#tw-prev-logo-wrap');
    const logoImg = container.querySelector('#tw-prev-logo-img');
    if (logoWrap && logoImg) {
      if (state.logo_url) {
        logoImg.src = state.logo_url;
        logoWrap.style.display = 'block';
      } else {
        logoWrap.style.display = 'none';
      }
    }

    // 4. WhatsApp & Email Support Preview
    const waWrap = container.querySelector('#tw-prev-wa-wrap');
    if (waWrap) {
      waWrap.style.display = state.support_wa ? 'block' : 'none';
    }

    const emailWrap = container.querySelector('#tw-prev-email-wrap');
    const emailText = container.querySelector('#tw-prev-email-text');
    const emailIcon = container.querySelector('#tw-prev-email-icon');
    if (emailWrap && emailText) {
      if (state.support_email) {
        emailText.textContent = state.support_email;
        emailWrap.style.display = 'block';
        if (emailIcon) emailIcon.style.color = state.primary_color;
      } else {
        emailWrap.style.display = 'none';
      }
    }

    // 5. Courier Button Preview
    const courierBtnWrap = container.querySelector('#tw-prev-courier-btn-wrap');
    if (courierBtnWrap) {
      courierBtnWrap.style.display = state.show_courier_link ? 'block' : 'none';
    }

    // 6. Generate Embed Code
    generateEmbedSnippet(state);
  }

  function generateEmbedSnippet(st) {
    const codeArea = container.querySelector('#tw-generated-code');
    if (!codeArea) return;

    const params = new URLSearchParams();
    params.set('embed', '1');
    if (window.activeTrackingCommerce) params.set('comercio', window.activeTrackingCommerce);
    if (st.primary_color && st.primary_color !== '#5c24ff') params.set('color', st.primary_color.replace('#', ''));
    if (st.background_color && st.background_color !== 'transparent') params.set('bg', st.background_color.replace('#', ''));
    if (st.brand_name) params.set('brand', st.brand_name);
    if (st.logo_url) params.set('logo', st.logo_url);
    if (st.support_wa) params.set('wa', st.support_wa.replace(/[^0-9]/g, ''));
    if (st.support_email) params.set('email', st.support_email.trim());
    if (st.show_picking === false) params.set('picking', '0');
    if (st.show_courier_link === false) params.set('courier_link', '0');

    const iframeUrl = `https://wms.stocka.cl/seguimiento.html?${params.toString()}`;

    const snippet = `<div style="width: 100%; max-width: 1080px; margin: 0 auto; min-height: 520px;">
  <iframe id="stocka-tracking-frame" src="${iframeUrl}" width="100%" height="680" frameborder="0" scrolling="no" style="border: none; width: 100%; display: block; overflow: hidden; background: transparent;" allow="clipboard-write; clipboard-read"></iframe>
</div>
<script>
  window.addEventListener('message', function(e) {
    if (e.data && e.data.type === 'stocka-tracking-resize') {
      var frame = document.getElementById('stocka-tracking-frame');
      if (frame && e.data.height) { frame.style.height = (e.data.height + 20) + 'px'; }
    }
  });
</script>`;

    codeArea.value = snippet;

    // Also update Direct Standalone URL (without embed=1)
    const directParams = new URLSearchParams(params);
    directParams.delete('embed');
    const directUrl = `https://wms.stocka.cl/seguimiento.html?${directParams.toString()}`;
    if (directLinkInput) directLinkInput.value = directUrl;
    if (openLinkBtn) openLinkBtn.href = directUrl;
  }

  // Color picker sync
  colorPicker.addEventListener('input', (e) => {
    colorHex.value = e.target.value;
    updateStateAndPreview();
  });

  colorHex.addEventListener('input', (e) => {
    let val = e.target.value.trim();
    if (!val.startsWith('#')) val = '#' + val;
    if (/^#[0-9A-Fa-f]{6}$/.test(val)) {
      colorPicker.value = val;
      updateStateAndPreview();
    }
  });

  // Preset buttons
  container.querySelectorAll('.tw-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = btn.getAttribute('data-color');
      colorPicker.value = c;
      colorHex.value = c;
      updateStateAndPreview();
    });
  });

  // Text inputs
  [brandInput, logoInput, waInput, emailInput].forEach(inp => {
    inp.addEventListener('input', updateStateAndPreview);
  });

  // Radios and Checkboxes
  bgRadios.forEach(r => r.addEventListener('change', updateStateAndPreview));
  pickingCb.addEventListener('change', updateStateAndPreview);
  courierCb.addEventListener('change', updateStateAndPreview);

  // Commerce selector change
  if (commerceSelect) {
    commerceSelect.addEventListener('change', async (e) => {
      window.activeTrackingCommerce = e.target.value;
      const newCfg = await loadTrackingWidgetConfig(window.activeTrackingCommerce);
      const appContent = document.getElementById('app-content');
      renderCustomizerUI(appContent, window.currentCompany.split(',').map(c => c.trim()), newCfg);
    });
  }

  // Save Settings Button
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    const origHtml = saveBtn.innerHTML;
    saveBtn.innerHTML = `<i class="ri-loader-4-line ri-spin"></i> Guardando...`;

    try {
      await saveTrackingWidgetConfig(window.activeTrackingCommerce, state);
      if (window.Swal) {
        window.Swal.fire({
          icon: 'success',
          title: '¡Configuración Guardada!',
          text: `La personalización de tracking para ${window.activeTrackingCommerce} se guardó exitosamente. Todos los pedidos asociados aplicarán estos colores y logotipo.`,
          confirmButtonColor: state.primary_color || '#5c24ff'
        });
      } else {
        alert('Configuración guardada exitosamente.');
      }
    } catch (err) {
      if (window.Swal) {
        window.Swal.fire({
          icon: 'error',
          title: 'Error al Guardar',
          text: err.message || 'No se pudo guardar la configuración.'
        });
      } else {
        alert('Error al guardar: ' + err.message);
      }
    } finally {
      saveBtn.disabled = false;
      saveBtn.innerHTML = origHtml;
    }
  });

  // Copy Code Button
  copyBtn.addEventListener('click', () => {
    const codeArea = container.querySelector('#tw-generated-code');
    if (!codeArea) return;

    codeArea.focus();
    codeArea.select();
    if (codeArea.setSelectionRange) {
      codeArea.setSelectionRange(0, 999999);
    }

    let execOk = false;
    try {
      execOk = document.execCommand('copy');
    } catch (e) {
      execOk = false;
    }

    const onCopySuccess = () => {
      const origHtml = copyBtn.innerHTML;
      copyBtn.innerHTML = `<i class="ri-check-line" style="color: #10b981;"></i> ¡Copiado!`;
      setTimeout(() => { copyBtn.innerHTML = origHtml; }, 2500);
      if (window.Swal) {
        const Toast = window.Swal.mixin({
          toast: true,
          position: 'top-end',
          showConfirmButton: false,
          timer: 3000,
          timerProgressBar: true
        });
        Toast.fire({
          icon: 'success',
          title: 'Código HTML copiado al portapapeles. ¡Listo para pegar en tu tienda!'
        });
      }
    };

    if (execOk) {
      onCopySuccess();
    } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(codeArea.value).then(onCopySuccess).catch(err => {
        console.error("Error al copiar:", err);
      });
    }
  });

  // Copy Direct Link Button
  if (copyLinkBtn && directLinkInput) {
    copyLinkBtn.addEventListener('click', () => {
      directLinkInput.focus();
      directLinkInput.select();
      if (directLinkInput.setSelectionRange) {
        directLinkInput.setSelectionRange(0, 999999);
      }

      let execOk = false;
      try {
        execOk = document.execCommand('copy');
      } catch (e) {
        execOk = false;
      }

      const onLinkCopySuccess = () => {
        const origHtml = copyLinkBtn.innerHTML;
        copyLinkBtn.innerHTML = `<i class="ri-check-line" style="color: #10b981;"></i> ¡Enlace Copiado!`;
        setTimeout(() => { copyLinkBtn.innerHTML = origHtml; }, 2500);
        if (window.Swal) {
          const Toast = window.Swal.mixin({
            toast: true,
            position: 'top-end',
            showConfirmButton: false,
            timer: 3000,
            timerProgressBar: true
          });
          Toast.fire({
            icon: 'success',
            title: 'Enlace directo copiado al portapapeles.'
          });
        }
      };

      if (execOk) {
        onLinkCopySuccess();
      } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(directLinkInput.value).then(onLinkCopySuccess).catch(err => {
          console.error("Error al copiar enlace:", err);
        });
      }
    });
  }

  // Initialize Code snippet
  generateEmbedSnippet(state);
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
