// js/agendas_grid.js - Módulo de Gestión de Agendas con Grilla Interactiva Estilo Excel para WMS STOCKA

(function() {
  'use strict';

  // ==========================================================================
  // 1. Estado Global de la Grilla de Agendas
  // ==========================================================================
  window.agendasGridState = {
    activeCell: null,           // { rowIndex, colKey, orderId, value }
    dragState: {
      isDragging: false,
      startRowIndex: -1,
      currentEndRowIndex: -1,
      colKey: null,
      sourceValue: null
    },
    columnFilters: {},          // { colKey: Set of allowed string values }
    searchQuery: '',
    filteredOrders: [],
    selectedOrderIds: new Set(), // Set de IDs de pedidos seleccionados para despacho Optiroute
    sortConfig: { colKey: 'fecha', direction: 'desc' },
    isSaving: false
  };

  // ==========================================================================
  // 1.b Catálogo de las 36 Comunas de RM y Cobertura STK (Sub-cobertura)
  // ==========================================================================
  const RM_36_COMMUNES = [
    { key: 'cerrillos', name: 'Cerrillos' },
    { key: 'cerro navia', name: 'Cerro Navia' },
    { key: 'colina', name: 'Colina' },
    { key: 'conchali', name: 'Conchalí' },
    { key: 'el bosque', name: 'El Bosque' },
    { key: 'estacion central', name: 'Estación Central' },
    { key: 'huechuraba', name: 'Huechuraba' },
    { key: 'independencia', name: 'Independencia' },
    { key: 'la cisterna', name: 'La Cisterna' },
    { key: 'la florida', name: 'La Florida' },
    { key: 'la granja', name: 'La Granja' },
    { key: 'la pintana', name: 'La Pintana' },
    { key: 'la reina', name: 'La Reina' },
    { key: 'las condes', name: 'Las Condes' },
    { key: 'lo barnechea', name: 'Lo Barnechea' },
    { key: 'lo espejo', name: 'Lo Espejo' },
    { key: 'lo prado', name: 'Lo Prado' },
    { key: 'macul', name: 'Macul' },
    { key: 'maipu', name: 'Maipú' },
    { key: 'nunoa', name: 'Ñuñoa' },
    { key: 'padre hurtado', name: 'Padre Hurtado' },
    { key: 'pedro aguirre cerda', name: 'Pedro Aguirre Cerda' },
    { key: 'penalolen', name: 'Peñalolén' },
    { key: 'providencia', name: 'Providencia' },
    { key: 'pudahuel', name: 'Pudahuel' },
    { key: 'puente alto', name: 'Puente Alto' },
    { key: 'quilicura', name: 'Quilicura' },
    { key: 'quinta normal', name: 'Quinta Normal' },
    { key: 'recoleta', name: 'Recoleta' },
    { key: 'renca', name: 'Renca' },
    { key: 'san bernardo', name: 'San Bernardo' },
    { key: 'san joaquin', name: 'San Joaquín' },
    { key: 'san miguel', name: 'San Miguel' },
    { key: 'san ramon', name: 'San Ramón' },
    { key: 'santiago', name: 'Santiago' },
    { key: 'vitacura', name: 'Vitacura' }
  ];

  window.RM_36_COMMUNES = RM_36_COMMUNES;

  // ==========================================================================
  // 1.c Catálogo Oficial de Proveedores Registrados en Optiroute (Base + API Sync)
  // ==========================================================================
  const OPTIROUTE_SUPPLIERS = [
    'AIRPURE',
    'ANACONDA HAITI',
    'ANLU STORE',
    'AQUALAT',
    'ASTERFAIRO',
    'B4LIFE',
    'BACK IN TIME',
    'BE NATIVE',
    'BLESSNUSS',
    'CROMO',
    'DG ORAL CARE',
    'DORMILONES',
    'EL MUNDO DEL CAFE',
    'FORTE MAX',
    'FRUTZ',
    'FULL CALENDARIOS',
    'GLOSS',
    'GRANJA MAGDALENA PET',
    'LA MANTA CHILENA',
    'LAQU',
    'LIVROS',
    'LUTAI',
    'MAESE',
    'MAGIC MAKEUP',
    'MARINA VITAL',
    'MEDSKILLS',
    'MENPRIME',
    'MMEDD',
    'MUKAVA',
    'NATIVA ELEMENTS',
    'NOMAD',
    'OPARD',
    'POM KIDS',
    'PORTONESAUTOMAT',
    'RCT CHILE',
    'RELAJARTE',
    'RTT DEL SUR',
    'SAGUAROSHOES',
    'SERPA',
    'SILVER FOX',
    'SIMPLEMENTE CAFE',
    'SMILE FOR PETS',
    'STOCKA',
    'STREET GYM',
    'THE SKIN STORE',
    'VITALITYFOODS'
  ];

  window.OPTIROUTE_SUPPLIERS = OPTIROUTE_SUPPLIERS;

  // Mapeo Canónico por defecto de Comercios WMS -> Proveedores oficiales de Optiroute
  const DEFAULT_WMS_TO_OPTIROUTE_MAP = {
    'ANLUSTORE': 'ANLU STORE',
    'JOYAS GLOSS': 'GLOSS',
    'GLOSS JOYAS': 'GLOSS',
    'LAQU & COMPANY': 'LAQU',
    'LAQU SPA': 'LAQU',
    'LAQU': 'LAQU',
    'PORTONES AUTOMAT': 'PORTONESAUTOMAT',
    'PORTONES AUTOMATICOS': 'PORTONESAUTOMAT',
    'SERPA LTDA': 'SERPA',
    'SERPA LIMITADA': 'SERPA',
    'SILVER FOX SPA': 'SILVER FOX',
    'SILVER FOX': 'SILVER FOX',
    'GRANJA MAGDALENA': 'GRANJA MAGDALENA PET',
    'VITALITY FOODS': 'VITALITYFOODS',
    'SAGUARO': 'SAGUAROSHOES',
    'SAGUARO SHOES': 'SAGUAROSHOES',
    'STOCKA STORE TEST': 'STOCKA',
    'STOCKA TEST': 'STOCKA',
    'EL MUNDO DEL CAFÉ': 'EL MUNDO DEL CAFE',
    'EL MUNDO DEL CAFE': 'EL MUNDO DEL CAFE'
  };

  window.DEFAULT_WMS_TO_OPTIROUTE_MAP = DEFAULT_WMS_TO_OPTIROUTE_MAP;

  function resolveComunaNorm(str) {
    if (!str) return '';
    let norm = typeof window.normalizeComunaKey === 'function' 
      ? window.normalizeComunaKey(str) 
      : String(str).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ñ/g, 'n').replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
    const aliases = {
      'valpo': 'valparaiso',
      'vina': 'vina del mar'
    };
    return aliases[norm] || norm;
  }

  function isComunaRM(comunaRaw) {
    const norm = resolveComunaNorm(comunaRaw);
    if (!norm) return false;
    if (typeof window.isAlphaComunaExact === 'function') {
      return window.isAlphaComunaExact(norm);
    }
    return RM_36_COMMUNES.some(c => c.key === norm);
  }

  function isComunaCoberturaStk(comunaRaw) {
    const norm = resolveComunaNorm(comunaRaw);
    if (!norm) return false;
    return window.coberturaStkComunas ? window.coberturaStkComunas.has(norm) : false;
  }

  function computeSuggestedCoverage(order) {
    if (!order) return '';

    // Comuna de destino válida
    const comunaRaw = getOrderFieldValue(order, 'comuna');
    if (!comunaRaw || comunaRaw === 'Por definir' || comunaRaw === '-') return '';

    const norm = resolveComunaNorm(comunaRaw);
    if (!norm) return '';

    // Si es una de las 36 comunas de la RM
    if (isComunaRM(comunaRaw)) {
      if (isComunaCoberturaStk(comunaRaw)) {
        return 'RM-STK';
      }
      return 'RM';
    }

    // Si no coincide con ninguna comuna oficial de Chile, no sugerir cobertura
    if (typeof window.isChileComuna === 'function' && !window.isChileComuna(comunaRaw)) {
      return '';
    }

    // Si es una comuna fuera de la RM
    return 'REGIONES';
  }

  function getSupabase() {
    if (window.supabaseClient && typeof window.supabaseClient.from === 'function') {
      return window.supabaseClient;
    }
    if (window.supabaseDb && typeof window.supabaseDb.from === 'function') {
      return window.supabaseDb;
    }
    if (typeof supabase !== 'undefined' && supabase && typeof supabase.from === 'function') {
      return supabase;
    }
    return null;
  }

  function initCoberturaStkComunas() {
    window.coberturaStkComunas = new Set();

    // 1. Cargar desde localStorage para disponibilidad síncrona inmediata
    try {
      const saved = localStorage.getItem('wms_cobertura_stk_comunas');
      if (saved) {
        const arr = JSON.parse(saved);
        if (Array.isArray(arr)) {
          window.coberturaStkComunas = new Set(arr);
        }
      }
    } catch (e) {
      console.warn('Error leyendo wms_cobertura_stk_comunas de localStorage:', e);
    }

    // 2. Sincronizar desde Supabase de forma segura y diferida
    const syncFromDb = () => {
      const sb = getSupabase();
      if (!sb) return;
      sb.from('wms_config_options')
        .select('type, value')
        .then(({ data, error }) => {
          if (!error && data) {
            let keys = [];
            const stkRows = data.filter(d => d.type === 'cobertura_stk_comuna');
            if (stkRows.length > 0) {
              keys = stkRows.map(d => d.value);
            } else {
              const marker = data.find(d => d.type === 'keyword_retiro' && d.value && d.value.startsWith('__STK_COMUNAS__:'));
              if (marker) {
                try {
                  const parsed = JSON.parse(marker.value.replace('__STK_COMUNAS__:', ''));
                  if (Array.isArray(parsed)) keys = parsed;
                } catch (e) {
                  console.warn('Error parseando __STK_COMUNAS__:', e);
                }
              }
            }

            if (keys.length > 0 || (data.length > 0 && !localStorage.getItem('wms_cobertura_stk_comunas'))) {
              window.coberturaStkComunas = new Set(keys);
              localStorage.setItem('wms_cobertura_stk_comunas', JSON.stringify(keys));
              
              const badge = document.getElementById('agendas-stk-badge');
              if (badge) badge.textContent = `${keys.length}/36`;
              const rmFleetBadge = document.getElementById('rm-fleet-tab-badge');
              if (rmFleetBadge) rmFleetBadge.textContent = keys.length > 0 ? `${keys.length}/36 STK` : '36 RM';
              
              if (typeof refreshTableBodyOnly === 'function') {
                refreshTableBodyOnly();
              }
            }
          }
        })
        .catch(err => console.warn('Error cargando cobertura STK desde Supabase:', err));
    };

    setTimeout(syncFromDb, 300);
  }

  // ==========================================================================
  // 1.d Caché y Resolución de Estados de Ruta Optiroute
  // ==========================================================================
  window.optirouteOrdersStatusCache = new Map();

  async function loadOptirouteOrdersStatusCache() {
    const sb = getSupabase();
    if (!sb) return;
    try {
      // Filtrar solo registros de los últimos 5 días para evitar heredar rutas antiguas terminadas
      const fiveDaysAgo = new Date();
      fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);

      const { data, error } = await sb
        .from('optiroute_orders')
        .select('id, referencia, status, raw_data, created_at')
        .gte('created_at', fiveDaysAgo.toISOString())
        .order('created_at', { ascending: false })
        .limit(1000);

      if (!error && Array.isArray(data)) {
        window.optirouteOrdersStatusCache.clear();
        data.forEach(row => {
          if (!row.referencia) return;
          const refKey = String(row.referencia).trim().toLowerCase();
          const rawSt = String(row.status || '').toUpperCase().trim();
          const hasDriver = Boolean(
            row.raw_data?.assigned_driver || 
            row.raw_data?.driver || 
            row.raw_data?.waypoint?.route_driver
          );

          let derivedStatus = '';
          if (['SKIPPED', 'CANCELLED', 'DELETED', 'RECHAZADO'].includes(rawSt)) {
            derivedStatus = 'descartado';
          } else if (hasDriver || ['ONROUTE', 'ONGOING', 'ARRIVED', 'DELIVERED', 'COMPLETED'].includes(rawSt)) {
            derivedStatus = 'confirmado';
          } else if (['REVIEWING', 'SCHEDULED', 'IMPORTED', 'CREATED', 'CREADO', 'PENDING'].includes(rawSt)) {
            derivedStatus = 'creado';
          }

          if (derivedStatus && !window.optirouteOrdersStatusCache.has(refKey)) {
            window.optirouteOrdersStatusCache.set(refKey, derivedStatus);
          }
        });
      }
    } catch (e) {
      console.warn('Aviso: no se pudo cargar caché de optiroute_orders:', e);
    }
  }

  // ==========================================================================
  // 1.e Sincronización de Pedidos en RUTAS ACTIVAS de Optiroute
  // Solo se consideran planes con status !== 2 (status 0: en planificación, 1: en ruta)
  // Las rutas terminadas (status 2) son históricas y se ignoran.
  // ==========================================================================
  let _currentLoadOptiroutePromise = null;
  window.loadOptirouteActiveAssignedRefs = async function(options = {}) {
    if (_currentLoadOptiroutePromise && options.force !== true) {
      return _currentLoadOptiroutePromise;
    }

    _currentLoadOptiroutePromise = (async () => {
      const silent = options.silent !== false;
      try {
        const token = await getOptirouteToken();
        if (!token) {
          if (!silent) console.warn('[Optiroute] No se encontró token activo de Optiroute.');
          return window.optirouteActiveAssignedRefs;
        }

        // 1. Obtener planes de ruta recientes (últimos 50 planes)
        const rpRes = await fetch('https://app.optiroute.cl/api/v1/route-plans/?per_page=50', {
          headers: { 'Authorization': `Token ${token}` }
        });
        if (!rpRes.ok) {
          if (!silent) console.warn('[Optiroute] Error al consultar route-plans:', rpRes.status);
          return window.optirouteActiveAssignedRefs;
        }

        const rpData = await rpRes.json();
        const allPlans = rpData.results || rpData || [];

        // Filtrar solo planes ACTIVOS (status !== 2)
        // status 0 = Planificación / Creado / Revisión
        // status 1 = En Ruta / En ejecución
        // status 2 = Finalizado / Terminado (histórico)
        const now = new Date();
        const activePlans = allPlans.filter(p => {
          const st = Number(p.status);
          if (st === 2 || p.status === '2' || st === -1 || p.status === '-1') return false;
          if (p.departure_datetime) {
            const dep = new Date(p.departure_datetime);
            // Para planes en estado 0 (Planificación / En creación), permitir hasta 7 días hacia atrás o adelante
            const daysLimit = (st === 0) ? 7 : 3;
            const limitDate = new Date();
            limitDate.setDate(limitDate.getDate() - daysLimit);
            if (!isNaN(dep.getTime()) && dep < limitDate) return false;
          }
          return true;
        });

        if (!silent) {
          console.log(`[Optiroute] Rutas activas encontradas (${activePlans.length}):`, activePlans.map(p => `${p.name} [ID:${p.id}, Estado:${p.status}]`));
        }

      const newActiveRefs = new Set();
      const newActiveMap = new Map();

      // 2. Para cada ruta activa, descargar sus waypoints y vehículos asignados
      for (const plan of activePlans) {
        try {
          const detailRes = await fetch(`https://app.optiroute.cl/api/v1/route-plans/${plan.id}/`, {
            headers: { 'Authorization': `Token ${token}`, 'Content-Type': 'application/json' }
          });

          if (detailRes.ok) {
            const planDetail = await detailRes.json();
            const routes = planDetail.routes || [];

            if (routes.length > 0) {
              const routePromises = routes.map(async (routeObj) => {
                try {
                  const rRes = await fetch(`https://app.optiroute.cl/api/v1/web-routes/${routeObj.id}/`, {
                    headers: { 'Authorization': `Token ${token}`, 'Content-Type': 'application/json' }
                  });
                  if (rRes.ok) {
                    const rData = await rRes.json();

                    // Validación: la ruta no debe estar cancelada ni eliminada
                    if (rData.status === -1 || rData.status === 3 || rData.is_deleted || rData.is_dropped) {
                      return;
                    }

                    // Validación de negocio: la ruta DEBE tener un conductor asignado real
                    const rawDriver = rData.driver || routeObj.driver || null;
                    const hasRealDriver = Boolean(
                      rawDriver &&
                      (rawDriver.first_name || rawDriver.name || rawDriver.id) &&
                      String(rawDriver.name || rawDriver.first_name || '').trim().toLowerCase() !== 'sin conductor' &&
                      String(rawDriver.name || rawDriver.first_name || '').trim().toLowerCase() !== 'conductor asignado'
                    );

                    if (!hasRealDriver) {
                      // Si no tiene conductor asignado, no es una ruta activa confirmada
                      return;
                    }

                    const driverName = rawDriver.first_name 
                      ? `${rawDriver.first_name} ${rawDriver.last_name || ''}`.trim() 
                      : (rawDriver.name || 'Conductor');
                    const vehicleName = rData.vehicle?.license_plate || rData.vehicle?.name || routeObj.vehicle?.license_plate || routeObj.vehicle?.name || '';
                    const rName = rData.name || routeObj.name || plan.name || 'Ruta';
                    const depTime = planDetail.departure_datetime || plan.departure_datetime || null;

                    const wps = (rData.waypoints || []).filter(w => w.is_customer);

                    wps.forEach(wp => {
                      const rawRef = String(wp.service_request?.reference || '').trim();
                      if (rawRef) {
                        const lowRef = rawRef.toLowerCase();
                        newActiveRefs.add(lowRef);
                        const altRef = lowRef.startsWith('#') ? lowRef.substring(1) : ('#' + lowRef);
                        newActiveRefs.add(altRef);

                        const routeInfo = {
                          reference: rawRef,
                          planId: plan.id,
                          planName: plan.name,
                          routeId: routeObj.id,
                          routeName: rName,
                          driver: driverName,
                          vehicle: vehicleName,
                          departureTime: depTime,
                          status: wp.status
                        };
                        newActiveMap.set(lowRef, routeInfo);
                        newActiveMap.set(altRef, routeInfo);
                      }
                    });
                  }
                } catch (errR) {
                  console.warn(`[Optiroute] Error al cargar web-route ${routeObj.id}:`, errR);
                }
              });
              await Promise.all(routePromises);
            }
          }
        } catch (planErr) {
          console.warn(`[Optiroute] Error al consultar detalle del plan ${plan.id}:`, planErr);
        }
      }

      // 3. Actualizar memoria y persistir en localStorage
      const prevActiveMap = window.optirouteActiveAssignedMap;
      window.optirouteActiveAssignedRefs = newActiveRefs;
      window.optirouteActiveAssignedMap = newActiveMap;
      window._optirouteActiveAssignedLoadedAt = Date.now();

      try {
        localStorage.setItem('wms_optiroute_active_assigned_refs', JSON.stringify(Array.from(newActiveRefs)));
        const mapObj = {};
        for (const [k, v] of newActiveMap.entries()) {
          mapObj[k] = v;
        }
        localStorage.setItem('wms_optiroute_active_assigned_map', JSON.stringify(mapObj));
      } catch (lsErr) {}

      // 4. Si la tabla de Torre de Control o Grilla de Agendas está en pantalla, actualizar
      if (typeof window.clearWmsTagsCache === 'function') {
        window.clearWmsTagsCache();
      }
      if (typeof window.updateOrderTagFilterOptions === 'function') {
        window.updateOrderTagFilterOptions();
      }

      // Si el llamador pidió skipRender (ej. hidratación interna de Página de Pedido),
      // NO disparar un re-render recursivo.
      if (options.skipRender === true) {
        return window.optirouteActiveAssignedRefs;
      }

      // Si el usuario está en la Página de Pedido individual y esta es una consulta silenciosa en segundo plano,
      // solo re-renderizar si cambió la asignación Optiroute del pedido actualmente abierto.
      if (silent && window._activeSingleOrderPageId) {
        const activeOrd = window._activeSingleOrderPageData
          || (Array.isArray(window.loadedOrders)
            ? window.loadedOrders.find(o => o && String(o.id) === String(window._activeSingleOrderPageId))
            : null);
        const lookupFromMap = (mapObj, ord) => {
          if (!mapObj || typeof mapObj.get !== 'function' || !ord) return null;
          const rawExt = String(ord.external_order_number || '').trim().toLowerCase();
          const noHash = rawExt.replace(/^#/, '');
          const idLow = String(ord.id || '').trim().toLowerCase();
          return mapObj.get(rawExt) || mapObj.get(noHash) || (noHash ? mapObj.get('#' + noHash) : null) || mapObj.get(idLow) || null;
        };
        const prevEntry = lookupFromMap(prevActiveMap, activeOrd);
        const nextEntry = lookupFromMap(newActiveMap, activeOrd);
        const entrySig = (e) => e ? `${e.planId || ''}|${e.routeId || ''}|${e.driver || ''}|${e.status || ''}` : '';
        if (entrySig(prevEntry) === entrySig(nextEntry)) {
          return window.optirouteActiveAssignedRefs;
        }
      }

      if (silent && typeof window.requestSafeWmsTableRender === 'function') {
        window.requestSafeWmsTableRender();
      } else if (typeof window.applyWmsFiltersAndRender === 'function') {
        window.applyWmsFiltersAndRender();
      } else if (typeof window.renderOrdersTable === 'function' && window.loadedOrders) {
        if (!silent || !(typeof window.hasAnyOpenModal === 'function' && window.hasAnyOpenModal())) {
          window.renderOrdersTable();
        }
      }

      return window.optirouteActiveAssignedRefs;
    } catch (e) {
      console.warn('[Optiroute] Error sincronizando referencias activas:', e);
      return window.optirouteActiveAssignedRefs;
    }
    })().finally(() => {
      _currentLoadOptiroutePromise = null;
    });

    return _currentLoadOptiroutePromise;
  };

  // Función global para sincronización manual o programada de rutas activas de Optiroute
  window.syncOptirouteRoutesNow = async function(showToast = true) {
    if (typeof window.loadOptirouteActiveAssignedRefs !== 'function') return;
    try {
      const refs = await window.loadOptirouteActiveAssignedRefs({ silent: false, force: true });
      if (typeof window.clearWmsTagsCache === 'function') {
        window.clearWmsTagsCache();
      }
      if (typeof window.updateOrderTagFilterOptions === 'function') {
        window.updateOrderTagFilterOptions();
      }
      if (typeof window.applyWmsFiltersAndRender === 'function') {
        window.applyWmsFiltersAndRender();
      }
      if (showToast && typeof Swal !== 'undefined') {
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'success',
          title: `Rutas Optiroute sincronizadas (${refs?.size || 0} pedidos confirmados)`,
          showConfirmButton: false,
          timer: 3000
        });
      }
    } catch (err) {
      console.error('[Optiroute] Error en sync manual de rutas:', err);
      if (showToast && typeof Swal !== 'undefined') {
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'error',
          title: 'Error sincronizando rutas de Optiroute',
          showConfirmButton: false,
          timer: 3000
        });
      }
    }
  };

  initCoberturaStkComunas();
  if (typeof loadOptirouteMerchantsConfig === 'function') {
    loadOptirouteMerchantsConfig();
  }
  loadOptirouteOrdersStatusCache();

  // Cargar referencias de rutas activas silenciosamente en segundo plano
  setTimeout(() => {
    if (typeof window.loadOptirouteActiveAssignedRefs === 'function') {
      window.loadOptirouteActiveAssignedRefs({ silent: true });
    }
  }, 1000);

  // Reintento seguro a los 4s para sincronizar cuando Torre de Control ya esté renderizada
  setTimeout(() => {
    if (typeof window.loadOptirouteActiveAssignedRefs === 'function') {
      window.loadOptirouteActiveAssignedRefs({ silent: true });
    }
  }, 4000);

  // Intervalo periódico de sincronización automática en segundo plano (cada 3 minutos)
  setInterval(() => {
    if (document.hidden) return;
    if (typeof window.loadOptirouteActiveAssignedRefs === 'function') {
      window.loadOptirouteActiveAssignedRefs({ silent: true });
    }
  }, 180000);

  // Definición de las 18 Columnas (con anchos compactos por defecto que caben en 100% de pantalla)
  const COLUMN_DEFS = [
    { key: 'numero_pedido', label: 'N° Pedido', letter: 'A', defaultWidth: 85, editable: false, align: 'left' },
    { key: 'comercio', label: 'Comercio', letter: 'B', defaultWidth: 85, editable: false, align: 'left' },
    { key: 'fecha', label: 'Fecha', letter: 'C', defaultWidth: 75, editable: false, align: 'center' },
    { key: 'hora', label: 'Hora', letter: 'D', defaultWidth: 65, editable: false, align: 'center' },
    { key: 'cliente', label: 'Nombre Cliente', letter: 'E', defaultWidth: 110, editable: false, align: 'left' },
    { key: 'direccion', label: 'Dirección', letter: 'F', defaultWidth: 135, editable: false, align: 'left' },
    { key: 'complemento', label: 'Complemento', letter: 'G', defaultWidth: 95, editable: false, align: 'left' },
    { key: 'comuna', label: 'Comuna', letter: 'H', defaultWidth: 105, editable: true, align: 'left', isSpecial: true },
    { key: 'cobertura_sugerida', label: 'Cobertura Sugerida', letter: 'I', defaultWidth: 95, editable: false, align: 'center' },
    { key: 'estado_pago', label: 'Estado Pago Origen', letter: 'J', defaultWidth: 85, editable: false, align: 'center' },
    { key: 'valor_total', label: 'Valor Total', letter: 'K', defaultWidth: 75, editable: false, align: 'right' },
    { key: 'metodo_envio', label: 'Método de Envío', letter: 'L', defaultWidth: 85, editable: false, align: 'left' },
    { key: 'canal_ventas', label: 'Canal de Ventas', letter: 'M', defaultWidth: 75, editable: false, align: 'center' },
    { key: 'estado_wms', label: 'ESTADO WMS', letter: 'N', defaultWidth: 110, editable: true, align: 'center', isSpecial: true },
    { key: 'categoria_entrega', label: 'CATEGORÍA', letter: 'O', defaultWidth: 95, editable: true, align: 'center', isSpecial: true },
    { key: 'agenda', label: 'AGENDA', letter: 'P', defaultWidth: 85, editable: true, align: 'center', isSpecial: true },
    { key: 'operador', label: 'OPERADOR', letter: 'Q', defaultWidth: 90, editable: true, align: 'center', isSpecial: true },
    { key: 'estado_ruta_optiroute', label: 'RUTA OPTIROUTE', letter: 'R', defaultWidth: 135, editable: true, align: 'center', isSpecial: true }
  ];

  function getSavedColumnWidth(key, defaultWidth) {
    try {
      const saved = localStorage.getItem('agendas_grid_column_widths');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed[key] === 'number' && parsed[key] >= 40) {
          return parsed[key];
        }
      }
    } catch (e) {
      console.warn('Error reading saved column widths:', e);
    }
    return defaultWidth;
  }

  function saveColumnWidth(key, width) {
    try {
      const saved = localStorage.getItem('agendas_grid_column_widths');
      const parsed = saved ? JSON.parse(saved) : {};
      parsed[key] = Math.round(width);
      localStorage.setItem('agendas_grid_column_widths', JSON.stringify(parsed));
    } catch (e) {
      console.warn('Error saving column width:', e);
    }
  }

  window.resetAgendasColumnWidths = function() {
    localStorage.removeItem('agendas_grid_column_widths');
    window.renderAgendasGrid();
    const toast = Swal.mixin({
      toast: true,
      position: 'top-end',
      showConfirmButton: false,
      timer: 1500
    });
    toast.fire({
      icon: 'info',
      title: 'Anchos de columnas restablecidos al valor por defecto'
    });
  };

  window.openActiveAgendasOrderModal = function() {
    let targetOrderId = window.agendasGridState?.activeCell?.orderId;
    if (!targetOrderId && window.agendasGridState?.selectedOrderIds?.size > 0) {
      targetOrderId = Array.from(window.agendasGridState.selectedOrderIds)[0];
    }
    if (!targetOrderId) {
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'info',
        title: 'Haz clic en una celda o fila para abrir su Ficha',
        showConfirmButton: false,
        timer: 2500
      });
      return;
    }
    if (typeof window.openWmsOrderModal === 'function') {
      window.openWmsOrderModal(targetOrderId);
    }
  };

  // ==========================================================================
  // 2. Extracción y Formateo de Datos por Columna
  // ==========================================================================
  function getOrderFieldValue(order, colKey) {
    if (!order) return '';
    switch (colKey) {
      case 'numero_pedido':
        return String(order.external_order_number || order.id || '').trim();

      case 'comercio':
        return String(order.comercio || 'Desconocido').trim();

      case 'fecha': {
        const rawDate = order.fecha_pedido || order.created_at;
        if (!rawDate) return '';
        const d = new Date(rawDate);
        if (isNaN(d.getTime())) return '';
        return d.toLocaleDateString('es-CL', { timeZone: 'America/Santiago' });
      }

      case 'hora': {
        const rawDate = order.fecha_pedido || order.created_at;
        if (!rawDate) return '';
        const d = new Date(rawDate);
        if (isNaN(d.getTime())) return '';
        return d.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Santiago' });
      }

      case 'cliente': {
        let name = order.customer_name || '';
        if (!name || name === 'No registrado' || name.trim() === '' || name === 'Cliente Jumpseller' || (order.raw_jumpseller_data && !name.includes(' '))) {
          if (order.raw_shopify_data?.billing_address) {
            const b = order.raw_shopify_data.billing_address;
            name = `${b.first_name || ''} ${b.last_name || ''}`.trim();
          } else if (order.raw_shopify_data?.customer) {
            const c = order.raw_shopify_data.customer;
            name = `${c.first_name || ''} ${c.last_name || ''}`.trim();
          } else if (order.raw_jumpseller_data) {
            const raw = order.raw_jumpseller_data;
            const isValidName = s => s && !s.includes('@') && s.toLowerCase() !== 'no registrado' && s.toLowerCase() !== 'cliente jumpseller';
            const sName = [raw.shipping_address?.name || raw.shipping_address?.first_name, raw.shipping_address?.surname || raw.shipping_address?.last_name].filter(Boolean).map(s => String(s).trim()).join(' ').trim();
            const bName = [raw.billing_address?.name || raw.billing_address?.first_name, raw.billing_address?.surname || raw.billing_address?.last_name].filter(Boolean).map(s => String(s).trim()).join(' ').trim();
            const cName = (raw.customer?.fullname || [raw.customer?.name || raw.customer?.first_name, raw.customer?.surname || raw.customer?.last_name].filter(Boolean).map(s => String(s).trim()).join(' ') || '').trim();
            const validShip = isValidName(sName) ? sName : '';
            const validBill = isValidName(bName) ? bName : '';
            const validCust = isValidName(cName) ? cName : '';
            let jumpName = validShip || validBill || validCust;
            if (validShip && !validShip.includes(' ')) {
              if (validCust && validCust.includes(' ') && validCust.toLowerCase().startsWith(validShip.toLowerCase())) jumpName = validCust;
              else if (validBill && validBill.includes(' ') && validBill.toLowerCase().startsWith(validShip.toLowerCase())) jumpName = validBill;
            } else if (validBill && !validBill.includes(' ')) {
              if (validCust && validCust.includes(' ') && validCust.toLowerCase().startsWith(validBill.toLowerCase())) jumpName = validCust;
            }
            if (jumpName) name = jumpName;
          }
        }
        return name || 'No registrado';
      }

      case 'direccion': {
        let addr = order.shipping_address || order.address || '';
        if (!addr && order.raw_shopify_data?.shipping_address?.address1) {
          addr = order.raw_shopify_data.shipping_address.address1;
        } else if (!addr && order.raw_shopify_data?.billing_address?.address1) {
          addr = order.raw_shopify_data.billing_address.address1;
        }
        return String(addr || '-').trim();
      }

      case 'complemento': {
        let comp = order.shipping_complement || order.address_additional || order.depto || '';
        if (!comp && order.raw_shopify_data?.shipping_address?.address2) {
          comp = order.raw_shopify_data.shipping_address.address2;
        } else if (!comp && order.raw_shopify_data?.billing_address?.address2) {
          comp = order.raw_shopify_data.billing_address.address2;
        }
        return String(comp || '-').trim();
      }

      case 'comuna':
        return String(order.shipping_city || order.comuna || 'Por definir').trim();

      case 'cobertura_sugerida':
        return computeSuggestedCoverage(order);

      case 'estado_pago': {
        let rawFin = String(order.raw_shopify_data?.financial_status || order.payment_status || '').toLowerCase().trim();
        const isMarketplace = ['Falabella', 'MercadoLibre', 'Paris', 'Ripley', 'Walmart'].includes(order.external_platform || order.origen);
        if (isMarketplace && order.status !== 'cancelado') {
          if (!['refunded', 'reembolsado', 'partially_refunded', 'parcialmente_reembolsado', 'voided'].includes(rawFin)) {
            rawFin = 'paid';
          }
        }
        if (['paid', 'pagado', 'completed', 'approved'].includes(rawFin)) return 'PAGADO';
        if (['pago al retirar', 'pago_al_retirar'].includes(rawFin)) return 'PAGO AL RETIRAR';
        if (['pending', 'pendiente', 'unpaid', 'no pagado'].includes(rawFin)) return 'PENDIENTE';
        if (['partially_refunded', 'parcialmente_reembolsado'].includes(rawFin)) return 'PARCIALMENTE REEMBOLSADO';
        if (['refunded', 'reembolsado'].includes(rawFin)) return 'REEMBOLSADO';
        if (['partially_paid', 'parcialmente_pagado'].includes(rawFin)) return 'PARCIALMENTE PAGADO';
        if (['authorized', 'autorizado'].includes(rawFin)) return 'AUTORIZADO';
        if (['voided', 'anulado', 'cancelado'].includes(rawFin)) return 'ANULADO';
        return rawFin ? rawFin.toUpperCase() : 'PENDIENTE';
      }

      case 'valor_total': {
        const rawVal = order.total_amount || order.total || order.raw_shopify_data?.total_price || 0;
        const num = parseFloat(rawVal) || 0;
        return new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP', maximumFractionDigits: 0 }).format(num);
      }

      case 'metodo_envio': {
        if (typeof window.getOriginShippingMethod === 'function') {
          const originMethod = window.getOriginShippingMethod(order);
          if (originMethod) return originMethod;
        }
        return String(order.shipping_method || order.raw_shopify_data?.shipping_lines?.[0]?.title || order.raw_woocommerce_data?.shipping_lines?.[0]?.title || order.metodo_envio || '-').trim();
      }

      case 'canal_ventas':
        return String(order.origen || order.external_platform || 'Manual').trim();

      case 'estado_wms': {
        if (order.estado_wms) return String(order.estado_wms).trim();
        const st = String(order.status || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
        if (st.includes('preparacion')) return 'En preparación';
        if (st === 'preparado' || st === 'pickeado') return 'Pickeado';
        if (st === 'despachado') return 'Despachado';
        if (st === 'cancelado') return 'Cancelado';
        if (st === 'archivado') return 'Archivado';
        return 'En procesamiento';
      }

      case 'categoria_entrega':
      case 'categoria':
        if (order.categoria_entrega) {
          const directCat = String(order.categoria_entrega).trim().toUpperCase();
          if (directCat === 'DISTRIBUCION') return 'DISTRIBUCIÓN';
          if (directCat === 'LOGISTICA INVERSA') return 'LOGÍSTICA INVERSA';
          return directCat;
        }
        if (typeof window.getOrderEffectiveCategoriaEntrega === 'function') {
          return window.getOrderEffectiveCategoriaEntrega(order);
        }
        return 'DISTRIBUCIÓN';

      case 'agenda':
        return String(order.agenda || '').trim().toUpperCase();

      case 'operador':
        return String(order.operador || '').trim().toUpperCase();

      case 'estado_ruta_optiroute': {
        // 1. Si está confirmado en una RUTA ACTIVA de Optiroute
        if (typeof window.isOrderOptirouteConfirmado === 'function' && window.isOrderOptirouteConfirmado(order)) {
          return 'confirmado';
        }

        const ref = String(order.external_order_number || order.numero_orden || order.numero_pedido || '').trim().toLowerCase();
        const refCandidates = typeof window.getOptirouteOrderRefCandidates === 'function'
          ? window.getOptirouteOrderRefCandidates(order)
          : (ref ? [ref] : []);

        // 2. Si fue descartado en caché reciente
        if (window.optirouteOrdersStatusCache) {
          for (const k of refCandidates) {
            if (window.optirouteOrdersStatusCache.has(k) && window.optirouteOrdersStatusCache.get(k) === 'descartado') {
              return 'descartado';
            }
          }
        }

        // 3. Asignación directa en base de datos o memoria
        if (order.estado_ruta_optiroute) {
          const direct = String(order.estado_ruta_optiroute).trim().toLowerCase();
          if (['creado', 'descartado'].includes(direct)) {
            return direct;
          }
          if (direct === 'confirmado') {
            const wmsStatus = String(order.estado_wms || '').trim().toLowerCase();
            const origStatus = String(order.status || '').trim().toLowerCase();
            if (!['despachado', 'cancelado', 'archivado', 'entregado'].includes(wmsStatus) &&
                !['despachado', 'cancelado', 'archivado', 'entregado'].includes(origStatus)) {
              if (window.optirouteActiveAssignedRefs && window.optirouteActiveAssignedRefs.size > 0) {
                return refCandidates.some(k => window.optirouteActiveAssignedRefs.has(k)) ? 'confirmado' : 'creado';
              }
              return 'confirmado';
            }
          }
        }

        // 4. Fallback a caché para creado
        if (window.optirouteOrdersStatusCache) {
          for (const k of refCandidates) {
            if (window.optirouteOrdersStatusCache.has(k)) {
              const cached = window.optirouteOrdersStatusCache.get(k);
              return cached === 'descartado' ? 'descartado' : 'creado';
            }
          }
        }
        return '';
      }

      default:
        return '';
    }
  }

  // ==========================================================================
  // 2.b Enlace Directo a Google Maps para la Dirección del Pedido
  // ==========================================================================
  function buildOrderGoogleMapsInfo(order) {
    if (!order) return null;
    const rawAddr = getOrderFieldValue(order, 'direccion');
    const addr = String(rawAddr || '').trim();
    const addrLower = addr.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (!addr || ['-', 'n/a', 'sin direccion', 'por definir', 'no registrada', 'no registrado'].includes(addrLower)) {
      return null;
    }

    const rawComp = getOrderFieldValue(order, 'complemento');
    const comp = rawComp && rawComp !== '-' ? String(rawComp).trim() : '';

    const rawComuna = getOrderFieldValue(order, 'comuna');
    const comuna = rawComuna && rawComuna !== '-' && rawComuna !== 'Por definir' ? String(rawComuna).trim() : '';

    // Si la dirección no tiene numeración (ej. "Huérfanos") o es solo "Pasaje 58" / "Calle 4" y el complemento es un número (ej. "670", "6641"), incorporarlo como numeración
    let addrPart = addr;
    const isNumericComp = /^\d+[a-zA-Z]?$/.test(comp);
    if (isNumericComp && (!/\d/.test(addr) || /^(pasaje|pje\.?|calle)\s+\d+$/i.test(addr))) {
      addrPart = `${addr} ${comp}`;
    }

    const parts = [addrPart];
    if (comuna) {
      const addrNorm = addrPart.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const comunaNorm = comuna.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (!addrNorm.includes(comunaNorm)) {
        parts.push(comuna);
      }
    }
    if (!addrPart.toLowerCase().includes('chile')) {
      parts.push('Chile');
    }

    const query = parts.join(', ');
    return {
      query,
      url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`
    };
  }

  // ==========================================================================
  // 3. Renderizado de Celda HTML
  // ==========================================================================
  function renderCellHtml(order, col, rowIndex) {
    const rawVal = getOrderFieldValue(order, col.key);
    const orderId = order.id;

    if (col.key === 'categoria_entrega' || col.key === 'categoria') {
      const displayVal = rawVal || 'DISTRIBUCIÓN';
      let badgeClass = 'excel-badge-cat-dist';
      let icon = 'ri-truck-line';
      if (displayVal === 'RETIRO') {
        badgeClass = 'excel-badge-cat-ret';
        icon = 'ri-store-2-line';
      } else if (displayVal === 'LOGÍSTICA INVERSA' || displayVal === 'LOGISTICA INVERSA') {
        badgeClass = 'excel-badge-cat-li';
        icon = 'ri-arrow-left-right-line';
      } else if (displayVal.includes('POS') || displayVal.includes('SHOP POINT')) {
        badgeClass = 'excel-badge-cat-pos';
        icon = 'ri-shopping-cart-2-line';
      }

      return `
        <div class="excel-cell-content excel-cell-dropdown-wrapper" style="text-align: center;">
          <span class="${badgeClass}" style="display: inline-flex; align-items: center; gap: 0.2rem; max-width: calc(100% - 14px); white-space: normal; line-height: 1.15; padding: 0.12rem 0.35rem; font-size: 0.68rem;" title="${displayVal}">
            <i class="${icon}"></i> ${displayVal}
          </span>
          <i class="ri-arrow-down-s-line excel-cell-caret" title="Desplegar opciones de Categoría"></i>
        </div>
      `;
    }

    if (col.key === 'agenda') {
      const displayVal = rawVal || '-';
      const badgeClass = rawVal ? 'excel-badge-agenda' : '';
      return `
        <div class="excel-cell-content excel-cell-dropdown-wrapper" style="text-align: center;">
          ${rawVal ? `<span class="${badgeClass}" style="display: inline-block; max-width: calc(100% - 14px); white-space: normal; line-height: 1.15; padding: 0.12rem 0.35rem; font-size: 0.7rem;">${displayVal}</span>` : `<span style="color: var(--color-text-muted);">-</span>`}
          <i class="ri-arrow-down-s-line excel-cell-caret" title="Desplegar opciones de Agenda"></i>
        </div>
      `;
    }

    if (col.key === 'operador') {
      const displayVal = rawVal || '-';
      const badgeClass = rawVal ? 'excel-badge-operador' : '';
      return `
        <div class="excel-cell-content excel-cell-dropdown-wrapper" style="text-align: center;">
          ${rawVal ? `<span class="${badgeClass}" style="display: inline-block; max-width: calc(100% - 14px); white-space: normal; line-height: 1.15; padding: 0.12rem 0.35rem; font-size: 0.7rem;">${displayVal}</span>` : `<span style="color: var(--color-text-muted);">-</span>`}
          <i class="ri-arrow-down-s-line excel-cell-caret" title="Desplegar opciones de Operador"></i>
        </div>
      `;
    }

    if (col.key === 'estado_ruta_optiroute') {
      const displayVal = (rawVal || '').toLowerCase().trim();
      let badgeHtml = '';
      const optiInfo = typeof window.getOptirouteActiveAssignedInfo === 'function' ? window.getOptirouteActiveAssignedInfo(order) : null;
      const rPlan = (optiInfo?.planName || order.ruta_optiroute || order.plan_optiroute || '').trim();
      const rSub = (optiInfo?.routeName || '').trim();
      let rName = rPlan;
      if (!rName) {
        rName = rSub;
      } else if (rSub && rSub.toLowerCase() !== rPlan.toLowerCase() && rSub.toLowerCase() !== 'ruta') {
        rName = `${rPlan} · ${rSub}`;
      }
      const driverTip = optiInfo?.driver ? ` | Conductor: ${optiInfo.driver}${optiInfo.vehicle ? ' (' + optiInfo.vehicle + ')' : ''}` : '';

      if (displayVal === 'creado') {
        badgeHtml = `<span class="excel-badge-opti-creado" title="Creado: Pedido enviado a Optiroute (pendiente de optimizar y asignar conductor)"><i class="ri-route-line"></i> Creado</span>`;
      } else if (displayVal === 'confirmado') {
        const rBadge = rName 
          ? `<span class="excel-badge-opti-route" style="background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; font-size: 0.65rem; font-weight: 700; padding: 0.08rem 0.32rem; border-radius: 3px; display: inline-flex; align-items: center; gap: 0.2rem; margin-left: 0.25rem; max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="Ruta Optiroute: ${rName}${driverTip}"><i class="ri-direction-line"></i> ${rName}</span>`
          : '';
        badgeHtml = `<span class="excel-badge-opti-confirmado" title="Confirmado: Ya es parte de la ruta de un conductor${driverTip}"><i class="ri-user-follow-line"></i> Confirmado</span>${rBadge}`;
      } else if (displayVal === 'descartado') {
        badgeHtml = `<span class="excel-badge-opti-descartado" title="Descartado: No considerado en ninguna ruta de conductor"><i class="ri-close-circle-line"></i> Descartado</span>`;
      } else {
        badgeHtml = `<span style="color: var(--color-text-muted); font-size: 0.75rem;">-</span>`;
      }

      return `
        <div class="excel-cell-content excel-cell-dropdown-wrapper" style="text-align: center;">
          ${badgeHtml}
          <i class="ri-arrow-down-s-line excel-cell-caret" title="Cambiar estado en ruta Optiroute"></i>
        </div>
      `;
    }

    if (col.key === 'estado_wms') {
      const displayVal = rawVal || 'En procesamiento';
      const isHeldOrd = typeof window.isOrderWmsOnHold === 'function' && window.isOrderWmsOnHold(order);
      const holdReasonTip = isHeldOrd && typeof window.getOrderWmsHoldInfo === 'function'
        ? String(window.getOrderWmsHoldInfo(order).reason || '').replace(/"/g, '&quot;')
        : '';
      let badgeCls = 'excel-badge-wms-procesamiento';
      let icon = 'ri-loader-4-line';
      const norm = displayVal.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

      if (norm.includes('preparacion')) {
        badgeCls = 'excel-badge-wms-preparacion';
        icon = 'ri-time-line';
      } else if (norm.includes('listo para retiro')) {
        badgeCls = 'excel-badge-wms-listo-retiro';
        icon = 'ri-store-2-fill';
      } else if (norm.includes('entregado') || norm.includes('retirado')) {
        badgeCls = 'excel-badge-wms-entregado';
        icon = 'ri-verified-badge-fill';
      } else if (norm.includes('pickeado') || norm.includes('preparado')) {
        badgeCls = 'excel-badge-wms-pickeado';
        icon = 'ri-checkbox-circle-line';
      } else if (norm.includes('despachado')) {
        badgeCls = 'excel-badge-wms-despachado';
        icon = 'ri-truck-line';
      } else if (norm.includes('incidencia')) {
        badgeCls = 'excel-badge-wms-incidencia';
        icon = 'ri-error-warning-line';
      } else if (norm.includes('cancelado')) {
        badgeCls = 'excel-badge-wms-cancelado';
        icon = 'ri-close-circle-line';
      } else if (norm.includes('archivado')) {
        badgeCls = 'excel-badge-wms-archivado';
        icon = 'ri-inbox-archive-line';
      }

      if (isHeldOrd) {
        return `
          <div class="excel-cell-content excel-cell-dropdown-wrapper" style="text-align: center; background: rgba(245, 158, 11, 0.12);">
            <span class="excel-badge-wms" style="display: inline-flex; align-items: center; gap: 0.2rem; max-width: calc(100% - 14px); white-space: normal; line-height: 1.15; padding: 0.12rem 0.35rem; font-size: 0.66rem; font-weight: 800; background: #fef2f2; color: #991b1b; border: 1.5px solid #f59e0b; border-radius: 4px;" title="⛔ EN ESPERA — No avanzar a preparación${holdReasonTip ? ' | Motivo: ' + holdReasonTip : ''}">
              <i class="ri-hand-line" style="color: #dc2626;"></i> EN ESPERA
            </span>
            <i class="ri-arrow-down-s-line excel-cell-caret" title="Pedido bloqueado en espera"></i>
          </div>
        `;
      }

      return `
        <div class="excel-cell-content excel-cell-dropdown-wrapper" style="text-align: center;">
          <span class="excel-badge-wms ${badgeCls}" style="display: inline-flex; align-items: center; gap: 0.2rem; max-width: calc(100% - 14px); white-space: normal; line-height: 1.15; padding: 0.12rem 0.35rem; font-size: 0.68rem;" title="${displayVal}">
            <i class="${icon}"></i> ${displayVal}
          </span>
          <i class="ri-arrow-down-s-line excel-cell-caret" title="Cambiar Estado WMS"></i>
        </div>
      `;
    }

    if (col.key === 'comuna') {
      const displayVal = rawVal || 'Por definir';
      const isPorDefinir = !rawVal || rawVal === 'Por definir' || rawVal === '-';
      return `
        <div class="excel-cell-content excel-cell-dropdown-wrapper" style="text-align: left; justify-content: space-between;">
          <span style="font-weight: 600; font-size: 0.74rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; ${isPorDefinir ? 'color: var(--color-text-muted); font-style: italic;' : 'color: var(--color-text-main);'}" title="${displayVal}">
            ${displayVal}
          </span>
          <i class="ri-arrow-down-s-line excel-cell-caret" title="Desplegar opciones de Comuna"></i>
        </div>
      `;
    }

    if (col.key === 'cobertura_sugerida') {
      const val = rawVal || '';
      if (!val) {
        return `
          <div class="excel-cell-content" style="text-align: center;">
            <span style="color: var(--color-text-muted);">-</span>
          </div>
        `;
      }
      let badgeClass = 'excel-badge-cov-rm';
      if (val === 'RM-STK') badgeClass = 'excel-badge-cov-stk';
      else if (val === 'REGIONES') badgeClass = 'excel-badge-cov-reg';

      return `
        <div class="excel-cell-content" style="text-align: center;">
          <span class="${badgeClass}" title="Cobertura sugerida para pedidos en procesamiento">${val}</span>
        </div>
      `;
    }

    if (col.key === 'estado_pago') {
      let bg = '#e5e7eb';
      let color = '#374151';
      if (rawVal === 'PAGADO') { bg = '#d1fae5'; color = '#065f46'; }
      else if (rawVal === 'PENDIENTE') { bg = '#fef3c7'; color = '#92400e'; }
      else if (rawVal.includes('REEMBOLSADO')) { bg = '#fee2e2'; color = '#991b1b'; }
      else if (rawVal === 'AUTORIZADO') { bg = '#e0f2fe'; color = '#0369a1'; }

      return `
        <div class="excel-cell-content" style="text-align: center;">
          <span style="background:${bg}; color:${color}; padding: 0.12rem 0.35rem; border-radius: 4px; font-weight: 700; font-size: 0.68rem; letter-spacing: 0.02em; display: inline-block; white-space: normal; line-height: 1.15; max-width: 100%;">
            ${rawVal}
          </span>
        </div>
      `;
    }

    if (col.key === 'canal_ventas') {
      const platformLower = (rawVal.toLowerCase() === 'manual' || rawVal.toLowerCase() === 'logística inversa') ? 'stocka.cap' : rawVal.toLowerCase();
      return `
        <div class="excel-cell-content" style="text-align: center; display: flex; align-items: center; justify-content: center; gap: 0.25rem;">
          <img src="./img/${platformLower}.png" alt="${rawVal}" style="height: 16px; max-width: 38px; object-fit: contain;" onerror="this.style.display='none';" />
          <span style="font-size: 0.7rem; font-weight: 600; white-space: normal; line-height: 1.15;">${rawVal}</span>
        </div>
      `;
    }

    if (col.key === 'numero_pedido') {
      const orderIdStr = String(order.id || '');
      const adminNote = typeof window.getOrderAdminNote === 'function' 
        ? window.getOrderAdminNote(order) 
        : (order.admin_notes || order._adminNotes || '');
      const hasNote = Boolean(adminNote && String(adminNote).trim());
      const safeNote = String(adminNote || '').replace(/"/g, '&quot;');

      const stockAlert = typeof window.checkOrderStockAlert === 'function'
        ? window.checkOrderStockAlert(order)
        : null;
      let stockMiniBadgeHtml = '';
      if (stockAlert?.hasStockAlert) {
        const safeStockTip = String((stockAlert.stockAlertDetails || []).join(', ') || 'Sin stock disponible').replace(/"/g, '&quot;');
        stockMiniBadgeHtml = `<span style="background: #fee2e2; color: #b91c1c; border: 1px solid #fca5a5; border-radius: 3px; padding: 0 3px; font-size: 0.6rem; font-weight: 800; display: inline-flex; align-items: center; gap: 2px; line-height: 1.2;" title="SIN STOCK: ${safeStockTip}"><i class="ri-alert-fill" style="font-size: 0.65rem;"></i>S/S</span>`;
      } else if (stockAlert?.hasOverdemandAlert) {
        const safeOverTip = String((stockAlert.overdemandDetails || []).join(' | ') || 'Sobredemanda de stock').replace(/"/g, '&quot;');
        stockMiniBadgeHtml = `<span style="background: #fff1f2; color: #be123c; border: 1px solid #fda4af; border-radius: 3px; padding: 0 3px; font-size: 0.6rem; font-weight: 800; display: inline-flex; align-items: center; gap: 2px; line-height: 1.2;" title="RIESGO SOBREDEMANDA: ${safeOverTip}"><i class="ri-scales-3-line" style="font-size: 0.65rem;"></i>SOB</span>`;
      }

      let consolidateMiniBadgeHtml = '';
      const consInfo = typeof window.getOrderConsolidationInfo === 'function' ? window.getOrderConsolidationInfo(order) : null;
      const consCand = (!consInfo || !consInfo.isConsolidated) && typeof window.getConsolidationCandidateGroup === 'function'
        ? window.getConsolidationCandidateGroup(order.id)
        : null;
      if (consInfo && consInfo.isConsolidated) {
        const isPrim = consInfo.role === 'primary';
        const tip = isPrim
          ? `Pedido Principal Consolidado (+${(consInfo.childrenFolios || []).join(', ')})`
          : `Pedido Secundario Consolidado en ${consInfo.primaryFolio || 'Principal'} (Flete $0)`;
        consolidateMiniBadgeHtml = `<span onclick="event.stopPropagation(); if(window.openConsolidateOrdersModal){window.openConsolidateOrdersModal('${orderIdStr}');}" style="background: ${isPrim ? '#eef2ff' : '#ccfbf1'}; color: ${isPrim ? '#4338ca' : '#0f766e'}; border: 1px solid ${isPrim ? '#a5b4fc' : '#5eead4'}; border-radius: 3px; padding: 0 3px; font-size: 0.6rem; font-weight: 800; display: inline-flex; align-items: center; gap: 1px; line-height: 1.2; cursor: pointer;" title="${tip}"><i class="ri-links-fill" style="font-size: 0.65rem;"></i>${isPrim ? 'C-1' : 'C-2'}</span>`;
      } else if (consCand) {
        consolidateMiniBadgeHtml = `<span onclick="event.stopPropagation(); if(window.openConsolidateOrdersModal){window.openConsolidateOrdersModal('${orderIdStr}');}" style="background: #f0fdfa; color: #0f766e; border: 1px solid #2dd4bf; border-radius: 3px; padding: 0 3px; font-size: 0.6rem; font-weight: 800; display: inline-flex; align-items: center; gap: 1px; line-height: 1.2; cursor: pointer;" title="Consolidable <24h (${consCand.diffLabel}) · Clic para consolidar"><i class="ri-links-line" style="font-size: 0.65rem;"></i>24H</span>`;
      }

      const isHeldMini = typeof window.isOrderWmsOnHold === 'function' && window.isOrderWmsOnHold(order);
      const canHoldMini = isHeldMini || String(order.estado_wms || 'En procesamiento').trim() === 'En procesamiento';
      const holdMiniTip = isHeldMini && typeof window.getOrderWmsHoldInfo === 'function'
        ? String(window.getOrderWmsHoldInfo(order).reason || '').replace(/"/g, '&quot;')
        : '';

      const isPrioMini = typeof window.isOrderPrepPriority === 'function' && window.isOrderPrepPriority(order);
      const canPrioMini = isPrioMini || (typeof window.isOrderPrepPriorityEligibleStatus === 'function' && window.isOrderPrepPriorityEligibleStatus(order.estado_wms));
      const prioMiniTip = isPrioMini && typeof window.getOrderPrepPriorityInfo === 'function'
        ? String(window.getOrderPrepPriorityInfo(order).reason || '').replace(/"/g, '&quot;')
        : '';

      return `
        <div class="excel-cell-content" style="font-family: monospace; font-weight: 700; color: var(--color-primary, #6366f1); white-space: nowrap; font-size: 0.76rem; display: flex; align-items: center; justify-content: space-between; gap: 0.25rem; width: 100%; cursor: pointer;" title="Abrir Ficha Completa del Pedido (#${rawVal})" onclick="if(window.openWmsOrderModal){window.openWmsOrderModal('${orderIdStr}'); event.stopPropagation();}">
          <span style="text-decoration: underline; text-underline-offset: 2px; overflow: hidden; text-overflow: ellipsis;">${rawVal}</span>
          <div style="display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0;">
            ${consolidateMiniBadgeHtml}
            ${stockMiniBadgeHtml}
            ${canPrioMini ? `<button type="button" onclick="event.stopPropagation(); if(window.openOrderPrepPriorityModal){window.openOrderPrepPriorityModal('${orderIdStr}');}" class="btn-order-prep-priority-trigger" data-order-id="${orderIdStr}" style="background: none; border: none; padding: 0 1px; cursor: pointer; color: ${isPrioMini ? '#dc2626' : 'rgba(148, 163, 184, 0.65)'}; font-size: 0.86rem; display: inline-flex; align-items: center;" title="${isPrioMini ? `🔥 PRIORIDAD DE PREPARACIÓN (Urgente en Picker)${prioMiniTip ? ': ' + prioMiniTip : ''}` : 'Dar Prioridad de Preparación (Urgente en Picker)'}"><i class="${isPrioMini ? 'ri-fire-fill' : 'ri-fire-line'}"></i></button>` : ''}
            ${canHoldMini ? `<button type="button" onclick="event.stopPropagation(); if(window.openOrderWmsHoldModal){window.openOrderWmsHoldModal('${orderIdStr}');}" class="btn-order-wms-hold-trigger" data-order-id="${orderIdStr}" style="background: none; border: none; padding: 0 1px; cursor: pointer; color: ${isHeldMini ? '#d97706' : 'rgba(148, 163, 184, 0.65)'}; font-size: 0.84rem; display: inline-flex; align-items: center;" title="${isHeldMini ? `⛔ EN ESPERA (No avanzar a preparación)${holdMiniTip ? ': ' + holdMiniTip : ''}` : 'Poner pedido En Espera'}"><i class="${isHeldMini ? 'ri-pause-circle-fill' : 'ri-pause-circle-line'}"></i></button>` : ''}
            <button type="button" onclick="event.stopPropagation(); if(window.openOrderAdminNoteModal){window.openOrderAdminNoteModal('${orderIdStr}');}" class="btn-order-admin-note-trigger" data-order-id="${orderIdStr}" style="background: none; border: none; padding: 0 1px; cursor: pointer; color: ${hasNote ? '#4f46e5' : 'rgba(148, 163, 184, 0.65)'}; font-size: 0.82rem; display: inline-flex; align-items: center; transition: color 0.15s ease;" title="${hasNote ? `Nota Interna Admin: ${safeNote} (Clic para ver/editar)` : 'Añadir Nota Interna Admin'}">
              <i class="${hasNote ? 'ri-lock-2-fill' : 'ri-lock-2-line'}"></i>
            </button>
            <i class="ri-external-link-line" style="font-size: 0.75rem; opacity: 0.65;" title="Abrir Ficha de Pedido"></i>
          </div>
        </div>
      `;
    }

    if (col.key === 'direccion') {
      const mapsInfo = buildOrderGoogleMapsInfo(order);
      if (mapsInfo) {
        const safeAddr = escapeHtml(rawVal);
        const safeTip = escapeHtml(`Abrir en Google Maps: ${mapsInfo.query}`);
        return `
          <div class="excel-cell-content excel-address-cell">
            <a href="${mapsInfo.url}" target="_blank" rel="noopener noreferrer" class="excel-address-link" title="${safeTip}">
              <span class="excel-address-text">${safeAddr}</span>
              <span class="excel-address-map-icon" aria-hidden="true">
                <i class="ri-map-pin-2-fill"></i>
              </span>
            </a>
          </div>
        `;
      }
      return `
        <div class="excel-cell-content" style="text-align: ${col.align}; color: var(--color-text-muted);" title="${escapeHtml(rawVal)}">
          ${escapeHtml(rawVal || '-')}
        </div>
      `;
    }

    if (col.key === 'fecha') {
      return `
        <div class="excel-cell-content" style="text-align: center; white-space: nowrap; font-size: 0.74rem;" title="${rawVal}">
          ${rawVal}
        </div>
      `;
    }

    if (col.key === 'hora') {
      return `
        <div class="excel-cell-content" style="text-align: center; white-space: nowrap; font-size: 0.74rem; color: var(--color-text-muted);" title="${rawVal}">
          ${rawVal}
        </div>
      `;
    }

    if (col.key === 'valor_total') {
      return `
        <div class="excel-cell-content" style="text-align: right; font-weight: 600; font-family: monospace; white-space: nowrap; font-size: 0.76rem;" title="${rawVal}">
          ${rawVal}
        </div>
      `;
    }

    return `
      <div class="excel-cell-content" style="text-align: ${col.align}; white-space: normal; word-break: break-word; overflow-wrap: break-word; line-height: 1.25;" title="${String(rawVal).replace(/"/g, '&quot;')}">
        ${rawVal}
      </div>
    `;
  }

  // ==========================================================================
  // 4. Regla de Elegibilidad para Gestión de Agendas:
  // Se muestran pedidos en estado WMS 'En procesamiento', 'En preparación' y 'Pickeado'
  // ==========================================================================
  window.isOrderInAgendasAllowedState = function(order) {
    if (!order) return false;

    // 1. Excluir estados terminales o finalizados tanto de status como de estado_wms
    const st = String(order.status || '').toLowerCase().trim();
    const wms = String(order.estado_wms || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

    const terminalStatuses = ['despachado', 'entregado', 'retirado', 'cancelado', 'archivado', 'rechazado'];
    if (terminalStatuses.includes(st) || terminalStatuses.includes(wms)) {
      return false;
    }

    // 2. Aceptar pedidos operativos activos: "En procesamiento", "En preparación" y "Pickeado"
    const isPickeado = wms === 'pickeado' || st === 'preparado' || st === 'pickeado';
    const isEnProcesamiento = wms.includes('procesamiento') || wms === 'para procesar' || st === 'para procesar' || st.includes('procesamiento');
    const isEnPreparacion = wms.includes('preparacion') || st.includes('preparacion');

    // Si no tiene estado_wms ni status terminal, por convención WMS es procesamiento inicial
    if (!wms && !st) {
      return true;
    }

    return isEnProcesamiento || isEnPreparacion || isPickeado;
  };

  function getEligibleAgendasOrders() {
    const allOrders = window.loadedOrders || [];
    return allOrders.filter(o => o && !o._isOverdueBacklog && window.isOrderInAgendasAllowedState(o));
  }

  window.getEligibleAgendasCount = function() {
    return getEligibleAgendasOrders().length;
  };

  function getEligibleOrdersForColFilter(targetColKey) {
    const eligibleOrders = getEligibleAgendasOrders();
    const { searchQuery, columnFilters } = window.agendasGridState;
    const queryNorm = (searchQuery || '').toLowerCase().trim();

    return eligibleOrders.filter(order => {
      // 1. Buscador Global
      if (queryNorm) {
        const idStr = String(order.external_order_number || order.id || '').toLowerCase();
        const clientStr = String(getOrderFieldValue(order, 'cliente')).toLowerCase();
        const addrStr = String(getOrderFieldValue(order, 'direccion')).toLowerCase();
        const compStr = String(getOrderFieldValue(order, 'complemento')).toLowerCase();
        const dateStr = String(getOrderFieldValue(order, 'fecha')).toLowerCase();
        const timeStr = String(getOrderFieldValue(order, 'hora')).toLowerCase();
        const commStr = String(order.comercio || '').toLowerCase();
        const cityStr = String(order.shipping_city || order.comuna || '').toLowerCase();
        const covStr = String(getOrderFieldValue(order, 'cobertura_sugerida') || '').toLowerCase();
        const catStr = String(getOrderFieldValue(order, 'categoria_entrega') || '').toLowerCase();
        const estadoWmsStr = String(getOrderFieldValue(order, 'estado_wms') || '').toLowerCase();
        const optiRouteStr = String(getOrderFieldValue(order, 'estado_ruta_optiroute') || '').toLowerCase();
        const matchGlobal = idStr.includes(queryNorm) || clientStr.includes(queryNorm) || addrStr.includes(queryNorm) || compStr.includes(queryNorm) || dateStr.includes(queryNorm) || timeStr.includes(queryNorm) || commStr.includes(queryNorm) || cityStr.includes(queryNorm) || covStr.includes(queryNorm) || catStr.includes(queryNorm) || estadoWmsStr.includes(queryNorm) || optiRouteStr.includes(queryNorm);
        if (!matchGlobal) return false;
      }

      // 2. Filtros por Columna (evaluando todas excepto la columna que se está filtrando)
      for (const [colKey, allowedSet] of Object.entries(columnFilters)) {
        if (colKey === targetColKey) continue;
        if (!allowedSet) continue;
        const val = getOrderFieldValue(order, colKey);
        if (!allowedSet.has(val)) {
          return false;
        }
      }

      return true;
    });
  }

  // ==========================================================================
  // 4.b Filtrado y Ordenamiento de Datos
  // ==========================================================================
  function computeFilteredOrders() {
    const eligibleOrders = getEligibleAgendasOrders();
    const { searchQuery, columnFilters } = window.agendasGridState;
    const queryNorm = (searchQuery || '').toLowerCase().trim();

    return eligibleOrders.filter(order => {
      // 1. Buscador Global
      if (queryNorm) {
        const idStr = String(order.external_order_number || order.id || '').toLowerCase();
        const clientStr = String(getOrderFieldValue(order, 'cliente')).toLowerCase();
        const addrStr = String(getOrderFieldValue(order, 'direccion')).toLowerCase();
        const compStr = String(getOrderFieldValue(order, 'complemento')).toLowerCase();
        const dateStr = String(getOrderFieldValue(order, 'fecha')).toLowerCase();
        const timeStr = String(getOrderFieldValue(order, 'hora')).toLowerCase();
        const commStr = String(order.comercio || '').toLowerCase();
        const cityStr = String(order.shipping_city || order.comuna || '').toLowerCase();
        const covStr = String(getOrderFieldValue(order, 'cobertura_sugerida') || '').toLowerCase();
        const catStr = String(getOrderFieldValue(order, 'categoria_entrega') || '').toLowerCase();
        const estadoWmsStr = String(getOrderFieldValue(order, 'estado_wms') || '').toLowerCase();
        const optiRouteStr = String(getOrderFieldValue(order, 'estado_ruta_optiroute') || '').toLowerCase();
        const matchGlobal = idStr.includes(queryNorm) || clientStr.includes(queryNorm) || addrStr.includes(queryNorm) || compStr.includes(queryNorm) || dateStr.includes(queryNorm) || timeStr.includes(queryNorm) || commStr.includes(queryNorm) || cityStr.includes(queryNorm) || covStr.includes(queryNorm) || catStr.includes(queryNorm) || estadoWmsStr.includes(queryNorm) || optiRouteStr.includes(queryNorm);
        if (!matchGlobal) return false;
      }

      // 2. Filtros por Columna
      for (const [colKey, allowedSet] of Object.entries(columnFilters)) {
        if (!allowedSet) continue;
        const val = getOrderFieldValue(order, colKey);
        if (!allowedSet.has(val)) {
          return false;
        }
      }

      return true;
    });
  }

  // ==========================================================================
  // 5. Renderizado Principal de la Vista
  // ==========================================================================
  window.renderAgendasGrid = function() {
    const container = document.getElementById('subview-agendas-grid');
    if (!container) return;

    window.agendasGridState.filteredOrders = computeFilteredOrders();
    const visibleOrders = window.agendasGridState.filteredOrders;
    const totalEligible = getEligibleAgendasOrders().length;

    // Actualizar badge en la pestaña
    const tabCountBadge = document.getElementById('agendas-tab-count');
    if (tabCountBadge) {
      tabCountBadge.textContent = totalEligible;
    }

    container.innerHTML = `
      <!-- Barra Superior de Herramientas de Planilla -->
      <div class="agendas-toolbar-card">
        <div class="agendas-toolbar-left">
          <div class="agendas-search-box">
            <i class="ri-search-line"></i>
            <input type="text" id="agendas-search-input" class="agendas-search-input" placeholder="Buscar por N° pedido, cliente, comercio..." value="${window.agendasGridState.searchQuery || ''}" />
            <button type="button" id="agendas-clear-search-btn" class="agendas-clear-search" onclick="window.clearAgendasSearch()"><i class="ri-close-line"></i></button>
          </div>
          <span id="agendas-orders-count-text" style="font-size: 0.8rem; font-weight: 600; color: var(--color-text-muted);">
            Mostrando <strong style="color: var(--color-primary);">${visibleOrders.length}</strong> de ${totalEligible} pedidos
          </span>
          ${hasActiveColumnFilters() ? `
            <button type="button" class="btn btn-outline" onclick="window.clearAllAgendasColumnFilters()" style="padding: 0.25rem 0.6rem; font-size: 0.75rem; color: #ef4444; border-color: #fca5a5; display: inline-flex; align-items: center; gap: 0.3rem;">
              <i class="ri-filter-off-line"></i> Limpiar filtros
            </button>
          ` : ''}
        </div>

        <div class="agendas-toolbar-right">
          <!-- Acciones Masivas y Despacho Optiroute -->
          <div id="agendas-batch-actions-container" style="display: inline-flex; align-items: center;"></div>

          <!-- Indicador de Guardado -->
          <div id="agendas-save-indicator" class="agendas-save-status">
            <i class="ri-check-double-line"></i>
            <span>Todos los cambios guardados</span>
          </div>

          <!-- Botón Ficha Pedido Completa -->
          <button type="button" class="btn btn-outline" id="btn-agendas-ficha-pedido" onclick="window.openActiveAgendasOrderModal()" style="padding: 0.35rem 0.75rem; font-size: 0.8rem; display: inline-flex; align-items: center; gap: 0.35rem; border-color: #c084fc; color: #7e22ce; background: rgba(147, 51, 234, 0.05); font-weight: 600;" title="Abrir Ficha Completa del Pedido seleccionado o activo">
            <i class="ri-file-user-line" style="font-size: 0.95rem;"></i> Ficha Pedido
          </button>

          <!-- Botón Sincronizar Optiroute en Tiempo Real -->
          <button type="button" class="btn btn-outline" id="btn-agendas-sync-optiroute" onclick="window.syncAgendasWithOptiroute()" style="padding: 0.35rem 0.75rem; font-size: 0.8rem; display: inline-flex; align-items: center; gap: 0.35rem; border-color: #c7d2fe; color: #4338ca; background: rgba(79, 70, 229, 0.05); font-weight: 600;" title="Sincronizar estados de rutas y asignación de conductores directamente desde Optiroute API en tiempo real">
            <i class="ri-refresh-line" style="font-size: 0.95rem;"></i> Sincronizar Optiroute
          </button>

          <!-- Botón Cobertura STK (Configuración de sub-cobertura 36 comunas RM) -->
          <button type="button" class="btn btn-outline" id="btn-agendas-cobertura-stk" onclick="window.openCoberturaStkModal()" style="padding: 0.35rem 0.7rem; font-size: 0.8rem; display: inline-flex; align-items: center; gap: 0.35rem; border-color: #99f6e4; color: #0f766e; background: rgba(13, 148, 136, 0.05); font-weight: 600;" title="Configurar comunas con cobertura STK (RM-STK)">
            <i class="ri-map-pin-range-line" style="font-size: 0.95rem;"></i> Cobertura STK
            <span id="agendas-stk-badge" style="background: rgba(13, 148, 136, 0.15); color: #0f766e; font-size: 0.7rem; padding: 0.05rem 0.4rem; border-radius: 99px; font-weight: 700;">${(window.coberturaStkComunas || new Set()).size}/36</span>
          </button>

          <!-- Botón Gestionar Opciones (Agenda y Operador) -->
          <button type="button" class="btn btn-outline" onclick="window.manageWmsConfigOptions()" style="padding: 0.35rem 0.7rem; font-size: 0.8rem; display: inline-flex; align-items: center; gap: 0.3rem;" title="Gestionar catálogo de opciones">
            <i class="ri-settings-3-line"></i> Opciones
          </button>

          <!-- Botón Restablecer Anchos de Columnas -->
          <button type="button" class="btn btn-outline" onclick="window.resetAgendasColumnWidths()" style="padding: 0.35rem 0.65rem; font-size: 0.8rem; display: inline-flex; align-items: center; gap: 0.3rem;" title="Restablecer anchos de columnas por defecto para ver todas en pantalla">
            <i class="ri-aspect-ratio-line"></i> Anchos por defecto
          </button>

          <!-- Botón Exportar a Excel -->
          <button type="button" class="btn btn-outline" onclick="window.exportAgendasToExcel()" style="padding: 0.35rem 0.75rem; font-size: 0.8rem; border-color: #10b981; color: #059669; background: rgba(16, 185, 129, 0.05); display: inline-flex; align-items: center; gap: 0.35rem; font-weight: 600;" title="Descargar como archivo Excel">
            <i class="ri-file-excel-2-line" style="font-size: 1rem;"></i> Exportar Excel
          </button>

          <!-- Botón Refrescar -->
          <button type="button" class="btn btn-primary" onclick="window.refreshAgendasGrid()" style="padding: 0.35rem 0.75rem; font-size: 0.8rem; display: inline-flex; align-items: center; gap: 0.35rem; font-weight: 600;" title="Actualizar datos con Torre de Control">
            <i class="ri-refresh-line"></i> Sincronizar
          </button>
        </div>
      </div>

      <!-- Grilla Excel Principal -->
      <div class="agendas-grid-wrapper">
        <div class="agendas-grid-scroll-area" id="agendas-scroll-container">
          <table class="agendas-excel-table" id="agendas-excel-table">
            <colgroup>
              <col style="width: 32px; min-width: 32px; max-width: 32px;">
              <col style="width: 36px; min-width: 36px; max-width: 36px;">
              ${COLUMN_DEFS.map(col => {
                const w = getSavedColumnWidth(col.key, col.defaultWidth);
                return `<col data-col-key="${col.key}" style="width: ${w}px;">`;
              }).join('')}
            </colgroup>
            <thead>
              <tr>
                <th class="th-row-select" title="Seleccionar todos los pedidos visibles">
                  <input type="checkbox" id="agendas-select-all-cb" onchange="window.toggleSelectAllAgendas(this)" />
                </th>
                <th class="th-row-index">#</th>
                ${COLUMN_DEFS.map(col => {
                  const isFiltered = Object.prototype.hasOwnProperty.call(window.agendasGridState.columnFilters, col.key);
                  const w = getSavedColumnWidth(col.key, col.defaultWidth);
                  return `
                    <th style="width: ${w}px;" data-col-key="${col.key}">
                      <div class="th-content">
                        <span class="th-title-text" title="${col.label}"><span class="th-col-letter">${col.letter}</span>${col.label}</span>
                        <button type="button" class="th-filter-btn ${isFiltered ? 'filter-active' : ''}" onclick="window.openAgendasColFilter(event, '${col.key}', '${col.label}')" title="Filtrar ${col.label}">
                          <i class="ri-filter-3-line"></i>
                        </button>
                      </div>
                      <div class="th-resizer" title="Arrastra para cambiar el ancho (Doble clic para reiniciar)"></div>
                    </th>
                  `;
                }).join('')}
              </tr>
            </thead>
            <tbody id="agendas-grid-tbody">
              ${renderTableRowsHtml(visibleOrders)}
            </tbody>
          </table>
        </div>

        <!-- Barra Inferior de Atajos y Ayuda -->
        <div class="agendas-footer-bar">
          <div class="agendas-shortcuts-tip">
            <span><i class="ri-keyboard-line"></i> <strong>Atajos Excel:</strong></span>
            <span><kbd>Ctrl+C</kbd> Copiar celda</span>
            <span><kbd>Ctrl+V</kbd> Pegar</span>
            <span><kbd>Arrastrar esquina</kbd> Copiar en serie</span>
            <span><kbd>Arrastrar borde columna</kbd> Ajustar ancho</span>
          </div>
          <div>
            <span style="font-weight: 600; color: var(--color-primary);"><i class="ri-links-line"></i> Sincronizado en tiempo real con Torre de Control</span>
          </div>
        </div>
      </div>
    `;

    // Vincular buscador
    const searchInput = document.getElementById('agendas-search-input');
    const clearSearchBtn = document.getElementById('agendas-clear-search-btn');
    if (searchInput) {
      if (searchInput.value) clearSearchBtn.style.display = 'flex';
      searchInput.addEventListener('input', (e) => {
        window.agendasGridState.searchQuery = e.target.value;
        clearSearchBtn.style.display = e.target.value ? 'flex' : 'none';
        refreshTableBodyOnly();
      });
    }

    // Inicializar manejadores de celdas, selección y redimensionamiento de columnas
    attachGridCellEvents();
    attachSelectCellEvents();
    attachColumnResizers();
    updateSelectionUi();
  };

  function renderTableRowsHtml(orders) {
    if (!orders || orders.length === 0) {
      return `
        <tr>
          <td colspan="19" style="text-align: center; padding: 4rem; color: var(--color-text-muted);">
            <div style="display: flex; flex-direction: column; align-items: center; gap: 0.5rem;">
              <i class="ri-inbox-line" style="font-size: 2.2rem; opacity: 0.5;"></i>
              <span style="font-weight: 600; font-size: 0.95rem;">No hay pedidos con los filtros aplicados</span>
              <button class="btn btn-outline" onclick="window.clearAllAgendasColumnFilters()" style="margin-top: 0.5rem; font-size: 0.8rem;">Restablecer filtros</button>
            </div>
          </td>
        </tr>
      `;
    }

    return orders.map((order, index) => {
      const rowNum = index + 1;
      const isSelected = window.agendasGridState.selectedOrderIds && window.agendasGridState.selectedOrderIds.has(String(order.id));
      return `
        <tr data-row-index="${index}" data-order-id="${order.id}" class="${isSelected ? 'row-selected' : ''}">
          <td class="excel-cell-select" title="Seleccionar pedido #${order.numero_orden || order.id}">
            <input type="checkbox" class="agendas-row-cb" data-order-id="${order.id}" ${isSelected ? 'checked' : ''} onchange="window.toggleAgendasRowSelection('${order.id}', this.checked)" />
          </td>
          <td class="excel-cell-row-index">${rowNum}</td>
          ${COLUMN_DEFS.map(col => {
            const isEditable = col.editable;
            return `
              <td class="excel-cell ${isEditable ? 'excel-cell-editable' : ''}" 
                  data-row-index="${index}" 
                  data-col-key="${col.key}" 
                  data-order-id="${order.id}" 
                  tabindex="0">
                ${renderCellHtml(order, col, index)}
              </td>
            `;
          }).join('')}
        </tr>
      `;
    }).join('');
  }

  function refreshTableBodyOnly() {
    window.agendasGridState.filteredOrders = computeFilteredOrders();
    const visibleOrders = window.agendasGridState.filteredOrders;
    const totalEligible = getEligibleAgendasOrders().length;

    const countEl = document.getElementById('agendas-orders-count-text');
    if (countEl) {
      countEl.innerHTML = `Mostrando <strong style="color: var(--color-primary);">${visibleOrders.length}</strong> de ${totalEligible} pedidos`;
    }
    const tabCountBadge = document.getElementById('agendas-tab-count');
    if (tabCountBadge) {
      tabCountBadge.textContent = totalEligible;
    }

    const tbody = document.getElementById('agendas-grid-tbody');
    if (tbody) {
      tbody.innerHTML = renderTableRowsHtml(visibleOrders);
      attachGridCellEvents();
      attachSelectCellEvents();
      updateSelectionUi();
    }
  }

  function hasActiveColumnFilters() {
    return Object.keys(window.agendasGridState.columnFilters).length > 0;
  }

  window.clearAgendasSearch = function() {
    const searchInput = document.getElementById('agendas-search-input');
    if (searchInput) searchInput.value = '';
    window.agendasGridState.searchQuery = '';
    const clearBtn = document.getElementById('agendas-clear-search-btn');
    if (clearBtn) clearBtn.style.display = 'none';
    refreshTableBodyOnly();
  };

  window.clearAllAgendasColumnFilters = function() {
    window.agendasGridState.columnFilters = {};
    window.renderAgendasGrid();
  };

  // ==========================================================================
  // 6. Manejo de Selección de Celda y Fill Handle (Arrastre en Serie)
  // ==========================================================================
  function setActiveCell(cellElement) {
    if (!cellElement) return;

    // Remover celda activa anterior
    const prevActive = document.querySelector('.excel-cell-active');
    if (prevActive) {
      prevActive.classList.remove('excel-cell-active');
      const oldHandle = prevActive.querySelector('.excel-fill-handle');
      if (oldHandle) oldHandle.remove();
    }

    // Activar nueva celda
    cellElement.classList.add('excel-cell-active');
    const rowIndex = parseInt(cellElement.getAttribute('data-row-index'), 10);
    const colKey = cellElement.getAttribute('data-col-key');
    const orderId = cellElement.getAttribute('data-order-id');
    const order = window.agendasGridState.filteredOrders[rowIndex];
    const val = order ? getOrderFieldValue(order, colKey) : '';

    window.agendasGridState.activeCell = {
      element: cellElement,
      rowIndex,
      colKey,
      orderId,
      value: val
    };

    // Añadir manejador de arrastre (Fill Handle) si es columna editable
    const colDef = COLUMN_DEFS.find(c => c.key === colKey);
    if (colDef && colDef.editable) {
      const handle = document.createElement('div');
      handle.className = 'excel-fill-handle';
      handle.title = 'Arrastra hacia abajo para copiar en serie';
      handle.addEventListener('mousedown', initFillDrag);
      cellElement.appendChild(handle);
    }
  }

  function attachGridCellEvents() {
    const cells = document.querySelectorAll('.agendas-excel-table tbody .excel-cell');
    cells.forEach(cell => {
      cell.addEventListener('click', (e) => {
        // Evitar si se hace click en el fill handle
        if (e.target.classList.contains('excel-fill-handle')) return;

        const colKey = cell.getAttribute('data-col-key');
        const orderId = cell.getAttribute('data-order-id');

        // Toggle si se hace clic de nuevo en la misma celda con el dropdown ya abierto
        const existingDropdown = document.getElementById('agendas-cell-dropdown');
        if (existingDropdown && existingDropdown.getAttribute('data-order-id') === orderId && existingDropdown.getAttribute('data-col-key') === colKey) {
          closeCellDropdown();
          return;
        }

        setActiveCell(cell);

        // Desplegar inmediatamente las opciones configuradas al hacer clic en ESTADO WMS, CATEGORÍA, AGENDA, OPERADOR, RUTA OPTIROUTE o COMUNA
        if (colKey === 'estado_wms' || colKey === 'categoria_entrega' || colKey === 'categoria' || colKey === 'agenda' || colKey === 'operador' || colKey === 'estado_ruta_optiroute' || colKey === 'comuna') {
          openCellDropdown(cell);
        } else {
          closeCellDropdown();
        }
      });

      // Doble clic también asegura que se abra el desplegable
      cell.addEventListener('dblclick', (e) => {
        if (e.target.classList.contains('excel-fill-handle')) return;
        const colKey = cell.getAttribute('data-col-key');
        if (colKey === 'estado_wms' || colKey === 'categoria_entrega' || colKey === 'categoria' || colKey === 'agenda' || colKey === 'operador' || colKey === 'estado_ruta_optiroute' || colKey === 'comuna') {
          openCellDropdown(cell);
        }
      });

      // Clic derecho (menú contextual rápido de acciones del pedido)
      cell.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const orderId = cell.getAttribute('data-order-id');
        setActiveCell(cell);
        openAgendasContextMenu(e, orderId);
      });
    });
  }

  // ==========================================================================
  // Menú Contextual Rápido de Filas en Agendas (Right Click Context Menu)
  // ==========================================================================
  function closeAgendasContextMenu() {
    const existing = document.getElementById('agendas-context-menu');
    if (existing) existing.remove();
  }

  function openAgendasContextMenu(event, orderId) {
    if (!orderId) return;
    closeAgendasContextMenu();
    closeCellDropdown();

    const order = (window.agendasGridState?.filteredOrders || []).find(o => String(o.id) === String(orderId))
      || (window.loadedOrders || []).find(o => String(o.id) === String(orderId));

    const orderNum = order ? (order.external_order_number || order.id) : orderId;

    const menu = document.createElement('div');
    menu.id = 'agendas-context-menu';
    menu.className = 'agendas-context-menu';
    menu.style.cssText = `
      position: fixed;
      z-index: 10050;
      background: var(--color-surface, #ffffff);
      border: 1px solid var(--color-border, #e2e8f0);
      border-radius: 8px;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.15), 0 8px 10px -6px rgba(0, 0, 0, 0.1);
      min-width: 220px;
      padding: 0.35rem 0;
      font-size: 0.82rem;
      color: var(--color-text-main, #0f172a);
      animation: agendasFadeIn 0.12s ease-out;
    `;

    const x = Math.min(event.clientX, window.innerWidth - 235);
    const y = Math.min(event.clientY, window.innerHeight - 315);
    menu.style.left = `${Math.max(10, x)}px`;
    menu.style.top = `${Math.max(10, y)}px`;

    const mapsInfo = buildOrderGoogleMapsInfo(order);

    menu.innerHTML = `
      <div style="padding: 0.4rem 0.75rem; border-bottom: 1px solid var(--color-border, #e2e8f0); font-weight: 700; color: var(--color-primary, #6366f1); font-size: 0.76rem; display: flex; align-items: center; justify-content: space-between;">
        <span><i class="ri-file-list-3-line"></i> Pedido #${orderNum}</span>
      </div>
      <div class="agendas-menu-item" data-action="ficha" style="padding: 0.45rem 0.75rem; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; transition: background 0.1s; font-weight: 600;">
        <i class="ri-file-user-line" style="color: #7e22ce; font-size: 0.95rem;"></i> Abrir Ficha Completa
      </div>
      ${mapsInfo ? `
      <div class="agendas-menu-item" data-action="maps" style="padding: 0.45rem 0.75rem; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; transition: background 0.1s; font-weight: 600;">
        <i class="ri-map-pin-2-fill" style="color: #2563eb; font-size: 0.95rem;"></i> Abrir Dirección en Maps
      </div>
      ` : ''}
      <div class="agendas-menu-item" data-action="comuna" style="padding: 0.45rem 0.75rem; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; transition: background 0.1s;">
        <i class="ri-map-pin-line" style="color: #059669; font-size: 0.95rem;"></i> Editar Comuna
      </div>
      <div class="agendas-menu-item" data-action="despacho" style="padding: 0.45rem 0.75rem; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; transition: background 0.1s;">
        <i class="ri-truck-line" style="color: #2563eb; font-size: 0.95rem;"></i> Editar Datos de Despacho
      </div>
      <div class="agendas-menu-item" data-action="picking" style="padding: 0.45rem 0.75rem; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; transition: background 0.1s;">
        <i class="ri-box-3-line" style="color: #d97706; font-size: 0.95rem;"></i> Editar Sucursal y Picking
      </div>
      <div class="agendas-menu-item" data-action="courier" style="padding: 0.45rem 0.75rem; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; transition: background 0.1s;">
        <i class="ri-qr-code-line" style="color: #0891b2; font-size: 0.95rem;"></i> Editar Courier y Tracking
      </div>
      <div class="agendas-menu-item" data-action="estado_wms" style="padding: 0.45rem 0.75rem; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; transition: background 0.1s;">
        <i class="ri-flag-2-line" style="color: #6366f1; font-size: 0.95rem;"></i> Cambiar Estado WMS
      </div>
      <div style="border-top: 1px solid var(--color-border, #e2e8f0); margin: 0.25rem 0;"></div>
      <div class="agendas-menu-item" data-action="historial" style="padding: 0.45rem 0.75rem; display: flex; align-items: center; gap: 0.5rem; cursor: pointer; transition: background 0.1s; color: var(--color-text-muted);">
        <i class="ri-history-line" style="font-size: 0.95rem;"></i> Historial Auditoría Picker
      </div>
    `;

    menu.querySelectorAll('.agendas-menu-item').forEach(item => {
      item.addEventListener('mouseenter', () => {
        item.style.background = 'rgba(99, 102, 241, 0.08)';
      });
      item.addEventListener('mouseleave', () => {
        item.style.background = 'transparent';
      });
      item.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const action = item.getAttribute('data-action');
        closeAgendasContextMenu();
        if (action === 'ficha' && typeof window.openWmsOrderModal === 'function') {
          window.openWmsOrderModal(orderId);
        } else if (action === 'maps' && mapsInfo?.url) {
          window.open(mapsInfo.url, '_blank', 'noopener,noreferrer');
        } else if (action === 'comuna' && typeof window.editWmsOrderComuna === 'function') {
          window.editWmsOrderComuna(orderId);
        } else if (action === 'despacho' && typeof window.editWmsOrderShippingDetails === 'function') {
          window.editWmsOrderShippingDetails(orderId);
        } else if (action === 'picking' && typeof window.editWmsOrderPickingInfo === 'function') {
          window.editWmsOrderPickingInfo(orderId);
        } else if (action === 'courier' && typeof window.editWmsOrderCourierAndTracking === 'function') {
          window.editWmsOrderCourierAndTracking(orderId);
        } else if (action === 'estado_wms') {
          const currentVal = order?.estado_wms || order?.status || 'En preparación';
          const isRetiroOrd = (typeof window.getOrderEffectiveCategoriaEntrega === 'function'
            ? window.getOrderEffectiveCategoriaEntrega(order)
            : String(order?.categoria_entrega || '').toUpperCase().trim()) === 'RETIRO';
          const statusOpts = isRetiroOrd
            ? {
                'En procesamiento': '⚙️ En procesamiento',
                'En preparación': '📦 En preparación',
                'Listo para retiro': '🏪 Listo para retiro',
                'Entregado': '🏁 Entregado',
                'Incidencia': '⚠️ Incidencia',
                'Cancelado': '❌ Cancelado',
                'Archivado': '📁 Archivado'
              }
            : {
                'En procesamiento': '⚙️ En procesamiento',
                'En preparación': '📦 En preparación',
                'Pickeado': '✅ Pickeado',
                'Despachado': '🚚 Despachado',
                'Entregado': '🏁 Entregado',
                'Incidencia': '⚠️ Incidencia',
                'Cancelado': '❌ Cancelado',
                'Archivado': '📁 Archivado'
              };
          if (typeof Swal !== 'undefined') {
            Swal.fire({
              title: `Cambiar Estado WMS - Pedido #${orderNum}`,
              input: 'select',
              inputOptions: statusOpts,
              inputValue: currentVal,
              showCancelButton: true,
              confirmButtonText: 'Actualizar',
              cancelButtonText: 'Cancelar',
              confirmButtonColor: '#6366f1'
            }).then(async (result) => {
              if (result.isConfirmed && result.value) {
                if (typeof window.updateWmsOrderStatus === 'function') {
                  await window.updateWmsOrderStatus(orderId, result.value);
                }
                if (typeof window.refreshAgendasOrderCell === 'function') {
                  const updatedOrd = (window.loadedOrders || []).find(o => String(o.id) === String(orderId));
                  window.refreshAgendasOrderCell(orderId, 'estado_wms', updatedOrd?.estado_wms || result.value);
                }
              }
            });
          }
        } else if (action === 'historial' && typeof window.openPickerOrderHistoryModal === 'function') {
          window.openPickerOrderHistoryModal(orderId);
        }
      });
    });

    document.body.appendChild(menu);

    const outsideClick = (e) => {
      if (!menu.contains(e.target)) {
        closeAgendasContextMenu();
        document.removeEventListener('click', outsideClick);
        document.removeEventListener('contextmenu', outsideClick);
      }
    };
    setTimeout(() => {
      document.addEventListener('click', outsideClick);
      document.addEventListener('contextmenu', outsideClick);
    }, 10);
  }

  // ==========================================================================
  // 6.b Redimensionamiento Manual de Columnas (Excel Column Resizing)
  // ==========================================================================
  function attachColumnResizers() {
    const table = document.getElementById('agendas-excel-table');
    if (!table) return;

    const ths = table.querySelectorAll('thead th[data-col-key]');
    ths.forEach(th => {
      const resizer = th.querySelector('.th-resizer');
      if (!resizer) return;

      const colKey = th.getAttribute('data-col-key');
      const colEl = table.querySelector(`colgroup col[data-col-key="${colKey}"]`);

      // Doble clic para reiniciar a ancho por defecto
      resizer.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const colDef = COLUMN_DEFS.find(c => c.key === colKey);
        if (colDef) {
          saveColumnWidth(colKey, colDef.defaultWidth);
          th.style.width = colDef.defaultWidth + 'px';
          if (colEl) colEl.style.width = colDef.defaultWidth + 'px';
        }
      });

      resizer.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const startX = e.pageX;
        const startWidth = th.offsetWidth;
        resizer.classList.add('is-resizing');
        document.body.classList.add('resizing-columns');

        const onMouseMove = (moveEvent) => {
          const diffX = moveEvent.pageX - startX;
          const newWidth = Math.max(45, Math.round(startWidth + diffX));
          th.style.width = newWidth + 'px';
          if (colEl) colEl.style.width = newWidth + 'px';
        };

        const onMouseUp = () => {
          document.removeEventListener('mousemove', onMouseMove);
          document.removeEventListener('mouseup', onMouseUp);
          resizer.classList.remove('is-resizing');
          document.body.classList.remove('resizing-columns');

          const finalWidth = th.offsetWidth;
          saveColumnWidth(colKey, finalWidth);
        };

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
      });
    });
  }

  // ==========================================================================
  // 7. Motor de Arrastre en Serie (Fill Handle)
  // ==========================================================================
  function initFillDrag(e) {
    e.preventDefault();
    e.stopPropagation();

    closeCellDropdown();

    const sourceCell = e.target.closest('.excel-cell');
    if (sourceCell && (!window.agendasGridState.activeCell || window.agendasGridState.activeCell.element !== sourceCell)) {
      setActiveCell(sourceCell);
    }

    const active = window.agendasGridState.activeCell;
    if (!active) return;

    const rowIndex = active.rowIndex;
    const colKey = active.colKey;
    const orderId = active.orderId;

    // Resolver el valor FUENTE más fresco y confiable posible (memoria, badge DOM o activeCell)
    const visibleOrders = window.agendasGridState.filteredOrders || [];
    const sourceOrder = (orderId ? (window.loadedOrders || []).find(o => String(o.id) === String(orderId)) : null)
      || visibleOrders[rowIndex];

    let resolvedSourceValue = '';
    if (sourceOrder && colKey) {
      resolvedSourceValue = getOrderFieldValue(sourceOrder, colKey);
    }
    if (!resolvedSourceValue && sourceCell) {
      if (colKey === 'comuna') {
        const textSpan = sourceCell.querySelector('.excel-cell-content span');
        resolvedSourceValue = textSpan ? textSpan.textContent.trim() : '';
        if (resolvedSourceValue === 'Por definir' || resolvedSourceValue === '-') resolvedSourceValue = '';
      } else {
        const badge = sourceCell.querySelector('.excel-badge-agenda, .excel-badge-operador, [class*="excel-badge-cat-"], [class*="excel-badge-opti-"], [class*="excel-badge-wms-"]');
        if (badge) {
          resolvedSourceValue = colKey === 'estado_ruta_optiroute' ? badge.textContent.trim().toLowerCase() : (colKey === 'estado_wms' ? badge.textContent.trim() : badge.textContent.trim().toUpperCase());
        }
      }
    }
    if (!resolvedSourceValue && active.value) {
      resolvedSourceValue = active.value;
    }

    // Actualizar activeCell con el valor resuelto
    active.value = resolvedSourceValue;

    window.agendasGridState.dragState = {
      isDragging: true,
      startRowIndex: rowIndex,
      currentEndRowIndex: rowIndex,
      colKey: colKey,
      sourceValue: resolvedSourceValue
    };

    document.addEventListener('mousemove', onFillDragMove);
    document.addEventListener('mouseup', onFillDragEnd);
  }

  function onFillDragMove(e) {
    const dragState = window.agendasGridState.dragState;
    if (!dragState.isDragging) return;

    // Buscar celda bajo el cursor
    const elementUnderCursor = document.elementFromPoint(e.clientX, e.clientY);
    const targetCell = elementUnderCursor ? elementUnderCursor.closest('.excel-cell') : null;
    if (!targetCell) return;

    const targetRowIndex = parseInt(targetCell.getAttribute('data-row-index'), 10);
    const targetColKey = targetCell.getAttribute('data-col-key');

    // Solo permitir arrastrar verticalmente en la misma columna y hacia abajo
    if (targetColKey !== dragState.colKey || isNaN(targetRowIndex)) return;
    if (targetRowIndex < dragState.startRowIndex) return;

    dragState.currentEndRowIndex = targetRowIndex;
    highlightDragRange(dragState.startRowIndex, targetRowIndex, dragState.colKey);
  }

  function highlightDragRange(startRow, endRow, colKey) {
    // Limpiar highlights previos
    document.querySelectorAll('.excel-cell-in-drag').forEach(el => {
      el.classList.remove('excel-cell-in-drag', 'excel-cell-in-drag-last');
    });

    const tbody = document.getElementById('agendas-grid-tbody');
    if (!tbody) return;

    for (let r = startRow + 1; r <= endRow; r++) {
      const cell = tbody.querySelector(`.excel-cell[data-row-index="${r}"][data-col-key="${colKey}"]`);
      if (cell) {
        cell.classList.add('excel-cell-in-drag');
        if (r === endRow) cell.classList.add('excel-cell-in-drag-last');
      }
    }
  }

  async function onFillDragEnd(e) {
    document.removeEventListener('mousemove', onFillDragMove);
    document.removeEventListener('mouseup', onFillDragEnd);

    const dragState = window.agendasGridState.dragState;
    if (!dragState.isDragging) return;
    dragState.isDragging = false;

    // Limpiar clases visuales de arrastre
    document.querySelectorAll('.excel-cell-in-drag').forEach(el => {
      el.classList.remove('excel-cell-in-drag', 'excel-cell-in-drag-last');
    });

    const { startRowIndex, currentEndRowIndex, colKey, sourceValue } = dragState;
    if (currentEndRowIndex <= startRowIndex) return;

    const visibleOrders = window.agendasGridState.filteredOrders || [];
    const updates = [];

    // 1. Construir actualizaciones (para estado_wms diferimos la mutación optimista hasta confirmar validaciones/retrocesos)
    for (let r = startRowIndex + 1; r <= currentEndRowIndex; r++) {
      const order = visibleOrders[r];
      if (order) {
        updates.push({
          orderId: order.id,
          field: colKey,
          value: sourceValue
        });

        if (colKey !== 'estado_wms') {
          order[colKey] = sourceValue;
          const colDef = COLUMN_DEFS.find(c => c.key === colKey);
          const cell = document.querySelector(`.excel-cell[data-order-id="${order.id}"][data-col-key="${colKey}"]`)
            || document.querySelector(`.excel-cell[data-row-index="${r}"][data-col-key="${colKey}"]`);
          if (cell && colDef) {
            cell.innerHTML = renderCellHtml(order, colDef, r);
          }
        }
      }
    }

    // 2. Persistir en base de datos y memoria global
    if (updates.length > 0) {
      await window.batchUpdateAgendasOrders(updates);
    }
  }

  // ==========================================================================
  // 8. Menú Desplegable Flotante para AGENDA y OPERADOR (Opciones de Torre de Control)
  // ==========================================================================
  const DEFAULT_AGENDAS = ['RM', 'STK', 'RM-STK', 'REGION', 'RETIRO', 'FLEX', 'CENTRO DE ENVIOS', 'FALABELLA', 'PARIS', 'RIPLEY', 'WALMART', 'COLINA', 'PENDIENTE', 'CANCELA', 'COMPRA EN BODEGA'];
  const DEFAULT_OPERADORES = ['STARKEN', 'BLUEXPRESS', 'CHILEXPRESS', 'ENVIAME', 'STOCKA X', 'ALPHA', 'SUCURSAL ÑUÑOA', 'FALABELLA', 'MERCADOLIBRE', 'RIPLEY'];

  function closeCellDropdown() {
    const existing = document.getElementById('agendas-cell-dropdown');
    if (existing) {
      existing.remove();
    }
    document.removeEventListener('pointerdown', handleDropdownOutsideClick, true);
    window.removeEventListener('resize', closeCellDropdown);
  }

  function handleDropdownOutsideClick(e) {
    const popover = document.getElementById('agendas-cell-dropdown');
    if (!popover) return;
    if (popover.contains(e.target)) return;
    // Si hace clic en otra celda editable, dejamos que el evento click de la celda actúe
    if (e.target.closest('.excel-cell-editable')) return;
    closeCellDropdown();
  }

  function openCellDropdown(cellElement) {
    closeCellDropdown();

    const colKey = cellElement.getAttribute('data-col-key');
    const orderId = cellElement.getAttribute('data-order-id');
    const rowIndex = parseInt(cellElement.getAttribute('data-row-index'), 10);
    const order = (window.agendasGridState.filteredOrders || [])[rowIndex] || (window.loadedOrders || []).find(o => o.id === orderId);
    if (!order) return;

    let currentValue = (getOrderFieldValue(order, colKey) || '').trim();

    // Obtener opciones en caliente desde la configuración activa de Torre de Control, catálogo o comunas
    const isAgenda = colKey === 'agenda';
    const isOperador = colKey === 'operador';
    const isCategoria = colKey === 'categoria_entrega' || colKey === 'categoria';
    const isEstadoRutaOptiroute = colKey === 'estado_ruta_optiroute';
    const isComuna = colKey === 'comuna';
    const isEstadoWms = colKey === 'estado_wms';

    if (isComuna && (currentValue === 'Por definir' || currentValue === '-')) {
      currentValue = '';
    } else if (!isComuna && !isEstadoWms) {
      currentValue = currentValue.toUpperCase();
    }

    let configOptions = [];
    let title = '';
    let icon = '';
    let badgeClass = '';
    const allComunasMap = new Map();

    if (isAgenda) {
      configOptions = window.agendaOptions && window.agendaOptions.length ? window.agendaOptions : DEFAULT_AGENDAS;
      title = 'Agenda';
      icon = 'ri-calendar-event-line';
      badgeClass = 'excel-badge-agenda';
    } else if (isOperador) {
      configOptions = window.operadorOptions && window.operadorOptions.length ? window.operadorOptions : DEFAULT_OPERADORES;
      title = 'Operador';
      icon = 'ri-truck-line';
      badgeClass = 'excel-badge-operador';
    } else if (isCategoria) {
      configOptions = ['DISTRIBUCIÓN', 'RETIRO', 'LOGÍSTICA INVERSA', 'SHOP POINT (POS)'];
      title = 'Categoría';
      icon = 'ri-price-tag-3-line';
      badgeClass = 'excel-badge-cat-dist';
    } else if (isEstadoRutaOptiroute) {
      configOptions = ['creado', 'confirmado', 'descartado'];
      title = 'Ruta Optiroute';
      icon = 'ri-route-line';
    } else if (isEstadoWms) {
      const ordRef = (window.loadedOrders || []).find(o => String(o.id) === String(orderId));
      const isRet = ordRef && (typeof window.getOrderEffectiveCategoriaEntrega === 'function'
        ? window.getOrderEffectiveCategoriaEntrega(ordRef)
        : String(ordRef.categoria_entrega || '').toUpperCase().trim()) === 'RETIRO';
      configOptions = isRet
        ? ['En procesamiento', 'En preparación', 'Listo para retiro', 'Entregado', 'Incidencia', 'Cancelado', 'Archivado']
        : ['En procesamiento', 'En preparación', 'Pickeado', 'Despachado', 'Entregado', 'Incidencia', 'Cancelado', 'Archivado'];
      title = 'Estado WMS';
      icon = 'ri-loader-4-line';
    } else if (isComuna) {
      title = 'Comuna de Destino';
      icon = 'ri-map-pin-2-line';
      const all = typeof window.getChileCommunesList === 'function' ? window.getChileCommunesList() : [];
      if (all && all.length > 0) {
        configOptions = all.map(c => c.name);
        all.forEach(c => allComunasMap.set(c.name.toLowerCase(), c));
      } else if (typeof RM_36_COMMUNES !== 'undefined') {
        configOptions = RM_36_COMMUNES.map(c => c.name);
        RM_36_COMMUNES.forEach(c => allComunasMap.set(c.name.toLowerCase(), { name: c.name, region: 'Región Metropolitana', hasAlpha: true }));
      }
    } else {
      return;
    }

    const options = [...configOptions];
    // Si el pedido tiene un valor asignado que no está en la lista configurada, incluirlo al inicio
    if (currentValue && !options.some(o => o.toLowerCase() === currentValue.toLowerCase())) {
      options.unshift(currentValue);
    }

    function getCatBadgeAndIcon(val) {
      if (val === 'RETIRO') return { cls: 'excel-badge-cat-ret', ico: 'ri-store-2-line' };
      if (val === 'LOGÍSTICA INVERSA' || val === 'LOGISTICA INVERSA') return { cls: 'excel-badge-cat-li', ico: 'ri-arrow-left-right-line' };
      if (val.includes('POS') || val.includes('SHOP POINT')) return { cls: 'excel-badge-cat-pos', ico: 'ri-shopping-cart-2-line' };
      return { cls: 'excel-badge-cat-dist', ico: 'ri-truck-line' };
    }

    const popover = document.createElement('div');
    popover.id = 'agendas-cell-dropdown';
    popover.className = 'excel-dropdown-popover';
    popover.setAttribute('data-order-id', orderId);
    popover.setAttribute('data-col-key', colKey);
    popover.setAttribute('data-row-index', rowIndex);

    const itemsHtml = options.map(opt => {
      const isSelected = opt.toLowerCase() === currentValue.toLowerCase();
      let badgeContent = '';
      let subDesc = '';
      let itemSearchText = opt.toLowerCase();

      if (isCategoria) {
        const catInfo = getCatBadgeAndIcon(opt);
        badgeContent = `<span class="${catInfo.cls}"><i class="${catInfo.ico}"></i> ${opt}</span>`;
      } else if (isEstadoRutaOptiroute) {
        if (opt.toLowerCase() === 'creado') {
          badgeContent = `<span class="excel-badge-opti-creado"><i class="ri-route-line"></i> Creado</span>`;
          subDesc = '<span style="font-size: 0.68rem; color: var(--color-text-muted); display: block; margin-top: 1px;">Parte de una ruta que se está creando</span>';
        } else if (opt.toLowerCase() === 'confirmado') {
          badgeContent = `<span class="excel-badge-opti-confirmado"><i class="ri-user-follow-line"></i> Confirmado</span>`;
          subDesc = '<span style="font-size: 0.68rem; color: var(--color-text-muted); display: block; margin-top: 1px;">Ya es parte de la ruta de un conductor</span>';
        } else if (opt.toLowerCase() === 'descartado') {
          badgeContent = `<span class="excel-badge-opti-descartado"><i class="ri-close-circle-line"></i> Descartado</span>`;
          subDesc = '<span style="font-size: 0.68rem; color: var(--color-text-muted); display: block; margin-top: 1px;">No considerado en ninguna ruta de conductor</span>';
        } else {
          badgeContent = `<span>${opt}</span>`;
        }
      } else if (isEstadoWms) {
        const normOpt = opt.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        let optCls = 'excel-badge-wms-procesamiento';
        let optIco = 'ri-loader-4-line';
        let optDesc = '';
        if (normOpt.includes('preparacion')) {
          optCls = 'excel-badge-wms-preparacion';
          optIco = 'ri-time-line';
          optDesc = 'Enviar a sistema Picker para preparación';
        } else if (normOpt.includes('listo para retiro')) {
          optCls = 'excel-badge-wms-listo-retiro';
          optIco = 'ri-store-2-fill';
          optDesc = 'Disponible en mesón de sucursal (descuenta stock físico)';
        } else if (normOpt.includes('entregado')) {
          optCls = 'excel-badge-wms-entregado';
          optIco = 'ri-verified-badge-fill';
          optDesc = 'Pedido finalizado y entregado al cliente';
        } else if (normOpt.includes('pickeado') || normOpt.includes('preparado')) {
          optCls = 'excel-badge-wms-pickeado';
          optIco = 'ri-checkbox-circle-line';
          optDesc = 'Preparación completada en mesa de empaque';
        } else if (normOpt.includes('despachado')) {
          optCls = 'excel-badge-wms-despachado';
          optIco = 'ri-truck-line';
          optDesc = 'Pedido despachado / entregado a transportista';
        } else if (normOpt.includes('incidencia')) {
          optCls = 'excel-badge-wms-incidencia';
          optIco = 'ri-error-warning-line';
          optDesc = 'Problema reportado en preparación o stock';
        } else if (normOpt.includes('cancelado')) {
          optCls = 'excel-badge-wms-cancelado';
          optIco = 'ri-close-circle-line';
          optDesc = 'Pedido cancelado';
        } else if (normOpt.includes('archivado')) {
          optCls = 'excel-badge-wms-archivado';
          optIco = 'ri-inbox-archive-line';
          optDesc = 'Pedido archivado';
        } else {
          optDesc = 'Pendiente de inicio de preparación';
        }
        badgeContent = `<span class="excel-badge-wms ${optCls}"><i class="${optIco}"></i> ${opt}</span>`;
        if (optDesc) {
          subDesc = `<span style="font-size: 0.68rem; color: var(--color-text-muted); display: block; margin-top: 1px;">${optDesc}</span>`;
        }
      } else if (isComuna) {
        const cObj = allComunasMap.get(opt.toLowerCase());
        const isRM = isComunaRM(opt);
        const isStk = isComunaCoberturaStk(opt);
        const isValidChile = typeof window.isChileComuna === 'function' ? window.isChileComuna(opt) : Boolean(cObj || isRM);
        let badgePill = '';
        if (isStk) {
          badgePill = `<span style="background: rgba(113, 23, 235, 0.12); color: #7117eb; padding: 1px 6px; border-radius: 4px; font-size: 0.65rem; font-weight: 700; border: 1px solid rgba(113, 23, 235, 0.25);">RM-STK</span>`;
        } else if (isRM) {
          badgePill = `<span style="background: rgba(16, 185, 129, 0.12); color: #059669; padding: 1px 6px; border-radius: 4px; font-size: 0.65rem; font-weight: 700;">RM</span>`;
        } else if (!isValidChile) {
          badgePill = `<span style="background: rgba(239, 68, 68, 0.12); color: #dc2626; padding: 1px 6px; border-radius: 4px; font-size: 0.65rem; font-weight: 700;">Sin Asignar</span>`;
        } else {
          badgePill = `<span style="background: rgba(59, 130, 246, 0.1); color: #2563eb; padding: 1px 6px; border-radius: 4px; font-size: 0.65rem; font-weight: 600;">Región</span>`;
        }
        const regText = cObj?.region ? `<span style="font-size: 0.72rem; color: var(--color-text-muted); margin-left: 0.35rem;">(${cObj.region})</span>` : '';
        itemSearchText = `${opt} ${cObj?.region || ''}`.toLowerCase();
        badgeContent = `
          <div style="display: flex; align-items: center; justify-content: space-between; width: 100%; gap: 0.5rem;">
            <div style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
              <span style="font-weight: 600; font-size: 0.82rem; color: var(--color-text-main);">${opt}</span>
              ${regText}
            </div>
            <div>${badgePill}</div>
          </div>
        `;
      } else {
        badgeContent = `<span class="${badgeClass}">${opt}</span>`;
      }

      return `
        <div class="excel-dropdown-item ${isSelected ? 'selected' : ''}" data-value="${opt.replace(/"/g, '&quot;')}" data-text="${itemSearchText.replace(/"/g, '&quot;')}">
          <div style="display: flex; flex-direction: column; min-width: 0; flex: 1;">
            <div style="display: flex; align-items: center; gap: 0.45rem; width: 100%;">
              ${badgeContent}
            </div>
            ${subDesc}
          </div>
          ${isSelected ? '<i class="ri-check-line excel-dropdown-check"></i>' : ''}
        </div>
      `;
    }).join('');

    popover.innerHTML = `
      <div class="excel-dropdown-header">
        <div class="excel-dropdown-title">
          <i class="${icon}"></i>
          <span>${title} (${options.length})</span>
        </div>
        <button type="button" class="excel-dropdown-close" title="Cerrar"><i class="ri-close-line"></i></button>
      </div>
      <div class="excel-dropdown-search">
        <i class="ri-search-line"></i>
        <input type="text" class="excel-dropdown-search-input" placeholder="Buscar o escribir opción..." autocomplete="off" />
      </div>
      <div class="excel-dropdown-list">
        ${(!isCategoria && !isEstadoWms) ? `
        <div class="excel-dropdown-item ${!currentValue ? 'selected' : ''}" data-value="" data-text="vacio sin asignar ninguno limpiar - sin ruta sin comuna" style="border-bottom: 1px dashed var(--color-border); margin-bottom: 2px;">
          <div style="display: flex; align-items: center; gap: 0.45rem; color: var(--color-text-muted); font-size: 0.76rem; font-style: italic;">
            <i class="ri-forbid-line"></i> ${isEstadoRutaOptiroute ? '(Sin ruta asignada / -)' : (isComuna ? '(Sin comuna / Por definir)' : '(Sin asignar / Vacío)')}
          </div>
          ${!currentValue ? '<i class="ri-check-line excel-dropdown-check"></i>' : ''}
        </div>
        ` : ''}
        ${itemsHtml}
      </div>
    `;

    document.body.appendChild(popover);

    // Posicionamiento dinámico adaptado a la celda y bordes de la pantalla
    const rect = cellElement.getBoundingClientRect();
    const popoverWidth = isComuna ? 300 : ((isEstadoRutaOptiroute || isEstadoWms) ? 280 : 230);
    const popoverHeight = Math.min(340, popover.offsetHeight || 280);

    let left = rect.left;
    if (left + popoverWidth > window.innerWidth - 12) {
      left = window.innerWidth - popoverWidth - 12;
    }
    if (left < 10) left = 10;

    let top = rect.bottom + 3;
    if (top + popoverHeight > window.innerHeight - 10 && rect.top - popoverHeight > 10) {
      top = rect.top - popoverHeight - 3;
    }

    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
    popover.style.width = `${popoverWidth}px`;

    // Cerrar botón x
    popover.querySelector('.excel-dropdown-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeCellDropdown();
    });

    // Manejar selección de opción al hacer clic
    const listEl = popover.querySelector('.excel-dropdown-list');
    listEl?.addEventListener('click', async (e) => {
      const item = e.target.closest('.excel-dropdown-item');
      if (!item) return;

      const newVal = item.getAttribute('data-value') || '';
      closeCellDropdown();

      if (window.agendasGridState.activeCell) {
        window.agendasGridState.activeCell.value = newVal;
      }

      if (colKey === 'estado_wms' && typeof window.updateWmsOrderStatus === 'function') {
        await window.updateWmsOrderStatus(orderId, newVal);
        if (typeof window.refreshAgendasOrderCell === 'function') {
          const updatedOrder = (window.loadedOrders || []).find(o => String(o.id) === String(orderId));
          window.refreshAgendasOrderCell(orderId, 'estado_wms', updatedOrder?.estado_wms || newVal);
        } else if (typeof window.renderAgendasGrid === 'function') {
          window.renderAgendasGrid();
        }
        return;
      }

      await window.batchUpdateAgendasOrders([{
        orderId,
        field: colKey,
        value: newVal
      }]);
    });

    // Manejar buscador en vivo y teclado
    const searchInput = popover.querySelector('.excel-dropdown-search-input');
    if (searchInput) {
      setTimeout(() => searchInput.focus(), 30);

      searchInput.addEventListener('input', (e) => {
        const query = e.target.value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ñ/g, 'n').trim();
        const items = listEl.querySelectorAll('.excel-dropdown-item');
        let highlighted = false;

        items.forEach(it => {
          const rawText = it.getAttribute('data-text') || '';
          const text = rawText.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ñ/g, 'n');
          if (!query || text.includes(query)) {
            it.style.display = 'flex';
            if (!highlighted) {
              it.classList.add('highlighted');
              highlighted = true;
            } else {
              it.classList.remove('highlighted');
            }
          } else {
            it.style.display = 'none';
            it.classList.remove('highlighted');
          }
        });
      });

      searchInput.addEventListener('keydown', async (e) => {
        if (e.key === 'Escape') {
          closeCellDropdown();
          cellElement.focus();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const highlightedItem = listEl.querySelector('.excel-dropdown-item.highlighted') 
            || Array.from(listEl.querySelectorAll('.excel-dropdown-item')).find(it => it.style.display !== 'none');
          if (highlightedItem) {
            const newVal = highlightedItem.getAttribute('data-value') || '';
            closeCellDropdown();

            if (window.agendasGridState.activeCell) {
              window.agendasGridState.activeCell.value = newVal;
            }

            if (colKey === 'estado_wms' && typeof window.updateWmsOrderStatus === 'function') {
              await window.updateWmsOrderStatus(orderId, newVal);
              if (typeof window.refreshAgendasOrderCell === 'function') {
                const updatedOrder = (window.loadedOrders || []).find(o => String(o.id) === String(orderId));
                window.refreshAgendasOrderCell(orderId, 'estado_wms', updatedOrder?.estado_wms || newVal);
              } else if (typeof window.renderAgendasGrid === 'function') {
                window.renderAgendasGrid();
              }
              return;
            }

            await window.batchUpdateAgendasOrders([{
              orderId,
              field: colKey,
              value: newVal
            }]);
          } else if (isComuna && searchInput.value.trim()) {
            const newVal = searchInput.value.trim();
            closeCellDropdown();
            if (window.agendasGridState.activeCell) {
              window.agendasGridState.activeCell.value = newVal;
            }
            await window.batchUpdateAgendasOrders([{
              orderId,
              field: colKey,
              value: newVal
            }]);
          }
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const visibleItems = Array.from(listEl.querySelectorAll('.excel-dropdown-item')).filter(it => it.style.display !== 'none');
          if (visibleItems.length === 0) return;

          const currentIdx = visibleItems.findIndex(it => it.classList.contains('highlighted'));
          let nextIdx = 0;
          if (e.key === 'ArrowDown') {
            nextIdx = currentIdx < visibleItems.length - 1 ? currentIdx + 1 : 0;
          } else {
            nextIdx = currentIdx > 0 ? currentIdx - 1 : visibleItems.length - 1;
          }

          visibleItems.forEach(it => it.classList.remove('highlighted'));
          visibleItems[nextIdx].classList.add('highlighted');
          visibleItems[nextIdx].scrollIntoView({ block: 'nearest' });
        }
      });
    }

    // Cerrar al hacer clic fuera o hacer scroll
    setTimeout(() => {
      document.addEventListener('pointerdown', handleDropdownOutsideClick, true);
      window.addEventListener('resize', closeCellDropdown, { once: true });
    }, 50);

    const scrollContainer = document.getElementById('agendas-scroll-container');
    if (scrollContainer) {
      scrollContainer.addEventListener('scroll', closeCellDropdown, { once: true, passive: true });
    }
  }

  // Alias para mantener compatibilidad
  window.openCellInlineEditor = openCellDropdown;
  window.openCellDropdown = openCellDropdown;
  window.closeCellDropdown = closeCellDropdown;

  // ==========================================================================
  // 8.b Modal Interactivo para Configurar Comunas de Cobertura STK (RM-STK)
  // ==========================================================================
  window.toggleStkCardClass = function(checkbox) {
    const card = checkbox.closest('.stk-commune-card');
    if (card) {
      if (checkbox.checked) card.classList.add('active');
      else card.classList.remove('active');
    }
    const count = document.querySelectorAll('#stk-communes-container .stk-commune-cb:checked').length;
    const el = document.getElementById('stk-selected-counter');
    if (el) el.textContent = `${count} de 36 seleccionadas`;
  };

  window.setAllStkCommunes = function(check) {
    document.querySelectorAll('#stk-communes-container .stk-commune-card').forEach(card => {
      if (card.style.display !== 'none') {
        const cb = card.querySelector('.stk-commune-cb');
        if (cb) {
          cb.checked = check;
          if (check) card.classList.add('active');
          else card.classList.remove('active');
        }
      }
    });
    const count = document.querySelectorAll('#stk-communes-container .stk-commune-cb:checked').length;
    const el = document.getElementById('stk-selected-counter');
    if (el) el.textContent = `${count} de 36 seleccionadas`;
  };

  window.filterStkCommunesList = function(query) {
    const q = (query || '').toLowerCase().trim();
    document.querySelectorAll('#stk-communes-container .stk-commune-card').forEach(card => {
      const text = card.getAttribute('data-name') || '';
      if (!q || text.includes(q)) {
        card.style.display = 'flex';
      } else {
        card.style.display = 'none';
      }
    });
  };

  window.openCoberturaStkModal = async function() {
    const currentStkSet = window.coberturaStkComunas || new Set();

    const communesHtml = RM_36_COMMUNES.map(c => {
      const isChecked = currentStkSet.has(c.key);
      return `
        <label class="stk-commune-card ${isChecked ? 'active' : ''}" data-name="${c.name.toLowerCase()} ${c.key}">
          <input type="checkbox" class="stk-commune-cb" value="${c.key}" ${isChecked ? 'checked' : ''} onchange="window.toggleStkCardClass(this)" />
          <span class="stk-commune-name">${c.name}</span>
        </label>
      `;
    }).join('');

    const { isConfirmed } = await Swal.fire({
      title: 'Configurar Cobertura STK',
      width: '740px',
      html: `
        <div style="text-align: left; font-size: 0.85rem; color: var(--color-text-main); font-family: Outfit, sans-serif;">
          <p style="margin-top: 0; margin-bottom: 0.75rem; color: var(--color-text-muted); font-size: 0.82rem; line-height: 1.4;">
            Selecciona las comunas de la <strong>Región Metropolitana</strong> (de las 36 disponibles) que tienen <strong>cobertura STK</strong>. Los pedidos en estas comunas que se encuentren <em>en procesamiento y sin agenda asignada</em> mostrarán la sugerencia <strong style="color: #0f766e; background: #ccfbf1; padding: 0.1rem 0.4rem; border-radius: 4px;">RM-STK</strong>.
          </p>

          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; margin-bottom: 0.75rem; flex-wrap: wrap;">
            <div style="position: relative; flex: 1; min-width: 200px;">
              <i class="ri-search-line" style="position: absolute; left: 0.6rem; top: 50%; transform: translateY(-50%); color: var(--color-text-muted);"></i>
              <input type="text" id="stk-commune-search" placeholder="Filtrar comunas..." style="width: 100%; padding: 0.35rem 0.5rem 0.35rem 1.8rem; font-size: 0.8rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-bg); outline: none; box-sizing: border-box;" oninput="window.filterStkCommunesList(this.value)" autocomplete="off" />
            </div>
            <div style="display: flex; align-items: center; gap: 0.4rem;">
              <button type="button" class="btn btn-outline" onclick="window.setAllStkCommunes(true)" style="padding: 0.25rem 0.55rem; font-size: 0.75rem;">Todas (36)</button>
              <button type="button" class="btn btn-outline" onclick="window.setAllStkCommunes(false)" style="padding: 0.25rem 0.55rem; font-size: 0.75rem;">Ninguna</button>
              <span id="stk-selected-counter" style="font-size: 0.76rem; font-weight: 700; color: #0d9488; margin-left: 0.3rem;">
                ${currentStkSet.size} de 36 seleccionadas
              </span>
            </div>
          </div>

          <div id="stk-communes-container" class="stk-communes-grid">
            ${communesHtml}
          </div>
        </div>
      `,
      showCancelButton: true,
      confirmButtonText: '<i class="ri-save-line"></i> Guardar Cobertura STK',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#0d9488',
      didOpen: () => {
        document.getElementById('stk-commune-search')?.focus();
      }
    });

    if (isConfirmed) {
      const selectedKeys = [];
      document.querySelectorAll('#stk-communes-container .stk-commune-cb:checked').forEach(cb => {
        selectedKeys.push(cb.value);
      });

      try {
        const sb = getSupabase();
        if (sb) {
          // 1. Intentar primero guardar con el tipo nativo 'cobertura_stk_comuna'
          let savedNative = false;
          try {
            await sb
              .from('wms_config_options')
              .delete()
              .eq('type', 'cobertura_stk_comuna');

            if (selectedKeys.length > 0) {
              const rows = selectedKeys.map(k => ({
                type: 'cobertura_stk_comuna',
                value: k
              }));
              const { error: insErr } = await sb.from('wms_config_options').insert(rows);
              if (insErr) throw insErr;
            }
            // Limpiar respaldo anterior si existía
            await sb.from('wms_config_options').delete().eq('type', 'keyword_retiro').like('value', '__STK_COMUNAS__:%');
            savedNative = true;
          } catch (nativeErr) {
            console.warn('Almacenamiento nativo cobertura_stk_comuna con check constraint. Usando almacenamiento compatible:', nativeErr.message);
            // 2. Fallback compatible: almacenar en wms_config_options bajo keyword_retiro con prefijo __STK_COMUNAS__:
            await sb.from('wms_config_options').delete().eq('type', 'keyword_retiro').like('value', '__STK_COMUNAS__:%');
            if (selectedKeys.length > 0) {
              const payload = {
                type: 'keyword_retiro',
                value: '__STK_COMUNAS__:' + JSON.stringify(selectedKeys)
              };
              const { error: fallbackErr } = await sb.from('wms_config_options').insert([payload]);
              if (fallbackErr) throw fallbackErr;
            }
          }
        }

        window.coberturaStkComunas = new Set(selectedKeys);
        localStorage.setItem('wms_cobertura_stk_comunas', JSON.stringify(selectedKeys));

        const badge = document.getElementById('agendas-stk-badge');
        if (badge) badge.textContent = `${selectedKeys.length}/36`;
        const rmFleetBadge = document.getElementById('rm-fleet-tab-badge');
        if (rmFleetBadge) rmFleetBadge.textContent = selectedKeys.length > 0 ? `${selectedKeys.length}/36 STK` : '36 RM';

        refreshTableBodyOnly();

        const toast = Swal.mixin({
          toast: true,
          position: 'top-end',
          showConfirmButton: false,
          timer: 2000
        });
        toast.fire({
          icon: 'success',
          title: `Cobertura STK guardada (${selectedKeys.length} comunas activas)`
        });
      } catch (err) {
        console.error('Error guardando cobertura STK:', err);
        Swal.fire('Error', 'No se pudo guardar la configuración: ' + err.message, 'error');
      }
    }
  };

  // ==========================================================================
  // 9. Motor de Copiar y Pegar (Clipboard Engine)
  // ==========================================================================
  async function handleGridCopy(e) {
    const active = window.agendasGridState.activeCell;
    if (!active) return;

    // Solo interceptar si el foco no está en un input de texto
    if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;

    e.preventDefault();
    try {
      const visibleOrders = window.agendasGridState.filteredOrders || [];
      const order = (active.orderId ? (window.loadedOrders || []).find(o => String(o.id) === String(active.orderId)) : null)
        || visibleOrders[active.rowIndex];
      let valToCopy = order ? getOrderFieldValue(order, active.colKey) : '';
      if (active.colKey === 'comuna' && (valToCopy === 'Por definir' || valToCopy === '-')) {
        valToCopy = '';
      }
      if (!valToCopy && active.element) {
        if (active.colKey === 'comuna') {
          const span = active.element.querySelector('.excel-cell-content span');
          valToCopy = span ? span.textContent.trim() : '';
          if (valToCopy === 'Por definir' || valToCopy === '-') valToCopy = '';
        } else {
          const badge = active.element.querySelector('.excel-badge-agenda, .excel-badge-operador, [class*="excel-badge-cat-"], [class*="excel-badge-opti-"], [class*="excel-badge-wms-"]');
          if (badge) {
            valToCopy = active.colKey === 'estado_ruta_optiroute' ? badge.textContent.trim().toLowerCase() : (active.colKey === 'estado_wms' ? badge.textContent.trim() : badge.textContent.trim().toUpperCase());
          }
        }
      }
      if (!valToCopy) valToCopy = active.value || '';

      await navigator.clipboard.writeText(valToCopy);
      const toast = Swal.mixin({
        toast: true,
        position: 'top-end',
        showConfirmButton: false,
        timer: 1200
      });
      toast.fire({
        icon: 'info',
        title: `Copiado: "${valToCopy || '(vacío)'}"`
      });
    } catch (err) {
      console.warn('Error al copiar al portapapeles:', err);
    }
  }

  async function handleGridPaste(e) {
    closeCellDropdown();
    const active = window.agendasGridState.activeCell;
    if (!active) return;
    if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;

    // Solo permitir pegar en columnas editables (agenda, operador, categoría, comuna, ruta optiroute o estado wms)
    const isPasteAllowed = ['agenda', 'operador', 'categoria_entrega', 'categoria', 'estado_ruta_optiroute', 'comuna', 'estado_wms'].includes(active.colKey);
    if (!isPasteAllowed) {
      const toast = Swal.mixin({
        toast: true,
        position: 'top-end',
        showConfirmButton: false,
        timer: 1800
      });
      toast.fire({
        icon: 'warning',
        title: 'Solo se puede pegar en ESTADO WMS, COMUNA, CATEGORÍA, AGENDA, OPERADOR o RUTA OPTIROUTE'
      });
      return;
    }

    e.preventDefault();
    let pasteText = '';
    if (e.clipboardData) {
      pasteText = e.clipboardData.getData('text');
    } else if (navigator.clipboard) {
      pasteText = await navigator.clipboard.readText();
    }

    if (!pasteText) return;

    // Separar por líneas (permite copiar de Excel externo o Google Sheets)
    const lines = pasteText.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
    if (lines.length === 0) return;

    const visibleOrders = window.agendasGridState.filteredOrders;
    const updates = [];
    const invalidWmsValues = [];

    function parsePastedWmsStatus(rawText) {
      const cleaned = String(rawText || '')
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned) return null;
      if (cleaned.includes('entregad') || cleaned === 'retirado' || cleaned.includes('retirado')) return 'Entregado';
      if (cleaned.includes('listo para retiro') || cleaned.includes('listo retiro')) return 'Listo para retiro';
      if (cleaned.includes('despach')) return 'Despachado';
      if (cleaned.includes('pick') || cleaned === 'preparado' || cleaned.includes('preparado')) return 'Pickeado';
      if (cleaned.includes('en preparacion') || cleaned === 'preparacion' || cleaned.includes('preparando')) return 'En preparación';
      if (cleaned.includes('procesamiento') || cleaned.includes('para procesar')) return 'En procesamiento';
      if (cleaned.includes('incid')) return 'Incidencia';
      if (cleaned.includes('cancel')) return 'Cancelado';
      if (cleaned.includes('archiv')) return 'Archivado';
      return null;
    }

    lines.forEach((lineVal, offset) => {
      const targetRow = active.rowIndex + offset;
      if (targetRow < visibleOrders.length) {
        const order = visibleOrders[targetRow];
        // Extraer primera celda si venía tab-delimited
        let rawCellVal = lineVal.split('\t')[0].trim();
        let cellVal = rawCellVal;
        if (active.colKey === 'categoria_entrega' || active.colKey === 'categoria') {
          cellVal = cellVal.toUpperCase();
          if (cellVal === 'DISTRIBUCION') cellVal = 'DISTRIBUCIÓN';
          else if (cellVal === 'LOGISTICA INVERSA') cellVal = 'LOGÍSTICA INVERSA';
          else if (cellVal.includes('POS') || cellVal.includes('SHOP POINT')) cellVal = 'SHOP POINT (POS)';
        } else if (active.colKey === 'estado_ruta_optiroute') {
          const lVal = cellVal.toLowerCase();
          if (lVal.includes('cread') || lVal.includes('crear')) cellVal = 'creado';
          else if (lVal.includes('confirm') || lVal.includes('chofer') || lVal.includes('conductor')) cellVal = 'confirmado';
          else if (lVal.includes('descart') || lVal.includes('omit') || lVal.includes('cancel')) cellVal = 'descartado';
          else if (lVal === '-' || lVal === 'ninguno' || lVal === 'vacio' || lVal === 'sin asignar') cellVal = '';
          else cellVal = lVal;
        } else if (active.colKey === 'estado_wms') {
          const parsedWms = parsePastedWmsStatus(rawCellVal);
          if (!parsedWms) {
            invalidWmsValues.push(rawCellVal);
            return;
          }
          cellVal = parsedWms;
        } else if (active.colKey === 'comuna') {
          const allComs = typeof window.getChileCommunesList === 'function' ? window.getChileCommunesList() : [];
          const normInput = resolveComunaNorm(rawCellVal);
          const match = allComs.find(c => resolveComunaNorm(c.name) === normInput);
          if (match) {
            cellVal = match.name;
          } else {
            cellVal = rawCellVal;
          }
        } else {
          cellVal = cellVal.toUpperCase();
        }
        updates.push({
          orderId: order.id,
          field: active.colKey,
          value: cellVal
        });
      }
    });

    if (invalidWmsValues.length > 0) {
      const sampleInvalid = [...new Set(invalidWmsValues)].slice(0, 3).map(v => `"${v}"`).join(', ');
      Swal.fire({
        icon: 'warning',
        title: 'Valor no reconocido en Estado WMS',
        html: `Se omitieron <strong>${invalidWmsValues.length}</strong> celda(s) porque ${sampleInvalid} no corresponde a un estado WMS válido.<br><br><span style="font-size:0.82rem; color:var(--color-text-muted);">Estados permitidos: En procesamiento, En preparación, Pickeado, Listo para retiro, Despachado, Entregado, Incidencia, Cancelado, Archivado.</span>`,
        confirmButtonColor: '#7117eb'
      });
    }

    if (updates.length > 0) {
      await window.batchUpdateAgendasOrders(updates);
    }
  }

  // ==========================================================================
  // 10. Persistencia en Base de Datos y Sincronización
  // ==========================================================================
  window.batchUpdateAgendasOrders = async function(updates) {
    if (!updates || updates.length === 0) return;

    // Capturar estado WMS previo antes de mutar cualquier registro (para validaciones y auditoría)
    const prevWmsByOrderId = new Map();
    updates.forEach(u => {
      if (u.field === 'estado_wms') {
        const ord = (window.loadedOrders || []).find(o => String(o.id) === String(u.orderId))
          || (window.agendasGridState?.filteredOrders || []).find(o => String(o.id) === String(u.orderId));
        if (ord) {
          prevWmsByOrderId.set(String(u.orderId), String(ord.estado_wms || 'En procesamiento').trim());
        }
      }
    });

    // Bloqueo de seguridad: impedir que pedidos establecidos EN ESPERA avancen de "En procesamiento" hacia preparación/despacho
    if (typeof window.isOrderBlockedByWmsHold === 'function') {
      const blockedOrdersMap = new Map();
      let attemptedTarget = 'En preparación';
      updates = updates.filter(u => {
        if (u.field !== 'estado_wms') return true;
        const ord = (window.loadedOrders || []).find(o => String(o.id) === String(u.orderId))
          || (window.agendasGridState?.filteredOrders || []).find(o => String(o.id) === String(u.orderId));
        if (ord && window.isOrderBlockedByWmsHold(ord, u.value)) {
          blockedOrdersMap.set(String(ord.id), ord);
          attemptedTarget = u.value || attemptedTarget;
          return false;
        }
        return true;
      });

      if (blockedOrdersMap.size > 0) {
        blockedOrdersMap.forEach((ord) => {
          if (typeof window.refreshAgendasOrderCell === 'function') {
            window.refreshAgendasOrderCell(ord.id, 'estado_wms', ord.estado_wms || 'En procesamiento');
          }
        });
        if (typeof window.showWmsHoldBlockedAlert === 'function') {
          await window.showWmsHoldBlockedAlert(Array.from(blockedOrdersMap.values()), attemptedTarget);
        }
        if (updates.length === 0) return;
      }
    }

    // Protección contra retrocesos accidentales al pegar o arrastrar en la columna ESTADO WMS
    const wmsRegressions = [];
    const deliveredBlocked = [];
    const advancedStates = new Set(['Pickeado', 'Listo para retiro', 'Despachado', 'Entregado']);
    const earlyStates = new Set(['En procesamiento', 'En preparación']);
    updates = updates.filter(u => {
      if (u.field !== 'estado_wms') return true;
      const prevWms = prevWmsByOrderId.get(String(u.orderId)) || 'En procesamiento';
      const nextWms = String(u.value || '').trim();
      if (prevWms === 'Entregado' && nextWms !== 'Entregado') {
        const ord = (window.loadedOrders || []).find(o => String(o.id) === String(u.orderId))
          || (window.agendasGridState?.filteredOrders || []).find(o => String(o.id) === String(u.orderId));
        deliveredBlocked.push(ord?.external_order_number || u.orderId);
        return false;
      }
      if (advancedStates.has(prevWms) && earlyStates.has(nextWms)) {
        const ord = (window.loadedOrders || []).find(o => String(o.id) === String(u.orderId))
          || (window.agendasGridState?.filteredOrders || []).find(o => String(o.id) === String(u.orderId));
        wmsRegressions.push({
          folio: ord?.external_order_number || u.orderId,
          prevWms,
          nextWms
        });
      }
      return true;
    });

    if (deliveredBlocked.length > 0) {
      Swal.fire({
        icon: 'warning',
        title: 'Pedidos cerrados en Entregado',
        html: `Se omitieron <strong>${deliveredBlocked.length}</strong> pedido(s) cerrados en <strong>Entregado</strong> (${deliveredBlocked.slice(0, 5).join(', ')}). Para reabrirlos utiliza la acción oficial de <em>Reapertura Administrativa</em>.`,
        confirmButtonColor: '#7117eb'
      });
      if (updates.length === 0) return;
    }

    if (wmsRegressions.length > 0) {
      const sampleHtml = wmsRegressions.slice(0, 6)
        .map(r => `<li><strong>${r.folio}</strong>: ${r.prevWms} → ${r.nextWms}</li>`)
        .join('');
      const extraText = wmsRegressions.length > 6 ? `<div style="margin-top:0.35rem; color:var(--color-text-muted); font-size:0.8rem;">...y ${wmsRegressions.length - 6} pedido(s) más.</div>` : '';
      const confirmReg = await Swal.fire({
        icon: 'warning',
        title: '¿Confirmar retroceso de Estado WMS?',
        html: `<div style="text-align:left; font-size:0.86rem;">Vas a retroceder <strong>${wmsRegressions.length} pedido(s)</strong> que ya estaban preparados/despachados hacia un estado anterior:<ul style="margin:0.5rem 0 0 1.2rem; padding:0;">${sampleHtml}</ul>${extraText}</div>`,
        showCancelButton: true,
        confirmButtonText: 'Sí, retroceder estado',
        cancelButtonText: 'Cancelar',
        confirmButtonColor: '#dc2626',
        cancelButtonColor: '#64748b'
      });
      if (!confirmReg.isConfirmed) {
        return;
      }
    }

    const saveIndicator = document.getElementById('agendas-save-indicator');
    if (saveIndicator) {
      saveIndicator.className = 'agendas-save-status saving';
      saveIndicator.innerHTML = `<i class="ri-loader-4-line ri-spin"></i> <span>Guardando ${updates.length} cambio(s)...</span>`;
    }

    try {
      // 1. Agrupar por par (campo, valor) para hacer consultas masivas con `.in('id', ids)`
      const groups = new Map();
      updates.forEach(u => {
        const key = `${u.field}:::${u.value}`;
        if (!groups.has(key)) {
          groups.set(key, { field: u.field, value: u.value, ids: [] });
        }
        groups.get(key).ids.push(u.orderId);
      });

      // 2. Ejecutar updates en Supabase
      const sb = getSupabase();
      if (!sb) {
        throw new Error('Cliente de base de datos no disponible');
      }

      const promises = [];
      for (const grp of groups.values()) {
        if (grp.field === 'comuna') {
          // Para comunas, persistir en shipping_city y actualizar flags en metadata raw
          for (const oid of grp.ids) {
            const targetOrder = (window.loadedOrders || []).find(o => String(o.id) === String(oid))
              || (window.agendasGridState?.filteredOrders || []).find(o => String(o.id) === String(oid));

            const rawKey = targetOrder?.raw_shopify_data ? 'raw_shopify_data' :
                           (targetOrder?.raw_woocommerce_data ? 'raw_woocommerce_data' :
                           (targetOrder?.raw_falabella_data ? 'raw_falabella_data' :
                           (targetOrder?.raw_paris_data ? 'raw_paris_data' :
                           (targetOrder?.raw_ripley_data ? 'raw_ripley_data' :
                           (targetOrder?.raw_jumpseller_data ? 'raw_jumpseller_data' :
                           (targetOrder?.raw_tiendanube_data ? 'raw_tiendanube_data' :
                           (targetOrder?.raw_meli_data ? 'raw_meli_data' :
                           (targetOrder?.raw_walmart_data ? 'raw_walmart_data' : null))))))));

            const updatePayload = {
              shipping_city: grp.value || null
            };

            if (rawKey && targetOrder && targetOrder[rawKey]) {
              const updatedRaw = {
                ...targetOrder[rawKey],
                wms_shipping_edited: true,
                wms_custom_edited: true
              };
              updatePayload[rawKey] = updatedRaw;
              targetOrder[rawKey] = updatedRaw;
            }

            promises.push(
              sb
                .from('orders')
                .update(updatePayload)
                .eq('id', oid)
                .then(res => {
                  if (res.error) throw res.error;
                  return res;
                })
            );
          }
        } else {
          const payload = {};
          payload[grp.field] = grp.value || null;
          if (grp.field === 'categoria_entrega' && String(grp.value || '').toUpperCase().trim() === 'RETIRO') {
            payload.agenda = 'RETIRO';
            payload.operador = 'SUCURSAL ÑUÑOA';
            payload.courier = null;
            payload.tracking_number = null;
            payload.tracking_url = null;
            payload.label_url = null;
            payload.label_base64 = null;
            payload.enviame_delivery_id = null;
            payload.enviame_status = null;
            payload.raw_lightdata_data = null;
            payload.lightdata_status = null;
          } else if (grp.field === 'categoria_entrega' && String(grp.value || '').toUpperCase().trim() === 'SHOP POINT (POS)') {
            payload.agenda = 'COMPRA EN BODEGA';
            payload.operador = 'SUCURSAL ÑUÑOA';
          }
          if (grp.field === 'estado_wms') {
            const normG = String(grp.value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const nowIsoBatch = new Date().toISOString();
            if (normG.includes('cancelado')) payload.status = 'cancelado';
            else if (normG.includes('procesamiento')) payload.status = 'para procesar';
            else if (normG.includes('preparacion')) payload.status = 'en preparación';
            else if (normG.includes('listo para retiro')) {
              payload.status = 'listo para retiro';
              payload.ready_for_pickup_at = nowIsoBatch;
            } else if (normG.includes('pickeado') || normG.includes('preparado')) payload.status = 'preparado';
            else if (normG.includes('entregado')) {
              payload.status = 'entregado';
              payload.delivered_at = nowIsoBatch;
              payload.closed_at = nowIsoBatch;
            } else if (normG.includes('incidencia')) payload.status = 'incidencia';
            else if (normG.includes('archivado')) payload.status = 'archivado';
            else if (normG.includes('despachado')) {
              const allAlreadyDiscounted = (grp.ids || []).length > 0 && (grp.ids || []).every(oid => {
                const ord = (window.loadedOrders || []).find(o => String(o.id) === String(oid));
                return !!(ord && ord.stock_descontado);
              });
              if (allAlreadyDiscounted) {
                payload.stock_descontado = true;
              }
              payload.status = 'despachado';
            }
          }

          promises.push(
            sb
              .from('orders')
              .update(payload)
              .in('id', grp.ids)
              .then(res => {
                if (res.error) {
                  // Si la columna aún no ha sido creada en Supabase (error 42703), no interrumpir la ejecución
                  if (res.error.code === '42703' || String(res.error.message || '').includes('estado_ruta_optiroute')) {
                    console.warn(`Aviso: La columna '${grp.field}' aún no está creada en Supabase (código 42703). Cambios guardados en memoria.`);
                    return { data: null, error: null, warningSkipped: true };
                  }
                  throw res.error;
                }
                return res;
              })
          );
        }
      }

      await Promise.all(promises);

      // 2.b Sincronizar en Picker (active_orders) y registrar auditoría si se modificaron comunas
      const comunaUpdates = updates.filter(u => u.field === 'comuna');
      if (comunaUpdates.length > 0) {
        // Sincronizar con el sistema de Picker
        const pSb = window.pickerSupabase || (typeof pickerSupabase !== 'undefined' ? pickerSupabase : null);
        for (const cu of comunaUpdates) {
          const ord = (window.loadedOrders || []).find(o => String(o.id) === String(cu.orderId))
            || (window.agendasGridState?.filteredOrders || []).find(o => String(o.id) === String(cu.orderId));
          if (ord) {
            const orderNumber = String(ord.external_order_number || ord.id);
            if (pSb) {
              const pickerMeta = window.buildPickerOrderMeta
                ? window.buildPickerOrderMeta({ ...ord, shipping_city: cu.value })
                : null;
              pSb.from('active_orders')
                .update({
                  contact_data_t: String(cu.value || '').slice(0, 255),
                  ...(pickerMeta ? {
                    coverage: pickerMeta.coverage,
                    order_tags: pickerMeta.order_tags
                  } : {})
                })
                .eq('order_number', orderNumber)
                .then(res => {
                  if (res.error) console.warn('Aviso sincronización Picker active_orders:', res.error);
                  else console.log(`✅ Comuna sincronizada en Picker active_orders para ${orderNumber}: ${cu.value}`);
                })
                .catch(err => console.warn('Picker sync err:', err));
            }
          }
        }

        // Registrar auditoría en order_audit_logs
        try {
          const { data: { session } } = await sb.auth.getSession();
          const userEmail = session?.user?.email || 'admin@stocka.cl';
          const userId = session?.user?.id || null;
          const auditRows = comunaUpdates.map(cu => {
            const ord = (window.loadedOrders || []).find(o => String(o.id) === String(cu.orderId));
            const prevComuna = ord ? (ord.shipping_city || ord.comuna || 'No registrada') : 'No registrada';
            return {
              order_id: cu.orderId,
              user_id: userId,
              user_email: userEmail,
              action: 'Modificación de Comuna/Ciudad',
              details: {
                changes: [`Comuna/Ciudad cambiada a: "${cu.value || 'Vacío'}" (anterior: "${prevComuna}") desde Gestor de Agendas`]
              }
            };
          });
          sb.from('order_audit_logs').insert(auditRows).catch(e => console.warn('Error registrando auditoría:', e));
        } catch (audErr) {
          console.warn('Error en bloque de auditoría de comunas:', audErr);
        }
      }

      // 2.c Registrar auditoría en order_audit_logs cuando se modifique estado_wms desde Gestor de Agendas
      const wmsStatusUpdates = updates.filter(u => {
        if (u.field !== 'estado_wms') return false;
        const prevWms = prevWmsByOrderId.get(String(u.orderId)) || 'En procesamiento';
        return String(u.value || '').trim() !== prevWms;
      });
      if (wmsStatusUpdates.length > 0) {
        try {
          const { data: { session } } = await sb.auth.getSession();
          const userEmail = session?.user?.email || 'admin@stocka.cl';
          const userId = session?.user?.id || null;
          const wmsAuditRows = wmsStatusUpdates.map(wu => {
            const prevWms = prevWmsByOrderId.get(String(wu.orderId)) || 'En procesamiento';
            const nextWms = String(wu.value || '').trim();
            return {
              order_id: wu.orderId,
              user_id: userId,
              user_email: userEmail,
              action: 'Cambio Manual de Estado WMS',
              details: {
                source: 'agendas_grid',
                previous_wms_status: prevWms,
                new_wms_status: nextWms,
                changes: [`Estado WMS cambiado de "${prevWms}" a "${nextWms}" desde Gestor de Agendas`]
              }
            };
          });
          sb.from('order_audit_logs').insert(wmsAuditRows).catch(e => console.warn('Error registrando auditoría de estado_wms:', e));
        } catch (audWmsErr) {
          console.warn('Error en bloque de auditoría de estado_wms:', audWmsErr);
        }
      }

      // 3. Sincronizar en memoria en `window.loadedOrders` y `window.agendasGridState.filteredOrders`
      const updatesMap = new Map();
      updates.forEach(u => {
        const idKey = String(u.orderId);
        if (!updatesMap.has(idKey)) updatesMap.set(idKey, {});
        updatesMap.get(idKey)[u.field] = u.value;
        if (u.field === 'comuna') {
          updatesMap.get(idKey)['shipping_city'] = u.value;
          updatesMap.get(idKey)['comuna'] = u.value;
        } else if (u.field === 'estado_wms') {
          const normU = String(u.value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
          if (normU.includes('cancelado')) updatesMap.get(idKey)['status'] = 'cancelado';
          else if (normU.includes('procesamiento')) updatesMap.get(idKey)['status'] = 'para procesar';
          else if (normU.includes('preparacion')) updatesMap.get(idKey)['status'] = 'en preparación';
          else if (normU.includes('listo para retiro')) updatesMap.get(idKey)['status'] = 'listo para retiro';
          else if (normU.includes('pickeado') || normU.includes('preparado')) updatesMap.get(idKey)['status'] = 'preparado';
          else if (normU.includes('entregado')) updatesMap.get(idKey)['status'] = 'entregado';
          else if (normU.includes('incidencia')) updatesMap.get(idKey)['status'] = 'incidencia';
          else if (normU.includes('archivado')) updatesMap.get(idKey)['status'] = 'archivado';
          else if (normU.includes('despachado')) updatesMap.get(idKey)['status'] = 'despachado';
        }

        // Si la celda activa corresponde a este pedido y campo, actualizar su activeCell.value
        if (window.agendasGridState.activeCell && String(window.agendasGridState.activeCell.orderId) === idKey && window.agendasGridState.activeCell.colKey === u.field) {
          window.agendasGridState.activeCell.value = u.value;
        }
      });

      (window.loadedOrders || []).forEach(o => {
        const idKey = String(o.id);
        if (updatesMap.has(idKey)) {
          Object.assign(o, updatesMap.get(idKey));
          delete o._wmsTags;
          // Propagar al picker si está en preparación (incluyendo cuando se pasa a 'En preparación' desde la grilla)
          const updatedFields = Object.keys(updatesMap.get(idKey) || {});
          const hasPickerField = updatedFields.some(f => ['estado_wms', 'operador', 'agenda', 'comuna', 'shipping_city', 'sucursal_pickeo'].includes(f));
          if (hasPickerField && o.estado_wms === 'En preparación' && typeof window.propagateOrderUpdateToPicker === 'function') {
            window.propagateOrderUpdateToPicker(o, { itemsChanged: false }).catch(err => console.warn('Picker prop error:', err));
          }
        }
      });

      (window.agendasGridState.filteredOrders || []).forEach(o => {
        const idKey = String(o.id);
        if (updatesMap.has(idKey)) {
          Object.assign(o, updatesMap.get(idKey));
        }
      });

      // 4. Actualizar celdas en la grilla visualmente
      updates.forEach(u => {
        const idKey = String(u.orderId);
        let cell = document.querySelector(`.excel-cell[data-order-id="${u.orderId}"][data-col-key="${u.field}"]`);
        if (!cell) {
          cell = document.querySelector(`.excel-cell[data-order-id="${idKey}"][data-col-key="${u.field}"]`);
        }
        if (!cell) {
          const cells = document.querySelectorAll(`.excel-cell[data-col-key="${u.field}"]`);
          for (let c of cells) {
            if (String(c.getAttribute('data-order-id')) === idKey) {
              cell = c;
              break;
            }
          }
        }

        if (cell) {
          const colDef = COLUMN_DEFS.find(c => c.key === u.field);
          const order = (window.loadedOrders || []).find(o => String(o.id) === idKey)
            || (window.agendasGridState.filteredOrders || []).find(o => String(o.id) === idKey);

          if (order && colDef) {
            order[u.field] = u.value; // Asegurar asignación directa en el objeto orden
            if (u.field === 'comuna') {
              order.shipping_city = u.value;
              order.comuna = u.value;
            }
            if (u.field === 'estado_wms') {
              const normVal = String(u.value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
              if (normVal.includes('cancelado')) order.status = 'cancelado';
              else if (normVal.includes('procesamiento')) order.status = 'para procesar';
              else if (normVal.includes('preparacion')) order.status = 'en preparación';
              else if (normVal.includes('listo para retiro')) order.status = 'listo para retiro';
              else if (normVal.includes('pickeado') || normVal.includes('preparado')) order.status = 'preparado';
              else if (normVal.includes('entregado')) order.status = 'entregado';
              else if (normVal.includes('incidencia')) order.status = 'incidencia';
              else if (normVal.includes('archivado')) order.status = 'archivado';
              else if (normVal.includes('despachado')) order.status = 'despachado';
            }
            const isActive = cell.classList.contains('excel-cell-active');
            cell.innerHTML = renderCellHtml(order, colDef, parseInt(cell.getAttribute('data-row-index'), 10));
            if (isActive && colDef.editable) {
              const handle = document.createElement('div');
              handle.className = 'excel-fill-handle';
              handle.title = 'Arrastra hacia abajo para copiar en serie';
              handle.addEventListener('mousedown', initFillDrag);
              cell.appendChild(handle);
            }
          }
        }

        // Si se actualizó la comuna, re-renderizar de inmediato cobertura_sugerida y el enlace de Google Maps en direccion
        if (u.field === 'comuna') {
          const order = (window.loadedOrders || []).find(o => String(o.id) === idKey)
            || (window.agendasGridState.filteredOrders || []).find(o => String(o.id) === idKey);

          let covCell = document.querySelector(`.excel-cell[data-order-id="${u.orderId}"][data-col-key="cobertura_sugerida"]`);
          if (!covCell) {
            covCell = document.querySelector(`.excel-cell[data-order-id="${idKey}"][data-col-key="cobertura_sugerida"]`);
          }
          if (covCell) {
            const covDef = COLUMN_DEFS.find(c => c.key === 'cobertura_sugerida');
            if (order && covDef) {
              covCell.innerHTML = renderCellHtml(order, covDef, parseInt(covCell.getAttribute('data-row-index'), 10));
            }
          }

          let addrCell = document.querySelector(`.excel-cell[data-order-id="${u.orderId}"][data-col-key="direccion"]`);
          if (!addrCell) {
            addrCell = document.querySelector(`.excel-cell[data-order-id="${idKey}"][data-col-key="direccion"]`);
          }
          if (addrCell) {
            const addrDef = COLUMN_DEFS.find(c => c.key === 'direccion');
            if (order && addrDef) {
              addrCell.innerHTML = renderCellHtml(order, addrDef, parseInt(addrCell.getAttribute('data-row-index'), 10));
            }
          }
        }
      });

      // 5. Restablecer indicador
      if (saveIndicator) {
        saveIndicator.className = 'agendas-save-status';
        saveIndicator.innerHTML = `<i class="ri-check-double-line"></i> <span>Todos los cambios guardados (${updates.length} actualizados)</span>`;
      }

      // Sincronizar en Torre de Control en caliente solo si la vista Torre de Control está visible
      const towerViewEl = document.getElementById('subview-control-tower');
      if (typeof window.applyWmsFiltersAndRender === 'function' && (!towerViewEl || towerViewEl.style.display !== 'none')) {
        window.applyWmsFiltersAndRender();
      }
      const badgeEl = document.getElementById('agendas-tab-count');
      if (badgeEl && typeof window.getEligibleAgendasCount === 'function') {
        badgeEl.textContent = window.getEligibleAgendasCount();
      }

      // Notificación toast amigable
      const toast = Swal.mixin({
        toast: true,
        position: 'top-end',
        showConfirmButton: false,
        timer: 2000,
        timerProgressBar: true
      });
      toast.fire({
        icon: 'success',
        title: updates.length === 1 ? 'Campo actualizado' : `${updates.length} pedidos actualizados en serie`
      });

    } catch (err) {
      console.error('Error al guardar cambios de agendas en lote:', err);
      if (saveIndicator) {
        saveIndicator.className = 'agendas-save-status saving';
        saveIndicator.innerHTML = `<i class="ri-error-warning-line" style="color: #ef4444;"></i> <span style="color: #ef4444;">Error al guardar</span>`;
      }
      Swal.fire('Error', 'No se pudieron guardar los cambios: ' + err.message, 'error');
    }
  };

  // ==========================================================================
  // Sincronización en línea de celdas de la Grilla de Agendas
  // ==========================================================================
  const AGENDAS_COL_KEY_MAP = {
    'shipping_city': 'comuna',
    'comuna': 'comuna',
    'customer_name': 'cliente',
    'cliente': 'cliente',
    'shipping_address': 'direccion',
    'direccion': 'direccion',
    'shipping_complement': 'complemento',
    'complemento': 'complemento',
    'shipping_method': 'metodo_envio',
    'metodo_envio': 'metodo_envio',
    'total_amount': 'valor_total',
    'total_value': 'valor_total',
    'valor_total': 'valor_total',
    'status': 'estado_wms',
    'estado_wms': 'estado_wms',
    'categoria': 'categoria_entrega',
    'categoria_entrega': 'categoria_entrega',
    'agenda': 'agenda',
    'operador': 'operador',
    'sucursal_pickeo': 'sucursal_pickeo',
    'estado_ruta_optiroute': 'estado_ruta_optiroute',
    'admin_notes': 'admin_notes',
    'internal_notes': 'admin_notes',
    '_adminNotes': 'admin_notes'
  };

  window.refreshAgendasOrderCell = function(orderId, colKey, newValue) {
    if (!orderId || !colKey) return;
    const idStr = String(orderId);
    const targetColKey = AGENDAS_COL_KEY_MAP[colKey] || colKey;
    const colDef = COLUMN_DEFS.find(c => c.key === targetColKey);

    // 1. Sincronizar en memoria local (window.loadedOrders y window.agendasGridState.filteredOrders)
    const ordersToSync = [];
    const loadedOrd = (window.loadedOrders || []).find(o => String(o.id) === idStr);
    if (loadedOrd) ordersToSync.push(loadedOrd);
    const filteredOrd = (window.agendasGridState?.filteredOrders || []).find(o => String(o.id) === idStr);
    if (filteredOrd && filteredOrd !== loadedOrd) ordersToSync.push(filteredOrd);

    ordersToSync.forEach(ord => {
      if (newValue !== undefined) {
        ord[colKey] = newValue;
        ord[targetColKey] = newValue;
      }
      if (targetColKey === 'comuna') {
        ord.shipping_city = newValue;
        ord.comuna = newValue;
      } else if (targetColKey === 'cliente') {
        ord.customer_name = newValue;
        ord.cliente = newValue;
      } else if (targetColKey === 'direccion') {
        ord.shipping_address = newValue;
        ord.direccion = newValue;
      } else if (targetColKey === 'complemento') {
        ord.shipping_complement = newValue;
        ord.complemento = newValue;
      } else if (targetColKey === 'metodo_envio') {
        ord.shipping_method = newValue;
        ord.metodo_envio = newValue;
      } else if (targetColKey === 'categoria_entrega') {
        ord.categoria_entrega = newValue;
        ord.categoria = newValue;
        delete ord._wmsEffectiveCat;
        delete ord._wmsShipmentGlobalStatus;
        if (String(newValue || '').toUpperCase().trim() === 'RETIRO') {
          ord.agenda = 'RETIRO';
          ord.operador = 'SUCURSAL ÑUÑOA';
          ord.courier = null;
          ord.tracking_number = null;
          ord.tracking_url = null;
          ord.label_url = null;
          ord.label_base64 = null;
          ord.enviame_delivery_id = null;
          ord.enviame_status = null;
          ord.raw_lightdata_data = null;
          ord.lightdata_status = null;
        }
      } else if (targetColKey === 'estado_wms') {
        ord.estado_wms = newValue;
        const normVal = String(newValue || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        if (normVal.includes('cancelado')) ord.status = 'cancelado';
        else if (normVal.includes('procesamiento') || normVal.includes('procesar')) ord.status = 'para procesar';
        else if (normVal.includes('preparacion')) ord.status = 'en preparación';
        else if (normVal.includes('listo para retiro')) ord.status = 'listo para retiro';
        else if (normVal.includes('pickeado') || normVal.includes('preparado')) ord.status = 'preparado';
        else if (normVal.includes('entregado')) ord.status = 'entregado';
        else if (normVal.includes('incidencia')) ord.status = 'incidencia';
        else if (normVal.includes('archivado')) ord.status = 'archivado';
        else if (normVal.includes('despachado')) ord.status = 'despachado';
      } else if (targetColKey === 'estado_ruta_optiroute') {
        ord.estado_ruta_optiroute = newValue;
        if (newValue === 'descartado' || newValue === 'creado') {
          const refs = [ord.external_order_number, ord.numero_orden, ord.numero_pedido, ord.id].filter(Boolean).map(x => String(x).trim().toLowerCase());
          refs.forEach(r => {
            if (window.optirouteActiveAssignedRefs) {
              window.optirouteActiveAssignedRefs.delete(r);
              if (r.startsWith('#')) window.optirouteActiveAssignedRefs.delete(r.substring(1));
              else window.optirouteActiveAssignedRefs.delete('#' + r);
            }
            if (window.optirouteActiveAssignedMap) {
              window.optirouteActiveAssignedMap.delete(r);
              if (r.startsWith('#')) window.optirouteActiveAssignedMap.delete(r.substring(1));
              else window.optirouteActiveAssignedMap.delete('#' + r);
            }
          });
        }
      } else if (targetColKey === 'admin_notes') {
        ord.admin_notes = newValue;
        ord._adminNotes = newValue;
      }
      delete ord._wmsTags;
    });

    const activeOrder = filteredOrd || loadedOrd;

    // Si la celda activa en el state coincide con este pedido y columna, actualizar su valor
    if (window.agendasGridState?.activeCell && String(window.agendasGridState.activeCell.orderId) === idStr && (window.agendasGridState.activeCell.colKey === targetColKey || window.agendasGridState.activeCell.colKey === colKey)) {
      if (newValue !== undefined) window.agendasGridState.activeCell.value = newValue;
    }

    // 2. Actualizar celda en el DOM si la grilla está montada
    let cell = document.querySelector(`.excel-cell[data-order-id="${idStr}"][data-col-key="${targetColKey}"]`);
    if (!cell) {
      const cells = document.querySelectorAll(`.excel-cell[data-col-key="${targetColKey}"]`);
      for (let c of cells) {
        if (String(c.getAttribute('data-order-id')) === idStr) {
          cell = c;
          break;
        }
      }
    }

    if (cell && activeOrder && colDef) {
      const rowIndex = parseInt(cell.getAttribute('data-row-index'), 10) || 0;
      const isActive = cell.classList.contains('excel-cell-active');
      cell.innerHTML = renderCellHtml(activeOrder, colDef, rowIndex);
      if (isActive && colDef.editable) {
        const handle = document.createElement('div');
        handle.className = 'excel-fill-handle';
        handle.title = 'Arrastra hacia abajo para copiar en serie';
        handle.addEventListener('mousedown', initFillDrag);
        cell.appendChild(handle);
      }
    }

    // 2.1 Sincronizar selector de Torre de Control si está montado en el DOM
    if (targetColKey === 'estado_wms' || colKey === 'status') {
      const wmsSelect = document.querySelector(`.wms-status-select[data-order-id="${idStr}"]`);
      if (wmsSelect && newValue) {
        wmsSelect.value = newValue;
      }
    }

    // Si es comuna o complemento, actualizar también cobertura_sugerida y el enlace de Google Maps en direccion
    if (targetColKey === 'comuna') {
      let covCell = document.querySelector(`.excel-cell[data-order-id="${idStr}"][data-col-key="cobertura_sugerida"]`);
      if (!covCell) {
        const covCells = document.querySelectorAll(`.excel-cell[data-col-key="cobertura_sugerida"]`);
        for (let cc of covCells) {
          if (String(cc.getAttribute('data-order-id')) === idStr) {
            covCell = cc;
            break;
          }
        }
      }
      if (covCell && activeOrder) {
        const covDef = COLUMN_DEFS.find(c => c.key === 'cobertura_sugerida');
        if (covDef) {
          const rIndex = parseInt(covCell.getAttribute('data-row-index'), 10) || 0;
          covCell.innerHTML = renderCellHtml(activeOrder, covDef, rIndex);
        }
      }
    }

    if (targetColKey === 'comuna' || targetColKey === 'complemento') {
      let addrCell = document.querySelector(`.excel-cell[data-order-id="${idStr}"][data-col-key="direccion"]`);
      if (!addrCell) {
        const addrCells = document.querySelectorAll(`.excel-cell[data-col-key="direccion"]`);
        for (let ac of addrCells) {
          if (String(ac.getAttribute('data-order-id')) === idStr) {
            addrCell = ac;
            break;
          }
        }
      }
      if (addrCell && activeOrder) {
        const addrDef = COLUMN_DEFS.find(c => c.key === 'direccion');
        if (addrDef) {
          const rIndex = parseInt(addrCell.getAttribute('data-row-index'), 10) || 0;
          addrCell.innerHTML = renderCellHtml(activeOrder, addrDef, rIndex);
        }
      }
    }

    // Si es admin_notes, wms_on_hold o preparation_priority, actualizar la celda de numero_pedido (y estado_wms para espera)
    if (targetColKey === 'admin_notes' || colKey === 'admin_notes' || targetColKey === 'wms_on_hold' || colKey === 'wms_on_hold' || targetColKey === 'preparation_priority' || colKey === 'preparation_priority') {
      let numCell = document.querySelector(`.excel-cell[data-order-id="${idStr}"][data-col-key="numero_pedido"]`);
      if (!numCell) {
        const numCells = document.querySelectorAll(`.excel-cell[data-col-key="numero_pedido"]`);
        for (let nc of numCells) {
          if (String(nc.getAttribute('data-order-id')) === idStr) {
            numCell = nc;
            break;
          }
        }
      }
      if (numCell && activeOrder) {
        const numDef = COLUMN_DEFS.find(c => c.key === 'numero_pedido');
        if (numDef) {
          const rIndex = parseInt(numCell.getAttribute('data-row-index'), 10) || 0;
          numCell.innerHTML = renderCellHtml(activeOrder, numDef, rIndex);
        }
      }
    }

    // 3. Actualizar contador del badge de pestaña Agendas
    const badgeEl = document.getElementById('agendas-tab-count');
    if (badgeEl && typeof window.getEligibleAgendasCount === 'function') {
      badgeEl.textContent = window.getEligibleAgendasCount();
    }
  };

  window.syncAgendasOrderUpdates = function(arg1, arg2) {
    if (!arg1) return;
    // Formato 1: syncAgendasOrderUpdates(orderId, { customer_name: '...', shipping_city: '...' })
    if (typeof arg1 === 'string' || typeof arg1 === 'number') {
      const orderId = arg1;
      const updatesObj = arg2 || {};
      Object.entries(updatesObj).forEach(([field, val]) => {
        window.refreshAgendasOrderCell(orderId, field, val);
      });
      return;
    }
    // Formato 2: syncAgendasOrderUpdates([{ orderId, field, value }])
    if (Array.isArray(arg1)) {
      arg1.forEach(u => {
        if (u && u.orderId) {
          window.refreshAgendasOrderCell(u.orderId, u.field || 'estado_wms', u.value);
        }
      });
    }
  };

  // ==========================================================================
  // 11. Motor de Filtros por Columna Estilo Excel
  // ==========================================================================
  window.openAgendasColFilter = function(event, colKey, colLabel) {
    event.stopPropagation();

    // Cerrar cualquier popover existente
    const existing = document.getElementById('agendas-col-popover');
    if (existing) existing.remove();

    // Obtener pedidos elegibles contextuales a las otras columnas y búsqueda activa
    const eligibleOrders = getEligibleOrdersForColFilter(colKey);
    const valueCounts = new Map();

    eligibleOrders.forEach(o => {
      const val = getOrderFieldValue(o, colKey);
      valueCounts.set(val, (valueCounts.get(val) || 0) + 1);
    });

    const activeSet = window.agendasGridState.columnFilters[colKey] || null;

    const sortedValues = Array.from(valueCounts.keys()).sort((a, b) => {
      if (a === '') return -1;
      if (b === '') return 1;
      return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
    });

    const popover = document.createElement('div');
    popover.id = 'agendas-col-popover';
    popover.className = 'agendas-col-popover';

    // Posicionamiento inteligente bajo el botón
    const triggerRect = event.currentTarget.getBoundingClientRect();
    popover.style.top = `${triggerRect.bottom + 6}px`;
    popover.style.left = `${Math.max(10, Math.min(window.innerWidth - 340, triggerRect.left - 120))}px`;

    const itemsHtml = sortedValues.length === 0
      ? `<div style="padding: 1.5rem 1rem; text-align: center; color: var(--color-text-muted); font-size: 0.8rem;">No hay opciones disponibles en las filas visibles</div>`
      : sortedValues.map(val => {
          const count = valueCounts.get(val) || 0;
          const displayVal = val === '' ? '(Vacío)' : val;
          const isChecked = !activeSet || activeSet.has(val);
          const safeVal = String(val).replace(/"/g, '&quot;');
          const safeText = `${displayVal} ${val}`.toLowerCase();

          return `
            <label class="popover-item" data-text="${safeText}">
              <div style="display: flex; align-items: center; gap: 0.45rem; min-width: 0; flex: 1;">
                <input type="checkbox" class="agendas-filter-cb" data-value="${safeVal}" ${isChecked ? 'checked' : ''} style="width: 14px; height: 14px; accent-color: var(--color-primary); cursor: pointer;" />
                <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${displayVal}">${displayVal}</span>
              </div>
              <span style="font-size: 0.68rem; color: var(--color-text-muted); background: rgba(0,0,0,0.05); padding: 0.05rem 0.35rem; border-radius: 99px; font-weight: 600;">${count}</span>
            </label>
          `;
        }).join('');

    popover.innerHTML = `
      <div class="popover-header">
        <span>Filtrar ${colLabel}</span>
        <i class="ri-close-line" onclick="document.getElementById('agendas-col-popover').remove()"></i>
      </div>
      <div class="popover-search-container">
        <i class="ri-search-line"></i>
        <input type="text" id="agendas-popover-search" class="popover-search-input" placeholder="Buscar valores..." autocomplete="off" />
      </div>
      <div class="popover-actions">
        <div style="display: flex; gap: 0.35rem;">
          <button type="button" class="popover-quick-btn" onclick="window.setAllAgendasFilterCbs(true)">Todos</button>
          <button type="button" class="popover-quick-btn" onclick="window.setAllAgendasFilterCbs(false)">Ninguno</button>
        </div>
        <span id="agendas-popover-counter" style="font-size: 0.7rem; color: var(--color-text-muted); font-weight: 600;">${sortedValues.length} valores</span>
      </div>
      <div class="popover-list" id="agendas-popover-list">
        ${itemsHtml}
      </div>
      <div class="popover-footer">
        <button type="button" class="btn btn-outline" style="padding: 0.25rem 0.55rem; font-size: 0.75rem;" onclick="window.clearSingleColFilter('${colKey}')">Limpiar</button>
        <button type="button" class="btn btn-primary" style="padding: 0.25rem 0.75rem; font-size: 0.75rem; color: white;" onclick="window.applyAgendasColFilter('${colKey}')">Aplicar</button>
      </div>
    `;

    document.body.appendChild(popover);

    // Auto-focus buscador
    const searchInput = document.getElementById('agendas-popover-search');
    if (searchInput) {
      setTimeout(() => searchInput.focus(), 40);
      searchInput.addEventListener('input', (e) => {
        const query = e.target.value.toLowerCase().trim();
        const items = popover.querySelectorAll('.popover-item');
        let matches = 0;
        items.forEach(it => {
          const text = it.getAttribute('data-text') || '';
          if (!query || text.includes(query)) {
            it.style.display = 'flex';
            matches++;
          } else {
            it.style.display = 'none';
          }
        });
        document.getElementById('agendas-popover-counter').textContent = `${matches} coincidencias`;
      });
    }

    // Cerrar al hacer clic fuera
    setTimeout(() => {
      const clickOutsideHandler = (e) => {
        if (!popover.contains(e.target) && e.target !== event.currentTarget) {
          popover.remove();
          document.removeEventListener('click', clickOutsideHandler);
        }
      };
      document.addEventListener('click', clickOutsideHandler);
    }, 0);
  };

  window.setAllAgendasFilterCbs = function(checked) {
    const popover = document.getElementById('agendas-col-popover');
    if (!popover) return;
    popover.querySelectorAll('.popover-item').forEach(it => {
      if (it.style.display !== 'none') {
        const cb = it.querySelector('.agendas-filter-cb');
        if (cb) cb.checked = checked;
      }
    });
  };

  window.applyAgendasColFilter = function(colKey) {
    const popover = document.getElementById('agendas-col-popover');
    if (!popover) return;

    const checkedValues = new Set();
    let totalItems = 0;

    popover.querySelectorAll('.agendas-filter-cb').forEach(cb => {
      totalItems++;
      if (cb.checked) {
        checkedValues.add(cb.getAttribute('data-value'));
      }
    });

    popover.remove();

    // Si todos están marcados, equivale a no tener filtro
    if (checkedValues.size === totalItems) {
      delete window.agendasGridState.columnFilters[colKey];
    } else {
      window.agendasGridState.columnFilters[colKey] = checkedValues;
    }

    window.renderAgendasGrid();
  };

  window.clearSingleColFilter = function(colKey) {
    const popover = document.getElementById('agendas-col-popover');
    if (popover) popover.remove();
    delete window.agendasGridState.columnFilters[colKey];
    window.renderAgendasGrid();
  };

  // ==========================================================================
  // 12. Exportación a Excel (.xlsx) con SheetJS
  // ==========================================================================
  window.exportAgendasToExcel = function() {
    if (typeof XLSX === 'undefined') {
      Swal.fire('Error', 'La biblioteca XLSX no se encuentra disponible.', 'error');
      return;
    }

    const visibleOrders = window.agendasGridState.filteredOrders || [];
    if (visibleOrders.length === 0) {
      Swal.fire('Atención', 'No hay pedidos visibles para exportar.', 'info');
      return;
    }

    const dataToExport = visibleOrders.map((order, i) => {
      const row = { 'N° Fila': i + 1 };
      COLUMN_DEFS.forEach(col => {
        row[col.label] = getOrderFieldValue(order, col.key);
      });
      return row;
    });

    const worksheet = XLSX.utils.json_to_sheet(dataToExport);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Gestion_Agendas');

    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    XLSX.writeFile(workbook, `Gestion_Agendas_STOCKA_${dateStr}.xlsx`);
  };

  // ==========================================================================
  // 13. Sincronización Manual
  // ==========================================================================
  window.refreshAgendasGrid = async function() {
    await loadOptirouteOrdersStatusCache();
    window.renderAgendasGrid();
    const toast = Swal.mixin({
      toast: true,
      position: 'top-end',
      showConfirmButton: false,
      timer: 1500
    });
    toast.fire({
      icon: 'success',
      title: 'Datos sincronizados con éxito'
    });
  };

  // ==========================================================================
  // 13.b Selección de Pedidos y Despacho Híbrido Optiroute (API & Excel)
  // ==========================================================================
  function escapeHtml(str) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
    if (!str && str !== 0) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function updateSelectionUi() {
    const selectedSet = window.agendasGridState.selectedOrderIds;
    const selectedCount = selectedSet ? selectedSet.size : 0;
    
    // 1. Contenedor en Toolbar
    const container = document.getElementById('agendas-batch-actions-container');
    if (container) {
      if (selectedCount > 0) {
        container.innerHTML = `
          <div class="agendas-batch-actions">
            <span class="agendas-batch-badge">
              <i class="ri-checkbox-circle-fill"></i> ${selectedCount} selec.
            </span>
            <button type="button" class="btn btn-primary btn-optiroute-action" onclick="window.openOptirouteDispatchModal()" style="padding: 0.35rem 0.75rem; font-size: 0.8rem; display: inline-flex; align-items: center; gap: 0.35rem; font-weight: 700;" title="Generar ruta de entrega en Optiroute con los pedidos seleccionados">
              <i class="ri-truck-line" style="font-size: 0.95rem;"></i> Generar Ruta Optiroute
            </button>
            <button type="button" class="btn btn-outline" onclick="window.clearAgendasSelection()" style="padding: 0.35rem 0.55rem; font-size: 0.8rem;" title="Deseleccionar todos los pedidos">
              <i class="ri-close-line"></i>
            </button>
          </div>
        `;
      } else {
        container.innerHTML = '';
      }
    }

    // 2. Checkbox Maestro Cabecera
    const masterCb = document.getElementById('agendas-select-all-cb');
    if (masterCb) {
      const visibleOrders = window.agendasGridState.filteredOrders || [];
      if (visibleOrders.length === 0 || selectedCount === 0) {
        masterCb.checked = false;
        masterCb.indeterminate = false;
      } else {
        let visibleSelectedCount = 0;
        visibleOrders.forEach(o => {
          if (selectedSet.has(String(o.id))) visibleSelectedCount++;
        });
        if (visibleSelectedCount === 0) {
          masterCb.checked = false;
          masterCb.indeterminate = false;
        } else if (visibleSelectedCount === visibleOrders.length) {
          masterCb.checked = true;
          masterCb.indeterminate = false;
        } else {
          masterCb.checked = false;
          masterCb.indeterminate = true;
        }
      }
    }
  }

  window.toggleAgendasRowSelection = function(orderId, isChecked) {
    if (!window.agendasGridState.selectedOrderIds) {
      window.agendasGridState.selectedOrderIds = new Set();
    }
    const idStr = String(orderId);
    if (isChecked) {
      window.agendasGridState.selectedOrderIds.add(idStr);
    } else {
      window.agendasGridState.selectedOrderIds.delete(idStr);
    }

    const tr = document.querySelector(`.agendas-excel-table tbody tr[data-order-id="${idStr}"]`);
    if (tr) {
      if (isChecked) tr.classList.add('row-selected');
      else tr.classList.remove('row-selected');
    }

    updateSelectionUi();
  };

  window.toggleSelectAllAgendas = function(masterCb) {
    if (!window.agendasGridState.selectedOrderIds) {
      window.agendasGridState.selectedOrderIds = new Set();
    }
    const shouldSelect = masterCb.checked;
    const visibleOrders = window.agendasGridState.filteredOrders || [];

    visibleOrders.forEach(o => {
      const idStr = String(o.id);
      if (shouldSelect) {
        window.agendasGridState.selectedOrderIds.add(idStr);
      } else {
        window.agendasGridState.selectedOrderIds.delete(idStr);
      }
    });

    const rowCheckboxes = document.querySelectorAll('.agendas-excel-table tbody .agendas-row-cb');
    rowCheckboxes.forEach(cb => {
      cb.checked = shouldSelect;
      const tr = cb.closest('tr');
      if (tr) {
        if (shouldSelect) tr.classList.add('row-selected');
        else tr.classList.remove('row-selected');
      }
    });

    updateSelectionUi();
  };

  window.clearAgendasSelection = function() {
    if (window.agendasGridState.selectedOrderIds) {
      window.agendasGridState.selectedOrderIds.clear();
    }
    const masterCb = document.getElementById('agendas-select-all-cb');
    if (masterCb) {
      masterCb.checked = false;
      masterCb.indeterminate = false;
    }
    const rowCheckboxes = document.querySelectorAll('.agendas-excel-table tbody .agendas-row-cb');
    rowCheckboxes.forEach(cb => {
      cb.checked = false;
      const tr = cb.closest('tr');
      if (tr) tr.classList.remove('row-selected');
    });

    updateSelectionUi();
  };

  function attachSelectCellEvents() {
    const selectCells = document.querySelectorAll('.agendas-excel-table tbody .excel-cell-select');
    selectCells.forEach(cell => {
      cell.addEventListener('click', (e) => {
        if (e.target.tagName === 'INPUT') return;
        const cb = cell.querySelector('input.agendas-row-cb');
        if (cb) {
          cb.checked = !cb.checked;
          const orderId = cb.getAttribute('data-order-id');
          window.toggleAgendasRowSelection(orderId, cb.checked);
        }
      });
    });
  }

  async function getOptirouteToken() {
    if (window.activeOptirouteToken) return window.activeOptirouteToken;
    const sb = getSupabase();
    if (!sb) return null;
    const { data, error } = await sb
      .from('merchant_integrations')
      .select('access_token')
      .eq('platform', 'Optiroute')
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();

    if (error || !data || !data.access_token) return null;
    window.activeOptirouteToken = data.access_token;
    return data.access_token;
  }

  // ==========================================================================
  // Helper de extracción de datos completos para Optiroute (Excel y API)
  // ==========================================================================
  function getOptirouteReference(order) {
    if (!order) return '';
    return String(order.external_order_number || order.order_number || order.numero_orden || order.numero_pedido || order.name || order.id || '').trim();
  }

  function getOptirouteCustomerName(order) {
    if (!order) return '';
    const valFromField = getOrderFieldValue(order, 'cliente');
    if (valFromField && valFromField !== 'No registrado' && valFromField.trim() !== '') {
      return valFromField.trim();
    }
    let name = order.customer_name || order.shipping_name || order.nombre_destinatario || '';
    if (!name || name === 'No registrado' || name === 'Cliente Jumpseller' || (order.raw_jumpseller_data && !name.includes(' '))) {
      if (order.raw_shopify_data?.billing_address) {
        const b = order.raw_shopify_data.billing_address;
        name = `${b.first_name || ''} ${b.last_name || ''}`.trim();
      } else if (order.raw_shopify_data?.customer) {
        const c = order.raw_shopify_data.customer;
        name = `${c.first_name || ''} ${c.last_name || ''}`.trim();
      } else if (order.raw_jumpseller_data) {
        const raw = order.raw_jumpseller_data;
        name = [raw.shipping_address?.name || raw.shipping_address?.first_name, raw.shipping_address?.surname || raw.shipping_address?.last_name].filter(Boolean).join(' ').trim()
          || (raw.customer?.fullname || [raw.customer?.name, raw.customer?.surname].filter(Boolean).join(' ') || '').trim();
      } else if (order.raw_woocommerce_data?.billing) {
        const b = order.raw_woocommerce_data.billing;
        name = `${b.first_name || ''} ${b.last_name || ''}`.trim();
      }
    }
    if (!name || name === 'No registrado') name = '';
    return String(name).trim();
  }

  function getOptirouteAddress(order) {
    if (!order) return '';
    const valFromField = getOrderFieldValue(order, 'direccion');
    if (valFromField && valFromField !== '-' && valFromField.trim() !== '') {
      return valFromField.trim();
    }
    let addr = order.shipping_address || order.address || '';
    if (!addr && order.raw_shopify_data?.shipping_address?.address1) {
      addr = order.raw_shopify_data.shipping_address.address1;
    } else if (!addr && order.raw_shopify_data?.billing_address?.address1) {
      addr = order.raw_shopify_data.billing_address.address1;
    } else if (!addr && order.raw_jumpseller_data?.shipping_address?.address) {
      addr = order.raw_jumpseller_data.shipping_address.address;
    } else if (!addr && order.raw_woocommerce_data?.shipping?.address_1) {
      addr = order.raw_woocommerce_data.shipping.address_1;
    }
    if (addr === '-') addr = '';
    return String(addr).trim();
  }

  function getOptirouteComplement(order) {
    if (!order) return '';
    const valFromField = getOrderFieldValue(order, 'complemento');
    if (valFromField && valFromField !== '-' && valFromField.trim() !== '') {
      return valFromField.trim();
    }
    let comp = order.shipping_complement || order.address_additional || order.depto || order.departamento || '';
    if (!comp && order.raw_shopify_data?.shipping_address?.address2) {
      comp = order.raw_shopify_data.shipping_address.address2;
    } else if (!comp && order.raw_shopify_data?.billing_address?.address2) {
      comp = order.raw_shopify_data.billing_address.address2;
    } else if (!comp && order.raw_jumpseller_data?.shipping_address?.additional_information) {
      comp = order.raw_jumpseller_data.shipping_address.additional_information;
    } else if (!comp && order.raw_woocommerce_data?.shipping?.address_2) {
      comp = order.raw_woocommerce_data.shipping.address_2;
    }
    if (comp === '-') comp = '';
    return String(comp).trim();
  }

  function getOptirouteExtra(order) {
    if (!order) return '';
    let extra = order.notes || order.observacion || order.shipping_notes || order.customer_note || '';
    if (!extra && order.raw_shopify_data?.note) {
      extra = order.raw_shopify_data.note;
    } else if (!extra && order.raw_jumpseller_data?.customer_notes) {
      extra = order.raw_jumpseller_data.customer_notes;
    }
    return String(extra).trim();
  }

  function getOptirouteCommune(order) {
    if (!order) return '';
    const valFromField = getOrderFieldValue(order, 'comuna');
    if (valFromField && valFromField !== '-' && valFromField !== 'Por definir' && valFromField.trim() !== '') {
      return valFromField.trim();
    }
    let c = order.shipping_city || order.comuna || '';
    if (!c && order.raw_shopify_data?.shipping_address?.city) {
      c = order.raw_shopify_data.shipping_address.city;
    } else if (!c && order.raw_jumpseller_data?.shipping_address?.city) {
      c = order.raw_jumpseller_data.shipping_address.city;
    }
    return String(c).trim();
  }

  function getOptirouteEmail(order) {
    if (!order) return '';
    let email = order.customer_email || order.email || order.correo || '';
    if (!email || email === 'No registrado' || email.trim() === '') {
      if (order.raw_shopify_data) {
        const raw = order.raw_shopify_data;
        email = raw.contact_email || raw.email || raw.customer?.email || '';
      } else if (order.raw_jumpseller_data) {
        const raw = order.raw_jumpseller_data;
        email = raw.customer?.email || raw.shipping_address?.email || raw.billing_address?.email || '';
      } else if (order.raw_woocommerce_data?.billing?.email) {
        email = order.raw_woocommerce_data.billing.email;
      } else if (order.raw_tiendanube_data?.customer?.email) {
        email = order.raw_tiendanube_data.customer.email;
      }
    }
    if (email === 'No registrado' || email === 'sin email') email = '';
    return String(email).trim();
  }

  function getOptiroutePhone(order) {
    if (!order) return '';
    let phone = order.customer_phone || order.phone || order.telefono || '';
    if (!phone || phone === 'No registrado' || phone.trim() === '') {
      if (order.raw_shopify_data) {
        const raw = order.raw_shopify_data;
        phone = raw.shipping_address?.phone || raw.billing_address?.phone || raw.customer?.phone || raw.phone || '';
      } else if (order.raw_jumpseller_data) {
        const raw = order.raw_jumpseller_data;
        phone = raw.customer?.phone || raw.shipping_address?.phone || raw.billing_address?.phone || '';
      } else if (order.raw_woocommerce_data) {
        const raw = order.raw_woocommerce_data;
        phone = raw.billing?.phone || raw.shipping?.phone || '';
      } else if (order.raw_tiendanube_data) {
        const raw = order.raw_tiendanube_data;
        phone = raw.customer?.phone || raw.shipping_address?.phone || '';
      }
    }
    if (phone === 'No registrado' || phone === 'Sin teléfono') phone = '';
    let cleanPhone = String(phone).replace(/[^0-9+]/g, '').trim();
    if (cleanPhone.startsWith('+569') && cleanPhone.length === 12) {
      cleanPhone = cleanPhone.substring(3);
    } else if (cleanPhone.startsWith('569') && cleanPhone.length === 11) {
      cleanPhone = cleanPhone.substring(2);
    } else if (cleanPhone.startsWith('+56') && cleanPhone.length > 9) {
      cleanPhone = cleanPhone.substring(3);
    }
    return cleanPhone;
  }

  // ==========================================================================
  // Sincronización y Resolución de Proveedores Optiroute
  // ==========================================================================
  window.optirouteMerchantsConfigMap = window.optirouteMerchantsConfigMap || {};

  async function loadOptirouteMerchantsConfig() {
    try {
      const sb = getSupabase();
      if (!sb) return;
      window.loadedCommerceConfigsMap = window.loadedCommerceConfigsMap || {};
      const { data, error } = await sb
        .from('comercios_adicional_config')
        .select('comercio, optiroute_proveedor, plat_siglas_config, inventario_seguimiento, inventario_inicio_pedidos, default_warehouse_id');

      if (error) {
        // Si la columna optiroute_proveedor no existe aún en PostgreSQL, consultar con fallback
        if (error.code === '42703' || (error.message && error.message.includes('optiroute_proveedor'))) {
          const { data: dataFallback } = await sb
            .from('comercios_adicional_config')
            .select('comercio, plat_siglas_config, inventario_seguimiento, inventario_inicio_pedidos, default_warehouse_id');
          if (dataFallback && Array.isArray(dataFallback)) {
            dataFallback.forEach(item => {
              if (item && item.comercio) {
                const opti = (item.plat_siglas_config?.optiroute_proveedor || '').trim();
                if (opti) {
                  window.optirouteMerchantsConfigMap[String(item.comercio).trim().toUpperCase()] = opti;
                }
                if (!window.loadedCommerceConfigsMap[item.comercio]) {
                  window.loadedCommerceConfigsMap[item.comercio] = item;
                }
              }
            });
          }
        }
        return;
      }

      if (data && Array.isArray(data)) {
        data.forEach(item => {
          if (item && item.comercio) {
            const opti = (item.optiroute_proveedor || item.plat_siglas_config?.optiroute_proveedor || '').trim();
            if (opti) {
              window.optirouteMerchantsConfigMap[String(item.comercio).trim().toUpperCase()] = opti;
            }
            window.loadedCommerceConfigsMap[item.comercio] = {
              ...(window.loadedCommerceConfigsMap[item.comercio] || {}),
              ...item
            };
          }
        });
      }
      // Sincronizar también catálogo de proveedores de Optiroute en segundo plano
      syncOptirouteSuppliersFromApi({ silent: true }).catch(() => {});
    } catch (e) {
      console.warn('Excepción al cargar configuraciones de proveedores Optiroute:', e);
    }
  }

  function getOptirouteProveedorForComercio(comercioName) {
    if (!comercioName) return 'STOCKA';
    const rawComercio = String(comercioName).trim();
    if (!rawComercio) return 'STOCKA';
    const upperComercio = rawComercio.toUpperCase();
    const cleanUpper = upperComercio.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '');

    let dbConfiguredProv = '';

    // 1. Prioridad Máxima: Configuración por Comercios (window.optirouteMerchantsConfigMap cargado de DB)
    if (window.optirouteMerchantsConfigMap) {
      if (window.optirouteMerchantsConfigMap[upperComercio]) {
        dbConfiguredProv = String(window.optirouteMerchantsConfigMap[upperComercio]).trim().toUpperCase();
      } else if (cleanUpper) {
        for (const [key, val] of Object.entries(window.optirouteMerchantsConfigMap)) {
          if (key && val) {
            const cleanKey = key.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '');
            if (cleanKey === cleanUpper) {
              dbConfiguredProv = String(val).trim().toUpperCase();
              break;
            }
          }
        }
      }
    }

    // 2. Verificar si está en window.cachedAdminMerchants (datos en memoria de Administración de Comercios)
    if (!dbConfiguredProv && Array.isArray(window.cachedAdminMerchants)) {
      const foundM = window.cachedAdminMerchants.find(m => {
        const mName = (m.nombre || '').trim().toUpperCase();
        if (mName === upperComercio) return true;
        const cleanM = mName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '');
        return cleanM === cleanUpper;
      });
      if (foundM) {
        const customOpti = (foundM.optiroute_proveedor || foundM.plat_siglas_config?.optiroute_proveedor || '').trim().toUpperCase();
        if (customOpti) {
          dbConfiguredProv = customOpti;
        }
      }
    }

    // Si tiene un proveedor específico distinto al genérico 'STOCKA', retornarlo directamente
    if (dbConfiguredProv && dbConfiguredProv !== 'STOCKA') {
      return dbConfiguredProv;
    }

    // 3. Mapeo Canónico WMS -> Proveedores Optiroute
    if (DEFAULT_WMS_TO_OPTIROUTE_MAP[upperComercio]) {
      return DEFAULT_WMS_TO_OPTIROUTE_MAP[upperComercio];
    }
    if (cleanUpper) {
      for (const [aliasKey, provVal] of Object.entries(DEFAULT_WMS_TO_OPTIROUTE_MAP)) {
        if (aliasKey.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '') === cleanUpper) {
          return provVal;
        }
      }
    }

    // 4. Coincidencia directa exacta en el catálogo de proveedores oficiales de Optiroute
    const suppliersCatalog = window.OPTIROUTE_SUPPLIERS || OPTIROUTE_SUPPLIERS || [];
    if (suppliersCatalog.includes(upperComercio)) {
      return upperComercio;
    }

    // 5. Coincidencia normalizada (sin espacios ni caracteres especiales)
    const normMatch = suppliersCatalog.find(s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '') === cleanUpper);
    if (normMatch) {
      return normMatch;
    }

    // 6. Fallback oficial garantizado: STOCKA
    return dbConfiguredProv || 'STOCKA';
  }

  function getOptirouteProveedor(order) {
    if (!order) return 'STOCKA';
    return getOptirouteProveedorForComercio(order.comercio);
  }

  // IDs numéricos oficiales de Proveedores registrados en Optiroute (/api/v1/stores/)
  const OPTIROUTE_SUPPLIER_IDS = {
    'AIRPURE': 19363,
    'ANACONDA HAITI': 20309,
    'ANLU STORE': 21795,
    'AQUALAT': 19942,
    'ASTERFAIRO': 26113,
    'B4LIFE': 22356,
    'BACK IN TIME': 18412,
    'BE NATIVE': 25403,
    'BLESSNUSS': 27356,
    'CROMO': 21108,
    'DG ORAL CARE': 25238,
    'DORMILONES': 18680,
    'EL MUNDO DEL CAFE': 20065,
    'FORTE MAX': 26901,
    'FRUTZ': 20331,
    'FULL CALENDARIOS': 27642,
    'GLOSS': 26394,
    'GRANJA MAGDALENA PET': 19081,
    'LA MANTA CHILENA': 25658,
    'LAQU': 20293,
    'LIVROS': 25680,
    'LUTAI': 18785,
    'MAESE': 18792,
    'MAGIC MAKEUP': 25459,
    'MARINA VITAL': 20581,
    'MEDSKILLS': 18730,
    'MENPRIME': 27025,
    'MMEDD': 18786,
    'MUKAVA': 19195,
    'NATIVA ELEMENTS': 20665,
    'NOMAD': 27414,
    'OPARD': 20735,
    'POM KIDS': 26803,
    'PORTONESAUTOMAT': 20308,
    'RCT CHILE': 18754,
    'RELAJARTE': 19362,
    'RTT DEL SUR': 19194,
    'SAGUAROSHOES': 18704,
    'SERPA': 25883,
    'SILVER FOX': 26013,
    'SIMPLEMENTE CAFE': 25809,
    'SMILE FOR PETS': 25356,
    'STOCKA': 18647,
    'STREET GYM': 23685,
    'THE SKIN STORE': 26298,
    'VITALITYFOODS': 22178,
    'TIENDA 1': 18584,
    'TIENDA 2': 19862,
    'TIENDA 3': 19863
  };
  window.OPTIROUTE_SUPPLIER_IDS = OPTIROUTE_SUPPLIER_IDS;

  const OPTIROUTE_SUPPLIERS_CACHE_KEY = 'stocka_optiroute_suppliers_cache_v1';

  // Hidratar inmediatamente desde caché local si existen proveedores sincronizados previamente
  (function hydrateCachedOptirouteSuppliers() {
    try {
      const raw = localStorage.getItem(OPTIROUTE_SUPPLIERS_CACHE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (parsed.supplierIds && typeof parsed.supplierIds === 'object') {
          Object.entries(parsed.supplierIds).forEach(([k, v]) => {
            const cleanK = String(k || '').trim().toUpperCase();
            if (cleanK && v) {
              OPTIROUTE_SUPPLIER_IDS[cleanK] = Number(v);
            }
          });
        }
        const mergedSet = new Set(OPTIROUTE_SUPPLIERS.map(s => String(s).trim().toUpperCase()));
        if (Array.isArray(parsed.suppliers)) {
          parsed.suppliers.forEach(s => {
            const cleanS = String(s || '').trim().toUpperCase();
            if (cleanS) mergedSet.add(cleanS);
          });
        }
        const sorted = Array.from(mergedSet).filter(Boolean).sort((a, b) => a.localeCompare(b, 'es'));
        OPTIROUTE_SUPPLIERS.splice(0, OPTIROUTE_SUPPLIERS.length, ...sorted);
        window.OPTIROUTE_SUPPLIERS = OPTIROUTE_SUPPLIERS;
      }
    } catch (e) {
      console.warn('No se pudo leer caché local de proveedores Optiroute:', e);
    }
  })();

  let optirouteSuppliersSyncPromise = null;

  /**
   * Consulta en vivo el endpoint https://app.optiroute.cl/api/v1/stores/ de Optiroute
   * para traer todos los proveedores ("stores") disponibles y sus IDs numéricos oficiales.
   */
  async function syncOptirouteSuppliersFromApi(options = {}) {
    if (optirouteSuppliersSyncPromise && !options.force) {
      return optirouteSuppliersSyncPromise;
    }

    optirouteSuppliersSyncPromise = (async () => {
      const previousSet = new Set((window.OPTIROUTE_SUPPLIERS || OPTIROUTE_SUPPLIERS || []).map(s => String(s).trim().toUpperCase()));
      const mergedSet = new Set(previousSet);
      const newlyAdded = [];
      let fetchedFromApi = false;

      try {
        const token = options.token || await getOptirouteToken();
        if (token) {
          let nextUrl = 'https://app.optiroute.cl/api/v1/stores/?per_page=200';
          let pageGuard = 0;

          while (nextUrl && pageGuard < 10) {
            pageGuard++;
            const resp = await fetch(nextUrl, {
              method: 'GET',
              headers: {
                'Authorization': `Token ${token}`,
                'Content-Type': 'application/json'
              }
            });

            if (!resp.ok) {
              console.warn(`[Optiroute] Respuesta HTTP ${resp.status} al consultar /api/v1/stores/`);
              break;
            }

            const data = await resp.json();
            const stores = Array.isArray(data) ? data : (Array.isArray(data?.results) ? data.results : []);
            fetchedFromApi = true;

            stores.forEach(store => {
              const cleanName = String(store?.name || '').trim().toUpperCase();
              if (!cleanName) return;
              if (!previousSet.has(cleanName) && !newlyAdded.includes(cleanName)) {
                newlyAdded.push(cleanName);
              }
              mergedSet.add(cleanName);
              if (store.id) {
                OPTIROUTE_SUPPLIER_IDS[cleanName] = Number(store.id);
              }
            });

            nextUrl = (!Array.isArray(data) && data?.next) ? data.next : null;
          }
        }
      } catch (errApi) {
        console.warn('[Optiroute] Aviso al sincronizar proveedores desde API /stores/:', errApi);
      }

      // Incorporar también cualquier proveedor ya configurado en comercios_adicional_config
      if (window.optirouteMerchantsConfigMap && typeof window.optirouteMerchantsConfigMap === 'object') {
        Object.values(window.optirouteMerchantsConfigMap).forEach(val => {
          const cleanVal = String(val || '').trim().toUpperCase();
          if (cleanVal) mergedSet.add(cleanVal);
        });
      }

      const sortedList = Array.from(mergedSet).filter(Boolean).sort((a, b) => a.localeCompare(b, 'es'));
      OPTIROUTE_SUPPLIERS.splice(0, OPTIROUTE_SUPPLIERS.length, ...sortedList);
      window.OPTIROUTE_SUPPLIERS = OPTIROUTE_SUPPLIERS;
      window.OPTIROUTE_SUPPLIER_IDS = OPTIROUTE_SUPPLIER_IDS;

      try {
        localStorage.setItem(OPTIROUTE_SUPPLIERS_CACHE_KEY, JSON.stringify({
          suppliers: sortedList,
          supplierIds: OPTIROUTE_SUPPLIER_IDS,
          updatedAt: new Date().toISOString()
        }));
      } catch (eCache) {
        // Ignorar errores de cuota de localStorage
      }

      // Si hay selectores abiertos en el DOM (Editar Comercio o Crear Comercio), refrescarlos en vivo
      if (typeof window.refreshOptirouteSupplierSelectsInDom === 'function') {
        window.refreshOptirouteSupplierSelectsInDom(options.commerceName);
      }

      return {
        ok: fetchedFromApi,
        count: sortedList.length,
        newSuppliers: newlyAdded,
        suppliers: sortedList,
        supplierIds: OPTIROUTE_SUPPLIER_IDS
      };
    })();

    try {
      return await optirouteSuppliersSyncPromise;
    } finally {
      optirouteSuppliersSyncPromise = null;
    }
  }
  window.syncOptirouteSuppliersFromApi = syncOptirouteSuppliersFromApi;

  function getOptirouteSupplierId(comercioOrProvName) {
    if (!comercioOrProvName) return OPTIROUTE_SUPPLIER_IDS['STOCKA'] || 18647;
    // 1. Si ya es o resuelve a un proveedor oficial conocido
    const resolvedProv = getOptirouteProveedorForComercio(comercioOrProvName);
    if (resolvedProv && OPTIROUTE_SUPPLIER_IDS[resolvedProv]) {
      return OPTIROUTE_SUPPLIER_IDS[resolvedProv];
    }
    const clean = String(comercioOrProvName).toUpperCase().trim();
    if (OPTIROUTE_SUPPLIER_IDS[clean]) {
      return OPTIROUTE_SUPPLIER_IDS[clean];
    }
    const simplified = clean.replace(/[^A-Z0-9]/g, '');
    for (const [name, id] of Object.entries(OPTIROUTE_SUPPLIER_IDS)) {
      if (name.replace(/[^A-Z0-9]/g, '') === simplified) {
        return id;
      }
    }
    return OPTIROUTE_SUPPLIER_IDS['STOCKA'] || 18647;
  }
  window.getOptirouteSupplierId = getOptirouteSupplierId;

  window.getOptirouteProveedorForComercio = getOptirouteProveedorForComercio;
  window.getOptirouteProveedor = getOptirouteProveedor;
  window.loadOptirouteMerchantsConfig = loadOptirouteMerchantsConfig;

  function getOptirouteCommerceConfig(comercioName) {
    if (!comercioName || !window.loadedCommerceConfigsMap) return null;
    if (window.loadedCommerceConfigsMap[comercioName]) {
      return window.loadedCommerceConfigsMap[comercioName];
    }
    const clean = String(comercioName).trim().toLowerCase();
    for (const [k, v] of Object.entries(window.loadedCommerceConfigsMap)) {
      if (String(k).trim().toLowerCase() === clean) return v;
    }
    return null;
  }

  // ==========================================================================
  // 13.c Validación Previa de Stock para Rutas Optiroute
  // Verifica en tiempo real:
  //   1. Sin Stock Físico (total o en la sucursal asignada)
  //   2. Quiebre en Lote (competencia por el mismo SKU entre pedidos seleccionados)
  //   3. Riesgo de Sobredemanda Global (Físico < Comprometido + En Mesa)
  // ==========================================================================
  window.validateOrdersStockForOptiroute = async function(ordersList) {
    const CENTRAL_WH_ID = 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09';
    const emptyRes = {
      allResults: [],
      byOrderIdMap: new Map(),
      safeOrders: [],
      criticalOrders: [],
      warningOrders: [],
      affectedOrders: [],
      hasCritical: false,
      hasWarning: false,
      hasAnyAlert: false
    };

    if (!Array.isArray(ordersList) || ordersList.length === 0) return emptyRes;

    try {
      await loadOptirouteMerchantsConfig();
    } catch (eCfg) {
      console.warn('Aviso cargando config de comercios en validación de stock Optiroute:', eCfg);
    }

    const sb = getSupabase();
    const resolvedOrders = ordersList.map(rawOrder => {
      return (window.loadedOrders || []).find(lo => String(lo.id) === String(rawOrder.id)) || rawOrder;
    });

    // 1. Asegurar que todos los pedidos tengan order_items cargados en memoria
    const missingItemOrderIds = resolvedOrders
      .filter(o => o && o.id && !Array.isArray(o.order_items))
      .map(o => o.id);

    if (missingItemOrderIds.length > 0 && sb) {
      try {
        const { data: missingData } = await sb
          .from('orders')
          .select('id, status, estado_wms, sucursal_pickeo, stock_descontado, order_items (quantity, product_id, warehouse_id, warehouses (id, name), tag, is_gift, campaign_id, products (id, sku, name, is_virtual))')
          .in('id', missingItemOrderIds);
        if (Array.isArray(missingData)) {
          const mapById = new Map(missingData.map(d => [String(d.id), d]));
          resolvedOrders.forEach(o => {
            const dbOrd = mapById.get(String(o.id));
            if (dbOrd && Array.isArray(dbOrd.order_items)) {
              o.order_items = dbOrd.order_items;
            }
          });
        }
      } catch (errItems) {
        console.warn('Aviso cargando order_items faltantes para validación Optiroute:', errItems);
      }
    }

    // 2. Recopilar product_ids físicos de pedidos que requieren control de stock
    const allProductIds = new Set();
    resolvedOrders.forEach(o => {
      if (!o) return;
      const st = String(o.status || '').toLowerCase().trim();
      const wms = String(o.estado_wms || '').toLowerCase().trim();
      const isTerminalOrDiscounted = ['despachado', 'entregado', 'retirado', 'cancelado'].includes(st)
        || ['despachado', 'cancelado', 'archivado'].includes(wms)
        || !!o.stock_descontado;
      if (isTerminalOrDiscounted) return;

      const config = getOptirouteCommerceConfig(o.comercio);
      const shouldTrack = typeof window.shouldProcessOrderStockLocal === 'function'
        ? window.shouldProcessOrderStockLocal(o, config, window.loadedOrders, false)
        : !!(config && config.inventario_seguimiento);
      if (!shouldTrack) return;

      (o.order_items || []).forEach(oi => {
        const isEliminated = typeof window.isOrderItemEliminated === 'function' && window.isOrderItemEliminated(o, oi);
        if (oi && oi.product_id && !oi.products?.is_virtual && !isEliminated) {
          allProductIds.add(oi.product_id);
        }
      });
    });

    // 3. Consultar inventario en vivo desde Supabase para tener cifras exactas
    const prodTotals = {};
    const invByProdWh = {};
    const uniqueProductIds = Array.from(allProductIds);

    if (uniqueProductIds.length > 0 && sb) {
      window.loadedOrdersInventoryMap = window.loadedOrdersInventoryMap || {};
      window.loadedProductTotalInventoryMap = window.loadedProductTotalInventoryMap || {};
      window.loadedProductInventoryMetricsMap = window.loadedProductInventoryMetricsMap || {};

      uniqueProductIds.forEach(pid => {
        prodTotals[pid] = { physical: 0, committed: 0, reserved: 0, byWh: {} };
        window.loadedProductTotalInventoryMap[pid] = 0;
        window.loadedProductInventoryMetricsMap[pid] = { physical: 0, committed: 0, reserved: 0 };
      });

      const chunkSize = 100;
      for (let i = 0; i < uniqueProductIds.length; i += chunkSize) {
        const chunk = uniqueProductIds.slice(i, i + chunkSize);
        try {
          const { data: invData, error: invErr } = await sb
            .from('inventory')
            .select('product_id, warehouse_id, quantity, committed_quantity, reserved_quantity')
            .in('product_id', chunk);

          if (!invErr && Array.isArray(invData)) {
            invData.forEach(inv => {
              const pid = inv.product_id;
              const wid = inv.warehouse_id;
              const qty = Number(inv.quantity) || 0;
              const comm = Number(inv.committed_quantity) || 0;
              const res = Number(inv.reserved_quantity) || 0;

              invByProdWh[`${pid}_${wid}`] = qty;
              if (!prodTotals[pid]) {
                prodTotals[pid] = { physical: 0, committed: 0, reserved: 0, byWh: {} };
              }
              prodTotals[pid].physical += qty;
              prodTotals[pid].committed += comm;
              prodTotals[pid].reserved += res;
              prodTotals[pid].byWh[wid] = qty;

              // Sincronizar cachés globales de inventario del WMS
              window.loadedOrdersInventoryMap[`${pid}_${wid}`] = qty;
              window.loadedProductTotalInventoryMap[pid] = prodTotals[pid].physical;
              window.loadedProductInventoryMetricsMap[pid] = {
                physical: prodTotals[pid].physical,
                committed: prodTotals[pid].committed,
                reserved: prodTotals[pid].reserved
              };
              window.loadedOrdersInventoryMap[`__metrics_${pid}`] = window.loadedProductInventoryMetricsMap[pid];
            });
          }
        } catch (errInv) {
          console.warn('Error consultando inventario en vivo para ruta Optiroute:', errInv);
        }
      }
    }

    // 4. Evaluar cada pedido seleccionado (individualmente, acumulado en lote y sobredemanda global)
    const batchUsedTotalByProd = {};
    const batchUsedWhByProd = {};
    const allResults = [];
    const byOrderIdMap = new Map();
    const safeOrders = [];
    const criticalOrders = [];
    const warningOrders = [];
    const affectedOrders = [];

    for (const o of resolvedOrders) {
      if (!o) continue;
      delete o._wmsStockAlert; // Limpiar caché previa para recalcular con datos frescos

      const orderIdStr = String(o.id);
      const ref = getOptirouteReference(o);
      const st = String(o.status || '').toLowerCase().trim();
      const wms = String(o.estado_wms || 'En procesamiento').trim();
      const wmsLower = wms.toLowerCase();
      const isPickeado = wmsLower === 'pickeado' || st === 'preparado' || st === 'pickeado';
      const isTerminalOrDiscounted = ['despachado', 'entregado', 'retirado', 'cancelado'].includes(st)
        || ['despachado', 'entregado', 'cancelado', 'archivado'].includes(wmsLower)
        || !!o.stock_descontado;

      const config = getOptirouteCommerceConfig(o.comercio);
      const shouldTrack = typeof window.shouldProcessOrderStockLocal === 'function'
        ? window.shouldProcessOrderStockLocal(o, config, window.loadedOrders, false)
        : !!(config && config.inventario_seguimiento);

      if (isTerminalOrDiscounted || !shouldTrack) {
        const resObj = {
          order: o,
          orderId: orderIdStr,
          ref,
          status: 'ok',
          severity: 'none',
          badgeLabel: o.stock_descontado ? 'Stock descontado' : 'Stock OK',
          issues: []
        };
        allResults.push(resObj);
        byOrderIdMap.set(orderIdStr, resObj);
        safeOrders.push(o);
        continue;
      }

      // Agrupar ítems físicos por product_id dentro del pedido
      const physicalItems = (o.order_items || []).filter(oi => {
        const isElim = typeof window.isOrderItemEliminated === 'function' && window.isOrderItemEliminated(o, oi);
        return oi && !oi.products?.is_virtual && !isElim;
      });

      const groupedItemsMap = new Map();
      physicalItems.forEach(oi => {
        const pid = oi.product_id || `unmapped_${oi.products?.sku || Math.random()}`;
        const qty = Number(oi.quantity) || 1;
        if (!groupedItemsMap.has(pid)) {
          groupedItemsMap.set(pid, {
            product_id: oi.product_id || null,
            sku: oi.products?.sku || 'Sin SKU',
            name: oi.products?.name || 'Producto',
            requestedQty: 0,
            warehouseId: oi.warehouse_id || null
          });
        }
        groupedItemsMap.get(pid).requestedQty += qty;
      });

      const orderIssues = [];
      let checkedPriorMovement = false;
      let hasPriorOutMovement = false;

      // Si el pedido tiene status explícito 'sin stock'
      if (st === 'sin stock') {
        orderIssues.push({
          type: 'sin_stock',
          severity: 'critical',
          sku: 'PEDIDO',
          name: 'Marcado como Sin Stock',
          requested: 1,
          available: 0,
          deficit: 1,
          warehouseName: o.sucursal_pickeo || 'Bodega',
          detail: 'El pedido se encuentra marcado con estado "Sin Stock" en el sistema.'
        });
      }

      for (const item of groupedItemsMap.values()) {
        if (!item.product_id) continue;

        const orderSucursalWhId = (o.sucursal_pickeo && o.sucursal_pickeo !== 'Sucursal Virtual (Hub)' && typeof window.getWarehouseIdFromSucursal === 'function')
          ? window.getWarehouseIdFromSucursal(o.sucursal_pickeo)
          : null;
        const effectiveWhId = (item.warehouseId && item.warehouseId !== CENTRAL_WH_ID)
          ? item.warehouseId
          : (orderSucursalWhId && orderSucursalWhId !== CENTRAL_WH_ID ? orderSucursalWhId : null);

        const effectiveWhName = effectiveWhId
          ? (typeof window.getWarehouseNameFromId === 'function' ? window.getWarehouseNameFromId(effectiveWhId) : (o.sucursal_pickeo || 'Sucursal Asignada'))
          : 'Total Bodegas';

        const pMetrics = prodTotals[item.product_id] || {
          physical: window.loadedProductTotalInventoryMap?.[item.product_id] || 0,
          committed: window.loadedProductInventoryMetricsMap?.[item.product_id]?.committed || 0,
          reserved: window.loadedProductInventoryMetricsMap?.[item.product_id]?.reserved || 0,
          byWh: {}
        };

        const totalPhysical = Number(pMetrics.physical) || 0;
        const whPhysical = effectiveWhId
          ? (pMetrics.byWh[effectiveWhId] !== undefined ? pMetrics.byWh[effectiveWhId] : (window.loadedOrdersInventoryMap?.[`${item.product_id}_${effectiveWhId}`] || 0))
          : totalPhysical;

        const usedTotalBefore = batchUsedTotalByProd[item.product_id] || 0;
        const usedWhBefore = effectiveWhId ? (batchUsedWhByProd[`${item.product_id}_${effectiveWhId}`] || 0) : usedTotalBefore;
        const remTotalBefore = Math.max(0, totalPhysical - usedTotalBefore);
        const remWhBefore = effectiveWhId ? Math.max(0, whPhysical - usedWhBefore) : remTotalBefore;

        // Si aparenta falta de stock físico, verificar si el pedido ya tenía movimiento 'out' en Kardex
        if ((totalPhysical < item.requestedQty || (effectiveWhId && whPhysical < item.requestedQty)) && !checkedPriorMovement) {
          checkedPriorMovement = true;
          if (typeof window.checkOrderExistingStockMovement === 'function') {
            try {
              const movCheck = await window.checkOrderExistingStockMovement(o);
              if (movCheck && movCheck.hasMovement) {
                hasPriorOutMovement = true;
              }
            } catch (eMov) {
              console.warn('Aviso verificando movimiento previo de stock:', eMov);
            }
          }
        }

        if (hasPriorOutMovement) {
          continue;
        }

        // Caso 1A: Sin stock físico en ninguna bodega
        if (totalPhysical < item.requestedQty) {
          const deficit = item.requestedQty - totalPhysical;
          orderIssues.push({
            type: 'sin_stock',
            severity: 'critical',
            sku: item.sku,
            name: item.name,
            requested: item.requestedQty,
            available: totalPhysical,
            deficit,
            warehouseName: effectiveWhName,
            detail: `${item.sku}: Req. ${item.requestedQty} un. / Disp. físico: ${totalPhysical} un. (Faltan ${deficit} un.)`
          });
          continue;
        }

        // Caso 1B: Sin stock físico suficiente en la sucursal específica asignada al pedido
        if (effectiveWhId && whPhysical < item.requestedQty) {
          const deficit = item.requestedQty - whPhysical;
          const otherWhNames = [];
          Object.entries(pMetrics.byWh || {}).forEach(([wid, q]) => {
            if (wid !== effectiveWhId && wid !== CENTRAL_WH_ID && q > 0) {
              const wName = typeof window.getWarehouseNameFromId === 'function' ? window.getWarehouseNameFromId(wid) : 'Otra sucursal';
              otherWhNames.push(`${wName}: ${q} un.`);
            }
          });
          const otherInfo = otherWhNames.length > 0 ? ` [Disponible en ${otherWhNames.join(', ')}]` : ` [Total otras bodegas: ${totalPhysical} un.]`;

          orderIssues.push({
            type: 'sin_stock_bodega',
            severity: 'critical',
            sku: item.sku,
            name: item.name,
            requested: item.requestedQty,
            available: whPhysical,
            totalPhysical,
            deficit,
            warehouseName: effectiveWhName,
            detail: `${item.sku}: Req. ${item.requestedQty} un. / Disp. en ${effectiveWhName}: ${whPhysical} un.${otherInfo}`
          });
          continue;
        }

        // Caso 2: Quiebre por acumulación dentro del mismo lote de pedidos seleccionados para la ruta
        if (remTotalBefore < item.requestedQty || (effectiveWhId && remWhBefore < item.requestedQty)) {
          const availInBatch = effectiveWhId ? remWhBefore : remTotalBefore;
          const deficit = item.requestedQty - availInBatch;
          orderIssues.push({
            type: 'quiebre_lote',
            severity: 'critical',
            sku: item.sku,
            name: item.name,
            requested: item.requestedQty,
            available: availInBatch,
            totalPhysical,
            deficit,
            warehouseName: effectiveWhName,
            detail: `${item.sku}: Req. ${item.requestedQty} un., quedan ${availInBatch} un. tras cubrir otros pedidos de esta ruta (Stock físico: ${effectiveWhId ? whPhysical : totalPhysical} un.)`
          });
          batchUsedTotalByProd[item.product_id] = usedTotalBefore + availInBatch;
          if (effectiveWhId) {
            batchUsedWhByProd[`${item.product_id}_${effectiveWhId}`] = usedWhBefore + availInBatch;
          }
          continue;
        }

        // Descontar del acumulador del lote de la ruta
        batchUsedTotalByProd[item.product_id] = usedTotalBefore + item.requestedQty;
        if (effectiveWhId) {
          batchUsedWhByProd[`${item.product_id}_${effectiveWhId}`] = usedWhBefore + item.requestedQty;
        }

        // Caso 3: Alerta de Sobredemanda Global (Físico < Comprometido + En Mesa) si el pedido aún no está Pickeado
        const demandedTotal = (Number(pMetrics.committed) || 0) + (Number(pMetrics.reserved) || 0);
        if (!isPickeado && totalPhysical < demandedTotal) {
          const globalDeficit = demandedTotal - totalPhysical;
          orderIssues.push({
            type: 'sobredemanda',
            severity: 'warning',
            sku: item.sku,
            name: item.name,
            requested: item.requestedQty,
            available: totalPhysical,
            demanded: demandedTotal,
            committed: Number(pMetrics.committed) || 0,
            reserved: Number(pMetrics.reserved) || 0,
            deficit: globalDeficit,
            warehouseName: effectiveWhName,
            detail: `${item.sku}: Físico ${totalPhysical} un. < Demanda activa ${demandedTotal} un. (Comp: ${pMetrics.committed || 0} + Mesa: ${pMetrics.reserved || 0}, Déficit global: -${globalDeficit} un.)`
          });
        }
      }

      const hasCriticalIssue = orderIssues.some(iss => iss.severity === 'critical');
      const hasWarningIssue = orderIssues.some(iss => iss.severity === 'warning');

      let status = 'ok';
      let severity = 'none';
      let badgeLabel = 'Stock OK';

      if (hasCriticalIssue) {
        const firstCrit = orderIssues.find(iss => iss.severity === 'critical');
        status = firstCrit?.type || 'sin_stock';
        severity = 'critical';
        badgeLabel = status === 'quiebre_lote'
          ? 'Quiebre en Ruta'
          : (status === 'sin_stock_bodega' ? 'Sin Stock Sucursal' : 'Sin Stock');
      } else if (hasWarningIssue) {
        status = 'sobredemanda';
        severity = 'warning';
        badgeLabel = 'Sobredemanda';
      }

      const resObj = {
        order: o,
        orderId: orderIdStr,
        ref,
        comercio: o.comercio || '-',
        customer: getOptirouteCustomerName(o) || '-',
        commune: getOptirouteCommune(o) || '-',
        estadoWms: wms,
        status,
        severity,
        badgeLabel,
        issues: orderIssues
      };

      allResults.push(resObj);
      byOrderIdMap.set(orderIdStr, resObj);

      if (severity === 'critical') {
        criticalOrders.push(resObj);
        affectedOrders.push(resObj);
      } else if (severity === 'warning') {
        warningOrders.push(resObj);
        affectedOrders.push(resObj);
      } else {
        safeOrders.push(o);
      }
    }

    return {
      allResults,
      byOrderIdMap,
      safeOrders,
      criticalOrders,
      warningOrders,
      affectedOrders,
      hasCritical: criticalOrders.length > 0,
      hasWarning: warningOrders.length > 0,
      hasAnyAlert: affectedOrders.length > 0
    };
  };

  function renderOrderStockStatusBadgeHtml(stockInfo) {
    if (!stockInfo || stockInfo.severity === 'none') {
      return `<span style="background: #dcfce7; color: #15803d; border: 1px solid #86efac; font-size: 0.66rem; font-weight: 700; padding: 0.1rem 0.4rem; border-radius: 999px; display: inline-flex; align-items: center; gap: 0.2rem; white-space: nowrap;" title="${escapeHtml(stockInfo?.badgeLabel || 'Stock físico verificado y disponible')}"><i class="ri-checkbox-circle-fill"></i> OK</span>`;
    }

    const tipText = (stockInfo.issues || []).map(i => i.detail).join(' | ');
    if (stockInfo.severity === 'critical') {
      const isBatch = stockInfo.status === 'quiebre_lote';
      const isBranch = stockInfo.status === 'sin_stock_bodega';
      const bg = isBatch ? '#ffedd5' : '#fee2e2';
      const color = isBatch ? '#c2410c' : '#b91c1c';
      const border = isBatch ? '#fdba74' : '#fca5a5';
      const icon = isBatch ? 'ri-stack-line' : (isBranch ? 'ri-store-2-line' : 'ri-error-warning-fill');
      return `<span style="background: ${bg}; color: ${color}; border: 1px solid ${border}; font-size: 0.66rem; font-weight: 800; padding: 0.12rem 0.42rem; border-radius: 999px; display: inline-flex; align-items: center; gap: 0.2rem; white-space: nowrap; cursor: help;" title="${escapeHtml(tipText)}"><i class="${icon}"></i> ${escapeHtml(stockInfo.badgeLabel)}</span>`;
    }

    return `<span style="background: #fffbeb; color: #b45309; border: 1px solid #fde68a; font-size: 0.66rem; font-weight: 800; padding: 0.12rem 0.42rem; border-radius: 999px; display: inline-flex; align-items: center; gap: 0.2rem; white-space: nowrap; cursor: help;" title="${escapeHtml(tipText)}"><i class="ri-scales-3-line"></i> Sobredemanda</span>`;
  }

  // Modal interactivo de advertencia previa cuando existen pedidos que pueden no tener stock para ser enviados
  window.showOptirouteStockValidationModal = async function(validationResult, selectedOrders) {
    if (!validationResult || !validationResult.hasAnyAlert) {
      return { action: 'proceed', ordersToDispatch: selectedOrders, stockValidation: validationResult };
    }

    const totalSelected = selectedOrders.length;
    const safeCount = validationResult.safeOrders.length;
    const critCount = validationResult.criticalOrders.length;
    const warnCount = validationResult.warningOrders.length;
    const affectedList = validationResult.affectedOrders || [];

    // Por defecto: desmarcar los pedidos críticos (sin stock físico / quiebre en lote) y dejar marcados los de sobredemanda (salvo que todos sean sobredemanda)
    const includedAffectedIds = new Set();
    affectedList.forEach(item => {
      if (item.severity === 'warning' && critCount > 0) {
        includedAffectedIds.add(String(item.orderId));
      }
    });

    const rowsHtml = affectedList.map((item) => {
      const isChecked = includedAffectedIds.has(String(item.orderId));
      const isCrit = item.severity === 'critical';
      const badgeHtml = renderOrderStockStatusBadgeHtml(item);
      const issuesHtml = (item.issues || []).map(iss => {
        const dotColor = iss.severity === 'critical' ? '#dc2626' : '#d97706';
        return `
          <div style="font-size: 0.72rem; line-height: 1.3; color: #334155; display: flex; align-items: flex-start; gap: 0.3rem; margin-top: 2px;">
            <span style="color: ${dotColor}; font-weight: 800;">•</span>
            <span>${escapeHtml(iss.detail)}</span>
          </div>
        `;
      }).join('');

      return `
        <tr class="opti-stock-alert-row" data-order-id="${escapeHtml(item.orderId)}" data-severity="${escapeHtml(item.severity)}" style="background: ${isCrit ? 'rgba(254, 226, 226, 0.28)' : 'rgba(254, 243, 199, 0.28)'}; border-bottom: 1px solid #e2e8f0;">
          <td style="text-align: center; padding: 0.45rem 0.35rem; vertical-align: middle;">
            <input type="checkbox" class="opti-stock-include-cb" data-order-id="${escapeHtml(item.orderId)}" data-severity="${escapeHtml(item.severity)}" ${isChecked ? 'checked' : ''} style="width: 16px; height: 16px; accent-color: #4f46e5; cursor: pointer;" title="Marcar para incluir de todas formas en la ruta Optiroute / Desmarcar para excluirlo" />
          </td>
          <td style="padding: 0.45rem 0.4rem; vertical-align: middle; white-space: nowrap;">
            <div style="font-weight: 800; font-family: monospace; color: #1e293b; font-size: 0.8rem;">#${escapeHtml(item.ref)}</div>
            <span style="font-size: 0.65rem; font-weight: 700; color: #64748b; background: #f1f5f9; padding: 0.05rem 0.35rem; border-radius: 4px; border: 1px solid #cbd5e1;">${escapeHtml(item.estadoWms)}</span>
          </td>
          <td style="padding: 0.45rem 0.4rem; vertical-align: middle;">
            <div style="font-weight: 700; color: #334155; font-size: 0.76rem;">${escapeHtml(item.comercio)}</div>
            <div style="font-size: 0.7rem; color: #64748b;">${escapeHtml(item.customer)} · <strong>${escapeHtml(item.commune)}</strong></div>
          </td>
          <td style="padding: 0.45rem 0.4rem; vertical-align: middle; text-align: center;">
            ${badgeHtml}
          </td>
          <td style="padding: 0.45rem 0.5rem; vertical-align: middle;">
            ${issuesHtml}
          </td>
        </tr>
      `;
    }).join('');

    const modalHtml = `
      <div style="text-align: left; font-size: 0.84rem;">
        <!-- Banner Explicativo -->
        <div style="background: ${critCount > 0 ? '#fef2f2' : '#fffbeb'}; border: 1.5px solid ${critCount > 0 ? '#fca5a5' : '#fde68a'}; border-radius: 8px; padding: 0.75rem 0.9rem; margin-bottom: 0.85rem; display: flex; align-items: flex-start; gap: 0.65rem;">
          <i class="ri-alarm-warning-fill" style="font-size: 1.45rem; color: ${critCount > 0 ? '#dc2626' : '#d97706'}; line-height: 1; margin-top: 2px;"></i>
          <div style="flex: 1;">
            <div style="font-weight: 800; color: ${critCount > 0 ? '#991b1b' : '#92400e'}; font-size: 0.9rem; margin-bottom: 0.2rem;">
              Se detectaron ${affectedList.length} pedido(s) que pueden no tener stock para ser enviados
            </div>
            <div style="font-size: 0.78rem; color: ${critCount > 0 ? '#7f1d1d' : '#78350f'}; line-height: 1.35;">
              Antes de enviar la ruta a <strong>Optiroute</strong>, revisa los pedidos con alerta de inventario. Por seguridad, los pedidos sin stock físico están desmarcados para no ser incluidos en la ruta, pero puedes ajustar la selección abajo.
            </div>
          </div>
        </div>

        <!-- Resumen KPI -->
        <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.5rem; margin-bottom: 0.85rem;">
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 0.45rem 0.6rem; text-align: center;">
            <div style="font-size: 0.68rem; font-weight: 700; color: #64748b; text-transform: uppercase;">Seleccionados</div>
            <div style="font-size: 1.1rem; font-weight: 800; color: #1e293b;">${totalSelected}</div>
          </div>
          <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 0.45rem 0.6rem; text-align: center;">
            <div style="font-size: 0.68rem; font-weight: 700; color: #15803d; text-transform: uppercase;">Stock Seguro</div>
            <div style="font-size: 1.1rem; font-weight: 800; color: #166534;">${safeCount}</div>
          </div>
          <div style="background: ${critCount > 0 ? '#fef2f2' : '#f8fafc'}; border: 1px solid ${critCount > 0 ? '#fecaca' : '#e2e8f0'}; border-radius: 8px; padding: 0.45rem 0.6rem; text-align: center;">
            <div style="font-size: 0.68rem; font-weight: 700; color: ${critCount > 0 ? '#b91c1c' : '#64748b'}; text-transform: uppercase;">Sin Stock / Quiebre</div>
            <div style="font-size: 1.1rem; font-weight: 800; color: ${critCount > 0 ? '#dc2626' : '#64748b'};">${critCount}</div>
          </div>
          <div style="background: ${warnCount > 0 ? '#fffbeb' : '#f8fafc'}; border: 1px solid ${warnCount > 0 ? '#fde68a' : '#e2e8f0'}; border-radius: 8px; padding: 0.45rem 0.6rem; text-align: center;">
            <div style="font-size: 0.68rem; font-weight: 700; color: ${warnCount > 0 ? '#b45309' : '#64748b'}; text-transform: uppercase;">Sobredemanda</div>
            <div style="font-size: 1.1rem; font-weight: 800; color: ${warnCount > 0 ? '#d97706' : '#64748b'};">${warnCount}</div>
          </div>
        </div>

        <!-- Botones Rápidos de Acción sobre los Pedidos con Alerta -->
        <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.4rem; margin-bottom: 0.45rem;">
          <div style="font-size: 0.76rem; font-weight: 700; color: #475569; text-transform: uppercase;">
            <i class="ri-list-settings-line"></i> Pedidos con Observaciones de Stock (${affectedList.length}):
          </div>
          <div style="display: flex; gap: 0.35rem; flex-wrap: wrap;">
            ${critCount > 0 ? `
              <button type="button" id="btn-opti-val-exclude-crit" class="popover-quick-btn" style="border-color: #fca5a5; color: #b91c1c; background: #fef2f2; font-weight: 700;">
                🚫 Excluir Sin Stock (${critCount})
              </button>
            ` : ''}
            <button type="button" id="btn-opti-val-exclude-all-alerts" class="popover-quick-btn" style="border-color: #cbd5e1; color: #334155; background: #f8fafc; font-weight: 700;">
              🛡️ Excluir todos con alerta (${affectedList.length})
            </button>
            <button type="button" id="btn-opti-val-include-all-alerts" class="popover-quick-btn" style="border-color: #c7d2fe; color: #4338ca; background: #eef2ff; font-weight: 700;">
              ☑️ Incluir todos de todas formas
            </button>
          </div>
        </div>

        <!-- Tabla de Pedidos Afectados -->
        <div style="max-height: 270px; overflow-y: auto; border: 1px solid #cbd5e1; border-radius: 8px; background: #ffffff;">
          <table style="width: 100%; border-collapse: collapse; font-size: 0.76rem;">
            <thead>
              <tr style="background: #f1f5f9; color: #475569; font-weight: 700; text-align: left; position: sticky; top: 0; z-index: 2; border-bottom: 1px solid #cbd5e1;">
                <th style="padding: 0.4rem 0.35rem; width: 42px; text-align: center;">Enviar</th>
                <th style="padding: 0.4rem 0.4rem; width: 95px;">Pedido / Estado</th>
                <th style="padding: 0.4rem 0.4rem; width: 170px;">Comercio / Cliente</th>
                <th style="padding: 0.4rem 0.4rem; width: 115px; text-align: center;">Alerta</th>
                <th style="padding: 0.4rem 0.5rem;">Detalle de Stock por SKU</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>

        <!-- Pie Informativo Dinámico -->
        <div id="opti-stock-val-footer-summary" style="margin-top: 0.65rem; padding: 0.5rem 0.75rem; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; display: flex; align-items: center; justify-content: space-between; font-size: 0.78rem; color: #334155;">
          <span>Pedidos que pasarán a la ruta Optiroute: <strong id="opti-stock-val-final-count" style="color: #4f46e5; font-size: 0.9rem;">${safeCount + includedAffectedIds.size}</strong> de ${totalSelected}</span>
          <span id="opti-stock-val-excluded-note" style="color: #dc2626; font-weight: 600;">Se excluirán ${totalSelected - (safeCount + includedAffectedIds.size)} pedido(s)</span>
        </div>
      </div>
    `;

    const swalRes = await Swal.fire({
      title: '<div style="display: flex; align-items: center; justify-content: center; gap: 0.5rem; font-size: 1.2rem; color: #991b1b;"><i class="ri-shield-check-line" style="color: #dc2626; font-size: 1.4rem;"></i> Validación de Stock para Ruta Optiroute</div>',
      html: modalHtml,
      width: '880px',
      showCancelButton: true,
      confirmButtonText: `<i class="ri-truck-line"></i> Continuar a Ruta (${safeCount + includedAffectedIds.size} pedidos)`,
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#4f46e5',
      cancelButtonColor: '#64748b',
      focusConfirm: false,
      didOpen: () => {
        const cbs = document.querySelectorAll('.opti-stock-include-cb');
        const finalCountEl = document.getElementById('opti-stock-val-final-count');
        const excludedNoteEl = document.getElementById('opti-stock-val-excluded-note');
        const confirmBtn = Swal.getConfirmButton();

        const syncCountsUi = () => {
          includedAffectedIds.clear();
          cbs.forEach(cb => {
            if (cb.checked) {
              includedAffectedIds.add(String(cb.getAttribute('data-order-id')));
            }
          });
          const totalToProceed = safeCount + includedAffectedIds.size;
          const excludedCount = totalSelected - totalToProceed;
          if (finalCountEl) finalCountEl.textContent = String(totalToProceed);
          if (excludedNoteEl) {
            if (excludedCount > 0) {
              excludedNoteEl.style.color = '#dc2626';
              excludedNoteEl.textContent = `Se excluirán ${excludedCount} pedido(s) de la selección`;
            } else {
              excludedNoteEl.style.color = '#d97706';
              excludedNoteEl.textContent = 'Se incluirán todos los pedidos (con advertencia)';
            }
          }
          if (confirmBtn) {
            if (totalToProceed === 0) {
              confirmBtn.innerHTML = `<i class="ri-close-circle-line"></i> Desmarcar pedidos sin stock y volver`;
              confirmBtn.style.backgroundColor = '#dc2626';
            } else {
              confirmBtn.innerHTML = `<i class="ri-truck-line"></i> Continuar a Ruta (${totalToProceed} pedido${totalToProceed === 1 ? '' : 's'})`;
              confirmBtn.style.backgroundColor = '#4f46e5';
            }
          }
        };

        cbs.forEach(cb => {
          cb.addEventListener('change', syncCountsUi);
        });

        document.getElementById('btn-opti-val-exclude-crit')?.addEventListener('click', () => {
          cbs.forEach(cb => {
            const sev = cb.getAttribute('data-severity');
            cb.checked = (sev !== 'critical');
          });
          syncCountsUi();
        });

        document.getElementById('btn-opti-val-exclude-all-alerts')?.addEventListener('click', () => {
          cbs.forEach(cb => { cb.checked = false; });
          syncCountsUi();
        });

        document.getElementById('btn-opti-val-include-all-alerts')?.addEventListener('click', () => {
          cbs.forEach(cb => { cb.checked = true; });
          syncCountsUi();
        });

        syncCountsUi();
      }
    });

    if (!swalRes.isConfirmed) {
      return { action: 'cancel', ordersToDispatch: [], stockValidation: validationResult };
    }

    // Construir lista final de pedidos a despachar y actualizar selección en la grilla de Agendas
    const excludedIds = new Set();
    affectedList.forEach(item => {
      if (!includedAffectedIds.has(String(item.orderId))) {
        excludedIds.add(String(item.orderId));
      }
    });

    if (excludedIds.size > 0) {
      excludedIds.forEach(idStr => {
        window.toggleAgendasRowSelection(idStr, false);
        const cb = document.querySelector(`.agendas-excel-table tbody .agendas-row-cb[data-order-id="${idStr}"]`);
        if (cb) cb.checked = false;
      });
    }

    const ordersToDispatch = selectedOrders.filter(o => !excludedIds.has(String(o.id)));
    if (ordersToDispatch.length === 0) {
      Swal.fire({
        icon: 'info',
        title: 'Pedidos sin stock excluidos',
        text: 'Se han desmarcado los pedidos con falta de stock. No quedaron pedidos seleccionados para generar la ruta.',
        timer: 2600,
        showConfirmButton: false
      });
      return { action: 'excluded_all', ordersToDispatch: [], stockValidation: validationResult };
    }

    return {
      action: 'proceed',
      ordersToDispatch,
      stockValidation: validationResult
    };
  };

  window.openOptirouteDispatchModal = async function() {
    const selectedIds = window.agendasGridState.selectedOrderIds ? Array.from(window.agendasGridState.selectedOrderIds) : [];
    if (selectedIds.length === 0) {
      Swal.fire('Atención', 'No hay pedidos seleccionados. Marca las casillas de los pedidos que deseas despachar.', 'info');
      return;
    }

    const allOrders = window.loadedOrders || [];
    let selectedOrders = allOrders.filter(o => window.agendasGridState.selectedOrderIds.has(String(o.id)));
    if (selectedOrders.length === 0) {
      Swal.fire('Atención', 'No se pudieron encontrar los datos de los pedidos seleccionados.', 'warning');
      return;
    }

    // 0. Bloquear avance de pedidos que estén marcados EN ESPERA en Torre de Control
    if (typeof window.isOrderWmsOnHold === 'function') {
      const heldOptiOrders = selectedOrders.filter(o => window.isOrderWmsOnHold(o));
      if (heldOptiOrders.length > 0) {
        if (heldOptiOrders.length === selectedOrders.length) {
          if (typeof window.showWmsHoldBlockedAlert === 'function') {
            await window.showWmsHoldBlockedAlert(heldOptiOrders, 'En preparación (Despacho Optiroute)');
          }
          return;
        }
        const remOpti = selectedOrders.length - heldOptiOrders.length;
        const optiMixRes = await Swal.fire({
          icon: 'warning',
          title: `⛔ ${heldOptiOrders.length} pedido(s) En Espera bloqueados`,
          html: `Hay <strong>${heldOptiOrders.length}</strong> pedido(s) seleccionados que están marcados <strong>EN ESPERA</strong> y no deben avanzar de <em>En procesamiento</em>.<br><br>¿Deseas quitarlos de la ruta y continuar únicamente con los otros <strong>${remOpti}</strong> pedido(s)?`,
          showCancelButton: true,
          confirmButtonText: `Quitar en espera y continuar con ${remOpti}`,
          cancelButtonText: 'Cancelar',
          confirmButtonColor: '#4f46e5'
        });
        if (!optiMixRes.isConfirmed) return;
        const heldIdsSet = new Set(heldOptiOrders.map(o => String(o.id)));
        selectedOrders = selectedOrders.filter(o => !heldIdsSet.has(String(o.id)));
      }
    }

    // 1. Validar stock en tiempo real ANTES de abrir la configuración/envío de ruta Optiroute
    Swal.fire({
      title: 'Validando stock de pedidos...',
      html: `<div style="font-size: 0.85rem; color: #475569;"><i class="ri-loader-4-line ri-spin" style="font-size: 1.1rem; vertical-align: middle; margin-right: 4px;"></i> Comprobando disponibilidad de inventario para <strong>${selectedOrders.length}</strong> pedido(s) antes de generar la ruta Optiroute...</div>`,
      allowOutsideClick: false,
      allowEscapeKey: false,
      showConfirmButton: false,
      didOpen: () => {
        Swal.showLoading();
      }
    });

    const stockValidation = await window.validateOrdersStockForOptiroute(selectedOrders);
    Swal.close();

    // Actualizar las celdas de la grilla de Agendas para reflejar posibles badges de stock recién detectados
    if (typeof refreshTableBodyOnly === 'function') {
      try { refreshTableBodyOnly(); } catch (e) {}
    }

    // 2. Si existen pedidos sin stock o con riesgo de stock, mostrar modal de validación previa
    if (stockValidation && stockValidation.hasAnyAlert) {
      const valModalRes = await window.showOptirouteStockValidationModal(stockValidation, selectedOrders);
      if (!valModalRes || valModalRes.action !== 'proceed' || !valModalRes.ordersToDispatch || valModalRes.ordersToDispatch.length === 0) {
        return;
      }
      selectedOrders = valModalRes.ordersToDispatch;
    }

    // Re-evaluar el mapa de stock sobre los pedidos que quedaron seleccionados para la ruta
    const activeStockValidation = await window.validateOrdersStockForOptiroute(selectedOrders);
    const stockByOrderId = activeStockValidation.byOrderIdMap || new Map();

    // Estadísticas de comunas
    const computeCommuneStats = (ordersArr) => {
      const counts = {};
      ordersArr.forEach(o => {
        const c = (getOptirouteCommune(o) || 'Sin comuna').trim();
        counts[c] = (counts[c] || 0) + 1;
      });
      return Object.entries(counts).sort((a, b) => b[1] - a[1]);
    };

    const sortedCommunes = computeCommuneStats(selectedOrders);

    const now = new Date();
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yy = String(now.getFullYear()).slice(-2);
    const defaultRouteName = `STK ${dd}-${mm}-${yy}`;

    const operatorsList = (window.operadorOptions && window.operadorOptions.length)
      ? window.operadorOptions
      : (typeof DEFAULT_OPERADORES !== 'undefined' ? DEFAULT_OPERADORES : ['STARKEN', 'BLUEXPRESS', 'CHILEXPRESS', 'ENVIAME', 'STOCKA X', 'ALPHA', 'SUCURSAL ÑUÑOA']);

    const modalConfig = {
      routeName: defaultRouteName,
      updateOperator: true,
      operatorValue: operatorsList.includes('STOCKA X') ? 'STOCKA X' : (operatorsList[0] || 'STOCKA X'),
      updateStatus: true,
      stockValidationConfirmed: true
    };

    const buildCommunePillsHtml = (communesArr) => communesArr.map(([cName, count]) => `
      <span style="display: inline-flex; align-items: center; gap: 0.25rem; background: #e0f2fe; color: #0369a1; padding: 0.2rem 0.5rem; border-radius: 9999px; font-size: 0.73rem; font-weight: 600; border: 1px solid #bae6fd;">
        ${escapeHtml(cName)} <strong style="background: #0284c7; color: white; border-radius: 99px; padding: 0.02rem 0.35rem; font-size: 0.68rem;">${count}</strong>
      </span>
    `).join('');

    const buildStockBannerHtml = (ordersArr) => {
      const alertsInModal = ordersArr
        .map(o => stockByOrderId.get(String(o.id)))
        .filter(st => st && st.severity !== 'none');
      const critInModal = alertsInModal.filter(st => st.severity === 'critical');
      const warnInModal = alertsInModal.filter(st => st.severity === 'warning');

      if (alertsInModal.length === 0) {
        return `
          <div style="background: #f0fdf4; border: 1px solid #86efac; border-radius: 8px; padding: 0.5rem 0.85rem; margin-bottom: 0.75rem; display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; font-size: 0.78rem; color: #166534;">
            <div style="display: flex; align-items: center; gap: 0.45rem; font-weight: 700;">
              <i class="ri-shield-check-fill" style="font-size: 1.05rem; color: #16a34a;"></i>
              <span>Validación de Stock OK: Todos los ${ordersArr.length} pedidos en la ruta tienen stock disponible.</span>
            </div>
          </div>
        `;
      }

      return `
        <div style="background: ${critInModal.length > 0 ? '#fef2f2' : '#fffbeb'}; border: 1.5px solid ${critInModal.length > 0 ? '#fca5a5' : '#fde68a'}; border-radius: 8px; padding: 0.6rem 0.85rem; margin-bottom: 0.75rem; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem;">
          <div style="display: flex; align-items: center; gap: 0.5rem; flex: 1; min-width: 240px;">
            <i class="ri-error-warning-fill" style="font-size: 1.25rem; color: ${critInModal.length > 0 ? '#dc2626' : '#d97706'};"></i>
            <div style="font-size: 0.77rem; line-height: 1.3; color: ${critInModal.length > 0 ? '#991b1b' : '#92400e'};">
              <strong>Atención:</strong> Esta ruta incluye <strong>${alertsInModal.length} pedido(s)</strong> con alerta de stock
              (${critInModal.length > 0 ? `${critInModal.length} sin stock físico` : ''}${critInModal.length > 0 && warnInModal.length > 0 ? ', ' : ''}${warnInModal.length > 0 ? `${warnInModal.length} en sobredemanda` : ''}).
            </div>
          </div>
          <button type="button" id="btn-opti-modal-remove-alerted" style="background: #ffffff; color: #dc2626; border: 1px solid #fca5a5; border-radius: 6px; padding: 0.28rem 0.65rem; font-size: 0.73rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 0.25rem; white-space: nowrap;">
            <i class="ri-filter-off-line"></i> Quitar ${alertsInModal.length} con alerta de stock
          </button>
        </div>
      `;
    };

    const buildPreviewRowsHtml = (ordersArr) => ordersArr.map((rawOrder, idx) => {
      const o = (window.loadedOrders || []).find(lo => String(lo.id) === String(rawOrder.id)) || rawOrder;
      const ref = getOptirouteReference(o);
      const name = getOptirouteCustomerName(o);
      const commune = getOptirouteCommune(o);
      const address = getOptirouteAddress(o);
      const complement = getOptirouteComplement(o);
      const phone = getOptiroutePhone(o);
      const proveedor = getOptirouteProveedor(o);
      const stInfo = stockByOrderId.get(String(o.id));
      const stockBadge = renderOrderStockStatusBadgeHtml(stInfo);
      const issueSummary = stInfo && stInfo.issues && stInfo.issues.length > 0
        ? `<div style="font-size: 0.65rem; color: ${stInfo.severity === 'critical' ? '#b91c1c' : '#b45309'}; margin-top: 2px; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(stInfo.issues.map(i => i.detail).join(' | '))}">${escapeHtml(stInfo.issues.map(i => `${i.sku} (${i.available}/${i.requested})`).join(', '))}</div>`
        : '';
      const rowBg = stInfo?.severity === 'critical'
        ? 'background: rgba(254, 226, 226, 0.32);'
        : (stInfo?.severity === 'warning' ? 'background: rgba(254, 243, 199, 0.3);' : '');

      return `
        <tr style="${rowBg}">
          <td style="text-align: center; color: var(--color-text-muted);">${idx + 1}</td>
          <td><strong>#${escapeHtml(ref)}</strong></td>
          <td>
            ${stockBadge}
            ${issueSummary}
          </td>
          <td>${escapeHtml(name || '-')}</td>
          <td><span style="background: rgba(99, 102, 241, 0.1); color: #4f46e5; font-size: 0.72rem; padding: 0.1rem 0.4rem; border-radius: 4px; font-weight: 600;">${escapeHtml(commune || '-')}</span></td>
          <td style="max-width: 155px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(address + (complement ? ' ' + complement : ''))}">
            ${escapeHtml(address || '-')} ${complement ? `<small style="color: #6366f1; font-weight: 600;">(${escapeHtml(complement)})</small>` : ''}
          </td>
          <td>${escapeHtml(phone || '-')}</td>
          <td><span style="font-size: 0.7rem; font-weight: 700; color: #475569;">${escapeHtml(proveedor || '-')}</span></td>
          <td style="text-align: center;">
            <button type="button" class="btn-opti-remove-single-order" data-order-id="${escapeHtml(String(o.id))}" style="background: none; border: none; color: #94a3b8; cursor: pointer; font-size: 0.95rem; padding: 2px 4px; line-height: 1;" title="Quitar pedido #${escapeHtml(ref)} de esta ruta">
              <i class="ri-close-circle-line"></i>
            </button>
          </td>
        </tr>
      `;
    }).join('');

    const modalHtml = `
      <div style="text-align: left; font-size: 0.85rem;">
        <!-- Header / Stats Bar -->
        <div style="background: linear-gradient(135deg, #f8fafc 0%, #ede9fe 100%); border: 1px solid #e0e7ff; border-radius: 8px; padding: 0.75rem 1rem; margin-bottom: 0.75rem; display: flex; align-items: center; justify-content: space-between;">
          <div>
            <div style="font-size: 0.72rem; text-transform: uppercase; color: #6366f1; font-weight: 700; letter-spacing: 0.04em;">Despacho de Pedidos</div>
            <div id="opti-modal-selected-count-title" style="font-size: 1.15rem; font-weight: 800; color: #1e1b4b;">${selectedOrders.length} pedidos seleccionados</div>
          </div>
          <div style="text-align: right;">
            <span style="font-size: 0.75rem; color: #64748b; font-weight: 600;">Comunas involucradas:</span>
            <div id="opti-modal-communes-count-title" style="font-size: 0.95rem; font-weight: 700; color: #334155;">${sortedCommunes.length} comuna(s)</div>
          </div>
        </div>

        <!-- Banner de Validación de Stock -->
        <div id="opti-modal-stock-banner-wrap">
          ${buildStockBannerHtml(selectedOrders)}
        </div>

        <!-- Comunas Chips -->
        <div id="opti-modal-communes-pills-wrap" style="display: flex; flex-wrap: wrap; gap: 0.35rem; margin-bottom: 0.85rem; max-height: 80px; overflow-y: auto;">
          ${buildCommunePillsHtml(sortedCommunes)}
        </div>

        <!-- Configuración de Despacho -->
        <div style="background: #ffffff; border: 1px solid var(--color-border); border-radius: 8px; padding: 0.85rem; margin-bottom: 0.85rem; display: flex; flex-direction: column; gap: 0.75rem;">
          <!-- Nombre de la Ruta -->
          <div>
            <label style="display: block; font-weight: 700; font-size: 0.8rem; margin-bottom: 0.25rem; color: var(--color-text-main);">
              <i class="ri-map-pin-time-line" style="color: #4f46e5;"></i> Nombre de la Ruta / Plan Optiroute:
            </label>
            <input type="text" id="optiroute-route-name-input" class="swal2-input" value="${defaultRouteName}" style="margin: 0; width: 100%; height: 2.2rem; font-size: 0.85rem; padding: 0.3rem 0.6rem; border-radius: 6px; box-sizing: border-box;" placeholder="Ej: STK 05-10-26" />
            <span style="font-size: 0.72rem; color: var(--color-text-muted);">Se creará o asociará este plan de ruta en Optiroute para optimizar el despacho.</span>
          </div>

          <!-- Operador WMS -->
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; padding: 0.5rem 0.6rem; background: #f8fafc; border-radius: 6px; border: 1px solid #e2e8f0;">
            <div style="display: flex; align-items: center; gap: 0.45rem;">
              <input type="checkbox" id="optiroute-update-operator-cb" checked style="width: 16px; height: 16px; accent-color: #4f46e5; cursor: pointer;" />
              <label for="optiroute-update-operator-cb" style="font-weight: 600; font-size: 0.8rem; cursor: pointer; margin: 0;">
                Asignar Operador WMS:
              </label>
            </div>
            <select id="optiroute-operator-select" class="swal2-select" style="margin: 0; height: 2rem; font-size: 0.8rem; padding: 0.15rem 0.5rem; border-radius: 6px; min-width: 140px;">
              ${operatorsList.map(op => `
                <option value="${escapeHtml(op)}" ${op.toUpperCase() === 'STOCKA X' || op.toUpperCase() === 'STOCKA' ? 'selected' : ''}>${escapeHtml(op)}</option>
              `).join('')}
            </select>
          </div>

          <!-- Estado WMS -->
          <div style="display: flex; align-items: center; gap: 0.45rem; padding: 0.5rem 0.6rem; background: #f8fafc; border-radius: 6px; border: 1px solid #e2e8f0;">
            <input type="checkbox" id="optiroute-update-status-cb" checked style="width: 16px; height: 16px; accent-color: #4f46e5; cursor: pointer;" />
            <label for="optiroute-update-status-cb" style="font-weight: 600; font-size: 0.8rem; cursor: pointer; margin: 0;">
              Cambiar estado WMS a <span style="color: #0284c7; font-weight: 700;">"En preparación"</span> (para picking y empaque)
            </label>
          </div>
        </div>

        <!-- Tabla de Previsualización -->
        <div id="opti-modal-preview-header" style="font-weight: 700; font-size: 0.78rem; color: var(--color-text-muted); text-transform: uppercase; margin-bottom: 0.35rem;">
          <i class="ri-list-check-2"></i> Previsualización de Pedidos (${selectedOrders.length})
        </div>
        <div class="optiroute-preview-table-wrap">
          <table class="optiroute-orders-preview-table">
            <thead>
              <tr>
                <th style="width: 28px; text-align: center;">#</th>
                <th>N° Pedido</th>
                <th>Stock</th>
                <th>Cliente</th>
                <th>Comuna</th>
                <th>Dirección</th>
                <th>Teléfono</th>
                <th>Proveedor</th>
                <th style="width: 28px; text-align: center;"></th>
              </tr>
            </thead>
            <tbody id="opti-modal-preview-tbody">
              ${buildPreviewRowsHtml(selectedOrders)}
            </tbody>
          </table>
        </div>
      </div>
    `;

    const refreshModalOrdersListUi = () => {
      const countTitle = document.getElementById('opti-modal-selected-count-title');
      const commTitle = document.getElementById('opti-modal-communes-count-title');
      const commPills = document.getElementById('opti-modal-communes-pills-wrap');
      const stockBanner = document.getElementById('opti-modal-stock-banner-wrap');
      const previewHeader = document.getElementById('opti-modal-preview-header');
      const tbody = document.getElementById('opti-modal-preview-tbody');

      const newCommunes = computeCommuneStats(selectedOrders);
      if (countTitle) countTitle.textContent = `${selectedOrders.length} pedidos seleccionados`;
      if (commTitle) commTitle.textContent = `${newCommunes.length} comuna(s)`;
      if (commPills) commPills.innerHTML = buildCommunePillsHtml(newCommunes);
      if (stockBanner) stockBanner.innerHTML = buildStockBannerHtml(selectedOrders);
      if (previewHeader) previewHeader.innerHTML = `<i class="ri-list-check-2"></i> Previsualización de Pedidos (${selectedOrders.length})`;
      if (tbody) tbody.innerHTML = buildPreviewRowsHtml(selectedOrders);

      attachModalDynamicOrderHandlers();
    };

    const attachModalDynamicOrderHandlers = () => {
      document.getElementById('btn-opti-modal-remove-alerted')?.addEventListener('click', () => {
        const toRemoveIds = [];
        selectedOrders = selectedOrders.filter(o => {
          const st = stockByOrderId.get(String(o.id));
          if (st && st.severity !== 'none') {
            toRemoveIds.push(String(o.id));
            return false;
          }
          return true;
        });
        toRemoveIds.forEach(idStr => {
          window.toggleAgendasRowSelection(idStr, false);
          const cb = document.querySelector(`.agendas-excel-table tbody .agendas-row-cb[data-order-id="${idStr}"]`);
          if (cb) cb.checked = false;
        });
        if (selectedOrders.length === 0) {
          Swal.close();
          Swal.fire('Sin pedidos para enviar', 'Se quitaron todos los pedidos con alerta de stock.', 'info');
          return;
        }
        refreshModalOrdersListUi();
      });

      document.querySelectorAll('.btn-opti-remove-single-order').forEach(btn => {
        btn.addEventListener('click', () => {
          const idToRemove = String(btn.getAttribute('data-order-id') || '');
          if (!idToRemove) return;
          selectedOrders = selectedOrders.filter(o => String(o.id) !== idToRemove);
          window.toggleAgendasRowSelection(idToRemove, false);
          const cb = document.querySelector(`.agendas-excel-table tbody .agendas-row-cb[data-order-id="${idToRemove}"]`);
          if (cb) cb.checked = false;
          if (selectedOrders.length === 0) {
            Swal.close();
            return;
          }
          refreshModalOrdersListUi();
        });
      });
    };

    const result = await Swal.fire({
      title: '<div style="display: flex; align-items: center; justify-content: center; gap: 0.5rem; font-size: 1.25rem;"><i class="ri-truck-fill" style="color: #4f46e5;"></i> Generar Despacho en Optiroute</div>',
      html: modalHtml,
      width: '880px',
      showCancelButton: true,
      showDenyButton: true,
      confirmButtonText: '<i class="ri-cloud-upload-line"></i> Enviar Directo a Optiroute API',
      denyButtonText: '<i class="ri-file-excel-2-line"></i> Descargar Planilla Excel',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#4f46e5',
      denyButtonColor: '#059669',
      cancelButtonColor: '#64748b',
      focusConfirm: false,
      didOpen: () => {
        const routeInput = document.getElementById('optiroute-route-name-input');
        const updateOpCb = document.getElementById('optiroute-update-operator-cb');
        const opSelect = document.getElementById('optiroute-operator-select');
        const updateStatusCb = document.getElementById('optiroute-update-status-cb');

        if (routeInput) routeInput.addEventListener('input', (e) => { modalConfig.routeName = e.target.value.trim(); });
        if (updateOpCb) {
          updateOpCb.addEventListener('change', (e) => {
            modalConfig.updateOperator = e.target.checked;
            if (opSelect) opSelect.disabled = !e.target.checked;
          });
        }
        if (opSelect) opSelect.addEventListener('change', (e) => { modalConfig.operatorValue = e.target.value; });
        if (updateStatusCb) updateStatusCb.addEventListener('change', (e) => { modalConfig.updateStatus = e.target.checked; });

        attachModalDynamicOrderHandlers();
      }
    });

    if (result.isConfirmed) {
      await window.executeOptirouteApiDispatch(selectedOrders, modalConfig);
    } else if (result.isDenied) {
      await window.executeOptirouteExcelDownload(selectedOrders, modalConfig);
    }
  };

  window.executeOptirouteExcelDownload = async function(selectedOrders, config = {}) {
    if (typeof XLSX === 'undefined') {
      Swal.fire('Error', 'La biblioteca XLSX no está disponible.', 'error');
      return;
    }

    if (!Array.isArray(selectedOrders) || selectedOrders.length === 0) return;

    // Barrera de seguridad: si se invoca sin haber pasado por la validación previa de stock, validar ahora
    if (!config.stockValidationConfirmed) {
      const stockCheck = await window.validateOrdersStockForOptiroute(selectedOrders);
      if (stockCheck && stockCheck.hasAnyAlert) {
        const valRes = await window.showOptirouteStockValidationModal(stockCheck, selectedOrders);
        if (!valRes || valRes.action !== 'proceed' || !valRes.ordersToDispatch || valRes.ordersToDispatch.length === 0) {
          return;
        }
        selectedOrders = valRes.ordersToDispatch;
      }
    }

    try {
      await loadOptirouteMerchantsConfig();
    } catch (eCfg) {
      console.warn('Aviso cargando configuración de comercios para Excel:', eCfg);
    }

    const routeName = (config.routeName || 'Ruta Optiroute').trim();

    // Construir filas para Optiroute con la plantilla y nombres de columnas oficiales
    const rows = selectedOrders.map((rawOrder) => {
      const o = (window.loadedOrders || []).find(lo => String(lo.id) === String(rawOrder.id)) || rawOrder;
      return {
        'nombre': getOptirouteCustomerName(o),
        'dirección': getOptirouteAddress(o),
        'departamento': getOptirouteComplement(o),
        'extra': getOptirouteExtra(o),
        'comuna': getOptirouteCommune(o),
        'correo': getOptirouteEmail(o),
        'teléfono': getOptiroutePhone(o),
        'demanda': '',
        'referencia_pedido': getOptirouteReference(o),
        'proveedor': getOptirouteProveedor(o),
        'habilidades': '',
        'latitud': '',
        'longitud': '',
        'ventana_inicio': '',
        'ventana_termino': '',
        'tiempo_entrega': ''
      };
    });

    const headersOrder = [
      'nombre',
      'dirección',
      'departamento',
      'extra',
      'comuna',
      'correo',
      'teléfono',
      'demanda',
      'referencia_pedido',
      'proveedor',
      'habilidades',
      'latitud',
      'longitud',
      'ventana_inicio',
      'ventana_termino',
      'tiempo_entrega'
    ];

    const ws = XLSX.utils.json_to_sheet(rows, { header: headersOrder });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Ruta_Optiroute');

    const safeRouteName = routeName.replace(/[^a-zA-Z0-9_\-]/g, '_');
    XLSX.writeFile(wb, `Planilla_Optiroute_${safeRouteName}.xlsx`);

    // Actualizar pedidos en WMS si el usuario lo marcó
    const updates = [];
    selectedOrders.forEach(o => {
      updates.push({ orderId: o.id, field: 'estado_ruta_optiroute', value: 'creado' });
      if (config.updateOperator && config.operatorValue) {
        updates.push({ orderId: o.id, field: 'operador', value: config.operatorValue });
      }
      if (config.updateStatus) {
        updates.push({ orderId: o.id, field: 'estado_wms', value: 'En preparación' });
      }
    });

    if (updates.length > 0) {
      await window.batchUpdateAgendasOrders(updates);
    }

    window.clearAgendasSelection();

    Swal.fire({
      icon: 'success',
      title: '¡Planilla Optiroute Descargada!',
      html: `
        <div style="font-size: 0.9rem; text-align: left; padding: 0.5rem;">
          <p style="margin-bottom: 0.5rem;">
            Se descargó el archivo Excel con <strong>${selectedOrders.length}</strong> pedidos formateados para Optiroute.
          </p>
          <p style="margin-bottom: 0.5rem; color: #4f46e5;">
            <i class="ri-file-excel-line"></i> Archivo: <strong>Planilla_Optiroute_${safeRouteName}.xlsx</strong>
          </p>
          <p style="margin-bottom: 0.5rem; color: #1d4ed8;">
            <i class="ri-route-line"></i> Ruta Optiroute: <strong class="excel-badge-opti-creado">creado</strong> (Listo para armar ruta en Optiroute)
          </p>
          ${config.updateOperator ? `<p style="margin-bottom: 0.5rem; color: #0f766e;">
            <i class="ri-user-follow-line"></i> Operador WMS actualizado a: <strong>${escapeHtml(config.operatorValue)}</strong>
          </p>` : ''}
          ${config.updateStatus ? `<p style="margin-bottom: 0.5rem; color: #0284c7;">
            <i class="ri-loader-2-line"></i> Estado WMS actualizado a: <strong>En preparación</strong>
          </p>` : ''}
          <p style="font-size: 0.8rem; color: #64748b; margin-top: 0.8rem;">
            Puedes cargar esta planilla directamente en <a href="https://app.optiroute.cl/" target="_blank" style="color: #4f46e5; font-weight: 600;">app.optiroute.cl</a> en la sección de Carga Masiva.
          </p>
        </div>
      `,
      confirmButtonText: 'Entendido',
      confirmButtonColor: '#4f46e5'
    });
  };

  let cachedRecentOptiOrdersMap = null;

  async function getRecentOptirouteOrdersMap(token) {
    if (cachedRecentOptiOrdersMap) return cachedRecentOptiOrdersMap;
    const map = new Map();
    try {
      const now = new Date();
      now.setDate(now.getDate() - 7);
      const dd = String(now.getDate()).padStart(2, '0');
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const yyyy = now.getFullYear();
      const startDate = `${dd}-${mm}-${yyyy}`;

      let url = `https://app.optiroute.cl/api/v1/integration-service-requests/?per_page=100&creationStartDate=${startDate}`;
      let pages = 0;
      while (url && pages < 5) {
        pages++;
        const resp = await fetch(url, { headers: { 'Authorization': `Token ${token}` } });
        if (!resp.ok) break;
        const data = await resp.json();
        const list = Array.isArray(data) ? data : (data.results || []);
        list.forEach(sr => {
          if (sr && sr.reference && sr.id) {
            map.set(String(sr.reference).trim().toLowerCase(), Number(sr.id));
          }
        });
        url = data.next || null;
      }
    } catch (e) {
      console.warn('Error precargando pedidos recientes de Optiroute:', e);
    }
    cachedRecentOptiOrdersMap = map;
    return map;
  }

  async function findExistingOptirouteServiceRequestId(token, ref) {
    if (!token || !ref) return null;
    const cleanRef = String(ref).trim().toLowerCase();

    // 1. Buscar en el mapa de pedidos recientes por creationStartDate (últimos 7 días)
    const map = await getRecentOptirouteOrdersMap(token);
    if (map && map.has(cleanRef)) {
      return map.get(cleanRef);
    }

    // 2. Buscar por endpoint directo /{ref}/
    try {
      const directResp = await fetch(`https://app.optiroute.cl/api/v1/integration-service-requests/${encodeURIComponent(ref)}/`, {
        headers: { 'Authorization': `Token ${token}` }
      });
      if (directResp.ok) {
        const data = await directResp.json();
        if (data && data.id && Number.isInteger(Number(data.id))) {
          map.set(cleanRef, Number(data.id));
          return Number(data.id);
        }
      }
    } catch (eDirect) {
      console.warn('Aviso buscando pedido por ID directo en Optiroute:', eDirect);
    }

    return null;
  }

  window.executeOptirouteApiDispatch = async function(selectedOrders, config = {}) {
    if (!Array.isArray(selectedOrders) || selectedOrders.length === 0) return;

    // Barrera de seguridad: validar stock antes de empezar a enviar pedidos a Optiroute si no fue validado previamente
    if (!config.stockValidationConfirmed) {
      const stockCheck = await window.validateOrdersStockForOptiroute(selectedOrders);
      if (stockCheck && stockCheck.hasAnyAlert) {
        const valRes = await window.showOptirouteStockValidationModal(stockCheck, selectedOrders);
        if (!valRes || valRes.action !== 'proceed' || !valRes.ordersToDispatch || valRes.ordersToDispatch.length === 0) {
          return;
        }
        selectedOrders = valRes.ordersToDispatch;
      }
    }

    cachedRecentOptiOrdersMap = null;
    // 1. Mostrar progreso inicial
    Swal.fire({
      title: 'Conectando con Optiroute...',
      html: `
        <div style="padding: 0.5rem 0;">
          <div id="optiroute-progress-label" style="font-size: 0.85rem; font-weight: 600; color: #334155; margin-bottom: 0.5rem;">
            Obteniendo credenciales y configuración...
          </div>
          <div style="width: 100%; background: #e2e8f0; border-radius: 99px; height: 10px; overflow: hidden; margin-bottom: 0.5rem;">
            <div id="optiroute-progress-bar" style="width: 5%; height: 100%; background: #4f46e5; transition: width 0.2s ease;"></div>
          </div>
          <div id="optiroute-progress-count" style="font-size: 0.8rem; color: #64748b;">
            Iniciando proceso...
          </div>
        </div>
      `,
      allowOutsideClick: false,
      allowEscapeKey: false,
      showConfirmButton: false,
      didOpen: () => {
        Swal.showLoading();
      }
    });

    const progressBar = document.getElementById('optiroute-progress-bar');
    const progressLabel = document.getElementById('optiroute-progress-label');
    const progressCount = document.getElementById('optiroute-progress-count');

    // 2. Obtener Token y cargar mapeos de proveedores (incluyendo sincronización en vivo con /api/v1/stores/)
    let token = null;
    try {
      token = await getOptirouteToken();
      await loadOptirouteMerchantsConfig();
      if (token) {
        await syncOptirouteSuppliersFromApi({ token, silent: true });
      }
    } catch (errToken) {
      console.error('Error fetching Optiroute token/config:', errToken);
    }

    if (!token) {
      Swal.fire({
        icon: 'error',
        title: 'Token no disponible',
        html: `
          <p>No se pudo obtener el token de autorización de Optiroute desde <code>merchant_integrations</code>.</p>
          <p style="font-size: 0.85rem; color: #64748b; margin-top: 0.5rem;">
            Puedes utilizar la opción <strong>Descargar Planilla Excel</strong> para cargar los pedidos manualmente en Optiroute, o activar la integración en el WMS.
          </p>
        `,
        confirmButtonText: 'Entendido',
        confirmButtonColor: '#4f46e5'
      });
      return;
    }

    // 3. Crear o buscar el Plan de Rutas en Optiroute ANTES de procesar los pedidos
    let targetRoutePlanId = null;
    const routeName = (config.routeName || '').trim();

    if (routeName) {
      if (progressLabel) progressLabel.textContent = `Preparando Plan de Rutas "${routeName}" en Optiroute...`;
      if (progressBar) progressBar.style.width = '12%';

      try {
        const getRpResp = await fetch('https://app.optiroute.cl/api/v1/route-plans/?per_page=100', {
          headers: { 'Authorization': `Token ${token}` }
        });
        if (getRpResp.ok) {
          const rpData = await getRpResp.json();
          const list = rpData.results || rpData || [];
          const match = Array.isArray(list) && list.find(rp => rp.name && rp.name.trim().toLowerCase() === routeName.toLowerCase());
          if (match && match.id) {
            targetRoutePlanId = match.id;
          }
        }
      } catch (e) {
        console.warn('Error consultando planes de rutas existentes:', e);
      }

      // Si no existe, crear el plan de rutas
      if (!targetRoutePlanId) {
        try {
          const now = new Date();
          const yyyy = now.getFullYear();
          const mm = String(now.getMonth() + 1).padStart(2, '0');
          const dd = String(now.getDate()).padStart(2, '0');
          const departureIso = `${yyyy}-${mm}-${dd}T08:00:00-03:00`;
          const finishIso = `${yyyy}-${mm}-${dd}T20:00:00-03:00`;

          const createRpResp = await fetch('https://app.optiroute.cl/api/v1/route-plans/', {
            method: 'POST',
            headers: {
              'Authorization': `Token ${token}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              name: routeName,
              departure_datetime: departureIso,
              finish_datetime: finishIso
            })
          });

          if (createRpResp.ok) {
            const newRp = await createRpResp.json();
            if (newRp && newRp.id) {
              targetRoutePlanId = newRp.id;
              console.log(`✅ Plan de rutas "${routeName}" creado en Optiroute (ID #${targetRoutePlanId})`);
            }
          } else {
            console.warn('Aviso al crear plan de rutas:', await createRpResp.text());
          }
        } catch (errCreateRp) {
          console.warn('Excepción al crear plan de rutas:', errCreateRp);
        }
      }
    }

    // 4. Crear o actualizar cada pedido en Optiroute asociándolo al plan y proveedor
    const total = selectedOrders.length;
    const createdServiceRequestIds = [];
    const errors = [];
    let successCount = 0;

    for (let i = 0; i < total; i++) {
      const rawOrder = selectedOrders[i];
      const o = (window.loadedOrders || []).find(lo => String(lo.id) === String(rawOrder.id)) || rawOrder;
      const ref = getOptirouteReference(o);
      const provName = getOptirouteProveedorForComercio(o.comercio);
      const suppId = getOptirouteSupplierId(provName || o.comercio);
      
      if (progressLabel) progressLabel.textContent = `Enviando pedido ${ref} (${i + 1}/${total})...`;
      if (progressCount) progressCount.textContent = `Procesando ${i + 1} de ${total} pedidos (${Math.round(((i + 1) / total) * 100)}%)`;
      if (progressBar) progressBar.style.width = `${15 + Math.round(((i + 1) / total) * 65)}%`;

      const extraDetails = getOptirouteExtra(o) || '';

      const payload = {
        reference: ref,
        customer: {
          name: getOptirouteCustomerName(o) || 'Cliente',
          phone_number: getOptiroutePhone(o),
          email: getOptirouteEmail(o)
        },
        address: {
          address_string: getOptirouteAddress(o),
          commune_string: getOptirouteCommune(o),
          apartment_number: getOptirouteComplement(o),
          address_more_info: extraDetails
        }
      };

      const effectiveProv = provName || o.comercio || 'STOCKA';
      payload.supplier = {
        name: effectiveProv
      };
      if (suppId) {
        payload.supplier.id = suppId;
      }

      try {
        const resp = await fetch('https://app.optiroute.cl/api/v1/integration-service-requests/', {
          method: 'POST',
          headers: {
            'Authorization': `Token ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload)
        });

        if (resp.ok) {
          const data = await resp.json();
          if (data && data.id) {
            createdServiceRequestIds.push(data.id);
            // La API de Optiroute valida el proveedor en POST pero no asigna la clave foránea en create().
            // Al hacer un PATCH inmediato con { supplier: { id: suppId } }, Optiroute sí persiste el proveedor correctamente.
            if (suppId) {
              try {
                await fetch(`https://app.optiroute.cl/api/v1/integration-service-requests/${data.id}/`, {
                  method: 'PATCH',
                  headers: {
                    'Authorization': `Token ${token}`,
                    'Content-Type': 'application/json'
                  },
                  body: JSON.stringify({
                    supplier: { id: suppId }
                  })
                });
              } catch (ePatchSupp) {
                console.warn(`Aviso vinculando proveedor a pedido #${data.id} en Optiroute:`, ePatchSupp);
              }
            }
          }
          successCount++;
        } else {
          const errJson = await resp.json().catch(() => null);
          const errStr = JSON.stringify(errJson || '');
          const isDuplicateRef = errStr.includes('Ya existe una solicitud de servicio') || errStr.includes('already exists');

          if (isDuplicateRef) {
            // El pedido ya existe en Optiroute (por ejemplo, de una ruta anterior que fue borrada).
            // Recuperamos su ID real en Optiroute y lo reutilizamos para vincularlo a la nueva ruta
            if (progressLabel) progressLabel.textContent = `Pedido ${ref} ya existe en Optiroute. Reutilizando para "${routeName || 'nueva ruta'}"...`;
            const existingId = await findExistingOptirouteServiceRequestId(token, ref);
            if (existingId) {
              createdServiceRequestIds.push(existingId);
              successCount++;
              try {
                const patchPayload = { ...payload };
                if (suppId) {
                  patchPayload.supplier = { id: suppId };
                }
                const patchResp = await fetch(`https://app.optiroute.cl/api/v1/integration-service-requests/${existingId}/`, {
                  method: 'PATCH',
                  headers: {
                    'Authorization': `Token ${token}`,
                    'Content-Type': 'application/json'
                  },
                  body: JSON.stringify(patchPayload)
                });
                if (!patchResp.ok) {
                  console.warn(`Aviso al actualizar pedido ${existingId} en Optiroute:`, await patchResp.text());
                }
              } catch (ePatch) {
                console.warn('Error en PATCH de pedido existente:', ePatch);
              }
            } else {
              errors.push({ ref, error: 'Ya existe en Optiroute pero no se pudo recuperar su ID numérico para vincularlo a la nueva ruta.' });
            }
          } else {
            const errMsg = errJson ? JSON.stringify(errJson) : `HTTP ${resp.status}`;
            console.warn(`Error enviando pedido ${ref} a Optiroute:`, errMsg);
            errors.push({ ref, error: errMsg });
          }
        }
      } catch (errFetch) {
        console.error(`Excepción enviando pedido ${ref} a Optiroute:`, errFetch);
        errors.push({ ref, error: errFetch.message });
      }
    }

    // 5. Vincular masivamente los pedidos al Plan de Rutas en Optiroute
    if (targetRoutePlanId && createdServiceRequestIds.length > 0) {
      if (progressLabel) progressLabel.textContent = `Asegurando ${createdServiceRequestIds.length} pedidos en el Plan de Rutas...`;
      if (progressBar) progressBar.style.width = '88%';

      console.log(`🔗 Vinculando ${createdServiceRequestIds.length} pedidos al plan #${targetRoutePlanId} en Optiroute:`, createdServiceRequestIds);

      // Endpoint oficial documentado: POST /api/v1/route-plans/{id}/add_service_requests
      try {
        const respAddNoSlash = await fetch(`https://app.optiroute.cl/api/v1/route-plans/${targetRoutePlanId}/add_service_requests`, {
          method: 'POST',
          headers: {
            'Authorization': `Token ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            service_requests: createdServiceRequestIds
          })
        });
        console.log('Optiroute add_service_requests (sin slash):', respAddNoSlash.status);
      } catch (eAddNoSlash) {
        console.warn('Error en add_service_requests (sin slash):', eAddNoSlash);
      }

      // Con slash: POST /api/v1/route-plans/{id}/add_service_requests/
      try {
        const respAddSlash = await fetch(`https://app.optiroute.cl/api/v1/route-plans/${targetRoutePlanId}/add_service_requests/`, {
          method: 'POST',
          headers: {
            'Authorization': `Token ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            service_requests: createdServiceRequestIds
          })
        });
        console.log('Optiroute add_service_requests/ (con slash):', respAddSlash.status);
      } catch (eAddSlash) {
        console.warn('Error en add_service_requests/ (con slash):', eAddSlash);
      }

      // Endpoint con guión: POST /api/v1/route-plans/{id}/add-service-requests/
      try {
        const respAddHyphen = await fetch(`https://app.optiroute.cl/api/v1/route-plans/${targetRoutePlanId}/add-service-requests/`, {
          method: 'POST',
          headers: {
            'Authorization': `Token ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            service_requests: createdServiceRequestIds
          })
        });
        console.log('Optiroute add-service-requests/ (con guión):', respAddHyphen.status);
      } catch (eAddHyphen) {
        console.warn('Error en add-service-requests/ (con guión):', eAddHyphen);
      }

      // PATCH directo a route-plans/{id}/
      try {
        const respPatch = await fetch(`https://app.optiroute.cl/api/v1/route-plans/${targetRoutePlanId}/`, {
          method: 'PATCH',
          headers: {
            'Authorization': `Token ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            service_requests: createdServiceRequestIds
          })
        });
        console.log('Optiroute PATCH route-plans/:', respPatch.status);
      } catch (ePatch) {
        console.warn('Error en PATCH route-plans/:', ePatch);
      }
    }

    // 6. Actualizar pedidos en base de datos WMS
    if (progressLabel) progressLabel.textContent = 'Actualizando pedidos en WMS STOCKA...';
    if (progressBar) progressBar.style.width = '96%';

    const updates = [];
    selectedOrders.forEach(o => {
      const orderRef = String(o.external_order_number || o.numero_orden || o.id);
      const hadError = errors.some(e => String(e.ref) === orderRef);
      if (!hadError) {
        updates.push({ orderId: o.id, field: 'estado_ruta_optiroute', value: 'creado' });
        // Asegurar que estos pedidos no queden con marcas de ruta activa confirmada
        const rawRef = String(o.external_order_number || o.numero_orden || o.id).trim();
        const lowRef = rawRef.toLowerCase();
        const altRef = lowRef.startsWith('#') ? lowRef.substring(1) : ('#' + lowRef);
        if (window.optirouteActiveAssignedRefs) {
          window.optirouteActiveAssignedRefs.delete(lowRef);
          window.optirouteActiveAssignedRefs.delete(altRef);
        }
        if (window.optirouteActiveAssignedMap) {
          window.optirouteActiveAssignedMap.delete(lowRef);
          window.optirouteActiveAssignedMap.delete(altRef);
        }
        if (window.optirouteOrdersStatusCache) {
          window.optirouteOrdersStatusCache.set(lowRef, 'creado');
          window.optirouteOrdersStatusCache.set(altRef, 'creado');
        }
        o.estado_ruta_optiroute = 'creado';
        delete o._wmsTags;
      }
      if (config.updateOperator && config.operatorValue) {
        updates.push({ orderId: o.id, field: 'operador', value: config.operatorValue });
        o.operador = config.operatorValue;
      }
      if (config.updateStatus) {
        updates.push({ orderId: o.id, field: 'estado_wms', value: 'En preparación' });
        o.estado_wms = 'En preparación';
      }
    });

    if (updates.length > 0) {
      try {
        await window.batchUpdateAgendasOrders(updates);
      } catch (errBatch) {
        console.warn('Error al actualizar pedidos en base de datos:', errBatch);
      }
    }

    // Persistir limpieza en localStorage
    try {
      if (window.optirouteActiveAssignedRefs) {
        localStorage.setItem('wms_optiroute_active_assigned_refs', JSON.stringify(Array.from(window.optirouteActiveAssignedRefs)));
      }
      if (window.optirouteActiveAssignedMap) {
        const mapObj = {};
        for (const [k, v] of window.optirouteActiveAssignedMap.entries()) {
          mapObj[k] = v;
        }
        localStorage.setItem('wms_optiroute_active_assigned_map', JSON.stringify(mapObj));
      }
    } catch (eLs) {}

    // Limpiar caché de tags para que desaparezcan tags no confirmados
    if (typeof window.clearWmsTagsCache === 'function') {
      window.clearWmsTagsCache();
    }
    if (typeof window.updateOrderTagFilterOptions === 'function') {
      window.updateOrderTagFilterOptions();
    }
    if (typeof window.applyAgendasFilters === 'function') {
      window.applyAgendasFilters();
    } else if (typeof renderGrid === 'function') {
      renderGrid();
    }

    // Re-sincronizar referencias activas reales con la API de Optiroute en segundo plano
    if (typeof window.loadOptirouteActiveAssignedRefs === 'function') {
      window.loadOptirouteActiveAssignedRefs({ silent: true }).catch(err => {
        console.warn('[Optiroute] Aviso recargando rutas activas:', err);
      });
    }

    if (progressBar) progressBar.style.width = '100%';

    // 7. Limpiar selección y mostrar resumen final con guía interactiva
    window.clearAgendasSelection();

    if (successCount === 0 && errors.length > 0) {
      Swal.fire({
        icon: 'error',
        title: 'Error al enviar a Optiroute',
        html: `
          <p>No se pudo enviar ninguno de los pedidos seleccionados a Optiroute API.</p>
          <div style="max-height: 150px; overflow-y: auto; text-align: left; background: #fee2e2; padding: 0.5rem; border-radius: 6px; font-size: 0.78rem; margin-top: 0.5rem;">
            ${errors.map(e => `<div><strong>${escapeHtml(e.ref)}:</strong> ${escapeHtml(e.error)}</div>`).join('')}
          </div>
          <p style="margin-top: 0.5rem; font-size: 0.8rem; color: #64748b;">
            Puedes utilizar la opción <strong>Descargar Planilla Excel</strong> para no detener tu operación.
          </p>
        `,
        confirmButtonText: 'Entendido',
        confirmButtonColor: '#ef4444'
      });
      return;
    }

    Swal.fire({
      icon: errors.length > 0 ? 'warning' : 'success',
      title: errors.length > 0 ? 'Envío completado con advertencias' : '¡Despacho a Optiroute exitoso!',
      html: `
        <div style="font-size: 0.9rem; text-align: left; padding: 0.5rem;">
          <p style="margin-bottom: 0.5rem;">
            Se sincronizaron <strong>${successCount}</strong> de <strong>${total}</strong> pedidos correctamente en Optiroute API.
          </p>
          <p style="margin-bottom: 0.5rem; color: #1d4ed8;">
            <i class="ri-route-line"></i> Ruta Optiroute: <strong class="excel-badge-opti-creado">creado</strong> (Listo para optimizar)
          </p>
          ${targetRoutePlanId ? `
            <p style="margin-bottom: 0.5rem; color: #4f46e5;">
              <i class="ri-route-line"></i> Plan de Rutas: <strong>${escapeHtml(routeName)}</strong> (ID #${targetRoutePlanId})
            </p>
          ` : ''}
          ${config.updateOperator ? `
            <p style="margin-bottom: 0.5rem; color: #0f766e;">
              <i class="ri-user-follow-line"></i> Operador WMS asignado: <strong>${escapeHtml(config.operatorValue)}</strong>
            </p>
          ` : ''}
          ${config.updateStatus ? `
            <p style="margin-bottom: 0.5rem; color: #0284c7;">
              <i class="ri-loader-2-line"></i> Estado WMS actualizado a: <strong>En preparación</strong>
            </p>
          ` : ''}
          <div style="margin-top: 0.75rem; padding: 0.65rem 0.85rem; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; font-size: 0.8rem; color: #166534; line-height: 1.45;">
            <strong style="display: block; margin-bottom: 0.2rem;"><i class="ri-lightbulb-line"></i> ¿Cómo ver y armar la ruta en Optiroute?</strong>
            Tus pedidos ya están cargados en Optiroute. Al abrir tu plan de rutas en Optiroute:
            <ul style="margin: 0.35rem 0 0 1.1rem; padding: 0;">
              <li>Si los pedidos están pre-cargados, pulsa <strong>"Optimizar"</strong> para calcular los trayectos.</li>
              <li>Si el plan aparece inicialmente en blanco esperando confirmación, haz clic en el botón superior <strong>[Desde Pedidos]</strong>, selecciona los pedidos ingresados y haz clic en <strong>"Agregar"</strong>.</li>
            </ul>
          </div>
          ${errors.length > 0 ? `
            <div style="margin-top: 0.6rem; padding: 0.4rem; background: #fffbeb; border: 1px solid #fef3c7; border-radius: 6px; font-size: 0.78rem; color: #b45309;">
              <strong>${errors.length} pedido(s) con error:</strong>
              ${errors.slice(0, 5).map(e => `<div>#${escapeHtml(e.ref)}: ${escapeHtml(e.error)}</div>`).join('')}
              ${errors.length > 5 ? `<div>... y ${errors.length - 5} más</div>` : ''}
            </div>
          ` : ''}
          <div style="margin-top: 1.25rem; text-align: center;">
            <a href="https://app.optiroute.cl/" target="_blank" class="btn btn-primary" style="text-decoration: none; display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.45rem 1.1rem; font-weight: 700;">
              <i class="ri-external-link-line"></i> Abrir Optiroute para Optimizar Ruta
            </a>
          </div>
        </div>
      `,
      confirmButtonText: 'Aceptar',
      confirmButtonColor: '#4f46e5'
    });
  };

  // ==========================================================================
  // 13.b Sincronización en Tiempo Real de Estados de Ruta desde Optiroute API
  // ==========================================================================
  window.syncAgendasWithOptiroute = async function() {
    const btn = document.getElementById('btn-agendas-sync-optiroute');
    let origHtml = '';
    if (btn) {
      origHtml = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Sincronizando...';
    }

    try {
      const token = await getOptirouteToken();
      if (!token) {
        Swal.fire('Error', 'No se encontró el token de autorización de Optiroute.', 'error');
        return;
      }

      const Toast = Swal.mixin({
        toast: true,
        position: 'top-end',
        showConfirmButton: false,
        timer: 2500,
        timerProgressBar: true
      });
      Toast.fire({
        icon: 'info',
        title: 'Consultando estados y asignaciones en Optiroute...'
      });

      // Sincronizar referencias asignadas a RUTAS ACTIVAS directamente desde Optiroute API
      try {
        await window.loadOptirouteActiveAssignedRefs({ silent: false });
      } catch (eActive) {
        console.warn('Aviso cargando rutas activas:', eActive);
      }

      // Consultar pedidos recientes en Optiroute (últimos 7 días)
      const now = new Date();
      now.setDate(now.getDate() - 7);
      const dd = String(now.getDate()).padStart(2, '0');
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const yyyy = now.getFullYear();
      const startDate = `${dd}-${mm}-${yyyy}`;

      let url = `https://app.optiroute.cl/api/v1/integration-service-requests/?per_page=100&creationStartDate=${startDate}`;
      const optiMap = new Map();
      let pageCount = 0;

      while (url && pageCount < 3) {
        pageCount++;
        const resp = await fetch(url, { headers: { 'Authorization': `Token ${token}` } });
        if (!resp.ok) break;
        const data = await resp.json();
        const results = data.results || data || [];

        results.forEach(item => {
          if (!item.reference) return;
          const refKey = String(item.reference).trim().toLowerCase();
          const rawSt = String(item.status || '').toUpperCase().trim();
          const rawDriver = item.assigned_driver || item.driver || item.waypoint?.route_driver || null;
          const hasDriver = Boolean(
            rawDriver && (rawDriver.name || rawDriver.first_name || rawDriver.id)
          );

          let derivedStatus = 'creado';
          if (['SKIPPED', 'CANCELLED', 'DELETED', 'RECHAZADO', '-4', '-1'].includes(rawSt)) {
            derivedStatus = 'descartado';
          } else if (hasDriver || ['ONROUTE', 'ONGOING', 'ARRIVED', 'DELIVERED', 'COMPLETED', '6', '2', '3'].includes(rawSt)) {
            derivedStatus = 'confirmado';
          } else if (item.route_plan && (!item.waypoint || !hasDriver)) {
            // Solo marcar como descartado si el plan ya fue finalizado/cerrado o fue saltado
            const planSt = Number(item.route_plan?.status);
            if (planSt === 2 || planSt === -1 || rawSt.includes('SKIPPED')) {
              derivedStatus = 'descartado';
            } else {
              derivedStatus = 'creado';
            }
          }

          optiMap.set(refKey, {
            status: derivedStatus,
            driverName: item.assigned_driver?.name || null,
            vehicleName: item.assigned_vehicle?.name || null,
            planName: item.route_plan?.name || null
          });

          // Actualizar caché de estados
          if (window.optirouteOrdersStatusCache) {
            window.optirouteOrdersStatusCache.set(refKey, derivedStatus);
          }
        });

        url = data.next || null;
      }

      // Cruzar con window.loadedOrders y preparar actualizaciones
      const loaded = window.loadedOrders || [];
      const updates = [];
      let confCount = 0;
      let descCount = 0;
      let creadCount = 0;

      loaded.forEach(order => {
        const ref = String(order.external_order_number || order.numero_orden || order.numero_pedido || '').trim().toLowerCase();
        const refCandidates = typeof window.getOptirouteOrderRefCandidates === 'function'
          ? window.getOptirouteOrderRefCandidates(order)
          : (ref ? [ref] : []);
        const isConfirmadoEnRutaActiva = typeof window.isOrderOptirouteConfirmado === 'function' 
          ? window.isOrderOptirouteConfirmado(order) 
          : (window.optirouteActiveAssignedRefs && refCandidates.some(k => window.optirouteActiveAssignedRefs.has(k)));
        const matchedOptiRef = refCandidates.find(k => optiMap.has(k));

        delete order._wmsTags;

        if (isConfirmadoEnRutaActiva) {
          const currentStatus = String(order.estado_ruta_optiroute || '').trim().toLowerCase();
          if (currentStatus !== 'confirmado') {
            updates.push({
              orderId: order.id,
              field: 'estado_ruta_optiroute',
              value: 'confirmado'
            });
            order.estado_ruta_optiroute = 'confirmado';
          }
          confCount++;
        } else if (matchedOptiRef) {
          const optiInfo = optiMap.get(matchedOptiRef);
          // Si Optiroute devuelve 'confirmado' pero NO pertenece a una ruta activa, tratar como 'creado'
          const targetStatus = optiInfo.status === 'confirmado' ? 'creado' : optiInfo.status;
          const currentStatus = String(order.estado_ruta_optiroute || '').trim().toLowerCase();
          
          if (targetStatus !== currentStatus && targetStatus) {
            updates.push({
              orderId: order.id,
              field: 'estado_ruta_optiroute',
              value: targetStatus
            });
            order.estado_ruta_optiroute = targetStatus;
          }

          if (targetStatus === 'descartado') descCount++;
          else creadCount++;
        } else {
          // Si el pedido estaba marcado como 'confirmado' pero ya no está en ninguna ruta activa de Optiroute
          const currentStatus = String(order.estado_ruta_optiroute || '').trim().toLowerCase();
          if (currentStatus === 'confirmado') {
            updates.push({
              orderId: order.id,
              field: 'estado_ruta_optiroute',
              value: 'descartado'
            });
            order.estado_ruta_optiroute = 'descartado';
            descCount++;
          }
        }
      });

      // Guardar cambios en Supabase en lote
      if (updates.length > 0) {
        try {
          await window.batchUpdateAgendasOrders(updates);
        } catch (eUpd) {
          console.warn('Aviso guardando estado_ruta_optiroute en Supabase:', eUpd);
        }
      }

      // Re-renderizar la cuadrícula y Torre de Control
      if (typeof window.clearWmsTagsCache === 'function') {
        window.clearWmsTagsCache();
      }
      if (typeof window.updateOrderTagFilterOptions === 'function') {
        window.updateOrderTagFilterOptions();
      }
      if (typeof window.applyAgendasFiltersAndRender === 'function') {
        window.applyAgendasFiltersAndRender();
      }
      if (typeof window.applyWmsFiltersAndRender === 'function') {
        window.applyWmsFiltersAndRender();
      } else if (typeof window.renderOrdersTable === 'function') {
        window.renderOrdersTable();
      }

      Swal.fire({
        icon: 'success',
        title: 'Sincronización con Optiroute',
        html: `
          <div style="text-align: left; font-size: 0.88rem; padding: 0.25rem;">
            <p style="margin-bottom: 0.65rem;">Se sincronizaron los estados de ruta y asignaciones en tiempo real:</p>
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 0.65rem 0.85rem; margin-bottom: 0.75rem;">
              <div style="margin-bottom: 0.35rem; color: #16a34a; font-weight: 600;">
                <i class="ri-checkbox-circle-fill"></i> <strong>${confCount} Asignados en Rutas Activas</strong> <span style="font-size: 0.75rem; color: #64748b; font-weight: normal;">(móvil y conductor en ruta activa)</span>
              </div>
              <div style="margin-bottom: 0.35rem; color: #dc2626; font-weight: 600;">
                <i class="ri-close-circle-fill"></i> <strong>${descCount} Descartados</strong> <span style="font-size: 0.75rem; color: #64748b; font-weight: normal;">(fuera de ruta o rechazados)</span>
              </div>
              <div style="color: #4f46e5; font-weight: 600;">
                <i class="ri-route-line"></i> <strong>${creadCount} Creados</strong> <span style="font-size: 0.75rem; color: #64748b; font-weight: normal;">(en preparación)</span>
              </div>
            </div>
            ${updates.length > 0 
              ? `<p style="font-size: 0.8rem; color: #0f766e; margin: 0;"><strong>${updates.length}</strong> pedido(s) cambiaron de estado y fueron guardados en el WMS.</p>` 
              : '<p style="font-size: 0.8rem; color: #64748b; margin: 0;">Todos los pedidos en pantalla ya estaban sincronizados con Optiroute.</p>'}
          </div>
        `,
        confirmButtonColor: '#4f46e5'
      });

    } catch (err) {
      console.error('Error sincronizando con Optiroute:', err);
      Swal.fire('Error al sincronizar', err.message || 'No se pudo sincronizar con Optiroute.', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    }
  };

  // ==========================================================================
  // 14. Eventos Globales de Teclado (Navegación, Copiar, Pegar)
  // ==========================================================================
  document.addEventListener('keydown', (e) => {
    // Si no estamos en la pestaña de agendas, omitir
    const agendasContainer = document.getElementById('subview-agendas-grid');
    if (!agendasContainer || agendasContainer.style.display === 'none') return;

    // Atajo Copiar (Ctrl+C / Cmd+C)
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      handleGridCopy(e);
      return;
    }

    // Atajo Pegar (Ctrl+V / Cmd+V)
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      handleGridPaste(e);
      return;
    }

    // Navegación con teclado en la grilla
    const active = window.agendasGridState.activeCell;
    if (!active) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;

    const visibleOrders = window.agendasGridState.filteredOrders;
    const maxRows = visibleOrders.length;
    const currentColIndex = COLUMN_DEFS.findIndex(c => c.key === active.colKey);

    let nextRow = active.rowIndex;
    let nextCol = currentColIndex;

    if (e.key === 'Escape') {
      closeCellDropdown();
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      nextRow = Math.min(maxRows - 1, active.rowIndex + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      nextRow = Math.max(0, active.rowIndex - 1);
    } else if (e.key === 'ArrowRight' || e.key === 'Tab') {
      e.preventDefault();
      nextCol = (currentColIndex + 1) % COLUMN_DEFS.length;
      if (e.key === 'Tab' && nextCol === 0) {
        nextRow = Math.min(maxRows - 1, active.rowIndex + 1);
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      nextCol = Math.max(0, currentColIndex - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (COLUMN_DEFS[currentColIndex]?.editable) {
        openCellDropdown(active.element);
      } else {
        nextRow = Math.min(maxRows - 1, active.rowIndex + 1);
      }
    }

    if (nextRow !== active.rowIndex || nextCol !== currentColIndex) {
      closeCellDropdown();
      const nextColKey = COLUMN_DEFS[nextCol].key;
      const targetCell = document.querySelector(`.excel-cell[data-row-index="${nextRow}"][data-col-key="${nextColKey}"]`);
      if (targetCell) {
        setActiveCell(targetCell);
        targetCell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  });

})();
