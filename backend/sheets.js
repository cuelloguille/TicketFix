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
let cache = { at: 0, list: FALLBACK, loaded: false };
let refreshing = null;

function refreshBranches() {
  if (!refreshing) {
    refreshing = call({ action: 'sucursales' }, 10000)
      .then(({ sucursales }) => { cache = { at: Date.now(), list: sucursales, loaded: true }; })
      .catch(e => {
        console.error('Sucursales:', e.message);
        cache.at = Date.now() - 4 * 60 * 1000; // reintenta en un minuto
      })
      .finally(() => { refreshing = null; });
  }
  return refreshing;
}

// Las sucursales salen de la hoja Config; si Google no responde se usa la última lista conocida.
// Una vez cargada, la lista vencida se sigue usando mientras se renueva en segundo plano,
// así un escaneo nunca espera a Google por las sucursales.
async function branches() {
  if (Date.now() - cache.at > 5 * 60 * 1000) {
    if (cache.loaded) refreshBranches();
    else await refreshBranches();
  }
  return cache.list;
}

const sendScan = scan => call({ action: 'scan', ...scan }).then(d => d.evento);

module.exports = { branches, sendScan };
