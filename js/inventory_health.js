import supabase from './supabase.js';

function escHtml(v) {
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(v);
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtDateShort(iso) {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '-';
    return d.toLocaleString('es-CL', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch (_) {
    return '-';
  }
}

export function formatAdminStockWithDeficit(quantity, deficit, options = {}) {
  const qty = Number(quantity) || 0;
  const def = Math.max(0, Number(deficit) || 0);
  const compact = options.compact === true;
  if (def <= 0) {
    return String(qty);
  }
  const badgeStyle = compact
    ? 'display:inline-flex;align-items:center;gap:2px;margin-left:3px;padding:0 5px;border-radius:999px;background:rgba(239,68,68,0.14);color:#dc2626;border:1px solid rgba(239,68,68,0.35);font-size:0.7rem;font-weight:800;line-height:1.35;'
    : 'display:inline-flex;align-items:center;gap:2px;margin-left:4px;padding:1px 6px;border-radius:999px;background:rgba(239,68,68,0.14);color:#dc2626;border:1px solid rgba(239,68,68,0.4);font-size:0.74rem;font-weight:800;line-height:1.35;cursor:help;';
  const title = `Déficit interno (-${def}): salida física sin stock en esta bodega. Revisar traslado faltante o bodega de descuento.`;
  return `${qty}<span class="badge-inv-deficit" style="${badgeStyle}" title="${escHtml(title)}">(-${def})</span>`;
}

export async function refreshAdminInventoryHealthBadge(commerce = null) {
  const btn = document.getElementById('btn-admin-inventory-health-check');
  const badge = document.getElementById('badge-admin-inv-health-count');
  if (!btn || !badge) return;

  try {
    const { data, error } = await supabase.rpc('get_inventory_health_summary', {
      p_comercio: commerce || null,
      p_include_central: false
    });
    if (error || !data?.summary) return;

    const s = data.summary;
    const totalIssues =
      (Number(s.deficit_rows) || 0) +
      (Number(s.kardex_desync_rows) || 0) +
      (Number(s.orphan_reservations) || 0) +
      (Number(s.open_wh_mismatches) || 0);

    if (totalIssues > 0) {
      badge.textContent = totalIssues > 99 ? '99+' : String(totalIssues);
      badge.style.display = 'inline-flex';
      btn.style.borderColor = '#dc2626';
      btn.style.color = '#dc2626';
      btn.style.background = 'rgba(239, 68, 68, 0.08)';
      btn.title = `Salud de Inventario: ${s.deficit_rows || 0} déficits 0(-N), ${s.kardex_desync_rows || 0} desacoples Kardex, ${s.orphan_reservations || 0} reservas sin stock, ${s.open_wh_mismatches || 0} pedidos descalzados`;
    } else {
      badge.style.display = 'none';
      btn.style.borderColor = '#10b981';
      btn.style.color = '#059669';
      btn.style.background = 'rgba(16, 185, 129, 0.07)';
      btn.title = 'Inventario 100% cuadrado con Kardex y sin déficits internos';
    }
  } catch (err) {
    console.warn('[InventoryHealth] Error actualizando badge:', err?.message || err);
  }
}

export async function openAdminInventoryHealthModal(initialCommerce = null) {
  if (typeof Swal === 'undefined') {
    alert('No se pudo abrir el monitor de salud (Swal no disponible).');
    return;
  }

  const state = {
    scopeCommerce: initialCommerce || window.activeAdminInventoryCommerce || null,
    scopeMode: (initialCommerce || window.activeAdminInventoryCommerce) ? 'commerce' : 'all',
    includeCentral: false,
    activeTab: 'desync',
    search: '',
    data: null,
    loading: true
  };

  async function loadData() {
    state.loading = true;
    renderModalContent();
    const targetCommerce = state.scopeMode === 'commerce' ? state.scopeCommerce : null;
    const { data, error } = await supabase.rpc('get_inventory_health_summary', {
      p_comercio: targetCommerce,
      p_include_central: state.includeCentral
    });
    state.loading = false;
    if (error) {
      state.error = error.message || 'Error cargando salud de inventario';
      state.data = null;
    } else {
      state.error = null;
      state.data = data;
      const s = data?.summary || {};
      if (state.activeTab === 'desync' && (s.deficit_rows || 0) > 0 && (s.kardex_desync_rows || 0) === 0) {
        state.activeTab = 'deficit';
      } else if ((s.deficit_rows || 0) > 0 && state.activeTab === 'desync' && !state._userPickedTab) {
        state.activeTab = 'deficit';
      }
    }
    renderModalContent();
  }

  async function handleReconcile(productId, warehouseId, sku, whName, mode) {
    const modeLabel = mode === 'sync_inventory_to_kardex'
      ? 'Cuadrar Inventario al saldo exacto del Kardex'
      : 'Ajustar Kardex al Stock Físico actual (generar movimiento contable)';

    const { value: reason, isConfirmed } = await Swal.fire({
      title: `Cuadratura · ${escHtml(sku)}`,
      html: `
        <div style="text-align:left;font-size:0.86rem;line-height:1.45;">
          <p style="margin:0 0 0.5rem 0;"><strong>Acción:</strong> ${escHtml(modeLabel)}</p>
          <p style="margin:0 0 0.75rem 0;"><strong>Bodega:</strong> ${escHtml(whName)}</p>
          <label style="display:block;font-weight:700;margin-bottom:0.3rem;">Motivo de auditoría (obligatorio):</label>
          <input id="swal-reconcile-reason" class="swal2-input" style="margin:0;width:100%;box-sizing:border-box;font-size:0.86rem;" placeholder="Ej: Conteo físico verificado / Ajuste post-descalce de bodega" value="Cuadratura auditada Kardex vs Inventario">
        </div>
      `,
      showCancelButton: true,
      confirmButtonText: 'Confirmar cuadratura',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#4f46e5',
      preConfirm: () => {
        const val = (document.getElementById('swal-reconcile-reason')?.value || '').trim();
        if (val.length < 4) {
          Swal.showValidationMessage('Ingresa un motivo de al menos 4 caracteres.');
          return false;
        }
        return val;
      }
    });

    if (!isConfirmed || !reason) return;

    const { data, error } = await supabase.rpc('reconcile_inventory_kardex_pair', {
      p_product_id: productId,
      p_warehouse_id: warehouseId,
      p_mode: mode,
      p_reason: reason
    });

    if (error) {
      await Swal.fire({ icon: 'error', title: 'Error al cuadrar', text: error.message });
    } else {
      await Swal.fire({
        icon: 'success',
        title: 'Cuadratura aplicada',
        text: `${sku} en ${whName}: saldo neto ${data.prev_net} → ${data.new_net} (Físico: ${data.new_qty}${data.new_deficit > 0 ? ` (-${data.new_deficit})` : ''}).`,
        timer: 2200,
        showConfirmButton: false
      });
      if (state.scopeCommerce && typeof window.refreshAdminInventoryAfterChange === 'function') {
        window.refreshAdminInventoryAfterChange(state.scopeCommerce, [productId]).catch(() => {});
      }
    }
    return openAdminInventoryHealthModal(state.scopeMode === 'commerce' ? state.scopeCommerce : null);
  }

  async function handleAlignOrder(orderId, orderNum, direction, targetWhName) {
    const confirmText = direction === 'items_to_sucursal'
      ? `Mover la bodega de los ítems del pedido ${orderNum} hacia ${targetWhName} (alineado con sucursal de pickeo)?`
      : `Cambiar la sucursal de pickeo del pedido ${orderNum} para que coincida con la bodega del ítem (${targetWhName})?`;

    const res = await Swal.fire({
      title: `Alinear Pedido ${escHtml(orderNum)}`,
      text: confirmText,
      icon: 'question',
      showCancelButton: true,
      confirmButtonText: 'Sí, alinear',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#4f46e5'
    });
    if (!res.isConfirmed) return;

    let err = null;
    if (direction === 'items_to_sucursal') {
      const rpcRes = await supabase.rpc('change_orders_stock_warehouse', {
        p_order_ids: [orderId],
        p_target_warehouse_id: null,
        p_sync_sucursal: false
      });
      err = rpcRes.error;
    } else {
      const sucName = targetWhName.toLowerCase().includes('la reina')
        ? 'Sucursal La Reina'
        : (targetWhName.toLowerCase().includes('recoleta') ? 'Sucursal Recoleta' : 'Sucursal Ñuñoa');
      const updRes = await supabase
        .from('orders')
        .update({ sucursal_pickeo: sucName })
        .eq('id', orderId);
      err = updRes.error;
    }

    if (err) {
      await Swal.fire({ icon: 'error', title: 'Error al alinear', text: err.message });
    } else {
      await Swal.fire({
        icon: 'success',
        title: 'Pedido alineado',
        timer: 1500,
        showConfirmButton: false
      });
    }
    return openAdminInventoryHealthModal(state.scopeMode === 'commerce' ? state.scopeCommerce : null);
  }

  function renderTableHtml() {
    if (state.loading) {
      return `<div style="padding:2.5rem;text-align:center;color:var(--color-text-muted);"><i class="ri-loader-4-line ri-spin" style="font-size:1.8rem;color:var(--color-primary);"></i><div style="margin-top:0.5rem;">Analizando Kardex, déficits internos y pedidos activos...</div></div>`;
    }
    if (state.error) {
      return `<div style="padding:1.5rem;color:#dc2626;background:rgba(239,68,68,0.08);border-radius:8px;">Error: ${escHtml(state.error)}</div>`;
    }
    const d = state.data || {};
    const q = (state.search || '').trim().toLowerCase();
    const matchStr = (obj) => !q || JSON.stringify(obj).toLowerCase().includes(q);

    if (state.activeTab === 'deficit') {
      const items = (d.deficit_items || []).filter(matchStr);
      if (items.length === 0) {
        return `<div style="padding:2rem;text-align:center;color:#059669;font-weight:600;"><i class="ri-checkbox-circle-line" style="font-size:1.6rem;display:block;margin-bottom:0.3rem;"></i>Sin bodegas con déficit negativo 0 (-N) en este filtro.</div>`;
      }
      return `
        <div style="overflow:auto;max-height:420px;border:1px solid var(--color-border);border-radius:8px;">
          <table style="width:100%;border-collapse:collapse;font-size:0.8rem;">
            <thead style="position:sticky;top:0;background:var(--color-bg-alt);z-index:1;">
              <tr style="border-bottom:1px solid var(--color-border);text-align:left;color:var(--color-text-muted);">
                <th style="padding:0.55rem 0.6rem;">Comercio / SKU</th>
                <th style="padding:0.55rem 0.6rem;">Bodega</th>
                <th style="padding:0.55rem 0.5rem;text-align:center;">Stock Bodega</th>
                <th style="padding:0.55rem 0.5rem;text-align:center;">Kardex Bod.</th>
                <th style="padding:0.55rem 0.5rem;text-align:center;">Global (Inv / Kx)</th>
                <th style="padding:0.55rem 0.6rem;">Último Movimiento</th>
                <th style="padding:0.55rem 0.6rem;text-align:right;">Acciones</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(it => `
                <tr style="border-bottom:1px solid var(--color-border);">
                  <td style="padding:0.5rem 0.6rem;">
                    <div style="font-weight:700;color:var(--color-text-main);">${escHtml(it.sku)}</div>
                    <div style="font-size:0.72rem;color:var(--color-text-muted);">${escHtml(it.comercio)} · ${escHtml((it.name || '').slice(0, 42))}</div>
                  </td>
                  <td style="padding:0.5rem 0.6rem;font-weight:600;">${escHtml(it.warehouse_name)}</td>
                  <td style="padding:0.5rem 0.5rem;text-align:center;font-weight:700;">${formatAdminStockWithDeficit(it.inv_qty, it.deficit_qty)}</td>
                  <td style="padding:0.5rem 0.5rem;text-align:center;font-weight:700;color:${it.kardex_net < 0 ? '#dc2626' : 'var(--color-text-main)'};">${it.kardex_net}</td>
                  <td style="padding:0.5rem 0.5rem;text-align:center;">
                    <span style="font-weight:700;">${it.global_inv_net}</span> / <span style="font-weight:700;">${it.global_kardex_net}</span>
                    ${it.global_diff === 0 ? '<span style="color:#059669;margin-left:3px;" title="Global cuadrado">✓</span>' : `<span style="color:#dc2626;margin-left:3px;">(${it.global_diff > 0 ? '+' : ''}${it.global_diff})</span>`}
                  </td>
                  <td style="padding:0.5rem 0.6rem;font-size:0.73rem;color:var(--color-text-muted);max-width:220px;">
                    <div>${fmtDateShort(it.last_mov_date)}</div>
                    <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escHtml(it.last_mov_ref || '')}">${escHtml(it.last_mov_ref || '-')}</div>
                  </td>
                  <td style="padding:0.5rem 0.6rem;text-align:right;white-space:nowrap;">
                    <button type="button" class="btn-ih-movs" data-pid="${it.product_id}" data-sku="${escHtml(it.sku)}" data-name="${escHtml(it.name || '')}" style="padding:3px 7px;font-size:0.73rem;border:1px solid var(--color-border);background:var(--color-bg);color:var(--color-text-main);border-radius:5px;cursor:pointer;margin-right:3px;">Movs</button>
                    <button type="button" class="btn-ih-reconcile" data-mode="adjust_kardex_to_inventory" data-pid="${it.product_id}" data-wh="${it.warehouse_id}" data-sku="${escHtml(it.sku)}" data-whname="${escHtml(it.warehouse_name)}" style="padding:3px 7px;font-size:0.73rem;border:1px solid #059669;background:rgba(16,185,129,0.09);color:#059669;border-radius:5px;cursor:pointer;font-weight:600;" title="Poner bodega en 0 y registrar ajuste en Kardex">Saldar a 0</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    if (state.activeTab === 'desync') {
      const items = (d.desync_items || []).filter(matchStr);
      if (items.length === 0) {
        return `<div style="padding:2rem;text-align:center;color:#059669;font-weight:600;"><i class="ri-checkbox-circle-line" style="font-size:1.6rem;display:block;margin-bottom:0.3rem;"></i>100% cuadrado: Inventario coincide exactamente con el Kardex en todas las bodegas consultadas.</div>`;
      }
      return `
        <div style="overflow:auto;max-height:420px;border:1px solid var(--color-border);border-radius:8px;">
          <table style="width:100%;border-collapse:collapse;font-size:0.8rem;">
            <thead style="position:sticky;top:0;background:var(--color-bg-alt);z-index:1;">
              <tr style="border-bottom:1px solid var(--color-border);text-align:left;color:var(--color-text-muted);">
                <th style="padding:0.55rem 0.6rem;">Comercio / SKU</th>
                <th style="padding:0.55rem 0.6rem;">Bodega</th>
                <th style="padding:0.55rem 0.45rem;text-align:center;">Inv. Neto</th>
                <th style="padding:0.55rem 0.45rem;text-align:center;">Kardex Bod.</th>
                <th style="padding:0.55rem 0.45rem;text-align:center;">Dif. Bod.</th>
                <th style="padding:0.55rem 0.45rem;text-align:center;" title="Doble check global: suma de todas las bodegas físicas">Global (Inv / Kx)</th>
                <th style="padding:0.55rem 0.6rem;text-align:right;">Cuadrar</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(it => `
                <tr style="border-bottom:1px solid var(--color-border);">
                  <td style="padding:0.5rem 0.6rem;">
                    <div style="font-weight:700;color:var(--color-text-main);">${escHtml(it.sku)}</div>
                    <div style="font-size:0.72rem;color:var(--color-text-muted);">${escHtml(it.comercio)} · ${escHtml((it.name || '').slice(0, 38))}</div>
                  </td>
                  <td style="padding:0.5rem 0.6rem;font-weight:600;">${escHtml(it.warehouse_name)}</td>
                  <td style="padding:0.5rem 0.45rem;text-align:center;font-weight:700;">${formatAdminStockWithDeficit(it.inv_qty, it.deficit_qty, { compact: true })}</td>
                  <td style="padding:0.5rem 0.45rem;text-align:center;font-weight:700;color:${it.kardex_net < 0 ? '#dc2626' : 'var(--color-primary)'};">${it.kardex_net}</td>
                  <td style="padding:0.5rem 0.45rem;text-align:center;font-weight:800;color:${it.diff_wh > 0 ? '#d97706' : '#dc2626'};">${it.diff_wh > 0 ? '+' : ''}${it.diff_wh}</td>
                  <td style="padding:0.5rem 0.45rem;text-align:center;">
                    <span>${it.global_inv_net} / ${it.global_kardex_net}</span>
                    ${it.global_diff === 0
                      ? '<span style="display:inline-block;margin-left:4px;padding:1px 5px;border-radius:99px;background:rgba(16,185,129,0.12);color:#059669;font-size:0.68rem;font-weight:700;">OK</span>'
                      : `<span style="display:inline-block;margin-left:4px;padding:1px 5px;border-radius:99px;background:rgba(239,68,68,0.12);color:#dc2626;font-size:0.68rem;font-weight:700;">${it.global_diff > 0 ? '+' : ''}${it.global_diff}</span>`}
                  </td>
                  <td style="padding:0.5rem 0.6rem;text-align:right;white-space:nowrap;">
                    <button type="button" class="btn-ih-movs" data-pid="${it.product_id}" data-sku="${escHtml(it.sku)}" data-name="${escHtml(it.name || '')}" style="padding:3px 6px;font-size:0.72rem;border:1px solid var(--color-border);background:var(--color-bg);color:var(--color-text-main);border-radius:5px;cursor:pointer;margin-right:3px;">Movs</button>
                    <button type="button" class="btn-ih-reconcile" data-mode="sync_inventory_to_kardex" data-pid="${it.product_id}" data-wh="${it.warehouse_id}" data-sku="${escHtml(it.sku)}" data-whname="${escHtml(it.warehouse_name)}" style="padding:3px 7px;font-size:0.72rem;border:1px solid #4f46e5;background:rgba(79,70,229,0.09);color:#4f46e5;border-radius:5px;cursor:pointer;font-weight:600;margin-right:3px;" title="Adoptar el saldo del Kardex en la tabla inventory">Usar Kardex</button>
                    <button type="button" class="btn-ih-reconcile" data-mode="adjust_kardex_to_inventory" data-pid="${it.product_id}" data-wh="${it.warehouse_id}" data-sku="${escHtml(it.sku)}" data-whname="${escHtml(it.warehouse_name)}" style="padding:3px 7px;font-size:0.72rem;border:1px solid #059669;background:rgba(16,185,129,0.09);color:#059669;border-radius:5px;cursor:pointer;font-weight:600;" title="Mantener el físico actual y crear ajuste contable en Kardex">Mantener Físico</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    if (state.activeTab === 'orphan') {
      const items = (d.orphan_reservations || []).filter(matchStr);
      if (items.length === 0) {
        return `<div style="padding:2rem;text-align:center;color:#059669;font-weight:600;"><i class="ri-checkbox-circle-line" style="font-size:1.6rem;display:block;margin-bottom:0.3rem;"></i>Sin reservas huérfanas (todas las unidades en mesa tienen respaldo físico).</div>`;
      }
      return `
        <div style="display:flex;justify-content:flex-end;margin-bottom:0.5rem;">
          <button type="button" id="btn-ih-recalc-committed" style="padding:5px 10px;font-size:0.78rem;border:1px solid var(--color-primary);background:rgba(79,70,229,0.08);color:var(--color-primary);border-radius:6px;cursor:pointer;font-weight:700;">
            <i class="ri-refresh-line"></i> Recalcular Reservas y Comprometido
          </button>
        </div>
        <div style="overflow:auto;max-height:390px;border:1px solid var(--color-border);border-radius:8px;">
          <table style="width:100%;border-collapse:collapse;font-size:0.8rem;">
            <thead style="position:sticky;top:0;background:var(--color-bg-alt);z-index:1;">
              <tr style="border-bottom:1px solid var(--color-border);text-align:left;color:var(--color-text-muted);">
                <th style="padding:0.55rem 0.6rem;">Comercio / SKU</th>
                <th style="padding:0.55rem 0.6rem;">Bodega</th>
                <th style="padding:0.55rem 0.5rem;text-align:center;">Físico</th>
                <th style="padding:0.55rem 0.5rem;text-align:center;">En Mesa (Res.)</th>
                <th style="padding:0.55rem 0.5rem;text-align:center;">Kardex Bod.</th>
                <th style="padding:0.55rem 0.5rem;text-align:center;">Global Inv.</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(it => `
                <tr style="border-bottom:1px solid var(--color-border);">
                  <td style="padding:0.5rem 0.6rem;">
                    <div style="font-weight:700;">${escHtml(it.sku)}</div>
                    <div style="font-size:0.72rem;color:var(--color-text-muted);">${escHtml(it.comercio)} · ${escHtml((it.name || '').slice(0, 42))}</div>
                  </td>
                  <td style="padding:0.5rem 0.6rem;font-weight:600;">${escHtml(it.warehouse_name)}</td>
                  <td style="padding:0.5rem 0.5rem;text-align:center;font-weight:700;">${formatAdminStockWithDeficit(it.inv_qty, it.deficit_qty, { compact: true })}</td>
                  <td style="padding:0.5rem 0.5rem;text-align:center;font-weight:800;color:#d97706;">${it.reserved_qty}</td>
                  <td style="padding:0.5rem 0.5rem;text-align:center;color:${it.kardex_net < 0 ? '#dc2626' : 'var(--color-text-main)'};font-weight:700;">${it.kardex_net}</td>
                  <td style="padding:0.5rem 0.5rem;text-align:center;font-weight:700;">${it.global_inv_net}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    // Tab: open_wh_mismatches
    const items = (d.open_wh_mismatches || []).filter(matchStr);
    if (items.length === 0) {
      return `<div style="padding:2rem;text-align:center;color:#059669;font-weight:600;"><i class="ri-checkbox-circle-line" style="font-size:1.6rem;display:block;margin-bottom:0.3rem;"></i>Todos los pedidos abiertos tienen sucursal de pickeo alineada con la bodega de sus ítems.</div>`;
    }
    return `
      <div style="overflow:auto;max-height:420px;border:1px solid var(--color-border);border-radius:8px;">
        <table style="width:100%;border-collapse:collapse;font-size:0.8rem;">
          <thead style="position:sticky;top:0;background:var(--color-bg-alt);z-index:1;">
            <tr style="border-bottom:1px solid var(--color-border);text-align:left;color:var(--color-text-muted);">
              <th style="padding:0.55rem 0.6rem;">Pedido / Comercio</th>
              <th style="padding:0.55rem 0.5rem;">Estado WMS</th>
              <th style="padding:0.55rem 0.5rem;">SKU (xQty)</th>
              <th style="padding:0.55rem 0.5rem;">Sucursal Pickeo</th>
              <th style="padding:0.55rem 0.5rem;">Bodega Ítem Actual</th>
              <th style="padding:0.55rem 0.6rem;text-align:right;">Alinear</th>
            </tr>
          </thead>
          <tbody>
            ${items.map(it => `
              <tr style="border-bottom:1px solid var(--color-border);">
                <td style="padding:0.5rem 0.6rem;">
                  <div style="font-weight:700;">${escHtml(it.order_number)}</div>
                  <div style="font-size:0.72rem;color:var(--color-text-muted);">${escHtml(it.comercio)} · ${fmtDateShort(it.created_at)}</div>
                </td>
                <td style="padding:0.5rem 0.5rem;"><span style="padding:2px 6px;border-radius:99px;background:rgba(79,70,229,0.1);color:var(--color-primary);font-weight:700;font-size:0.72rem;">${escHtml(it.estado_wms)}</span></td>
                <td style="padding:0.5rem 0.5rem;font-weight:600;">${escHtml(it.sku)} ×${it.quantity}</td>
                <td style="padding:0.5rem 0.5rem;color:#059669;font-weight:600;">${escHtml(it.sucursal_pickeo)}</td>
                <td style="padding:0.5rem 0.5rem;color:#dc2626;font-weight:600;">${escHtml(it.current_warehouse_name || 'Sin bodega')}</td>
                <td style="padding:0.5rem 0.6rem;text-align:right;white-space:nowrap;">
                  <button type="button" class="btn-ih-align" data-dir="items_to_sucursal" data-oid="${it.order_id}" data-onum="${escHtml(it.order_number)}" data-whname="${escHtml(it.expected_warehouse_name || it.sucursal_pickeo)}" style="padding:3px 7px;font-size:0.72rem;border:1px solid #4f46e5;background:rgba(79,70,229,0.09);color:#4f46e5;border-radius:5px;cursor:pointer;font-weight:600;margin-right:3px;" title="Mover ítems a ${escHtml(it.expected_warehouse_name || '')}">Ítems → ${escHtml(it.expected_warehouse_name || 'Sucursal')}</button>
                  <button type="button" class="btn-ih-align" data-dir="sucursal_to_items" data-oid="${it.order_id}" data-onum="${escHtml(it.order_number)}" data-whname="${escHtml(it.current_warehouse_name || '')}" style="padding:3px 7px;font-size:0.72rem;border:1px solid var(--color-border);background:var(--color-bg);color:var(--color-text-main);border-radius:5px;cursor:pointer;" title="Ajustar sucursal de pickeo a ${escHtml(it.current_warehouse_name || '')}">Sucursal → ${escHtml(it.current_warehouse_name || 'Bodega')}</button>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderModalContent() {
    const container = document.getElementById('inv-health-modal-root');
    if (!container) return;

    const s = state.data?.summary || {};
    const tabStyle = (key) => state.activeTab === key
      ? 'border:2px solid var(--color-primary);background:rgba(79,70,229,0.08);'
      : 'border:1px solid var(--color-border);background:var(--color-bg);';

    container.innerHTML = `
      <div style="text-align:left;font-size:0.85rem;color:var(--color-text-main);">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:0.6rem;margin-bottom:0.85rem;">
          <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
            ${state.scopeCommerce ? `
              <button type="button" class="btn-ih-scope" data-scope="commerce" style="padding:4px 10px;border-radius:6px;font-size:0.78rem;font-weight:700;cursor:pointer;border:1px solid ${state.scopeMode === 'commerce' ? 'var(--color-primary)' : 'var(--color-border)'};background:${state.scopeMode === 'commerce' ? 'var(--color-primary)' : 'var(--color-bg)'};color:${state.scopeMode === 'commerce' ? '#fff' : 'var(--color-text-main)'};">
                Solo ${escHtml(state.scopeCommerce)}
              </button>
            ` : ''}
            <button type="button" class="btn-ih-scope" data-scope="all" style="padding:4px 10px;border-radius:6px;font-size:0.78rem;font-weight:700;cursor:pointer;border:1px solid ${state.scopeMode === 'all' ? 'var(--color-primary)' : 'var(--color-border)'};background:${state.scopeMode === 'all' ? 'var(--color-primary)' : 'var(--color-bg)'};color:${state.scopeMode === 'all' ? '#fff' : 'var(--color-text-main)'};">
              Todos los Comercios Activos
            </button>
            <label style="display:inline-flex;align-items:center;gap:0.35rem;font-size:0.78rem;color:var(--color-text-muted);cursor:pointer;margin-left:0.3rem;">
              <input type="checkbox" id="chk-ih-include-central" ${state.includeCentral ? 'checked' : ''}> Incluir Bodega Central (legado)
            </label>
          </div>
          <div style="display:flex;align-items:center;gap:0.45rem;">
            <input type="text" id="inp-ih-search" value="${escHtml(state.search)}" placeholder="Filtrar SKU, comercio o pedido..." style="height:32px;padding:0 0.65rem;border:1px solid var(--color-border);border-radius:6px;background:var(--color-bg);color:var(--color-text-main);font-size:0.8rem;width:210px;">
            <button type="button" id="btn-ih-reload" style="height:32px;padding:0 10px;border:1px solid var(--color-border);border-radius:6px;background:var(--color-bg);color:var(--color-text-main);cursor:pointer;font-size:0.78rem;font-weight:600;">
              <i class="ri-refresh-line"></i>
            </button>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:0.6rem;margin-bottom:0.9rem;">
          <button type="button" class="btn-ih-tab" data-tab="deficit" style="padding:0.65rem 0.75rem;border-radius:8px;cursor:pointer;text-align:left;${tabStyle('deficit')}">
            <div style="font-size:0.7rem;text-transform:uppercase;color:var(--color-text-muted);font-weight:700;">Déficits 0 (-N)</div>
            <div style="font-size:1.25rem;font-weight:800;color:${(s.deficit_rows || 0) > 0 ? '#dc2626' : '#059669'};">${s.deficit_rows ?? '-'} <span style="font-size:0.74rem;font-weight:600;color:var(--color-text-muted);">(${s.total_deficit_units || 0} uds)</span></div>
          </button>
          <button type="button" class="btn-ih-tab" data-tab="desync" style="padding:0.65rem 0.75rem;border-radius:8px;cursor:pointer;text-align:left;${tabStyle('desync')}">
            <div style="font-size:0.7rem;text-transform:uppercase;color:var(--color-text-muted);font-weight:700;">Desacople Kardex ↔ Inv.</div>
            <div style="font-size:1.25rem;font-weight:800;color:${(s.kardex_desync_rows || 0) > 0 ? '#d97706' : '#059669'};">${s.kardex_desync_rows ?? '-'} <span style="font-size:0.74rem;font-weight:600;color:var(--color-text-muted);">(${s.global_drift_skus || 0} global)</span></div>
          </button>
          <button type="button" class="btn-ih-tab" data-tab="orphan" style="padding:0.65rem 0.75rem;border-radius:8px;cursor:pointer;text-align:left;${tabStyle('orphan')}">
            <div style="font-size:0.7rem;text-transform:uppercase;color:var(--color-text-muted);font-weight:700;">Reservas &gt; Físico</div>
            <div style="font-size:1.25rem;font-weight:800;color:${(s.orphan_reservations || 0) > 0 ? '#dc2626' : '#059669'};">${s.orphan_reservations ?? '-'}</div>
          </button>
          <button type="button" class="btn-ih-tab" data-tab="mismatches" style="padding:0.65rem 0.75rem;border-radius:8px;cursor:pointer;text-align:left;${tabStyle('mismatches')}">
            <div style="font-size:0.7rem;text-transform:uppercase;color:var(--color-text-muted);font-weight:700;">Pedidos Sucursal ≠ Bod.</div>
            <div style="font-size:1.25rem;font-weight:800;color:${(s.open_wh_mismatches || 0) > 0 ? '#dc2626' : '#059669'};">${s.open_wh_mismatches ?? '-'}</div>
          </button>
        </div>

        ${renderTableHtml()}
      </div>
    `;

    container.querySelectorAll('.btn-ih-scope').forEach(b => {
      b.onclick = () => {
        state.scopeMode = b.dataset.scope;
        loadData();
      };
    });
    const chkCentral = document.getElementById('chk-ih-include-central');
    if (chkCentral) {
      chkCentral.onchange = () => {
        state.includeCentral = chkCentral.checked;
        loadData();
      };
    }
    const inpSearch = document.getElementById('inp-ih-search');
    if (inpSearch) {
      inpSearch.oninput = () => {
        state.search = inpSearch.value;
        const pos = inpSearch.selectionStart;
        renderModalContent();
        const nextInp = document.getElementById('inp-ih-search');
        if (nextInp) { nextInp.focus(); try { nextInp.setSelectionRange(pos, pos); } catch (_) {} }
      };
    }
    const btnReload = document.getElementById('btn-ih-reload');
    if (btnReload) btnReload.onclick = () => loadData();

    container.querySelectorAll('.btn-ih-tab').forEach(b => {
      b.onclick = () => {
        state._userPickedTab = true;
        state.activeTab = b.dataset.tab;
        renderModalContent();
      };
    });

    container.querySelectorAll('.btn-ih-movs').forEach(b => {
      b.onclick = () => {
        if (typeof window.openAdminProductMovementsModal === 'function') {
          window.openAdminProductMovementsModal(b.dataset.pid, b.dataset.sku, b.dataset.name);
        }
      };
    });

    container.querySelectorAll('.btn-ih-reconcile').forEach(b => {
      b.onclick = () => handleReconcile(b.dataset.pid, b.dataset.wh, b.dataset.sku, b.dataset.whname, b.dataset.mode);
    });

    container.querySelectorAll('.btn-ih-align').forEach(b => {
      b.onclick = () => handleAlignOrder(b.dataset.oid, b.dataset.onum, b.dataset.dir, b.dataset.whname);
    });

    const btnRecalc = document.getElementById('btn-ih-recalc-committed');
    if (btnRecalc) {
      btnRecalc.onclick = async () => {
        btnRecalc.disabled = true;
        btnRecalc.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Recalculando...';
        await supabase.rpc('recalculate_committed_stock');
        await loadData();
      };
    }
  }

  Swal.fire({
    title: '<div style="display:flex;align-items:center;gap:0.5rem;font-size:1.1rem;"><i class="ri-heart-pulse-line" style="color:#dc2626;"></i> Monitor de Salud de Inventario & Doble Check Kardex</div>',
    html: '<div id="inv-health-modal-root"></div>',
    width: '1120px',
    showConfirmButton: false,
    showCloseButton: true,
    didOpen: () => {
      loadData();
    }
  });
}

window.formatAdminStockWithDeficit = formatAdminStockWithDeficit;
window.openAdminInventoryHealthModal = openAdminInventoryHealthModal;
window.refreshAdminInventoryHealthBadge = refreshAdminInventoryHealthBadge;
