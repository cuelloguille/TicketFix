require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./db');
const sheets = require('./sheets');

const app = express();
app.use(cors({ origin: true }));
app.use(express.json());
const PORT = Number(process.env.PORT || 4000);
const SHEET_URL = process.env.SHEET_URL || 'https://docs.google.com/spreadsheets/d/1f0ymP5QIl2cnY6kU2ye2qskKRVHImZTpyAv9_JUZhRU/edit';

function carrierForBarcode(barcode) {
  if (/^\d{11}$/.test(barcode)) return 'Mercado Libre';
  if (/^\d{15}$/.test(barcode)) return 'Andreani';
  if (/^[A-Z0-9]{18}(?![A-Z0-9])/i.test(barcode)) return 'Correo'; // código solo o QR completo con datos del destino
  return 'Sin identificar';
}

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  try { req.user = jwt.verify(token, process.env.JWT_SECRET); next(); }
  catch { return res.status(401).json({ error: 'Sesión inválida o vencida.' }); }
}
function admin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Se requiere permiso de administrador.' });
  next();
}

app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'Control de Armado' }));

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Ingresá usuario y contraseña.' });
    const [rows] = await db.execute('SELECT id,username,password_hash,full_name,role,active FROM users WHERE username=?', [username]);
    const u = rows[0];
    if (!u || !u.active || !(await bcrypt.compare(password, u.password_hash))) return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    const token = jwt.sign({ id: u.id, username: u.username, name: u.full_name, role: u.role }, process.env.JWT_SECRET, { expiresIn: '12h' });
    res.json({ token, user: { id: u.id, username: u.username, name: u.full_name, role: u.role } });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Error al iniciar sesión.' }); }
});

// Agrega las columnas nuevas si la base todavía no las tiene. Los escaneos viejos quedan con sheet_status NULL (no se reenvían).
async function migrate() {
  const [cols] = await db.query("SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='scans'");
  const have = new Set(cols.map(c => c.name));
  const wanted = {
    branch: 'VARCHAR(80) NULL',
    sheet_status: 'VARCHAR(12) NULL',
    sheet_event_id: 'INT NULL',
    sheet_state: 'VARCHAR(40) NULL'
  };
  for (const [name, type] of Object.entries(wanted)) {
    if (!have.has(name)) await db.query(`ALTER TABLE scans ADD COLUMN ${name} ${type}`);
  }
}

// Los escaneos se guardan primero en MySQL y van a la planilla de a uno. Si Google falla quedan "pending" y se reintentan.
let sheetQueue = Promise.resolve();
function syncScan(id) {
  const job = sheetQueue.then(async () => {
    const [rows] = await db.execute(`SELECT s.id, s.barcode, s.product_name, s.branch, s.sheet_status,
      UNIX_TIMESTAMP(s.scanned_at) AS ts, u.username, u.full_name
      FROM scans s JOIN users u ON u.id=s.user_id WHERE s.id=?`, [id]);
    const s = rows[0];
    if (!s || s.sheet_status !== 'pending') return null;
    try {
      const ev = await sheets.sendScan({
        scanId: s.id, barcode: s.barcode, product: s.product_name || '', sede: s.branch,
        username: s.username, worker: s.full_name, carrier: carrierForBarcode(s.barcode),
        scannedAt: Math.round(Number(s.ts) * 1000)
      });
      await db.execute("UPDATE scans SET sheet_status='ok', sheet_event_id=?, sheet_state=? WHERE id=?", [ev.id, ev.estado, id]);
      return ev;
    } catch (e) {
      if (e.code === 'CREDENCIAL') await db.execute("UPDATE scans SET sheet_status='rejected' WHERE id=?", [id]);
      throw e;
    }
  });
  sheetQueue = job.catch(e => console.error(`Planilla, escaneo ${id}:`, e.message));
  return job;
}

let retrying = false;
async function retryPending() {
  if (retrying) return;
  retrying = true;
  try {
    const [rows] = await db.query("SELECT id FROM scans WHERE sheet_status='pending' ORDER BY id LIMIT 50");
    for (const r of rows) {
      try { await syncScan(r.id); }
      catch (e) { if (!['CREDENCIAL', 'SUCURSAL'].includes(e.code)) break; }
    }
  } catch (e) { console.error('Reintento de planilla:', e.message); }
  finally { retrying = false; }
}

app.get('/api/branches', auth, async (_req, res) => res.json({ branches: await sheets.branches(), sheetUrl: SHEET_URL }));

app.post('/api/scans', auth, async (req, res) => {
  try {
    const barcode = String(req.body.barcode || '').trim();
    const branch = String(req.body.branch || '').trim();
    if (!barcode) return res.status(400).json({ error: 'No se recibió un código de barras.' });

    // Las tres lecturas no dependen entre sí: van juntas en lugar de una detrás de otra.
    // Las validaciones se siguen revisando en el mismo orden de antes.
    // La consulta de duplicados usa un rango de fechas (equivale a DATE(scanned_at)=DATE(NOW())) para aprovechar idx_scanned_at.
    const [branchList, [duplicate], [products]] = await Promise.all([
      sheets.branches(),
      db.execute(
        "SELECT id FROM scans WHERE barcode=? AND scanned_at>=CURDATE() AND scanned_at<CURDATE()+INTERVAL 1 DAY AND COALESCE(sheet_status,'')<>'rejected' LIMIT 1",
        [barcode]
      ),
      db.execute('SELECT name FROM products WHERE barcode=?', [barcode])
    ]);
    if (!branchList.includes(branch)) return res.status(400).json({ error: 'Elegí la sucursal antes de escanear.' });
    if (/^[A-Z]{1,4}\d{1,4}$/.test(barcode.toUpperCase().replace(/[^A-Z0-9]/g, ''))) {
      return res.status(400).json({ error: 'Eso es una credencial. El operario es el usuario que inició sesión.' });
    }
    if (duplicate.length) {
      return res.status(409).json({ error: 'Pedido ya ticado.', duplicate: true, barcode });
    }

    const productName = products[0]?.name || null;
    const [result] = await db.execute("INSERT INTO scans (user_id,barcode,product_name,scanned_at,branch,sheet_status) VALUES (?,?,?,NOW(),?,'pending')", [req.user.id, barcode, productName, branch]);
    // La fecha guardada se lee mientras se espera a la planilla, no antes.
    const savedQuery = db.execute(`SELECT DATE_FORMAT(scanned_at,'%Y-%m-%d %H:%i:%s') AS scanned_at FROM scans WHERE id=?`, [result.insertId]);
    savedQuery.catch(() => {}); // el error se atiende más abajo, en el await

    // Se espera a la planilla unos segundos para mostrar su resultado; si tarda más, sigue en segundo plano.
    let sheet = null;
    let timer;
    try {
      sheet = await Promise.race([
        syncScan(result.insertId),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 12000); })
      ]);
    } catch (e) {
      if (e.code === 'CREDENCIAL') return res.status(400).json({ error: e.message });
    } finally { clearTimeout(timer); }
    const [saved] = await savedQuery;
    res.status(201).json({ id: result.insertId, barcode, productName, branch, worker: req.user.name, scannedAt: saved[0].scanned_at, sheet });
  } catch (e) { console.error(e); res.status(500).json({ error: 'No se pudo guardar el escaneo.' }); }
});

app.get('/api/scans', auth, admin, async (req, res) => {
  try {
    const [rows] = await db.execute(`SELECT s.id, DATE_FORMAT(s.scanned_at,'%Y-%m-%d %H:%i:%s') AS scannedAt,
      u.full_name AS worker, s.barcode, s.product_name AS productName, s.branch, s.sheet_status AS sheetStatus, s.sheet_state AS sheetState
      FROM scans s JOIN users u ON u.id=s.user_id ORDER BY s.scanned_at DESC LIMIT 1000`);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: 'No se pudo consultar el historial.' }); }
});

app.get('/api/users', auth, admin, async (_req, res) => {
  const [rows] = await db.execute('SELECT id,username,full_name AS fullName,role,active FROM users ORDER BY full_name');
  res.json(rows);
});
app.post('/api/users', auth, admin, async (req, res) => {
  try {
    const { username, password, fullName, role = 'worker' } = req.body;
    if (!username || !password || !fullName) return res.status(400).json({ error: 'Completá usuario, contraseña y nombre.' });
    if (!['admin','worker'].includes(role)) return res.status(400).json({ error: 'Rol inválido.' });
    const hash = await bcrypt.hash(password, 12);
    await db.execute('INSERT INTO users (username,password_hash,full_name,role) VALUES (?,?,?,?)', [username, hash, fullName, role]);
    res.status(201).json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.code === 'ER_DUP_ENTRY' ? 'Ese usuario ya existe.' : 'No se pudo crear el usuario.' }); }
});
app.post('/api/products', auth, admin, async (req, res) => {
  try {
    const { barcode, name } = req.body;
    if (!barcode || !name) return res.status(400).json({ error: 'Completá código y nombre del producto.' });
    await db.execute('INSERT INTO products (barcode,name) VALUES (?,?) ON DUPLICATE KEY UPDATE name=VALUES(name)', [String(barcode).trim(), name.trim()]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar el producto.' }); }
});
migrate().then(() => {
  app.listen(PORT, '0.0.0.0', () => console.log(`Control de Armado escuchando en http://0.0.0.0:${PORT}`));
  sheets.branches(); // deja las sucursales cargadas antes del primer escaneo
  retryPending();
  setInterval(retryPending, 60000);
}).catch(e => { console.error('No se pudo preparar la base:', e.message); process.exit(1); });
