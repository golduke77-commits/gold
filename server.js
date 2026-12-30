const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const zlib = require('zlib');
const mongoose = require('mongoose');

// Zero-dependency local .env loader
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const envLines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    envLines.forEach(line => {
      const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (match) {
        const key = match[1];
        let value = (match[2] || '').trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        if (!process.env[key]) process.env[key] = value;
      }
    });
  }
} catch (e) {}

// Ensure robust DNS resolution for MongoDB Atlas SRV records locally (avoid on Vercel AWS Lambda)
if (!process.env.VERCEL) {
  try {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  } catch (e) {}
}

const app = express();
const PORT = process.env.PORT || 3000;
// MongoDB Atlas URI independiente para Golduke (se define en .env o variable de entorno en Vercel)
const DIRECT_MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://golduke77_db_user:jde0AmuILnk7HIK0@cluster0.4sinp3a.mongodb.net/golduke_pos?retryWrites=true&w=majority';
let MONGO_URI = (process.env.MONGO_URI || DIRECT_MONGO_URI || '').trim();

const DB_FILE = path.join(__dirname, 'db.json');

app.use(cors());
app.use(express.json({ limit: '10mb' }));
// Security Middleware: Strict restriction on internal database, config and server files
app.use((req, res, next) => {
  const blockedPatterns = [
    /^\/db\.json(\.tmp)?$/i,
    /^\/server\.js$/i,
    /^\/package(-lock)?\.json$/i,
    /^\/scratch(\/|$)/i,
    /^\/\.vscode(\/|$)/i,
    /^\/\.git(\/|$)/i,
    /^\/\.env(\.|$)/i,
    /^\/\.[a-zA-Z0-9_-]+/i
  ];
  if (blockedPatterns.some(regex => regex.test(req.path))) {
    return res.status(403).json({ error: 'Acceso prohibido: Recurso protegido del sistema' });
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

// Explicit frontend route handler for root requests
app.get(['/', '/index.html'], (req, res) => {
  const publicIndex = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(publicIndex)) {
    return res.sendFile(publicIndex);
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

let mongoConnected = false;
let connectingPromise = null;
let lastMongoError = null;

// Mongoose Schema for general state (supports compressed payloadGz and legacy content)
const DataSchema = new mongoose.Schema({
  key: { type: String, default: 'main_store', unique: true },
  content: mongoose.Schema.Types.Mixed,
  payloadGz: Buffer,
  payloadEncoding: String,
  contentUpdatedAt: String,
  updatedAt: { type: Date, default: Date.now }
});
const DataModel = mongoose.model('NexusData', DataSchema);

let memoryStoreCache = {
  updatedAt: null,
  data: null,
  rawJson: null
};

function extractBinaryBuffer(val) {
  if (!val) return null;
  if (Buffer.isBuffer(val)) return val;
  if (val instanceof Uint8Array) return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
  if (val.buffer) {
    const buf = Buffer.isBuffer(val.buffer) ? val.buffer : Buffer.from(val.buffer);
    const len = typeof val.position === 'number' ? val.position : buf.length;
    return buf.subarray(0, len);
  }
  if (val.type === 'Buffer' && Array.isArray(val.data)) return Buffer.from(val.data);
  return null;
}

function decodeDocPayload(doc) {
  if (!doc) return null;
  if (doc.payloadGz) {
    const gzBuf = extractBinaryBuffer(doc.payloadGz);
    if (gzBuf && gzBuf.length > 0) {
      try {
        const rawJson = zlib.gunzipSync(gzBuf).toString('utf8');
        const data = JSON.parse(rawJson);
        return { data, rawJson };
      } catch (e) {
        console.warn('[Golduke Server] Error descomprimiendo payloadGz, intentando fallback a content:', e.message);
      }
    }
  }
  if (doc.content && typeof doc.content === 'object') {
    const rawJson = JSON.stringify(doc.content);
    return { data: doc.content, rawJson };
  }
  return null;
}

async function getMetaVersionFromMongo() {
  const metaDoc = await DataModel.findOne(
    { key: 'main_store' },
    { key: 1, contentUpdatedAt: 1, updatedAt: 1, 'content.updatedAt': 1 }
  ).lean();
  if (!metaDoc) return null;
  return (
    metaDoc.contentUpdatedAt ||
    (metaDoc.content && metaDoc.content.updatedAt) ||
    (metaDoc.updatedAt ? new Date(metaDoc.updatedAt).toISOString() : null)
  );
}

async function loadStoreFromMongo() {
  // Validar siempre updatedAt (~120ms) antes de servir desde RAM para evitar desincronía entre instancias Serverless
  const remoteVer = await getMetaVersionFromMongo();
  if (
    memoryStoreCache.data &&
    memoryStoreCache.rawJson &&
    memoryStoreCache.updatedAt &&
    remoteVer &&
    memoryStoreCache.updatedAt === remoteVer
  ) {
    return { data: memoryStoreCache.data, rawJson: memoryStoreCache.rawJson, fromCache: true };
  }

  const doc = await DataModel.findOne({ key: 'main_store' }).lean();
  const decoded = decodeDocPayload(doc);
  if (!decoded || !decoded.data) return null;

  const resolvedVer =
    doc.contentUpdatedAt ||
    decoded.data.updatedAt ||
    (doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null);

  memoryStoreCache = {
    updatedAt: resolvedVer,
    data: decoded.data,
    rawJson: decoded.rawJson
  };
  return { data: decoded.data, rawJson: decoded.rawJson, fromCache: false };
}

// Robust Serverless-friendly MongoDB Atlas Connection Manager
async function ensureDbConnected() {
  if (!MONGO_URI) {
    mongoConnected = false;
    lastMongoError = 'Modo Local Activo: MONGO_URI no configurado en .env (utilizando db.json)';
    return false;
  }
  if (mongoose.connection.readyState === 1) {
    mongoConnected = true;
    lastMongoError = null;
    return true;
  }
  if (mongoose.connection.readyState === 2 && connectingPromise) {
    try {
      await connectingPromise;
    } catch (_) {}
    mongoConnected = mongoose.connection.readyState === 1;
    return mongoConnected;
  }
  try {
    connectingPromise = mongoose.connect(MONGO_URI, {
      serverSelectionTimeoutMS: 7000,
      connectTimeoutMS: 7000,
      socketTimeoutMS: 25000,
      maxPoolSize: 5
    });
    await connectingPromise;
    mongoConnected = true;
    lastMongoError = null;
    console.log('[Golduke Server] Conectado exitosamente a MongoDB Atlas');
    return true;
  } catch (err) {
    console.warn('[Golduke Server] Error conectando a MongoDB Atlas:', err.message);
    mongoConnected = false;
    lastMongoError = err.message;
    connectingPromise = null;
    return false;
  }
}

// Immediately attempt connection on start
ensureDbConnected().catch(() => {});

// Ensure database connection before executing any /api/ endpoint (guaranteed no hanging)
app.use(async (req, res, next) => {
  if (req.path.startsWith('/api')) {
    try {
      await Promise.race([
        ensureDbConnected(),
        new Promise(r => setTimeout(r, 7200))
      ]);
    } catch (_) {}
  }
  next();
});

// Helper: load local db file
function loadLocalDb() {
  if (fs.existsSync(DB_FILE)) {
    try {
      const content = fs.readFileSync(DB_FILE, 'utf8');
      return JSON.parse(content);
    } catch (e) {
      console.error('[Golduke Server] Error leyendo db.json:', e);
    }
  }
  return null;
}

// Helper: save local db file atomically
function saveLocalDb(data) {
  if (process.env.VERCEL) {
    return; // Read-only filesystem in Vercel, MongoDB Atlas handles persistence
  }
  const uniqueSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tmpFile = `${DB_FILE}.tmp.${uniqueSuffix}`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpFile, DB_FILE);
  } catch (e) {
    console.error('[Golduke Server] Error escribiendo db.json:', e);
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch (_) {}
  }
}

// API Health
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    mongoConnected,
    storageMode: mongoConnected ? 'MongoDB' : 'Local JSON / Storage',
    lastMongoError,
    uriType: MONGO_URI.startsWith('mongodb+srv') ? 'SRV' : 'Direct ReplicaSet',
    hasEnvMongoUri: !!process.env.MONGO_URI,
    timestamp: new Date()
  });
});

// GET /api/data/version - Lightweight version check (avoids transferring payload when unchanged)
app.get('/api/data/version', async (req, res) => {
  try {
    if (!mongoConnected) {
      await ensureDbConnected();
    }
    if (mongoConnected) {
      const updatedAt = await getMetaVersionFromMongo();
      res.set('Cache-Control', 'no-store');
      return res.json({
        updatedAt: updatedAt || null,
        serverTime: new Date().toISOString()
      });
    }
    if (!mongoConnected && process.env.VERCEL) {
      return res.status(503).json({
        error: 'No se pudo conectar temporalmente a MongoDB Atlas en Vercel.',
        lastMongoError
      });
    }
    const localData = loadLocalDb();
    res.set('Cache-Control', 'no-store');
    return res.json({
      updatedAt: (localData && localData.updatedAt) ? localData.updatedAt : null,
      serverTime: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/data - Fetch complete store state (or metadata only if ?metaOnly=1)
app.get('/api/data', async (req, res) => {
  try {
    if (!mongoConnected) {
      await ensureDbConnected();
    }
    const metaOnly = req.query && (req.query.metaOnly === '1' || req.query.metaOnly === 'true');
    if (mongoConnected) {
      if (metaOnly) {
        const updatedAt = await getMetaVersionFromMongo();
        res.set('Cache-Control', 'no-store');
        return res.json({ updatedAt: updatedAt || null });
      }
      const loaded = await loadStoreFromMongo();
      if (loaded && loaded.rawJson) {
        res.set('Cache-Control', 'no-store');
        res.set('Content-Type', 'application/json; charset=utf-8');
        return res.send(loaded.rawJson);
      }
    }
    if (!mongoConnected && process.env.VERCEL) {
      return res.status(503).json({
        error: 'No se pudo conectar temporalmente a MongoDB Atlas en Vercel.',
        lastMongoError
      });
    }
    const localData = loadLocalDb();
    if (localData) {
      res.set('Cache-Control', 'no-store');
      return res.json(metaOnly ? { updatedAt: localData.updatedAt || null } : localData);
    }
    return res.json({ status: 'empty' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/data - Sync full state
app.post('/api/data', async (req, res) => {
  try {
    // 1. Authorization check: must have a valid role header from active session
    const rawRole = String(req.headers['x-nexus-role'] || '').trim();
    const userId = String(req.headers['x-nexus-user-id'] || '').trim();
    const roleLower = rawRole.toLowerCase();
    const isAllowed = 
      roleLower.includes('admin') || 
      roleLower.includes('cajer') || 
      roleLower.includes('gerente') || 
      roleLower.includes('supervisor') || 
      roleLower.includes('contad') || 
      roleLower.includes('inventario') ||
      userId.startsWith('USR-');

    if (!rawRole || !userId || !isAllowed) {
      return res.status(403).json({ error: 'No autorizado: Se requiere una sesión válida para sincronizar datos.' });
    }

    // 2. Strict multi-property schema validation to prevent DB corruption
    const data = req.body;
    if (
      !data || 
      typeof data !== 'object' || 
      !Array.isArray(data.products) || 
      !Array.isArray(data.users) || 
      !Array.isArray(data.perfiles) || 
      !data.store
    ) {
      return res.status(400).json({ error: 'Payload de datos inválido o incompleto: estructura requerida ausente' });
    }

    const syncMeta = (data._syncMeta && typeof data._syncMeta === 'object') ? data._syncMeta : {};
    delete data._syncMeta;

    if (!mongoConnected) {
      await ensureDbConnected();
    }

    // 3. Server-side concurrency guard: protect recent POS transactions and stock deductions
    // against overwrites from stale tabs or concurrent mobile/desktop saves.
    try {
      let existingContent = null;
      if (mongoConnected) {
        const loaded = await loadStoreFromMongo();
        if (loaded && loaded.rawJson) {
          existingContent = JSON.parse(loaded.rawJson);
        } else if (loaded && loaded.data) {
          existingContent = loaded.data;
        }
      } else {
        existingContent = loadLocalDb();
      }

      if (existingContent && Array.isArray(data.products)) {
        const existingProdIds = new Set((existingContent.products || []).filter(Boolean).map(p => String(p.id)));
        const clientDeletedSet = new Set(Array.isArray(syncMeta.deletedProductIds) ? syncMeta.deletedProductIds.map(String) : []);
        const prevDeletedList = Array.isArray(existingContent.deletedProductIds) ? existingContent.deletedProductIds.map(String) : [];
        const incomingExplicitDeleted = Array.isArray(data.deletedProductIds) ? data.deletedProductIds.map(String) : [];

        // A product is considered deleted if the current request explicitly deleted it,
        // or if it was previously recorded as deleted AND does not currently exist in existingContent.products
        const effectiveDeletedProdSet = new Set([
          ...clientDeletedSet,
          ...incomingExplicitDeleted,
          ...prevDeletedList.filter(id => !existingProdIds.has(id))
        ]);

        data.deletedProductIds = Array.from(effectiveDeletedProdSet).slice(-5000);

        // 1. Strip any product that was already deleted in another tab/session
        const seenProdIds = new Set();
        data.products = data.products.filter(p => {
          if (!p || !p.id) return false;
          const pId = String(p.id);
          if (effectiveDeletedProdSet.has(pId)) return false;
          if (seenProdIds.has(pId)) return false;
          seenProdIds.add(pId);
          return true;
        });

        // 2. Preserve newly created products from other tabs that this tab didn't know about yet
        if (Array.isArray(existingContent.products)) {
          existingContent.products.forEach(exP => {
            if (!exP || !exP.id) return;
            const pId = String(exP.id);
            if (!seenProdIds.has(pId) && !effectiveDeletedProdSet.has(pId)) {
              data.products.push(exP);
              seenProdIds.add(pId);
            }
          });
        }
      }

      if (existingContent && Array.isArray(existingContent.recentTransactions) && Array.isArray(data.recentTransactions)) {
        const deletedTxSet = new Set(Array.isArray(syncMeta.deletedTxIds) ? syncMeta.deletedTxIds.map(String) : []);
        const manualOverrideSet = new Set(Array.isArray(syncMeta.manualStockOverrideIds) ? syncMeta.manualStockOverrideIds.map(String) : []);
        const existingTxMap = new Map(existingContent.recentTransactions.filter(Boolean).map(t => [String(t.id), t]));
        data.recentTransactions.forEach(incTx => {
          if (!incTx || !incTx.id) return;
          const exTx = existingTxMap.get(String(incTx.id));
          if (exTx) {
            if (exTx.closedShiftId === 'TURNO-HIST') {
              incTx.closedShiftId = 'TURNO-HIST';
              incTx.shiftId = 'TURNO-HIST';
            } else {
              if (exTx.closedShiftId && !incTx.closedShiftId) incTx.closedShiftId = exTx.closedShiftId;
              if (exTx.shiftId && !incTx.shiftId) incTx.shiftId = exTx.shiftId;
            }
          }
        });

        const incomingTxIds = new Set(data.recentTransactions.filter(Boolean).map(t => String(t.id)));
        const missingTxs = existingContent.recentTransactions.filter(t => t && t.id && !incomingTxIds.has(String(t.id)) && !deletedTxSet.has(String(t.id)));

        if (missingTxs.length > 0) {
          data.recentTransactions = [...missingTxs, ...data.recentTransactions];

          // If this payload was missing recent POS transactions, ensure the stock deductions of those
          // transactions are not reverted by a stale product snapshot on the client.
          const existingProdMap = new Map((existingContent.products || []).filter(Boolean).map(p => [String(p.id), p]));
          const affectedProdIds = new Set();
          missingTxs.forEach(tx => {
            if (tx.status === 'Reversada' || tx.reversada) return;
            (tx.items || []).forEach(item => {
              if (item && item.id) affectedProdIds.add(String(item.id));
            });
          });

          (data.products || []).forEach(incP => {
            if (!incP || !incP.id) return;
            const pId = String(incP.id);
            if (!affectedProdIds.has(pId) || manualOverrideSet.has(pId)) return;
            const exP = existingProdMap.get(pId);
            if (!exP) return;
            const incStock = parseFloat(String(incP.stock ?? 0).replace(',', '.')) || 0;
            const exStock = parseFloat(String(exP.stock ?? 0).replace(',', '.')) || 0;
            if (exStock < incStock) {
              incP.stock = exStock;
              incP.sold30d = Math.max(Number(incP.sold30d) || 0, Number(exP.sold30d) || 0);
              if (exP.monthlySales) incP.monthlySales = exP.monthlySales;
              if (incP.status !== 'inactive') {
                const isPesaje = (incP.measureType || 'Pesaje') === 'Pesaje';
                const minS = incP.minStock !== undefined ? (parseFloat(String(incP.minStock).replace(',', '.')) || 0) : (isPesaje ? 0.5 : 2);
                incP.status = incP.stock <= 0 ? 'out_of_stock' : (incP.stock <= minS ? 'low_stock' : 'active');
              }
            }
          });
        }
      }

      // Protect cash register reset against stale browser tabs holding old TURNO-011 or TRN-001..TRN-010
      if (existingContent && existingContent.cashShiftLog && data.cashShiftLog) {
        if (
          existingContent.cashShiftLog.status === 'Cerrado' &&
          !existingContent.cashShiftLog.shiftId &&
          data.cashShiftLog.shiftId === 'TURNO-011'
        ) {
          data.cashShiftLog = existingContent.cashShiftLog;
          if (Array.isArray(existingContent.cashShiftsHistory) && existingContent.cashShiftsHistory.length === 0) {
            data.cashShiftsHistory = [];
          }
          if (data.store && existingContent.store) {
            data.store.cashInBox = existingContent.store.cashInBox || 0;
          }
        }
      }
    } catch (mergeErr) {
      console.warn('[Golduke Server] Advertencia en protección concurrente:', mergeErr.message);
    }

    data.updatedAt = new Date().toISOString();
    saveLocalDb(data);

    if (mongoConnected) {
      const rawJson = JSON.stringify(data);
      const gzBuf = zlib.gzipSync(Buffer.from(rawJson, 'utf8'), { level: 6 });
      // Verificar integridad del gzip antes de persistir en MongoDB
      const verifyParsed = JSON.parse(zlib.gunzipSync(gzBuf).toString('utf8'));
      if (!verifyParsed || !Array.isArray(verifyParsed.products)) {
        throw new Error('Verificación de integridad Gzip fallida antes de guardar.');
      }

      await DataModel.updateOne(
        { key: 'main_store' },
        {
          $set: {
            payloadGz: gzBuf,
            payloadEncoding: 'gzip-json-v1',
            contentUpdatedAt: data.updatedAt,
            updatedAt: new Date()
          },
          $unset: { content: '' }
        },
        { upsert: true }
      );

      memoryStoreCache = {
        updatedAt: data.updatedAt,
        data,
        rawJson
      };
    } else if (process.env.VERCEL) {
      return res.status(503).json({ error: 'Error de persistencia: No se pudo conectar a MongoDB Atlas en Vercel.' });
    }

    res.json({ success: true, mode: mongoConnected ? 'MongoDB' : 'Local JSON', updatedAt: data.updatedAt, timestamp: new Date() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// NEXUS AI COPILOT ENGINE (POWERED BY DEEPSEEK-V3 & DETERMINISTIC ANALYTICS)
// ============================================================================

function generateLocalAiFallback(action, prompt, context = {}) {
  const store = context.store || {};
  const kpis = context.kpis || {};
  const inventory = context.inventory || {};
  const debts = context.creditsSummary || {};
  const shift = context.cashShift || {};
  const balance = context.balanceSummary || {};

  const salesTodayVal = Number(kpis.ventasHoy ?? kpis.salesToday ?? 0);
  const salesTodayStr = '$ ' + Math.round(salesTodayVal).toLocaleString('es-CO');
  const cashVal = Number(kpis.efectivoEnCaja ?? kpis.cashInBox ?? shift.cashInDrawer ?? 0);
  const cashStr = '$ ' + Math.round(cashVal).toLocaleString('es-CO');
  const debtTotalVal = Number(kpis.totalCarteraClientes ?? debts.totalCustomerDebt ?? kpis.customerDebts ?? 0);
  const debtTotalStr = '$ ' + Math.round(debtTotalVal).toLocaleString('es-CO');
  const txCount = Number(kpis.transaccionesHoy ?? kpis.transactionsToday ?? 0);
  const skusCount = Number(kpis.skusTotal ?? inventory.skusCount ?? kpis.skusCount ?? 0);
  const invCostVal = Number(kpis.valorInventarioCosto ?? kpis.inventoryValue ?? 0);
  const invCostStr = '$ ' + Math.round(invCostVal).toLocaleString('es-CO');

  if (action === 'whatsapp_cobro' || action === 'cartera' || (prompt && /cobro|deuda|moros|whatsapp/i.test(prompt)) || (action && /cobro|whatsapp/i.test(action))) {
    const debtorName = context.cliente || debts.topDebtors?.[0]?.customer || 'Estimado/a Cliente';
    const rawAmount = context.saldoPendiente || debts.topDebtors?.[0]?.balance || debtTotalVal || 0;
    const debtorAmount = '$ ' + Math.round(Number(rawAmount)).toLocaleString('es-CO');
    const storeName = context.empresa || store.name || 'Golduke Joyería';
    const dueDateStr = context.fechaVencimiento ? ` (Vence: ${context.fechaVencimiento})` : '';

    return `### 📋 Mensaje de Cobranza WhatsApp • ${debtorName}

* **Cliente:** **${debtorName}**
* **Saldo Pendiente:** **${debtorAmount} COP**${dueDateStr}
* **Comercio:** **${storeName}**

---

### 📲 Copia Sugerida para WhatsApp:

> *"Hola **${debtorName}**, te saludamos con mucho aprecio de parte del equipo de **${storeName}**. Esperamos que te encuentres muy bien. 👋*
>
> *Nos ponemos en contacto cordialmente para recordarte que presentas un saldo pendiente de **${debtorAmount} COP** en tu cuenta.*
>
> *Queremos facilitarte el proceso para ponerte al día. Puedes realizar tu pago mediante transferencia a nuestras cuentas autorizadas o directamente en el punto de venta.*
>
> *¿Nos confirmas si te queda bien realizar el abono el día de hoy? ¡Agradecemos mucho tu compromiso y lealtad con nosotros! ✨"*

> 💡 **Nota:** Conecta tu API Key de **DeepSeek-V3** en ⚙️ para generar variaciones de tono (amistoso, formal, urgente) según los días de mora.`;
  }

  if (action === 'balance' || (prompt && /balance|patrimonio|activo|pasivo/i.test(prompt))) {
    const assetsVal = Number(context.activos?.totalActivos ?? balance.totalAssets ?? 0);
    const liabVal = Number(context.pasivos?.totalPasivos ?? balance.totalLiabilities ?? 0);
    const equityVal = Number(context.patrimonioNeto ?? balance.netEquity ?? (assetsVal - liabVal));

    const assetsStr = '$ ' + Math.round(assetsVal).toLocaleString('es-CO');
    const liabStr = '$ ' + Math.round(liabVal).toLocaleString('es-CO');
    const equityStr = '$ ' + Math.round(equityVal).toLocaleString('es-CO');

    return `### ⚖️ Interpretación Ejecutiva del Balance General

* **Total Activos:** **${assetsStr} COP** (Inventario + Disponible en Caja + Cuentas por Cobrar + Activos Fijos)
* **Total Pasivos:** **${liabStr} COP** (Obligaciones con proveedores y taller)
* **Patrimonio Neto:** **${equityStr} COP** (Solvencia y respaldo patrimonial real)

#### 🔍 Diagnóstico Financiero:
1. **Solvencia Patrimonial:** El negocio presenta un patrimonio neto de **${equityStr} COP**, demostrando solidez financiera frente a terceros.
2. **Estructura de Capital:** La mayor proporción de los activos está concentrada en existencias de valor comercializable. Mantener una rotación ágil del inventario garantizará liquidez inmediata constante.
3. **Control de Endeudamiento:** Los pasivos representan compromisos operativos con proveedores habituales que deben coordinarse con las fechas de recaudación de ventas.

> 💡 **Nota:** Conecta tu API Key de **DeepSeek-V3** en ⚙️ para cálculo de razones corrientes y análisis predictivo en tiempo real.`;
  }

  if (action === 'hueso' || (prompt && /hueso|rotaci|lento|estancad/i.test(prompt))) {
    const outOfStock = Number(kpis.agotadosCount ?? inventory.outOfStockCount ?? 0);
    return `### 📦 Auditoría de Stock de Baja Rotación (Hueso)

* **Total Referencias en Catálogo:** **${skusCount} SKUs**
* **Alertas de Stock en Cero / Agotados:** **${outOfStock} productos**
* **Valorización Global Inventario:** **${invCostStr} COP**

#### 🎯 Estrategia Recomendada para Liberar Capital:
1. **Combos Estratégicos (Cross-selling):** Agrupa referencias de baja rotación como incentivo o accesorio complementario en compras principales con un pequeño descuento promocional.
2. **Campaña de Oportunidad:** Crea una sección temporal de liquidación o descuento exclusivo en el mostrador para renovar inventario antes de nuevas compras.
3. **Recuperación de Materia Prima:** En joyería de metales finos, los artículos de muy lenta salida pueden transformarse o fundirse para reutilizar el valor del metal sin pérdida de inversión.

> 💡 **Nota:** Activa **DeepSeek-V3** para análisis detallado SKU por SKU.`;
  }

  if (action === 'caja' || (prompt && /caja|turno|arqueo|descuadr|fuga/i.test(prompt))) {
    return `### 🚨 Auditoría de Turno de Caja & Fugas

* **Estado del Turno:** **${shift.status || 'Activo'}** (Operador: ${shift.operator || 'Cajero en turno'})
* **Efectivo Físico Esperado en Cajón:** **${cashStr} COP**
* **Ventas Realizadas Hoy:** **${salesTodayStr} COP** en **${txCount} transacciones**

#### 🛡️ Puntos Clave de Control:
1. **Cuadre Físico vs Sistema:** Al cerrar turno, asegúrate de contar el efectivo físico antes de ver la cifra del sistema para evitar sesgos.
2. **Revisión de Gastos Operativos Menores:** Verifica que cualquier salida de efectivo de caja chica tenga su soporte o comprobante firmado.
3. **Medios Digitales:** Las transferencias y tarjetas reportadas deben coincidir exactamente con los comprobantes bancarios y vouchers.

> 💡 **Nota:** Conecta tu API Key de **DeepSeek-V3** en ⚙️ para auditoría forense de transacciones.`;
  }

  // Diagnóstico Diario / General Default
  return `### 📊 Diagnóstico Ejecutivo del Negocio • ${new Date().toLocaleDateString('es-CO')}

* 💰 **Ventas Facturadas Hoy:** **${salesTodayStr} COP** (${txCount} tickets)
* 💵 **Efectivo en Caja:** **${cashStr} COP**
* 📉 **Cartera Pendiente por Cobrar:** **${debtTotalStr} COP**
* 📦 **Inventario Activo:** **${inventory.skusCount || kpis.skusCount || 0} referencias** ($ ${Math.round(Number(kpis.inventoryValue || 0)).toLocaleString('es-CO')} COP)

#### 🚀 3 Recomendaciones del Día:
1. **Gestión de Cartera Activa:** Tienes **${debtTotalStr} COP** en créditos de clientes. Enviar recordatorios cordiales por WhatsApp hoy mismo aumentará la liquidez inmediata.
2. **Impulso de Ticket Promedio:** Las transacciones de hoy promedian **$ ${txCount > 0 ? Math.round(Number(kpis.salesToday || 0) / txCount).toLocaleString('es-CO') : '0'} COP**. Capacita a los vendedores para ofrecer artículos complementarios.
3. **Cierre de Turno Riguroso:** Realiza el arqueo ciego al terminar la jornada para garantizar 0 descuadres entre efectivo físico y libro contable.

> 💡 **Nota:** Este análisis inicial fue procesado con el motor analítico interno. Para activar análisis predictivo en tiempo real con **DeepSeek-V3**, ingresa tu API Key en el botón ⚙️ de la parte superior.`;
}

// GET /api/ai/status - Check DeepSeek status
app.get('/api/ai/status', (req, res) => {
  const localStore = loadLocalDb()?.store || {};
  const hasEnvKey = !!process.env.DEEPSEEK_API_KEY;
  const hasStoreKey = !!localStore.deepseekApiKey;
  res.json({
    status: 'ok',
    hasApiKey: hasEnvKey || hasStoreKey,
    provider: 'DeepSeek',
    model: 'deepseek-chat',
    features: ['diagnostico', 'cartera_whatsapp', 'auditoria_caja', 'interpretacion_balance', 'stock_hueso']
  });
});

// POST /api/ai/copilot - Consult DeepSeek API or Fallback
app.post('/api/ai/copilot', async (req, res) => {
  try {
    const { prompt, action = 'chat', context = {}, apiKey: clientApiKey } = req.body || {};
    
    // Resolve DeepSeek API Key: Client Key -> ENV -> Store in DB
    const localStore = loadLocalDb()?.store || {};
    const resolvedApiKey = (clientApiKey || process.env.DEEPSEEK_API_KEY || localStore.deepseekApiKey || '').trim();

    if (!resolvedApiKey) {
      const simulatedReply = generateLocalAiFallback(action, prompt, context);
      return res.json({
        ok: true,
        simulated: true,
        needsApiKey: true,
        reply: simulatedReply,
        model: 'nexus-local-fallback'
      });
    }

    const systemPrompt = `Eres Nexus AI Copilot, el Director Financiero (CFO) y Consultor Estratégico Ejecutivo del software de gestión comercial.
Tu propósito es analizar los datos operativos, comerciales y contables ya consolidados para brindar diagnósticos claros, alertas oportunas y recomendaciones de alto impacto para maximizar la rentabilidad y liquidez.

REGLAS INQUEBRANTABLES:
1. Las cifras que recibes en el contexto (ventas, costos, gastos, utilidades, inventarios, deudas) provienen del motor contable oficial y son 100% exactas. NUNCA inventes números distintos ni recalcules sumas o balances.
2. Mantén un tono ejecutivo, directo, persuasivo y constructivo. Sé conciso y profesional.
3. Utiliza formato Markdown limpio con viñetas, negritas, emojis estratégicos y cifras en pesos colombianos ($ COP) formateadas legibles.
4. Si el usuario solicita un mensaje de cobro para WhatsApp, redacta un mensaje cortés, empático pero firme, listo para copiar y enviar al cliente.
5. Si detectas márgenes bajos, gastos desmedidos o descuadres de turno, menciónalos con prioridad como alertas críticas.`;

    const userMessageContent = `[ESTADO CONSOLIDADO DEL NEGOCIO (DATOS OFICIALES)]
${JSON.stringify(context, null, 2)}

[ACCION SOLICITADA: ${action.toUpperCase()}]
${prompt || 'Realiza un diagnóstico estratégico del estado actual del negocio con recomendaciones accionables.'}`;

    const deepseekResponse = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${resolvedApiKey}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessageContent }
        ],
        temperature: 0.35,
        max_tokens: 1000
      }),
      signal: AbortSignal.timeout(28000)
    });

    if (!deepseekResponse.ok) {
      const errText = await deepseekResponse.text();
      let errMsg = `Error de DeepSeek API (${deepseekResponse.status})`;
      try {
        const errJson = JSON.parse(errText);
        if (errJson.error?.message) errMsg += `: ${errJson.error.message}`;
      } catch (_) {}

      if (deepseekResponse.status === 401) {
        return res.status(401).json({
          ok: false,
          needsApiKey: true,
          error: 'La API Key de DeepSeek es inválida o expiró. Verifica tu clave en platform.deepseek.com'
        });
      }
      return res.status(deepseekResponse.status).json({ ok: false, error: errMsg });
    }

    const aiData = await deepseekResponse.json();
    const replyText = aiData.choices?.[0]?.message?.content || 'No se recibió respuesta del modelo.';

    return res.json({
      ok: true,
      simulated: false,
      reply: replyText,
      model: aiData.model || 'deepseek-chat',
      usage: aiData.usage
    });
  } catch (err) {
    console.error('[Nexus AI Error]:', err);
    return res.status(500).json({ ok: false, error: 'Error procesando solicitud de IA: ' + err.message });
  }
});

if (!process.env.VERCEL && require.main === module) {
  app.listen(PORT, () => {
    console.log(`[Golduke Server] Servidor Golduke POS SaaS corriendo en http://localhost:${PORT}`);
  });
}

module.exports = app;

