import './demo.js';

// URL y Anon Key proporcionadas por el usuario
const SUPABASE_URL = 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVqdGpmYXVjbnhiaWtyd2p3d2R1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk4MzExODUsImV4cCI6MjA5NTQwNzE4NX0.cnuyxOpbqr-182Q3MJFJu0prtFSvwk1RgbiVBhjYUak';

// Protección contra QuotaExceededError en localStorage (evita que GoTrueClient caiga a RAM y pierda sesión al navegar)
const AUTH_PROTECTED_LS_KEYS = new Set([
  'sb-ejtjfaucnxbikrwjwwdu-auth-token',
  'sb-ejtjfaucnxbikrwjwwdu-auth-token-code-verifier',
  'sb-ejtjfaucnxbikrwjwwdu-auth-token-user',
  'stocka-theme',
  'sidebar-collapsed'
]);

function purgeBulkyLocalStorageCaches(aggressive = false) {
  try {
    if (typeof localStorage === 'undefined') return;
    const entries = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || AUTH_PROTECTED_LS_KEYS.has(k) || k.startsWith('sb-ejtjfaucnxbikrwjwwdu-auth-token')) continue;
      const v = localStorage.getItem(k) || '';
      entries.push({ key: k, size: v.length });
    }
    // Ordenar de mayor a menor tamaño para liberar cuota rápidamente
    entries.sort((a, b) => b.size - a.size);

    let freedBytes = 0;
    for (const item of entries) {
      const isKnownCache =
        item.size > 16384 ||
        item.key.includes('cache') ||
        item.key.includes('snapshot') ||
        item.key.includes('billing') ||
        item.key.includes('optiroute') ||
        item.key.includes('cobertura') ||
        item.key.startsWith('wms_dec_printed_') ||
        item.key.startsWith('wms_news_read_') ||
        item.key.startsWith('wms_feature_popups') ||
        item.key.startsWith('stocka_wms_quote_leads') ||
        item.key === 'sb-wms-admin-session-backup' ||
        item.key === 'wms_admin_profile_v1';

      if (aggressive || isKnownCache) {
        localStorage.removeItem(item.key);
        freedBytes += item.size;
        if (!aggressive && freedBytes >= 1024 * 1024) break; // Al menos 1 MB liberado
      }
    }
    if (freedBytes > 0) {
      console.warn(`[WMS Auth Storage] Cuota localStorage saturada; se liberaron ~${Math.round(freedBytes / 1024)} KB de cachés antiguos.`);
    }
  } catch (err) {
    console.warn('[WMS Auth Storage] Error limpiando localStorage:', err);
  }
}

function ensureLocalStorageWritable() {
  const probeKey = '__stocka_ls_probe__';
  try {
    localStorage.setItem(probeKey, '1');
    localStorage.removeItem(probeKey);
    return true;
  } catch (_) {
    purgeBulkyLocalStorageCaches(false);
    try {
      localStorage.setItem(probeKey, '1');
      localStorage.removeItem(probeKey);
      return true;
    } catch (__) {
      purgeBulkyLocalStorageCaches(true);
      try {
        localStorage.setItem(probeKey, '1');
        localStorage.removeItem(probeKey);
        return true;
      } catch (___) {
        return false;
      }
    }
  }
}

ensureLocalStorageWritable();

// Adaptador resiliente: persiste en localStorage con auto-liberación de cuota y respaldo en sessionStorage
const resilientAuthStorage = {
  getItem(key) {
    try {
      const val = localStorage.getItem(key);
      if (val !== null) return val;
    } catch (_) {}
    try {
      return sessionStorage.getItem(key);
    } catch (_) {
      return null;
    }
  },
  setItem(key, value) {
    let savedToLocal = false;
    try {
      localStorage.setItem(key, value);
      savedToLocal = true;
    } catch (_) {
      purgeBulkyLocalStorageCaches(false);
      try {
        localStorage.setItem(key, value);
        savedToLocal = true;
      } catch (__) {
        purgeBulkyLocalStorageCaches(true);
        try {
          localStorage.setItem(key, value);
          savedToLocal = true;
        } catch (___) {}
      }
    }
    try {
      if (!savedToLocal) {
        sessionStorage.setItem(key, value);
      } else {
        sessionStorage.removeItem(key);
      }
    } catch (_) {}
  },
  removeItem(key) {
    try { localStorage.removeItem(key); } catch (_) {}
    try { sessionStorage.removeItem(key); } catch (_) {}
  }
};

// Inicializar cliente Supabase real con almacenamiento resiliente
const actualSupabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storage: resilientAuthStorage,
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true
  }
});

// Obtener el ID del usuario actual de la sesión (real o mock)
window.getDemoUserId = function() {
  const mode = sessionStorage.getItem('wms_demo_mode') === 'true';
  if (!mode) return null;
  const sessionJson = sessionStorage.getItem('sb-ejtjfaucnxbikrwjwwdu-auth-token');
  if (sessionJson) {
    try {
      const session = JSON.parse(sessionJson);
      if (session?.user?.id) return session.user.id;
    } catch(e) {}
  }
  return 'demo-user-uuid-12345'; // fallback
};

// Clase MockQueryBuilder para emular la base de datos Supabase en memoria/sessionStorage
class MockQueryBuilder {
  constructor(tableName, data) {
    this.tableName = tableName;
    this.data = data;
    this.filters = [];
    this.orderByField = null;
    this.orderAscending = true;
    this.limitCount = null;
    this.offsetCount = null;
    this.isSingle = false;
    this.isMaybeSingle = false;
  }

  select(selectStr) {
    return this;
  }

  eq(column, value) {
    this.filters.push(item => {
      if (column.includes('.')) {
        const parts = column.split('.');
        const val = item[parts[0]] ? item[parts[0]][parts[1]] : undefined;
        return String(val) === String(value);
      }
      return String(item[column]) === String(value);
    });
    return this;
  }

  neq(column, value) {
    this.filters.push(item => String(item[column]) !== String(value));
    return this;
  }

  gte(column, value) {
    this.filters.push(item => item[column] >= value);
    return this;
  }

  gt(column, value) {
    this.filters.push(item => item[column] > value);
    return this;
  }

  lte(column, value) {
    this.filters.push(item => item[column] <= value);
    return this;
  }

  lt(column, value) {
    this.filters.push(item => item[column] < value);
    return this;
  }

  in(column, values) {
    this.filters.push(item => {
      if (column.includes('.')) {
        const parts = column.split('.');
        const val = item[parts[0]] ? item[parts[0]][parts[1]] : undefined;
        return values.includes(val);
      }
      return values.includes(item[column]);
    });
    return this;
  }

  ilike(column, pattern) {
    this.filters.push(item => {
      const val = String(item[column] || '').toLowerCase();
      const pat = String(pattern || '').toLowerCase();
      if (pat.startsWith('%') && pat.endsWith('%')) {
        return val.includes(pat.slice(1, -1));
      } else if (pat.startsWith('%')) {
        return val.endsWith(pat.slice(1));
      } else if (pat.endsWith('%')) {
        return val.startsWith(pat.slice(0, -1));
      }
      return val === pat;
    });
    return this;
  }

  is(column, value) {
    this.filters.push(item => {
      if (value === null) return item[column] === null || item[column] === undefined;
      return item[column] === value;
    });
    return this;
  }

  not(column, operator, value) {
    this.filters.push(item => {
      if (operator === 'is' && value === null) {
        return item[column] !== null && item[column] !== undefined;
      }
      if (operator === 'eq') {
        return String(item[column]) !== String(value);
      }
      return true;
    });
    return this;
  }

  or(filterStr) {
    this.filters.push(item => {
      const clauses = filterStr.split(',');
      return clauses.some(clause => {
        const parts = clause.split('.');
        if (parts.length >= 3) {
          const col = parts[0];
          const op = parts[1];
          const val = parts.slice(2).join('.').replace(/"/g, '');
          if (op === 'eq') return String(item[col]) === String(val);
          if (op === 'ilike') {
            const cleanVal = val.replace(/^%|%$/g, '').toLowerCase();
            return String(item[col] || '').toLowerCase().includes(cleanVal);
          }
        }
        return false;
      });
    });
    return this;
  }

  order(column, { ascending = true } = {}) {
    this.orderByField = column;
    this.orderAscending = ascending;
    return this;
  }

  limit(count) {
    this.limitCount = count;
    return this;
  }

  range(from, to) {
    this.offsetCount = from;
    this.limitCount = (to - from) + 1;
    return this;
  }

  single() {
    this.isSingle = true;
    return this;
  }

  maybeSingle() {
    this.isMaybeSingle = true;
    return this;
  }

  then(onfulfilled, onrejected) {
    return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
  }

  catch(onrejected) {
    return Promise.resolve(this.execute()).catch(onrejected);
  }

  execute() {
    let result = [...this.data];
    const demoUserId = window.getDemoUserId();

    // 1. Mapear ID/Merchant_ID al usuario logueado en modo demo para asegurar coincidencia de filtros
    if (window.isDemoMode() && demoUserId) {
      if (this.tableName === 'profiles') {
        result = result.map(p => {
          if (p.id === 'demo-client-uuid-placeholder' || p.full_name === 'Cliente Invitado Demo' || p.id === demoUserId) {
            return {
              ...p,
              id: demoUserId,
              allowed_modules: Array.isArray(p.allowed_modules) ? p.allowed_modules.join(', ') : p.allowed_modules
            };
          }
          return {
            ...p,
            allowed_modules: Array.isArray(p.allowed_modules) ? p.allowed_modules.join(', ') : p.allowed_modules
          };
        });
      } else if (this.tableName === 'stock_declarations') {
        result = result.map(item => ({ ...item, merchant_id: demoUserId }));
      } else if (this.tableName === 'merchants_warehouses') {
        result = result.map(item => ({ ...item, merchant_id: demoUserId }));
      } else if (this.tableName === 'merchant_integrations') {
        result = result.map(item => ({ ...item, merchant_id: demoUserId }));
      } else if (this.tableName === 'inventory_requests') {
        result = result.map(item => ({ ...item, merchant_id: demoUserId }));
      }
    }

    // 2. Resolver relaciones (Joins) ANTES de aplicar filtros para que filtros sobre relaciones (ej: products.comercio) funcionen
    if (this.tableName === 'inventory') {
      const products = window.getMockTable('products');
      result = result.map(item => {
        const prod = products.find(p => p.id === item.product_id);
        return { ...item, products: prod || null };
      });
    } else if (this.tableName === 'stock_declarations') {
      const warehouses = window.getMockTable('warehouses');
      const profiles = window.getMockTable('profiles');
      result = result.map(item => {
        const wh = warehouses.find(w => w.id === item.warehouse_id) || warehouses[0] || { name: 'Bodega Central', location: 'Santiago' };
        const prof = profiles.find(p => p.id === item.merchant_id) || profiles[0];
        return {
          ...item,
          warehouses: {
            name: wh.name,
            address: wh.location || 'Santiago, RM',
            comuna: 'Santiago',
            operating_days: 'Lunes a Viernes'
          },
          profiles: {
            full_name: prof?.full_name || 'Usuario Demo',
            email: prof?.email || 'demo@stocka.cl'
          }
        };
      });
    } else if (this.tableName === 'pack_items') {
      const products = window.getMockTable('products');
      result = result.map(item => {
        const prod = products.find(p => p.id === item.member_product_id || p.id === item.pack_product_id);
        return {
          ...item,
          products: prod ? { sku: prod.sku, name: prod.name } : null
        };
      });
    } else if (this.tableName === 'orders') {
      const orderItems = window.getMockTable('order_items');
      const products = window.getMockTable('products');
      result = result.map(order => {
        const items = orderItems.filter(oi => oi.order_id === order.id);
        const itemsWithProducts = items.map(oi => {
          const prod = products.find(p => p.id === oi.product_id);
          return {
            ...oi,
            products: prod || null
          };
        });
        return {
          ...order,
          order_items: itemsWithProducts
        };
      });
    } else if (this.tableName === 'products') {
      const inventory = window.getMockTable('inventory');
      const warehouses = window.getMockTable('warehouses');
      result = result.map(prod => {
        const invs = inventory.filter(i => i.product_id === prod.id);
        const invsWithWarehouses = invs.map(i => {
          const wh = warehouses.find(w => w.id === i.warehouse_id);
          return {
            ...i,
            warehouses: wh ? { name: wh.name } : null
          };
        });
        return {
          ...prod,
          inventory: invsWithWarehouses
        };
      });
    } else if (this.tableName === 'order_items') {
      const orders = window.getMockTable('orders');
      const products = window.getMockTable('products');
      result = result.map(item => {
        const orderObj = orders.find(o => o.id === item.order_id);
        const prodObj = products.find(p => p.id === item.product_id);
        return {
          ...item,
          orders: orderObj || null,
          products: prodObj || null
        };
      });
    } else if (this.tableName === 'v_comercios_volumen_actual') {
      const products = window.getMockTable('products');
      const inventory = window.getMockTable('inventory');
      let totalVolume = 0;
      inventory.forEach(inv => {
        const prod = products.find(p => p.id === inv.product_id);
        if (prod) {
          totalVolume += (prod.volumen || 0) * (inv.quantity || 0);
        }
      });
      result = [{
        comercio: 'Empresa Demo S.A.',
        comercio_id: 'cac-1',
        volumen_actual: totalVolume
      }];
    } else if (this.tableName === 'comercios_volumen_diario') {
      const products = window.getMockTable('products');
      const inventory = window.getMockTable('inventory');
      let currentVolume = 0;
      inventory.forEach(inv => {
        const prod = products.find(p => p.id === inv.product_id);
        if (prod) {
          currentVolume += (prod.volumen || 0) * (inv.quantity || 0);
        }
      });
      
      const history = [];
      for (let i = 365; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const dateStr = d.toISOString().split('T')[0];
        const seasonalWave = Math.sin(i / 28) * 0.18;
        const dailyWave = Math.sin(i / 3) * 0.08 + (Math.cos(i * 1.7) * 0.03);
        const dayVolume = Math.max(0.1, currentVolume * (1 + seasonalWave + dailyWave));
        
        history.push({
          id: `vol-${i}`,
          comercio: 'Empresa Demo S.A.',
          comercio_id: 'cac-1',
          fecha: dateStr,
          volumen: parseFloat(dayVolume.toFixed(4)),
          created_at: d.toISOString()
        });
      }
      result = history;
    } else if (this.tableName === 'tickets') {
      const profiles = window.getMockTable('profiles');
      result = result.map(t => {
        const client = profiles.find(p => p.id === t.user_id) || profiles[0] || null;
        const assignee = profiles.find(p => p.id === t.assigned_to) || null;
        return {
          ...t,
          client: client,
          assignee: assignee,
          assigned: assignee
        };
      });
    } else if (this.tableName === 'ticket_messages') {
      const profiles = window.getMockTable('profiles');
      result = result.map(m => {
        const sender = profiles.find(p => p.id === m.sender_id) || profiles[0] || null;
        return {
          ...m,
          sender: sender
        };
      });
    }

    // 3. Aplicar filtros
    for (const filter of this.filters) {
      result = result.filter(filter);
    }

    // Aplicar ordenamiento
    if (this.orderByField) {
      result.sort((a, b) => {
        let valA = a[this.orderByField];
        let valB = b[this.orderByField];
        if (valA === undefined || valA === null) return 1;
        if (valB === undefined || valB === null) return -1;
        if (typeof valA === 'string') {
          return this.orderAscending ? valA.localeCompare(valB) : valB.localeCompare(valA);
        }
        return this.orderAscending ? (valA - valB) : (valB - valA);
      });
    }

    // Aplicar paginación / límites
    let offset = this.offsetCount || 0;
    let limit = this.limitCount !== null ? this.limitCount : result.length;
    const count = result.length;
    result = result.slice(offset, offset + limit);

    // Formatear respuestas únicas
    if (this.isSingle) {
      if (result.length === 0) {
        return { data: null, error: { message: "No se encontraron registros" } };
      }
      return { data: result[0], error: null };
    }
    if (this.isMaybeSingle) {
      return { data: result.length > 0 ? result[0] : null, error: null };
    }

    return { data: result, count: count, error: null };
  }

  // Operaciones de escritura/mutación
  insert(records) {
    if (!Array.isArray(records)) records = [records];
    const newRecords = records.map(r => ({
      id: r.id || 'mock-' + Math.random().toString(36).substr(2, 9),
      created_at: new Date().toISOString(),
      ...r
    }));
    this.data.push(...newRecords);
    window.saveMockTable(this.tableName, this.data);
    return Promise.resolve({ data: newRecords, error: null });
  }

  update(updates) {
    let result = [...this.data];
    for (const filter of this.filters) {
      result = result.filter(filter);
    }
    result.forEach(item => {
      Object.assign(item, updates);
    });
    window.saveMockTable(this.tableName, this.data);
    return Promise.resolve({ data: result, error: null });
  }

  delete() {
    let toDelete = [...this.data];
    for (const filter of this.filters) {
      toDelete = toDelete.filter(filter);
    }
    this.data = this.data.filter(item => !toDelete.includes(item));
    window.saveMockTable(this.tableName, this.data);
    return Promise.resolve({ data: toDelete, error: null });
  }
}

// Configurar Proxy de Auth para Supabase Auth Client
const authProxy = new Proxy(actualSupabase.auth, {
  get(target, prop) {
    if (prop === 'getSession') {
      return async () => {
        // Primero verificar sesión real en Supabase
        const realSessionResult = await actualSupabase.auth.getSession();
        const session = realSessionResult?.data?.session;
        
        if (session) {
          // Si el usuario real está marcado como demo user en sus metadatos
          if (session.user?.user_metadata?.is_demo_user === true) {
            sessionStorage.setItem('wms_demo_mode', 'true');
            if (sessionStorage.getItem('wms_demo_db_initialized') !== 'true') {
              window.initializeDemoDB();
            }
            return realSessionResult;
          }
        }
        
        // Si no hay sesión real pero está el flag manual activo
        if (window.isDemoMode()) {
          return {
            data: {
              session: {
                access_token: 'mock-demo-token-1234',
                user: {
                  id: 'demo-user-uuid-12345',
                  email: 'demo@stocka.cl',
                  user_metadata: {
                    full_name: 'Cliente Invitado Demo',
                    company_name: 'Empresa Demo S.A.'
                  }
                }
              }
            },
            error: null
          };
        }
        return realSessionResult;
      };
    }
    if (prop === 'getUser') {
      return async () => {
        // Primero verificar si hay sesión real
        const realUserResult = await actualSupabase.auth.getUser();
        const user = realUserResult?.data?.user;
        
        if (user) {
          if (user.user_metadata?.is_demo_user === true) {
            return realUserResult;
          }
        }
        
        if (window.isDemoMode()) {
          return {
            data: {
              user: {
                id: window.getDemoUserId() || 'demo-user-uuid-12345',
                email: 'demo@stocka.cl',
                user_metadata: {
                  full_name: 'Cliente Invitado Demo',
                  company_name: 'Empresa Demo S.A.'
                }
              }
            },
            error: null
          };
        }
        return realUserResult;
      };
    }
    if (prop === 'signInWithPassword') {
      return async ({ email, password }) => {
        if (email.toLowerCase() === 'demo@stocka.cl') {
          sessionStorage.setItem('wms_demo_mode', 'true');
          window.initializeDemoDB(true);
          return {
            data: {
              session: {
                access_token: 'mock-demo-token-1234',
                user: {
                  id: 'demo-user-uuid-12345',
                  email: 'demo@stocka.cl',
                  user_metadata: {
                    full_name: 'Cliente Invitado Demo',
                    company_name: 'Empresa Demo S.A.'
                  }
                }
              }
            },
            error: null
          };
        }
        
        const result = await actualSupabase.auth.signInWithPassword({ email, password });
        const session = result?.data?.session;
        if (session && session.user?.user_metadata?.is_demo_user === true) {
          sessionStorage.setItem('wms_demo_mode', 'true');
          window.initializeDemoDB(true);
        }
        return result;
      };
    }
    if (prop === 'onAuthStateChange') {
      return (callback) => {
        // Escuchar cambios reales en Supabase Auth
        return actualSupabase.auth.onAuthStateChange(async (event, session) => {
          if (session && session.user?.user_metadata?.is_demo_user === true) {
            sessionStorage.setItem('wms_demo_mode', 'true');
            if (sessionStorage.getItem('wms_demo_db_initialized') !== 'true') {
              window.initializeDemoDB();
            }
          }
          callback(event, session);
        });
      };
    }
    if (prop === 'signOut') {
      return async () => {
        try {
          sessionStorage.removeItem('wms_admin_profile_v1');
          localStorage.removeItem('wms_admin_profile_v1');
        } catch (_) {}
        if (window.isDemoMode()) {
          sessionStorage.removeItem('wms_demo_mode');
          sessionStorage.removeItem('wms_demo_db_initialized');
        }
        return actualSupabase.auth.signOut();
      };
    }
    
    // Delegar al cliente de Supabase Auth original con binding correcto
    const val = target[prop];
    if (typeof val === 'function') {
      return val.bind(target);
    }
    return val;
  }
});

// Mock Realtime Channel para modo demo o fallback
class MockRealtimeChannel {
  constructor(topic) {
    this.topic = topic;
    this.callbacks = [];
  }
  on(type, filter, callback) {
    if (typeof filter === 'function') {
      this.callbacks.push(filter);
    } else if (typeof callback === 'function') {
      this.callbacks.push(callback);
    }
    return this;
  }
  subscribe(callback) {
    if (callback) callback('SUBSCRIBED');
    return this;
  }
  unsubscribe() {
    return Promise.resolve('ok');
  }
  send() {
    return Promise.resolve('ok');
  }
}

const mockChannels = new Map();

// Handlers especiales para el Proxy de Supabase
const supabaseCustomHandlers = {
  auth: authProxy,
  get storage() { return actualSupabase ? actualSupabase.storage : null; },
  from: (tableName) => {
    if (window.isDemoMode()) {
      const data = window.getMockTable(tableName);
      return new MockQueryBuilder(tableName, data);
    }
    if (actualSupabase) {
      return actualSupabase.from(tableName);
    }
    const data = window.getMockTable ? window.getMockTable(tableName) : [];
    return new MockQueryBuilder(tableName, data);
  },
  rpc: (name, args) => {
    if (window.isDemoMode()) {
      console.log(`WMS Demo RPC Call: ${name}`, args);
      if (name === 'get_committed_order_details') {
        return Promise.resolve({
          data: [
            {
              quantity: 3,
              order_id: 'o-1003',
              external_order_number: '1003',
              external_platform: 'shopify',
              status: 'packing',
              created_at: new Date().toISOString(),
              customer_name: 'Carlos Silva'
            }
          ],
          error: null
        });
      }
      return Promise.resolve({ data: true, error: null });
    }
    if (actualSupabase) {
      return actualSupabase.rpc(name, args);
    }
    return Promise.resolve({ data: true, error: null });
  },
  channel: (name, opts) => {
    if (window.isDemoMode()) {
      const ch = new MockRealtimeChannel(name);
      mockChannels.set(name, ch);
      return ch;
    }
    if (actualSupabase && typeof actualSupabase.channel === 'function') {
      return actualSupabase.channel(name, opts);
    }
    const ch = new MockRealtimeChannel(name);
    return ch;
  },
  removeChannel: (channel) => {
    if (window.isDemoMode()) {
      if (channel && channel.topic) {
        mockChannels.delete(channel.topic);
      }
      return Promise.resolve('ok');
    }
    if (actualSupabase && typeof actualSupabase.removeChannel === 'function') {
      return actualSupabase.removeChannel(channel);
    }
    return Promise.resolve('ok');
  },
  removeAllChannels: () => {
    if (window.isDemoMode()) {
      mockChannels.clear();
      return Promise.resolve([]);
    }
    if (actualSupabase && typeof actualSupabase.removeAllChannels === 'function') {
      return actualSupabase.removeAllChannels();
    }
    return Promise.resolve([]);
  },
  getChannels: () => {
    if (window.isDemoMode()) {
      return Array.from(mockChannels.values());
    }
    if (actualSupabase && typeof actualSupabase.getChannels === 'function') {
      return actualSupabase.getChannels();
    }
    return [];
  }
};

// Cliente Supabase proxificado
const supabaseProxy = new Proxy(actualSupabase || {}, {
  get(target, prop) {
    if (prop in supabaseCustomHandlers) {
      return supabaseCustomHandlers[prop];
    }
    if (target && prop in target) {
      const val = target[prop];
      if (typeof val === 'function') {
        return val.bind(target);
      }
      return val;
    }
    return undefined;
  }
});

const supabase = supabaseProxy;

// Función global para escapar caracteres HTML y mitigar ataques XSS
window.escapeHtml = function(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
};


window.fetchAllSupabaseRows = async function(tableName, selectStr, filterCallback) {
  const isDemo = typeof window.isDemoMode === 'function' && window.isDemoMode();
  const rawSelect = String(selectStr || '*');
  const hasNestedInventoryOnProducts = !isDemo && tableName === 'products' && /\binventory\s*\(/i.test(rawSelect);

  let effectiveSelect = rawSelect;
  let wantsWarehouseName = false;
  if (hasNestedInventoryOnProducts) {
    wantsWarehouseName = /\bwarehouses\s*\(/i.test(rawSelect);
    effectiveSelect = rawSelect
      .replace(/,?\s*\binventory\s*\((?:[^()]+|\([^()]*\))*\)/gi, '')
      .replace(/^\s*,+|,+\s*$/g, '')
      .trim() || '*';
    if (effectiveSelect !== '*' && !/\bid\b/i.test(effectiveSelect)) {
      effectiveSelect = 'id, ' + effectiveSelect;
    }
  }

  let allData = [];
  let from = 0;
  let step = (tableName === 'products' && effectiveSelect.includes('*')) ? 400 : (tableName === 'products' ? 800 : 1000);
  let jsOrderCol = null;
  let jsOrderAsc = true;

  const fetchRangeWithRetry = async (rangeFrom, rangeCount) => {
    let attempts = 0;
    while (attempts < 4) {
      attempts++;
      let q = supabase.from(tableName).select(effectiveSelect);
      if (tableName === 'products' && !isDemo && typeof q.order === 'function') {
        const origOrder = q.order.bind(q);
        q.order = function(col, opts = {}) {
          if (col === 'name') {
            jsOrderCol = 'name';
            jsOrderAsc = opts.ascending !== false;
            return origOrder('id', { ascending: true });
          }
          return origOrder(col, opts);
        };
      }
      if (filterCallback) q = filterCallback(q);
      const res = await q.range(rangeFrom, rangeFrom + rangeCount - 1);
      if (!res.error) {
        return res.data || [];
      }
      const lastError = res.error;
      const errMsg = String(lastError.message || '').toLowerCase();
      const isTimeout = lastError.code === '57014' ||
        errMsg.includes('timeout') ||
        errMsg.includes('canceling statement') ||
        errMsg.includes('failed to fetch');
      if (isTimeout && rangeCount > 100) {
        const half = Math.ceil(rangeCount / 2);
        console.warn(`[fetchAllSupabaseRows] Timeout en ${tableName} [${rangeFrom}..${rangeFrom + rangeCount - 1}], dividiendo lote en ${half}...`, lastError);
        const firstHalf = await fetchRangeWithRetry(rangeFrom, half);
        if (firstHalf.length < half) return firstHalf;
        const secondHalf = await fetchRangeWithRetry(rangeFrom + half, rangeCount - half);
        return firstHalf.concat(secondHalf);
      }
      if (isTimeout && attempts < 4) {
        console.warn(`[fetchAllSupabaseRows] Timeout en ${tableName}, reintentando (${attempts + 1}/4)...`, lastError);
        await new Promise(r => setTimeout(r, 350 * attempts));
      } else {
        throw lastError;
      }
    }
    return [];
  };

  // Primera página
  const firstPageData = await fetchRangeWithRetry(0, step);
  allData = firstPageData;

  // Si la primera página vino llena, descargar las siguientes páginas en olas paralelas (3 páginas por ola)
  if (allData.length >= step && !isDemo) {
    from = step;
    const parallelPages = 3;
    while (true) {
      const wavePromises = [];
      for (let w = 0; w < parallelPages; w++) {
        wavePromises.push(fetchRangeWithRetry(from + (w * step), step));
      }
      const waveResults = await Promise.all(wavePromises);
      let waveStopped = false;
      for (const pageRows of waveResults) {
        if (!pageRows || pageRows.length === 0) {
          waveStopped = true;
          break;
        }
        allData = allData.concat(pageRows);
        if (pageRows.length < step) {
          waveStopped = true;
          break;
        }
      }
      if (waveStopped) break;
      from += parallelPages * step;
    }
  }

  // Deduplicar por id en caso de paginar sin ORDER BY en SQL
  if (tableName === 'products' && allData.length > 0 && allData[0].id !== undefined) {
    const seenIds = new Set();
    allData = allData.filter(item => {
      if (!item || !item.id) return true;
      if (seenIds.has(item.id)) return false;
      seenIds.add(item.id);
      return true;
    });
  }

  // Hidratar inventory en lotes indexados rápidos cuando se consultó products con inventory(...)
  if (hasNestedInventoryOnProducts && allData.length > 0) {
    const warehouseMap = {};
    if (wantsWarehouseName) {
      let wList = Array.isArray(window.allWarehousesList) && window.allWarehousesList.length > 0
        ? window.allWarehousesList
        : null;
      if (!wList) {
        try {
          const { data: wData } = await supabase.from('warehouses').select('id, name').order('name');
          wList = wData || [];
          if (wList.length > 0) window.allWarehousesList = wList;
        } catch (e) {
          wList = [];
        }
      }
      wList.forEach(w => {
        if (w && w.id) warehouseMap[String(w.id)] = w.name || '';
      });
    }

    const productIds = allData.map(p => p.id).filter(Boolean);
    const invByProduct = new Map();
    const chunkSize = 350;
    const chunks = [];
    for (let i = 0; i < productIds.length; i += chunkSize) {
      chunks.push(productIds.slice(i, i + chunkSize));
    }

    let invSelectCols = 'product_id, warehouse_id, quantity, committed_quantity, reserved_quantity';
    const fetchChunk = async (chunkIds) => {
      let res = await supabase.from('inventory').select(invSelectCols).in('product_id', chunkIds);
      const errMsg = String(res.error?.message || '').toLowerCase();
      if (res.error && invSelectCols.includes('reserved_quantity') && !errMsg.includes('timeout') && !errMsg.includes('canceling statement')) {
        invSelectCols = 'product_id, warehouse_id, quantity, committed_quantity';
        res = await supabase.from('inventory').select(invSelectCols).in('product_id', chunkIds);
      }
      if (res.error && (res.error.code === '57014' || errMsg.includes('timeout') || errMsg.includes('canceling statement')) && chunkIds.length > 50) {
        const mid = Math.ceil(chunkIds.length / 2);
        const [r1, r2] = await Promise.all([
          fetchChunk(chunkIds.slice(0, mid)),
          fetchChunk(chunkIds.slice(mid))
        ]);
        return [...r1, ...r2];
      }
      return res.data || [];
    };

    const concurrency = 6;
    for (let i = 0; i < chunks.length; i += concurrency) {
      const batch = chunks.slice(i, i + concurrency);
      const batchResults = await Promise.all(batch.map(c => fetchChunk(c)));
      batchResults.forEach(rows => {
        rows.forEach(inv => {
          const pid = inv.product_id;
          if (!pid) return;
          if (!invByProduct.has(pid)) invByProduct.set(pid, []);
          const item = {
            warehouse_id: inv.warehouse_id,
            quantity: inv.quantity ?? 0,
            committed_quantity: inv.committed_quantity ?? 0,
            reserved_quantity: inv.reserved_quantity ?? 0
          };
          if (wantsWarehouseName) {
            const wName = warehouseMap[String(inv.warehouse_id)] || '';
            item.warehouses = wName ? { name: wName } : null;
          }
          invByProduct.get(pid).push(item);
        });
      });
    }

    allData.forEach(p => {
      p.inventory = invByProduct.get(p.id) || [];
    });
  }

  // Ordenar en memoria si se interceptó .order('name')
  if (jsOrderCol === 'name' && allData.length > 1) {
    allData.sort((a, b) => {
      const na = String(a?.name || '').toLowerCase();
      const nb = String(b?.name || '').toLowerCase();
      if (na < nb) return jsOrderAsc ? -1 : 1;
      if (na > nb) return jsOrderAsc ? 1 : -1;
      return 0;
    });
  }

  return allData;
};

window.refreshSupabaseInventoryForProducts = async function(productsArray, targetProductIds = null) {
  if (!Array.isArray(productsArray) || productsArray.length === 0) return productsArray;
  const idsToRefresh = Array.isArray(targetProductIds) && targetProductIds.length > 0
    ? [...new Set(targetProductIds.filter(Boolean))]
    : productsArray.map(p => p.id).filter(Boolean);
  if (idsToRefresh.length === 0) return productsArray;

  const warehouseMap = {};
  (window.allWarehousesList || []).forEach(w => {
    if (w && w.id) warehouseMap[String(w.id)] = w.name || '';
  });

  const invByProduct = new Map();
  idsToRefresh.forEach(id => invByProduct.set(id, []));

  const chunkSize = 350;
  const chunks = [];
  for (let i = 0; i < idsToRefresh.length; i += chunkSize) {
    chunks.push(idsToRefresh.slice(i, i + chunkSize));
  }

  let invSelectCols = 'product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity';
  await Promise.all(chunks.map(async (chunkIds) => {
    let res = await supabase.from('inventory').select(invSelectCols).in('product_id', chunkIds);
    if (res.error && invSelectCols.includes('deficit_quantity')) {
      res = await supabase.from('inventory').select('product_id, warehouse_id, quantity, committed_quantity, reserved_quantity').in('product_id', chunkIds);
    }
    if (res.error && invSelectCols.includes('reserved_quantity')) {
      res = await supabase.from('inventory').select('product_id, warehouse_id, quantity, committed_quantity').in('product_id', chunkIds);
    }
    (res.data || []).forEach(inv => {
      const pid = inv.product_id;
      if (!invByProduct.has(pid)) invByProduct.set(pid, []);
      const wName = warehouseMap[String(inv.warehouse_id)] || '';
      invByProduct.get(pid).push({
        warehouse_id: inv.warehouse_id,
        quantity: inv.quantity ?? 0,
        deficit_quantity: Math.max(0, inv.deficit_quantity ?? 0),
        committed_quantity: inv.committed_quantity ?? 0,
        reserved_quantity: inv.reserved_quantity ?? 0,
        warehouses: wName ? { name: wName } : null
      });
    });
  }));

  const targetSet = new Set(idsToRefresh);
  productsArray.forEach(p => {
    if (p && targetSet.has(p.id)) {
      p.inventory = invByProduct.get(p.id) || [];
    }
  });
  return productsArray;
};

window.startPremiumLoader = function(containerId, titleText = 'Inicializando Dashboard') {
  const container = document.getElementById(containerId);
  if (!container) return null;

  const logisticsStates = [
    { text: 'Conectando con el servidor logístico...', icon: 'ri-cloud-line' },
    { text: 'Sincronizando registros de inventario físico...', icon: 'ri-archive-line' },
    { text: 'Calculando volumen cúbico ocupado en bodega...', icon: 'ri-ruler-2-line' },
    { text: 'Verificando alertas de stock crítico por SKU...', icon: 'ri-error-warning-line' },
    { text: 'Sincronizando integraciones y canales de venta...', icon: 'ri-sensor-line' },
    { text: 'Cargando historial de movimientos y pedidos...', icon: 'ri-truck-line' },
    { text: 'Preparando métricas operacionales del comercio...', icon: 'ri-line-chart-line' },
    { text: 'Actualizando calendario de actividades...', icon: 'ri-calendar-todo-line' }
  ];

  container.innerHTML = `
    <div class="premium-loader-container" style="display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 420px; padding: 3rem; background: var(--color-surface); border-radius: var(--radius-lg); border: 1px solid var(--color-border); box-shadow: var(--shadow-sm); position: relative; overflow: hidden; text-align: center;">
      <div style="position: absolute; top: -50%; left: -50%; width: 200%; height: 200%; background: radial-gradient(circle, rgba(59, 130, 246, 0.03) 0%, rgba(255, 255, 255, 0) 70%); pointer-events: none; animation: pulse-glow 8s ease-in-out infinite;"></div>
      
      <style>
        @keyframes spin-gradient {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
        @keyframes pulse-icon {
          0%, 100% { transform: scale(0.92); opacity: 0.8; }
          50% { transform: scale(1.08); opacity: 1; }
        }
        @keyframes pulse-glow {
          0%, 100% { transform: scale(0.95); opacity: 0.7; }
          50% { transform: scale(1.05); opacity: 1; }
        }
        .loader-fade-in {
          animation: wmsFadeIn 0.3s forwards;
        }
        .loader-fade-out {
          animation: wmsFadeOut 0.3s forwards;
        }
        @keyframes wmsFadeIn {
          from { opacity: 0; transform: translateY(5px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes wmsFadeOut {
          from { opacity: 1; transform: translateY(0); }
          to { opacity: 0; transform: translateY(-5px); }
        }
        @keyframes wms-pulse-dot {
          0%, 100% { opacity: 0.3; transform: scale(1); }
          50% { opacity: 1; transform: scale(1.3); }
        }
      </style>
      
      <!-- Spinning Ring -->
      <div style="position: relative; width: 90px; height: 90px; margin-bottom: 2rem; display: flex; align-items: center; justify-content: center;">
        <div style="position: absolute; width: 100%; height: 100%; border: 3px dashed var(--color-border); border-radius: 50%;"></div>
        <div style="position: absolute; width: 100%; height: 100%; border: 3px solid transparent; border-top-color: var(--color-primary); border-radius: 50%; animation: spin-gradient 1.2s cubic-bezier(0.5, 0, 0.5, 1) infinite;"></div>
        
        <!-- Dynamic Icon wrapper -->
        <div id="loader-icon-wrapper" style="position: absolute; width: 50px; height: 50px; background: rgba(59, 130, 246, 0.08); border-radius: 50%; display: flex; align-items: center; justify-content: center; animation: pulse-icon 2s ease-in-out infinite;">
          <i id="loader-icon-element" class="${logisticsStates[0].icon}" style="font-size: 1.6rem; color: var(--color-primary); transition: all 0.3s ease;"></i>
        </div>
      </div>
      
      <h3 style="margin: 0 0 0.5rem 0; font-size: 1.25rem; font-weight: 700; color: var(--color-text-main); letter-spacing: -0.3px;">${titleText}</h3>
      <p id="loader-status-text" style="margin: 0; color: var(--color-text-muted); font-size: 0.9rem; font-weight: 500; height: 24px; transition: all 0.3s ease; max-width: 320px;">${logisticsStates[0].text}</p>
      
      <!-- Progress dots -->
      <div style="display: flex; gap: 0.35rem; margin-top: 2rem; justify-content: center;">
        <span style="width: 6px; height: 6px; border-radius: 50%; background: var(--color-primary); opacity: 0.3; animation: wms-pulse-dot 1.2s infinite 0s;"></span>
        <span style="width: 6px; height: 6px; border-radius: 50%; background: var(--color-primary); opacity: 0.3; animation: wms-pulse-dot 1.2s infinite 0.2s;"></span>
        <span style="width: 6px; height: 6px; border-radius: 50%; background: var(--color-primary); opacity: 0.3; animation: wms-pulse-dot 1.2s infinite 0.4s;"></span>
      </div>
    </div>
  `;

  let currentIndex = 0;
  const statusElement = container.querySelector('#loader-status-text');
  const iconElement = container.querySelector('#loader-icon-element');

  const intervalId = setInterval(() => {
    currentIndex = (currentIndex + 1) % logisticsStates.length;
    const nextState = logisticsStates[currentIndex];

    if (statusElement && iconElement) {
      statusElement.classList.add('loader-fade-out');
      iconElement.classList.add('loader-fade-out');

      setTimeout(() => {
        statusElement.innerText = nextState.text;
        iconElement.className = nextState.icon;

        statusElement.classList.remove('loader-fade-out');
        statusElement.classList.add('loader-fade-in');
        iconElement.classList.remove('loader-fade-out');
        iconElement.classList.add('loader-fade-in');

        setTimeout(() => {
          statusElement.classList.remove('loader-fade-in');
          iconElement.classList.remove('loader-fade-in');
        }, 300);
      }, 300);
    }
  }, 1800);

  return intervalId;
};

window.setDashboardCache = function(key, data) {
  try {
    const cacheObj = {
      timestamp: Date.now(),
      data: data
    };
    sessionStorage.setItem('wms_cache_' + key, JSON.stringify(cacheObj));
  } catch (e) {
    console.error('Error saving to cache:', e);
  }
};

window.getDashboardCache = function(key, ttlMs = 300000) {
  try {
    const raw = sessionStorage.getItem('wms_cache_' + key);
    if (!raw) return null;
    const cacheObj = JSON.parse(raw);
    const age = Date.now() - cacheObj.timestamp;
    if (age < ttlMs) {
      return { data: cacheObj.data, timestamp: cacheObj.timestamp };
    }
    sessionStorage.removeItem('wms_cache_' + key);
  } catch (e) {
    console.error('Error reading from cache:', e);
  }
  return null;
};

window.clearDashboardCache = function(key) {
  try {
    if (key) {
      sessionStorage.removeItem('wms_cache_' + key);
    } else {
      Object.keys(sessionStorage).forEach(k => {
        if (k.startsWith('wms_cache_')) {
          sessionStorage.removeItem(k);
        }
      });
    }
  } catch (e) {
    console.error('Error clearing cache:', e);
  }
};

window.loadShippingRatesFromSupabase = async function() {
  try {
    const { data, error } = await supabase
      .from('shipping_rates')
      .select('rates')
      .eq('id', 'current')
      .maybeSingle();

    if (error) {
      console.warn('Advertencia al cargar tarifas desde Supabase (se usarán tarifas locales):', error);
      return;
    }

    if (data && data.rates) {
      window.shippingRates = data.rates;
      console.log('Tarifas de despacho actualizadas cargadas correctamente desde Supabase.');
    } else {
      console.log('No se encontraron tarifas cargadas en Supabase. Usando tarifas locales integradas.');
    }
  } catch (err) {
    console.error('Error en loadShippingRatesFromSupabase:', err);
  }
};

// Cargar tarifas de manera diferida para no competir con el arranque inicial de la vista
setTimeout(() => {
  window.loadShippingRatesFromSupabase();
}, 3000);

window.generatePackDiffSummary = function(prevItems, newItems) {
  const prevList = Array.isArray(prevItems) ? prevItems : [];
  const newList = Array.isArray(newItems) ? newItems : [];

  const prevMap = new Map();
  prevList.forEach(i => {
    const id = String(i.id || i.member_product_id || '');
    if (id) {
      prevMap.set(id, {
        sku: i.sku || i.products?.sku || 'SKU',
        name: i.name || i.products?.name || 'Producto',
        quantity: parseInt(i.quantity, 10) || 1
      });
    }
  });

  const newMap = new Map();
  newList.forEach(i => {
    const id = String(i.id || i.member_product_id || '');
    if (id) {
      newMap.set(id, {
        sku: i.sku || i.products?.sku || 'SKU',
        name: i.name || i.products?.name || 'Producto',
        quantity: parseInt(i.quantity, 10) || 1
      });
    }
  });

  const added = [];
  const removed = [];
  const modified = [];

  for (const [id, item] of newMap.entries()) {
    if (!prevMap.has(id)) {
      added.push(`${item.sku} (${item.name}) x${item.quantity}`);
    } else {
      const prev = prevMap.get(id);
      if (prev.quantity !== item.quantity) {
        modified.push(`${item.sku}: cant. de ${prev.quantity} a ${item.quantity}`);
      }
    }
  }

  for (const [id, item] of prevMap.entries()) {
    if (!newMap.has(id)) {
      removed.push(`${item.sku} (${item.name}) x${item.quantity}`);
    }
  }

  const hasChanges = added.length > 0 || removed.length > 0 || modified.length > 0;
  if (!hasChanges) return { hasChanges: false, summary: '' };

  const parts = [];
  if (added.length > 0) parts.push(`+ Agregados: ${added.join(', ')}`);
  if (removed.length > 0) parts.push(`- Eliminados: ${removed.join(', ')}`);
  if (modified.length > 0) parts.push(`~ Modificados: ${modified.join(', ')}`);

  return {
    hasChanges: true,
    summary: parts.join(' | '),
    added,
    removed,
    modified
  };
};

window.openPackAuditHistoryModal = async function(packId, packSku, packName, commerce) {
  const safeSku = packSku || 'Pack';
  const safeName = packName || 'Combo';

  if (typeof Swal === 'undefined') {
    alert(`Historial de ${safeSku}: cargando registros...`);
    return;
  }

  Swal.fire({
    title: 'Cargando historial de cambios...',
    html: `<div style="padding: 1.5rem; text-align: center;"><i class="ri-loader-4-line ri-spin" style="font-size: 2rem; color: var(--color-primary);"></i><p style="margin-top: 0.5rem; font-size: 0.85rem; color: var(--color-text-muted);">Consultando registros de auditoría...</p></div>`,
    showConfirmButton: false,
    allowOutsideClick: false
  });

  try {
    let query = supabase
      .from('pack_audit_logs')
      .select('*')
      .order('created_at', { ascending: false });

    if (packId) {
      query = query.or(`pack_product_id.eq.${packId},pack_sku.eq.${safeSku}`);
    } else {
      query = query.eq('pack_sku', safeSku);
    }

    if (commerce) {
      query = query.eq('comercio', commerce);
    }

    const { data: logs, error } = await query;
    if (error) throw error;

    if (!logs || logs.length === 0) {
      Swal.fire({
        title: `Historial: ${window.escapeHtml ? window.escapeHtml(safeSku) : safeSku}`,
        html: `
          <div style="text-align: center; padding: 1.5rem 0;">
            <div style="width: 56px; height: 56px; border-radius: 50%; background: rgba(59, 130, 246, 0.1); color: var(--color-primary); display: flex; align-items: center; justify-content: center; margin: 0 auto 1rem; font-size: 1.75rem;">
              <i class="ri-history-line"></i>
            </div>
            <h4 style="margin: 0 0 0.5rem 0; font-size: 1.05rem; color: var(--color-text-main); font-weight: 600;">Sin registros de cambios previos</h4>
            <p style="margin: 0; font-size: 0.85rem; color: var(--color-text-muted); max-width: 400px; margin: 0 auto; line-height: 1.5;">
              No se han registrado modificaciones en la composición de este pack desde la activación del sistema de auditoría.
            </p>
          </div>
        `,
        confirmButtonText: 'Entendido',
        confirmButtonColor: '#3b82f6'
      });
      return;
    }

    const esc = window.escapeHtml || (s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));

    let timelineHtml = `
      <div style="text-align: left; max-height: 480px; overflow-y: auto; padding-right: 0.5rem;">
        <div style="margin-bottom: 1.25rem; padding-bottom: 0.75rem; border-bottom: 1px solid var(--color-border); display: flex; justify-content: space-between; align-items: center;">
          <div>
            <div style="font-size: 0.95rem; font-weight: 700; color: var(--color-text-main);">${esc(safeName)}</div>
            <div style="font-size: 0.8rem; color: var(--color-text-muted);">SKU: <code style="font-weight: 700;">${esc(safeSku)}</code></div>
          </div>
          <span class="badge" style="background: rgba(16, 185, 129, 0.12); color: #10b981; font-weight: 700; font-size: 0.75rem; padding: 4px 8px; border-radius: 6px;">
            ${logs.length} ${logs.length === 1 ? 'modificación' : 'modificaciones'}
          </span>
        </div>
        <div style="position: relative; padding-left: 1.5rem;">
          <div style="position: absolute; top: 8px; bottom: 8px; left: 6px; width: 2px; background: var(--color-border);"></div>
    `;

    logs.forEach((log, index) => {
      const dateObj = new Date(log.created_at);
      const dateFormatted = dateObj.toLocaleString('es-CL', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      });

      const userBadge = log.user_role === 'admin'
        ? '<span style="background: rgba(239, 68, 68, 0.15); color: #ef4444; padding: 2px 6px; border-radius: 4px; font-size: 0.68rem; font-weight: 700; margin-left: 0.35rem;">ADMIN</span>'
        : '<span style="background: rgba(59, 130, 246, 0.15); color: #3b82f6; padding: 2px 6px; border-radius: 4px; font-size: 0.68rem; font-weight: 700; margin-left: 0.35rem;">CLIENTE</span>';

      const prevComps = Array.isArray(log.previous_components) ? log.previous_components : [];
      const newComps = Array.isArray(log.new_components) ? log.new_components : [];

      const prevHtml = prevComps.length > 0
        ? prevComps.map(c => `<div style="font-size: 0.75rem; color: #94a3b8; text-decoration: line-through; margin-bottom: 2px;"><i class="ri-checkbox-blank-circle-fill" style="font-size: 5px; vertical-align: middle; margin-right: 4px;"></i><strong>${esc(c.sku || 'SKU')}</strong>: ${esc(c.name || '')} <strong>x${c.quantity}</strong></div>`).join('')
        : '<div style="font-size: 0.75rem; color: #94a3b8; font-style: italic;">Sin componentes previos</div>';

      const newHtml = newComps.length > 0
        ? newComps.map(c => `<div style="font-size: 0.75rem; color: var(--color-text-main); margin-bottom: 2px;"><i class="ri-checkbox-circle-fill" style="font-size: 10px; color: #10b981; margin-right: 4px;"></i><strong>${esc(c.sku || 'SKU')}</strong>: ${esc(c.name || '')} <strong style="color: #10b981;">x${c.quantity}</strong></div>`).join('')
        : '<div style="font-size: 0.75rem; color: #ef4444; font-style: italic;">Pack vaciado (0 componentes)</div>';

      timelineHtml += `
        <div style="position: relative; margin-bottom: 1.25rem;">
          <div style="position: absolute; left: -1.5rem; top: 3px; width: 14px; height: 14px; border-radius: 50%; background: ${index === 0 ? '#10b981' : 'var(--color-primary)'}; border: 2px solid var(--color-surface); box-shadow: 0 0 0 2px var(--color-border);"></div>
          <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: 8px; padding: 0.75rem 1rem; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.4rem; flex-wrap: wrap; gap: 0.25rem;">
              <div style="font-size: 0.82rem; font-weight: 600; color: var(--color-text-main); display: flex; align-items: center;">
                <i class="ri-user-3-line" style="margin-right: 0.3rem; color: var(--color-text-muted);"></i>
                ${esc(log.user_name || log.user_email || 'Usuario WMS')} ${userBadge}
              </div>
              <div style="font-size: 0.75rem; color: var(--color-text-muted); display: flex; align-items: center; gap: 0.25rem;">
                <i class="ri-time-line"></i> ${dateFormatted}
              </div>
            </div>
            
            ${log.change_summary ? `
              <div style="background: rgba(59, 130, 246, 0.08); border-left: 3px solid #3b82f6; padding: 0.35rem 0.6rem; font-size: 0.75rem; color: var(--color-text-main); margin-bottom: 0.5rem; border-radius: 0 4px 4px 0; line-height: 1.4;">
                <strong>Detalle del cambio:</strong> ${esc(log.change_summary)}
              </div>
            ` : ''}

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; margin-top: 0.4rem; background: var(--color-bg); padding: 0.5rem; border-radius: 6px; border: 1px dashed var(--color-border);">
              <div>
                <div style="font-size: 0.7rem; font-weight: 700; color: #ef4444; text-transform: uppercase; margin-bottom: 0.25rem; display: flex; align-items: center; gap: 0.2rem;">
                  <i class="ri-arrow-left-line"></i> Composición Anterior
                </div>
                ${prevHtml}
              </div>
              <div>
                <div style="font-size: 0.7rem; font-weight: 700; color: #10b981; text-transform: uppercase; margin-bottom: 0.25rem; display: flex; align-items: center; gap: 0.2rem;">
                  <i class="ri-arrow-right-line"></i> Nueva Composición
                </div>
                ${newHtml}
              </div>
            </div>
          </div>
        </div>
      `;
    });

    timelineHtml += `
        </div>
      </div>
    `;

    Swal.fire({
      title: `Historial de Cambios del Pack`,
      html: timelineHtml,
      width: '650px',
      showCloseButton: true,
      confirmButtonText: 'Cerrar',
      confirmButtonColor: '#3b82f6'
    });

  } catch (err) {
    console.error('Error cargando historial de pack:', err);
    Swal.fire('Error', 'No se pudo cargar el historial de cambios: ' + err.message, 'error');
  }
};

window.supabaseClient = supabase;

export { supabase };
export default supabase;
