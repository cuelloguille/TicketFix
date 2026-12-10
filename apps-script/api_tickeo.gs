/**
 * Puente entre Control de Armado (la app) y la planilla de picking.
 * Se agrega como archivo NUEVO en el mismo proyecto de Apps Script: no reemplaza ni modifica el script existente.
 * Reutiliza sus funciones (interpretar, duplicado_, agregarEvento_, etc.) para que Panel y Auditoría sigan igual.
 * Propiedad de script requerida: API_TOKEN (la misma clave que SHEETS_TOKEN en el backend).
 */
function doPost(e) {
  let out;
  try {
    const d = JSON.parse(e.postData.contents);
    const token = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
    if (!token || d.token !== token) out = { ok: false, code: 'TOKEN', error: 'Token inválido' };
    else if (d.action === 'sucursales') out = { ok: true, sucursales: apiSucursales_() };
    else if (d.action === 'scan') out = apiScan_(d);
    else out = { ok: false, code: 'ACCION', error: 'Acción desconocida' };
  } catch (err) {
    out = { ok: false, code: 'INTERNO', error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function apiSucursales_() {
  return leerConfig_().puestos.map(function (p) { return p.sede; })
    .filter(function (s, i, a) { return s && a.indexOf(s) === i; });
}

function apiNombre_(s) {
  return String(s || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/** Operario de Config que corresponde al usuario de la app: por código (usuario) o por nombre completo. */
function apiOperario_(cfg, d) {
  const op = cfg.operarios.filter(function (o) { return o.codigo === alfanum_(d.username || ''); })[0] ||
    cfg.operarios.filter(function (o) { return apiNombre_(o.nombre) === apiNombre_(d.worker); })[0];
  return op ? op.nombre : String(d.worker || '').trim() || SIN_OPERARIO;
}

function apiScan_(d) {
  const ss = SpreadsheetApp.getActive();
  const texto = String(d.barcode || '').trim();
  const lock = LockService.getDocumentLock(); // el mismo candado que usa alEditar
  if (!lock) throw new Error('El script tiene que estar dentro de la planilla');
  lock.waitLock(25000);
  try {
    const cfg = leerConfig_(ss);
    const puesto = cfg.puestos.filter(function (p) { return p.sede === d.sede; })[0];
    if (!puesto) return { ok: false, code: 'SUCURSAL', error: 'La sucursal no está activa en Config' };
    const cola = leerEventos_(ss, MAX_COLA);

    // Un reintento del mismo escaneo no se registra dos veces.
    const marca = 'App #' + d.scanId;
    const ya = cola.filas.filter(function (ev) {
      return ev.original.trim() === texto && ev.detalle.split(' | ').indexOf(marca) !== -1;
    })[0];
    if (ya) return apiRespuesta_(ya);

    const r = apiInterpretar_(texto, puesto.sede, cfg, String(d.carrier || ''));
    if (r.evento === 'Cambio de operario' || r.evento === 'Credencial desconocida') {
      return { ok: false, code: 'CREDENCIAL', error: 'Eso es una credencial. En la app el operario es el usuario que inició sesión.' };
    }

    let t = new Date(Number(d.scannedAt));
    const detalles = [marca];
    if (d.product) detalles.push('Producto: ' + d.product);
    if (r.detalle) detalles.push(r.detalle);
    const ult = cola.filas[cola.filas.length - 1];
    if (ult && ult.fecha - t > 60000) { // llegó tarde: se respeta el orden de Eventos, igual que procesarPendientes
      detalles.push('Procesado tarde: escaneado el ' + fmt_(t, 'dd/MM HH:mm:ss'));
      t = ahora_();
    }

    let estado = r.estado;
    if (estado !== 'Revisar' && r.pedido) {
      const dup = duplicado_(cola, r);
      if (dup) {
        estado = 'Duplicado';
        detalles.push('Ya registrado el ' + fmt_(dup.fecha, 'dd/MM HH:mm:ss') + ' en ' + dup.sede + ' por ' + dup.operario + ' (evento ' + dup.id + ')');
      } else if (r.correlativo) {
        const aviso = fueraDeRango_(cola, r, cfg);
        if (aviso) { estado = 'Revisar'; detalles.push(aviso); }
      }
    }

    const nombre = apiOperario_(cfg, d);
    const hoja = ss.getSheetByName(puesto.hoja);
    crecerPuesto_(hoja);
    const fila = Math.max(FILA_DATOS_PUESTO, hoja.getLastRow() + 1);
    const ev = agregarEvento_(cola, base_(t, puesto, nombre, fila, texto, r, estado, detalles));
    const color = estado === 'Duplicado' ? COLOR.dup : estado === 'Revisar' ? COLOR.rev : COLOR.ok;
    hoja.getRange(fila, 1, 1, 8).setValues([[seguro_(texto), t, nombre, r.canal, seguro_(r.pedido),
      estado.toUpperCase(), seguro_(detalles.join(' | ')), ev.id]]).setBackground(color);
    mensaje_(hoja, estado.toUpperCase() + ' - ' + r.pedido + ' - ' + r.canal + ' - ' + fmt_(t, 'HH:mm:ss'), color);
    return apiRespuesta_(ev);
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

/** Reglas de la planilla más el transportista que detecta la app. */
function apiInterpretar_(texto, sede, cfg, carrier) {
  const r = interpretar(texto, sede, cfg);
  if (r.evento !== 'Armado') return r;
  // Etiqueta de Andreani o Correo que ninguna regla de Config reconoce: se registra con su transportista como canal.
  // En la de Correo, además, los dígitos sueltos del código alfanumérico no son un número de pedido.
  const etiqueta = carrier === 'Andreani' || carrier === 'Correo';
  if (etiqueta && (r.canal === 'Sin identificar' || (carrier === 'Correo' && !/^\d+$/.test(texto)))) {
    return { evento: 'Armado', estado: 'OK', canal: carrier, logistica: carrier, pedido: texto,
      tipo: 'N° de envío (etiqueta)', correlativo: false, detalle: '' };
  }
  if (!r.logistica && carrier && carrier !== 'Sin identificar') r.logistica = carrier;
  return r;
}

function apiRespuesta_(ev) {
  return { ok: true, evento: { id: ev.id, estado: ev.estado, canal: ev.canal, logistica: ev.logistica,
    pedido: ev.pedido, operario: ev.operario, sede: ev.sede, detalle: ev.detalle } };
}
