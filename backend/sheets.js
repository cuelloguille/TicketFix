// Cliente del Apps Script de la planilla (apps-script/api_tickeo.gs).
async function call(payload, timeoutMs = 60000) {
  const url = process.env.SHEETS_WEBAPP_URL;
  if (!url || !process.env.SHEETS_TOKEN) throw new Error('Falta configurar SHEETS_WEBAPP_URL y SHEETS_TOKEN.');
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, token: process.env.SHEETS_TOKEN }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`La planilla respondió algo inesperado (HTTP ${r.status}).`); }
  if (!data.ok) throw Object.assign(new Error(data.error || 'Error en la planilla.'), { code: data.code });
  return data;
}

const FALLBACK = (process.env.BRANCHES || 'Soler,Charcas').split(',').map(x => x.trim()).filter(Boolean);
let cache = { at: 0, list: FALLBACK };

// Las sucursales salen de la hoja Config; si Google no responde se usa la última lista conocida.
async function branches() {
  if (Date.now() - cache.at > 5 * 60 * 1000) {
    try {
      const { sucursales } = await call({ action: 'sucursales' }, 10000);
      cache = { at: Date.now(), list: sucursales };
    } catch (e) {
      console.error('Sucursales:', e.message);
      cache.at = Date.now() - 4 * 60 * 1000; // reintenta en un minuto
    }
  }
  return cache.list;
}

const sendScan = scan => call({ action: 'scan', ...scan }).then(d => d.evento);

module.exports = { branches, sendScan };
