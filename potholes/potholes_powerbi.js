/*
 * POTHOLES: cuándo se recibió, cuándo se completó y cuáles pasaron de 24 horas
 * ----------------------------------------------------------------------------
 * Para reportes de Power BI (app.powerbigov.us y app.powerbi.com).
 *
 *   1. En Edge o Chrome abre el reporte donde salen los potholes.
 *   2. Presiona F12 y entra a "Console". Si lo pide, escribe:  allow pasting
 *   3. Pega TODO este archivo y presiona Enter. Sale un panel abajo a la derecha.
 *   4. Haz clic en cualquier filtro del reporte. El panel busca la tabla y las fechas.
 *   5. Revisa el ejemplo y presiona "Extraer y descargar Excel".
 *   6. Si quieres el mapa, presiona "Crear mapa" cuando termine el Excel. Necesita la capa
 *      de carreteras de ArcGIS: pégala en "Más opciones" o aquí abajo, en CFG.
 *
 * Solo lee lo que tu cuenta ya puede ver, con la sesión abierta en esa pestaña.
 * No cambia nada en el sistema. El Excel y el mapa se arman dentro de tu navegador.
 *
 * Los enlaces de ArcGIS son opcionales. Si los pones, el script baja de ahí la edad de
 * los work requests y las carreteras. Lo único que manda es condado, tipo y número de
 * ruta; nunca los datos de un work request.
 */
(() => {
  'use strict';

  const VERSION = '2.0';
  if (window.__potholes) {
    try { window.__potholes.cerrar(); } catch (e) { /* ya estaba cerrado */ }
  }

  const CFG = {
    palabras: ['pothole', 'pot hole', 'pot-hole'],
    limite: 24,        // horas
    ventana: 30000,    // filas por consulta: el máximo que entrega Power BI
    maxColumnas: 60,
    paralelo: 4,
    // Opcionales. También se pueden pegar en el panel, en "Más opciones".
    mapa: '',          // mapa o capa de ArcGIS con el número de work request y su edad en días
    carreteras: '',    // capa de ArcGIS con condado, tipo de ruta, número y millas (o varias, separadas por un espacio)
  };
  const HORA = 3600000;
  const DIA = 24 * HORA;
  const LIMITE = CFG.limite * HORA;

  // =====================================================================
  // Utilidades
  // =====================================================================
  let activo = true;
  const registro = [];

  // El registro va en el diagnóstico, así que nunca guarda direcciones ni identificadores.
  function anotar(texto) {
    const limpio = String(texto)
      .replace(/https?:\/\/[^\s"']+/gi, '<url>')
      .replace(/[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}/gi, '<id>')
      .slice(0, 400);
    registro.push(new Date().toTimeString().slice(0, 8) + ' ' + limpio);
    if (registro.length > 150) registro.shift();
  }

  const pausa = ms => new Promise(r => setTimeout(r, ms));
  const guid = () => (crypto.randomUUID ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16)));
  const cifra = n => Number(n || 0).toLocaleString('en-US');
  const clave = c => c.t + '\u0001' + c.c;
  const vacio = v => v === null || v === undefined || (typeof v === 'string' && !v.trim());

  // "WorkRequest_RcvdDt" -> "work request rcvd dt"
  const norm = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9#]+/g, ' ')
    .toLowerCase().trim();

  async function enParalelo(lista, fn) {
    const salida = new Array(lista.length);
    let i = 0;
    const obrero = async () => {
      while (i < lista.length) { const k = i++; salida[k] = await fn(lista[k], k); }
    };
    await Promise.all(Array.from({ length: Math.min(CFG.paralelo, lista.length) }, obrero));
    return salida;
  }

  // =====================================================================
  // 1. Escuchar las consultas que hace el propio reporte
  //    De ahí salen la dirección, el modelo y el permiso temporal de la sesión.
  // =====================================================================
  const modelos = new Map();     // modelId -> modelo
  const esquemas = new Map();    // modelId -> esquema que pidió la página
  let esperas = [];              // consultas detenidas hasta que se renueve la sesión

  const XP = XMLHttpRequest.prototype;
  const original = { open: XP.open, setRequestHeader: XP.setRequestHeader, send: XP.send };
  const pedidos = new WeakMap();
  const propios = new WeakSet();

  const gancho = {
    open(metodo, url) {
      if (activo && !propios.has(this)) pedidos.set(this, { url: String(url), cab: {} });
      return original.open.apply(this, arguments);
    },
    setRequestHeader(nombre, valor) {
      const p = pedidos.get(this);
      if (p) p.cab[nombre] = valor;
      return original.setRequestHeader.apply(this, arguments);
    },
    send(cuerpo) {
      const p = pedidos.get(this);
      if (p && activo) {
        try { alEnviar(this, p, cuerpo); } catch (e) { anotar('gancho: ' + e.message); }
      }
      return original.send.apply(this, arguments);
    },
  };
  Object.assign(XP, gancho);

  function alEnviar(xhr, p, cuerpo) {
    if (/conceptualschema/i.test(p.url)) {
      xhr.addEventListener('load', () => {
        try {
          guardarEsquemas(xhr.responseType === 'json' ? xhr.response : JSON.parse(xhr.responseText));
        } catch (e) { /* respuesta en otro formato: el esquema se pide aparte */ }
      });
      return;
    }
    if (typeof cuerpo !== 'string' || !cuerpo.includes('SemanticQueryDataShapeCommand')) return;
    const b = JSON.parse(cuerpo);
    if (b.modelId === undefined || !b.queries || !b.queries.length) return;

    const id = String(b.modelId);
    let m = modelos.get(id);
    if (!m) {
      m = { id, usados: new Set(), tablas: null, opciones: [] };
      modelos.set(id, m);
      anotar('reporte detectado');
    }
    m.plantilla = {
      url: new URL(p.url, location.href).href,
      cab: Object.assign({}, p.cab),
      cred: xhr.withCredentials,
      cuerpo: b,
    };
    m.titulo = document.title;
    for (const q of b.queries) {
      for (const k of ((q.Query || {}).Commands || [])) {
        const s = k.SemanticQueryDataShapeCommand;
        if (s && s.Query) camposUsados(s.Query, m.usados);
      }
    }
    esperas = esperas.filter(e => (e.m === m ? (e.listo(), false) : true));
    setTimeout(() => alCapturar(m), 0);
  }

  // Columnas que el reporte ya enseña en sus gráficas y tablas.
  function camposUsados(q, conjunto) {
    const alias = {};
    (q.From || []).forEach(f => { if (f.Entity) alias[f.Name] = f.Entity; });
    (function ver(o) {
      if (!o || typeof o !== 'object') return;
      const s = o.Property && o.Expression && o.Expression.SourceRef;
      if (s) {
        const t = s.Entity || alias[s.Source];
        if (t) conjunto.add(clave({ t, c: o.Property }));
      }
      Object.values(o).forEach(ver);
    })(q);
  }

  function guardarEsquemas(j) {
    for (const s of (j && j.schemas) || []) {
      if (s.schema && s.schema.Entities) esquemas.set(String(s.modelId), s.schema);
    }
  }

  // =====================================================================
  // 2. Hablar con Power BI
  // =====================================================================
  const FIN = new Error('cerrado');

  function enviar(r) {
    return new Promise(listo => {
      const x = new XMLHttpRequest();
      propios.add(x);
      x.open(r.metodo || 'POST', r.url, true);
      for (const n of Object.keys(r.cab || {})) {
        try { x.setRequestHeader(n, r.cab[n]); } catch (e) { /* encabezado no permitido */ }
      }
      x.withCredentials = !!r.cred;
      x.timeout = 240000;
      x.onload = () => listo({ estado: x.status, texto: x.responseText });
      x.onerror = () => listo({ estado: 0, texto: '' });
      x.ontimeout = () => listo({ estado: 0, texto: '', tardo: true });
      x.send(r.cuerpo === undefined ? null : JSON.stringify(r.cuerpo));
    });
  }

  // Los encabezados de rastreo los vuelve a poner la página; repetirlos daría error.
  function cabeceras(cab) {
    const id = guid();
    const salida = {};
    for (const n of Object.keys(cab)) {
      if (/^(traceparent|tracestate|request-id|request-context|x-ms-request-(root-)?id)$/i.test(n)) continue;
      salida[n] = /^(requestid|x-ms-(root|parent)-activity-id)$/i.test(n) ? id : cab[n];
    }
    return salida;
  }

  function falla(codigo, detalle) {
    const e = new Error(detalle || codigo || 'error');
    e.codigo = codigo;
    return e;
  }

  function sesionNueva(m) {
    return new Promise(listo => {
      esperas.push({ m, listo });
      ui.pedirClic('La sesión del reporte venció. Haz clic en cualquier filtro del reporte y sigo donde iba.');
    });
  }

  // Manda un pedido con la sesión del reporte y reintenta lo que es pasajero.
  async function conSesion(m, armar) {
    let renovadas = 0;
    for (let i = 0; ; i++) {
      if (!activo) throw FIN;
      const p = m.plantilla;
      const r = await enviar(armar(p));
      if (!activo) throw FIN;
      if (r.estado === 401 || r.estado === 403) {
        if (m.plantilla !== p) continue;       // la página ya la renovó
        if (renovadas++ >= 2) {
          throw falla('sin permiso', 'Power BI no dejó leer los datos con esta cuenta (código ' + r.estado + ').');
        }
        anotar('sesión vencida (' + r.estado + ')');
        await sesionNueva(m);
        ui.seguir();
        continue;
      }
      const pasajero = r.tardo ? 1 : [0, 408, 429, 502, 503, 504].includes(r.estado) ? 5 : r.estado >= 500 ? 2 : 0;
      if (i < pasajero) {
        anotar('reintento ' + (i + 1) + ' (código ' + r.estado + ')');
        await pausa(Math.min(20000, 1000 * Math.pow(2, i)));
        continue;
      }
      let j = null;
      try { j = JSON.parse(r.texto); } catch (e) { /* no era JSON */ }
      if (r.estado < 200 || r.estado >= 300 || !j) {
        const e = (j && j.error) || {};
        throw falla(e.code || 'HTTP ' + r.estado, r.estado === 0
          ? 'No hubo respuesta del servidor. Revisa la conexión y vuelve a intentar.'
          : 'El servidor respondió con el código ' + r.estado + (e.code ? ' (' + e.code + ')' : '') + '.');
      }
      return j;
    }
  }

  const COL = (a, c) => ({ Column: { Expression: { SourceRef: { Source: a } }, Property: c } });
  const TEXTO = s => ({ Literal: { Value: "'" + String(s).replace(/'/g, "''") + "'" } });
  const MOMENTO = ms => ({ Literal: { Value: "datetime'" + new Date(ms).toISOString().slice(0, 19) + "'" } });
  const CUENTA = 5;
  const DISTINTOS = 2;

  // q: { cols, med:[{campo, fn}], filtros:[{campo, contiene | desde | hasta}], cuantas, tokens, orden }
  function comando(q) {
    const alias = new Map();
    const a = t => { if (!alias.has(t)) alias.set(t, 't' + alias.size); return alias.get(t); };
    const Select = (q.cols || []).map((c, i) => Object.assign(COL(a(c.t), c.c), { Name: 'c' + i }))
      .concat((q.med || []).map((m, i) => ({
        Aggregation: { Expression: COL(a(m.campo.t), m.campo.c), Function: m.fn }, Name: 'm' + i,
      })));
    const Where = [];
    for (const f of q.filtros || []) {
      const c = COL(a(f.campo.t), f.campo.c);
      if (f.contiene) {
        Where.push({
          Condition: f.contiene.map(p => ({ Contains: { Left: c, Right: TEXTO(p) } }))
            .reduce((x, y) => ({ Or: { Left: x, Right: y } })),
        });
      }
      if (f.desde != null) Where.push({ Condition: { Comparison: { ComparisonKind: 2, Left: c, Right: MOMENTO(f.desde) } } });
      if (f.hasta != null) Where.push({ Condition: { Comparison: { ComparisonKind: 3, Left: c, Right: MOMENTO(f.hasta) } } });
    }
    const OrderBy = q.orden && [{ Direction: 2, Expression: COL(a(q.orden.t), q.orden.c) }];
    const Query = { Version: 2, From: [...alias].map(([t, n]) => ({ Name: n, Entity: t, Type: 0 })), Select };
    if (Where.length) Query.Where = Where;
    if (OrderBy) Query.OrderBy = OrderBy;
    const Window = { Count: q.cuantas || 1000 };
    if (q.tokens) Window.RestartTokens = q.tokens;
    return {
      SemanticQueryDataShapeCommand: {
        Query,
        Binding: {
          Primary: { Groupings: [{ Projections: Select.map((s, i) => i) }] },
          DataReduction: { DataVolume: 3, Primary: { Window } },
          Version: 1,
        },
        ExecutionMetricsKind: 1,
      },
    };
  }

  async function consultar(m, q) {
    const cmd = comando(q);
    const j = await conSesion(m, p => {
      const base = p.cuerpo.queries[0];
      const consulta = { Query: { Commands: [cmd] }, QueryId: base.QueryId ? guid() : '' };
      if (base.ApplicationContext) consulta.ApplicationContext = base.ApplicationContext;
      return {
        url: p.url, cab: cabeceras(p.cab), cred: p.cred,
        cuerpo: Object.assign({}, p.cuerpo, { queries: [consulta], cancelQueries: [] }),
      };
    });
    const uno = (j.results || [])[0] || {};
    let res = uno.result || {};
    if (res.asyncResult) res = await resultadoTardio(m, uno.jobId || (j.jobIds || [])[0]);
    if (res.error) throw falla(res.error.code, mensajeDe(res.error));
    const dsr = (res.data || {}).dsr;
    if (!dsr) throw falla('sin datos', 'Power BI respondió sin datos.');
    const mal = [dsr.DS, dsr.DataShapes].map(x => x && x[0] && x[0]['odata.error']).find(Boolean);
    if (mal) throw falla(mal.code, mensajeDe(mal));
    return decodificar(res.data);
  }

  function mensajeDe(e) {
    const t = e.message && (e.message.value || e.message);
    return 'Power BI no pudo hacer la consulta' + (e.code ? ' (' + e.code + ')' : '') + (typeof t === 'string' ? ': ' + t : '.');
  }

  // Las consultas largas en capacidad dedicada se entregan después, por número de trabajo.
  async function resultadoTardio(m, trabajo) {
    const fin = Date.now() + 15 * 60000;
    while (Date.now() < fin) {
      await pausa(5000);
      const j = await conSesion(m, p => ({
        url: p.url.replace(/query(\?.*)?$/, 'queryresults'), cab: cabeceras(p.cab), cred: p.cred,
        cuerpo: { jobIds: [trabajo] },
      }));
      const res = ((j.results || []).find(r => r.jobId === trabajo) || {}).result || {};
      if (res.notFound) break;
      if (!res.asyncResult) return res;
    }
    throw falla('tardó demasiado', 'La consulta tardó demasiado. Usa un rango de fechas más corto.');
  }

  // Los dos indicadores de cada fila pueden pasar de 32 columnas, así que no sirven << ni >> solos.
  function bit(m, i) {
    if (!m) return 0;
    if (i < 32) return ((m % 4294967296) >>> i) & 1;
    return i < 53 ? (Math.floor(m / 4294967296) >>> (i - 32)) & 1 : 0;
  }

  function decodificar(data) {
    const ds = data.dsr.DS[0];
    // Oracle suele rellenar los textos con espacios; se quitan para poder comparar.
    const limpio = v => (typeof v === 'string' ? v.trim() : v);
    const dic = {};
    for (const k of Object.keys(ds.ValueDicts || {})) dic[k] = ds.ValueDicts[k].map(limpio);
    const orden = data.descriptor.Select.map(s => s.Value);
    const filas = [];
    let S = null;
    let lugar = [];
    let antes = [];
    for (const f of (((ds.PH || [])[0] || {}).DM0 || [])) {
      if (f.S) { S = f.S; lugar = orden.map(o => S.findIndex(s => s.N === o)); }
      const repetidos = f.R || 0;
      const nulos = f['\u00d8'] || 0;
      const fila = new Array(S.length);
      let k = 0;
      for (let i = 0; i < S.length; i++) {
        if (bit(repetidos, i)) { fila[i] = antes[i]; continue; }
        if (bit(nulos, i)) { fila[i] = null; continue; }
        let v = f.C ? f.C[k++] : f[S[i].N];
        if (S[i].DN && typeof v === 'number') v = dic[S[i].DN][v];
        fila[i] = v === undefined ? null : limpio(v);
      }
      antes = fila;
      filas.push(lugar.map(l => (l < 0 ? null : fila[l])));
    }
    return { filas, tokens: ds.RT && ds.RT.length ? ds.RT : null };
  }

  async function traerTodo(m, q, avance) {
    const todas = [];
    let tokens = null;
    let ventana = CFG.ventana;
    for (;;) {
      let r;
      try {
        r = await consultar(m, Object.assign({}, q, { cuantas: ventana, tokens }));
      } catch (e) {
        // Si la consulta es muy pesada, se piden menos filas a la vez.
        if (e === FIN || /CouldNotResolve|permiso/i.test(e.codigo || '') || ventana <= 2000) throw e;
        ventana = Math.max(2000, Math.floor(ventana / 4));
        anotar('consulta pesada, bajo a ' + ventana + ' filas: ' + e.message);
        continue;
      }
      let nuevas = r.filas;
      const ultima = todas[todas.length - 1];
      // Cada página empieza repitiendo la última fila de la anterior.
      if (tokens && ultima && nuevas.length && nuevas[0].every((v, i) => v === ultima[i])) nuevas = nuevas.slice(1);
      for (const f of nuevas) todas.push(f);
      if (avance) avance(todas.length);
      if (!r.tokens || !nuevas.length) return todas;
      tokens = r.tokens;
    }
  }

  // =====================================================================
  // 3. Tablas y columnas del modelo
  // =====================================================================
  async function leerEsquema(m) {
    if (m.tablas) return;
    if (!esquemas.has(m.id)) await pedirEsquema(m);
    const esquema = esquemas.get(m.id);
    if (!esquema) {
      throw falla('esquema', 'No pude leer la lista de tablas. Sin cerrar este panel, abre otro reporte de la misma app, regresa a este y haz clic en un filtro.');
    }
    const tablas = new Map();
    for (const e of esquema.Entities) {
      if (e.Private || e.ShowAsVariationsOnly || /^(LocalDateTable|DateTableTemplate)_/.test(e.Name)) continue;
      tablas.set(e.Name, {
        n: e.Name,
        cols: (e.Properties || []).filter(p => p.Column).map(p => ({
          t: e.Name, c: p.Name, tipo: p.DataType, oculta: !!(p.Hidden || e.Hidden),
        })),
        // Solo relaciones hacia el lado "uno": agregar esas columnas nunca multiplica filas.
        hacia: (e.NavigationProperties || []).filter(r => r.Active && r.TargetMultiplicity !== 2).map(r => r.TargetEntity),
      });
    }
    m.tablas = tablas;
    anotar('modelo leído: ' + tablas.size + ' tablas');
  }

  async function pedirEsquema(m) {
    const p = m.plantilla;
    const llave = Object.keys(p.cab).find(n => /^x-powerbi-resourcekey$/i.test(n));
    const vistas = performance.getEntriesByType('resource').map(r => r.name).filter(u => /conceptualschema/i.test(u));
    const direcciones = [...new Set([
      ...vistas.reverse().map(u => u.split('?')[0]),
      window.clusterUri && String(window.clusterUri).replace(/\/*$/, '/') + 'explore/conceptualschema',
      new URL(p.url).origin + (llave ? '/public/reports/conceptualschema' : '/explore/conceptualschema'),
    ].filter(Boolean))];
    for (const url of direcciones) {
      const cab = { Accept: 'application/json', 'Content-Type': 'application/json;charset=UTF-8', ActivityId: guid(), RequestId: guid() };
      if (llave) cab['X-PowerBI-ResourceKey'] = p.cab[llave];
      else if (window.powerBIAccessToken) cab.Authorization = 'Bearer ' + window.powerBIAccessToken;
      const numero = isNaN(Number(m.id)) ? m.id : Number(m.id);
      const directo = /\/public\/reports\/[^/]+\/conceptualschema$/i.test(url);
      const r = await enviar(directo
        ? { metodo: 'GET', url, cab }
        : { url, cab, cuerpo: { modelIds: [numero], userPreferredLocale: p.cuerpo.userPreferredLocale || 'en-US' } });
      anotar('esquema: código ' + r.estado);
      try { guardarEsquemas(JSON.parse(r.texto)); } catch (e) { /* se prueba la siguiente dirección */ }
      if (esquemas.has(m.id)) return;
    }
  }

  // Lo que el autor del reporte ocultó se respeta, salvo que el reporte mismo lo muestre.
  const visible = (m, c) => !c.oculta || m.usados.has(clave(c));

  function alcanza(m, desde) {
    const vistas = new Set([desde]);
    const fila = [desde];
    while (fila.length) {
      const t = m.tablas.get(fila.shift());
      for (const h of (t ? t.hacia : [])) {
        if (m.tablas.has(h) && !vistas.has(h)) { vistas.add(h); fila.push(h); }
      }
    }
    return [...vistas];
  }

  const camposDe = (m, tabla) => [].concat(...alcanza(m, tabla).map(t => m.tablas.get(t).cols.filter(c => visible(m, c))));
  const etiqueta = (c, tabla) => (c.t === tabla ? c.c : c.t + ' \u203a ' + c.c);

  // =====================================================================
  // 4. Reconocer para qué sirve cada columna, por su nombre y su tipo
  // =====================================================================
  const esFechaTipo = c => c.tipo === 6 || c.tipo === 7 || c.tipo === 8;
  const RE = {
    completa: /\b(complet\w*|cmpl\w*|compl|comp(?= (?:date|dt|time|tm)\b)|finish\w*|repair\w*|fixed|done|accomplish\w*|terminad\w*|reparad\w*)\b/,
    cierra: /\b(clos\w*|clsd|resol\w*|stop\w*|end|ended|cerrad\w*|cierre)\b/,
    trabajo: /\b(work|worked|performed|activity) (date|dt)\b|\bdate (worked|performed)\b/,
    estado: /\b(status|sts|stat|estado)\b/,
    recibe: /\b(receiv\w*|recv\w*|rcv\w*|recd|receipt|recibid\w*)\b/,
    pide: /\b(request\w*|rqst\w*|req|report\w*|submit\w*|submission|solicit\w*)\b/,
    entra: /\b(enter\w*|entry|creat\w*|cread\w*|open\w*|abiert\w*|log|logged|call\w*|complain\w*|initiat\w*|intake|rec)\b/,
    // Fechas que no son ni el inicio ni el final de la solicitud
    otra: /\best (?=\w)|\b(due|target\w*|estimat\w*|sched\w*|plan\w*|modif\w*|upd\w*|chang\w*|chg\w*|edit\w*|load\w*|refresh\w*|extract\w*|print\w*|expir\w*|expect\w*|promis\w*|need\w*|requir\w*|sla|goal|week|month|year|quarter|qtr|fiscal|holiday|period|invoice|bill\w*|pay\w*)\b/,
    paso: /\b(assess\w*|as+mn?ts?|assign\w*|inspect\w*|dispatch\w*|start\w*|begin\w*|began|arriv\w*|issu\w*|approv\w*|review\w*|acknowledg\w*|evalua\w*|asignad\w*)\b/,
    generica: /^(full |calendar |the )?(date|day|datetime|date time|fecha)$/,
    evalua: /\b(assess\w*|as+mn?ts?|inspect\w*|evalua\w*)\b/,
    cambio: /\b(upd\w*|modif\w*|chang\w*|chg\w*|edit\w*)\b/,
  };

  function nombreFecha(c, tabla) {
    const s = norm(c.c);
    return c.t !== tabla && RE.generica.test(s) ? norm(c.t) + ' ' + s : s;
  }

  function esFecha(c, s) {
    if (esFechaTipo(c)) return true;
    if (c.tipo !== 1 && c.tipo !== 4) return false;
    if (/\b(days|hours|hrs|minutes|mins|count|age|elapsed|duration|by)\b/.test(s)) return false;
    return /\b(date|dt|datetime|timestamp|fecha)\b/.test(s) || (c.tipo === 1 && /\bon$/.test(s));
  }

  // Fechas de algo que ya pasó con la solicitud: asignada, evaluada, iniciada...
  // Las planeadas (estimada, programada, límite) no cuentan porque no son hechos.
  const esPaso = (c, tabla) => { const s = nombreFecha(c, tabla); return esFecha(c, s) && !esTablaDeFechas(c.t) && !RE.otra.test(s); };

  function extras(m, c, tabla) {
    return (c.t === tabla ? 1.5 : 0) + (m.usados.has(clave(c)) ? 1 : 0)
      + (c.tipo === 7 || c.tipo === 8 ? 1 : c.tipo === 6 ? 0.5 : c.tipo === 1 ? -1 : -2);
  }

  function ptsRecibido(m, c, tabla) {
    const s = nombreFecha(c, tabla);
    if (!esFecha(c, s) || [RE.completa, RE.cierra, RE.estado, RE.otra, RE.paso].some(r => r.test(s))) return 0;
    const p = RE.recibe.test(s) ? 10 : RE.pide.test(s) ? 9 : RE.entra.test(s) ? 6
      : /\bobserv\w*/.test(s) ? 4 : RE.generica.test(s) ? 3 : 0;
    // Con palabras parecidas gana el nombre corto: "DATE_REQ" antes que "DATE_CERT_REQ".
    return p ? p + extras(m, c, tabla) + (s.split(' ').length <= 2 ? 0.5 : 0) : 0;
  }

  function ptsCompletado(m, c, tabla) {
    const s = nombreFecha(c, tabla);
    if (!esFecha(c, s) || RE.otra.test(s) || RE.paso.test(s) || /\brequested\b.*\bcompl/.test(s)) return 0;
    const p = RE.completa.test(s) ? 10 : RE.cierra.test(s) ? 7 : RE.trabajo.test(s) ? 5 : RE.estado.test(s) ? 5 : 0;
    return p ? p + extras(m, c, tabla) + (/\bactual\b/.test(s) ? 1 : 0) : 0;
  }

  // "Status Date" solo vale como final si el estado dice que ya terminó.
  const dependeDelEstado = c => { const s = norm(c.c); return RE.estado.test(s) && !RE.completa.test(s) && !RE.cierra.test(s); };

  function ptsNumero(m, c, tabla) {
    const s = norm(c.c);
    if (c.tipo > 4 || /\b(number|num|no|count|total|qty) of\b|\b(count|qty|total)\b/.test(s)) return 0;
    const pide = /\b(request|req|rqst|wr|sr|ticket|case|incident|complaint|call|solicitud)\b/.test(s);
    const orden = /\b(work ?order|wo|order)\b/.test(s);
    if (!/\b(id|no|nbr|num|number|nr|key)\b|#/.test(s) && !/^(work )?(request|order|ticket|case)$|^(wo|wr)$/.test(s)) return 0;
    let p = pide ? 10 : orden ? 7 : /^(id|number|no|nbr|num)$/.test(s) ? 6 : /\b(object|row|global|oid|guid|record)\b/.test(s) ? 2 : 4;
    if (/\b(county|cnty|district|dist|route|rte|road|street|address|crew|employee|emp|user|person|activity|category|type|asset|org|unit|region|facility|equip\w*|vendor|phone|lane|mile\w*|project|fund|account|parent|source|contract\w*|group|version|status|date|month|year|by)\b/.test(s)) p -= 7;
    return p > 0 ? p + (c.t === tabla ? 1.5 : 0) + (m.usados.has(clave(c)) ? 1 : 0) : 0;
  }

  function ptsEstado(m, c, tabla) {
    const s = norm(c.c);
    if (c.tipo !== 1 || !RE.estado.test(s) || /\b(date|dt|by|time|reason|comment\w*|road|lane|weather|asset|employee|crew|equipment|fund|route)\b/.test(s)) return 0;
    return 8 + (/\b(desc\w*|name)\b/.test(s) ? 1 : 0) - (/\b(code|cd|id)\b/.test(s) ? 2 : 0)
      + (c.t === tabla ? 1.5 : 0) + (m.usados.has(clave(c)) ? 1 : 0);
  }

  const ptsLugar = re => (m, c, tabla) => {
    const s = norm(c.c);
    if (c.tipo > 4 || !re.test(s) || /\b(manager|engineer|contact|phone|email|count|cong\w*|house|senate|school|fire|police|council|legislat\w*)\b/.test(s)) return 0;
    return 5 + (/\b(name|desc\w*)\b/.test(s) || re.source.includes(s) ? 2 : 0) + (c.tipo === 1 ? 1 : 0) + (c.t === tabla ? 1 : 0);
  };

  // Lo que anotó quien fue a evaluar o hizo el trabajo.
  const esComentario = c => {
    const s = norm(c.c);
    return c.tipo === 1
      && /\b(comment\w*|cmnt\w*|cmt\w*|remark\w*|rmk\w*|notes?|resolution|disposition|action|response|outcome|finding\w*|explanation|narrative|memo|observ\w*|follow ?up|comentario\w*|notas?|assess\w*|as+mn?ts?|evaluat\w*|evaluaci\w*|recom\w*|work (sum\w*|desc\w*|perf\w*|done))\b/.test(s)
      && !/\b(customer|caller|citizen|request\w*|complainant|public|contact|date|dt|by|id|code|cd|type|count|no|num|time|status|stat|flag|name|nm|assessor|eng|cert\w*|user|activity|acty)\b/.test(s);
  };
  // Lo que escribió quien reportó el problema.
  const esReporte = c => {
    const s = norm(c.c);
    return c.tipo === 1 && !esComentario(c)
      && /\b(descr?\w*|summary|sum|details?|problem|prob|complaint|issue)\b/.test(s)
      && !/\b(type|typ|categor\w*|cat|activity|acty|actv\w*|status|stat|code|cd|id|by|date|dt|time|county|cnty|district|dist|route|rte|road|sys\w*|off|work|asset|unit|dept|org|priority|class|reqtr|count|total|no|num|number|crew|equip\w*)\b/.test(s);
  };
  const esMotivo = c => {
    const s = norm(c.c);
    return c.tipo === 1 && /\b(delay\w*|reason\w*|cause\w*|hold|justif\w*|motivo|causa)\b/.test(s)
      && !/\b(request\w*|call\w*|complaint|date|dt|by|id|damage|accident)\b/.test(s);
  };
  // Datos de quien reportó y usuarios del sistema: no hacen falta para medir tiempos.
  function esContacto(m, c) {
    const s = norm(c.c);
    if (/\b(phone|telephone|cell|mobile|fax|e ?mail|ssn|birth|licen[sc]e\w*)\b/.test(s)) return true;
    if (/\b(assess\w*|evaluat\w*|inspect\w*|approv\w*|complet\w*|clos\w*|enter\w*|creat\w*|updat\w*|assign\w*) (by|to)\b|\bengineer\b/.test(s)) return c.tipo === 1;
    if (/\buser\w*\b/.test(s)) return c.tipo === 1 && !/\b(comment\w*|remark\w*|notes?|descr?\w*|status|type)\b/.test(s);
    if (/\b(customer|caller|citizen|requestor|requester|reqtr|rqstr|complainant|contact|claimant|applicant)\b/.test(s)) return !/\b(type|typ|id|date|count|category|survey)\b/.test(s);
    if (/\b(first|last|middle|second) (name|nm)\b|\b(home|mailing) addr\w*\b|\baddr\w* line\b|\barea (cd|code)\b/.test(s)) return true;
    // "CITY" o "ZIP" sueltos son de la persona cuando van junto a "ADDR_LINE_1".
    const t = /\b(city|state|zip)\b/.test(s) && !/\b(limit\w*|maint\w*|road|route)\b/.test(s) && m.tablas.get(c.t);
    return !!t && t.cols.some(x => /\baddr\w* line\b/.test(norm(x.c)));
  }
  const esTablaDeFechas = t => /^(dim )?(date|calendar|time|dates|calendario|fecha)( ?(dim|table|key))?\w*$|\b(calendar|date ?dim)\b/.test(norm(t));

  // Columnas con un solo uso: gana la primera regla que encuentre algo, y dentro de ella la tabla propia.
  function buscarColumna(cs, tabla, prueba) {
    const l = cs.filter(c => prueba(norm(c.c), c));
    return l.find(c => c.t === tabla) || l[0] || null;
  }

  // El "AM" o "PM" de una hora de 12 horas, cuando va en su propia columna: TIME_REQ y TIME_REQ_AMPM.
  const ampmDe = (cs, hora) => (hora && cs.find(c => c.t === hora.t && c.tipo === 1 && /\b(am ?pm|ampm|meridi\w*)\b/.test(norm(c.c))
    && norm(hora.c).split(' ').every(p => norm(c.c).split(' ').includes(p)))) || null;

  const numerica = c => c.tipo >= 2 && c.tipo <= 4;
  // Condado, ruta y milla, para ubicar cada solicitud en el mapa.
  function reconocerLugar(cs, tabla) {
    const b = p => buscarColumna(cs, tabla, p);
    const RUTA = /\b(rte|route|rt)\b/;
    const ruta = s => RUTA.test(s) && !/\b(seg\w*|section|second\w*|cross\w*|intersect\w*|to|from)\b/.test(s);
    const milla = s => /\b(mp|mile ?(point|post|marker)s?|miles?|milepo\w*)\b/.test(s);
    return {
      condadoId: b((s, c) => numerica(c) && /\b(county|cnty|condado)\b/.test(s) && !/\bcount\b/.test(s)),
      rutaTipo: b((s, c) => c.tipo === 1 && ruta(s) && /\b(pre|prefix|type|typ|sys|system|class)\b/.test(s)),
      rutaNum: b((s, c) => numerica(c) && ruta(s) && !/\b(pre|prefix|suf\w*|aux\w*|dir\w*|pos\w*|type|id|lrs|len\w*|mile\w*|mp|count)\b/.test(s)),
      rutaSuf: b((s, c) => c.tipo <= 4 && ruta(s) && /\b(suf\w*|aux\w*)\b/.test(s)),
      millaIni: b((s, c) => numerica(c) && milla(s) && /\b(beg\w*|start\w*|from)\b/.test(s)) || b((s, c) => numerica(c) && /^(mp|mile ?(point|post|marker)|milepo\w*)$/.test(s)),
      millaFin: b((s, c) => numerica(c) && milla(s) && /\b(end\w*|to|stop)\b/.test(s)),
      lat: b((s, c) => c.tipo <= 4 && /\b(lat|latitude|latitud)\b/.test(s)), lon: b((s, c) => c.tipo <= 4 && /\b(lon|long|lng|longitude|longitud)\b/.test(s)),
      camino: b((s, c) => c.tipo === 1 && /\b(road|street|rd) (name|nm)\b/.test(s)),
      sitio: b((s, c) => c.tipo === 1 && /^(loc|location|location (desc\w*|details?)|loc desc\w*|intersection|cross street)$/.test(s)),
    };
  }

  function reconocer(m, tabla) {
    const [contacto, cs] = [[], []];
    camposDe(m, tabla).forEach(c => (esContacto(m, c) ? contacto : cs).push(c));
    const mejores = fn => cs.map(c => ({ c, p: fn(m, c, tabla) })).filter(x => x.p > 0)
      .sort((a, b) => b.p - a.p);
    const estado = mejores(ptsEstado);
    // Sin columna de estado, "Status Date" no dice si la solicitud terminó: queda como último recurso.
    const final = (...x) => (!estado.length && dependeDelEstado(x[1]) ? Math.min(1, ptsCompletado(...x)) : ptsCompletado(...x));
    return {
      campos: cs, contacto,
      recibido: mejores(ptsRecibido),
      completado: mejores(final),
      numero: mejores(ptsNumero),
      estado,
      distrito: mejores(ptsLugar(/\b(district|dist|distrito)\b/)),
      condado: mejores(ptsLugar(/\b(county|cnty|condado)\b/)),
      comentarios: cs.filter(esComentario),
      reporte: cs.filter(esReporte),
      motivo: cs.filter(esMotivo),
      evaluado: buscarColumna(cs, tabla, (s, c) => esFecha(c, s) && RE.evalua.test(s) && !/\b(by|due|sched\w*)\b/.test(s)),
      // Última vez que se tocó el registro. No es un paso del trabajo, pero para entonces ya estaba lo que dice.
      cambio: buscarColumna(cs, tabla, (s, c) => c.t === tabla && esFechaTipo(c) && c.tipo !== 6 && RE.cambio.test(s) && !/\b(prev\w*|prior|old|first|by|status|stat|state)\b/.test(s)),
      actividad: buscarColumna(cs, tabla, (s, c) => c.tipo <= 4 && /^(work )?(activity|acty|actvty|actv|act) (id|cd|code|no|num|number)$/.test(s)),
      dias: buscarColumna(cs, tabla, (s, c) => numerica(c) && /\b(time|days?|duration|elapsed|age)\b/.test(s) && /\b(complet\w*|clos\w*|resol\w*|finish\w*|age)\b/.test(s) && !/\b(count|within|goal|target|est\w*|avg|average|per|in \d+)\b/.test(s)),
      lugar: reconocerLugar(cs, tabla),
    };
  }

  // =====================================================================
  // 5. Buscar en qué tabla están los potholes
  // =====================================================================
  const filtroDe = op => (op.col ? [{ campo: op.col, contiene: op.palabras }] : []);

  // Columna propia de la tabla, para contar filas.
  function paraContar(m, tabla, rec) {
    const propias = m.tablas.get(tabla).cols.filter(c => visible(m, c));
    const n = rec.numero.find(x => x.c.t === tabla);
    return n ? n.c : propias[0];
  }

  async function buscarPotholes(m, palabras) {
    const textos = [].concat(...[...m.tablas.values()].map(t => t.cols)).filter(c => c.tipo === 1 && visible(m, c) && !esContacto(m, c));
    const categoria = c => /\b(categor\w*|cat|type|activit\w*|issue|problem|defect|distress|nature|concern|service|class|task|topic|subject|work)\b/.test(norm(c.c));
    const probable = c => categoria(c) || /\b(request\w*|orders?|work|pothole\w*|activit\w*|complaints?|service|maintenance)\b/.test(norm(c.t));
    let hallados = [];
    for (const grupo of [textos.filter(probable), textos.filter(c => !probable(c))]) {
      let listos = 0;
      const r = await enParalelo(grupo, async c => {
        let v = null;
        try {
          v = (await consultar(m, { med: [{ campo: c, fn: CUENTA }, { campo: c, fn: DISTINTOS }], filtros: [{ campo: c, contiene: palabras }], cuantas: 1 })).filas[0];
        } catch (e) {
          if (e === FIN || e.codigo === 'sin permiso') throw e;
          anotar('no pude buscar en ' + c.t + '.' + c.c + ': ' + e.message);
        }
        ui.avance('Buscando "' + palabras[0] + '" en las tablas\u2026', ++listos, grupo.length);
        return { col: c, n: (v && v[0]) || 0, distintos: (v && v[1]) || 0 };
      });
      hallados = r.filter(x => x.n > 0);
      if (hallados.length) break;
    }

    const cache = new Map();
    const rec = t => { if (!cache.has(t)) cache.set(t, reconocer(m, t)); return cache.get(t); };
    let ops = [];
    for (const h of hallados) {
      for (const t of m.tablas.keys()) {
        if (!alcanza(m, t).includes(h.col.t) || esTablaDeFechas(t)) continue;
        ops.push({ tabla: t, col: h.col, palabras, distintos: h.distintos, n: t === h.col.t ? h.n : null, rec: rec(t) });
      }
    }
    // Tablas que ya son solo de potholes, como "Pothole Requests"
    for (const t of m.tablas.keys()) {
      if (palabras.some(p => norm(t).includes(norm(p)))) ops.push({ tabla: t, col: null, palabras, distintos: 0, n: null, rec: rec(t) });
    }
    for (const o of ops) {
      const r = o.rec;
      const mejor = l => (l[0] ? l[0].p : 0);
      o.p = mejor(r.recibido) + mejor(r.completado) + mejor(r.numero) / 2
        // Se pregunta por la solicitud, no por la orden de trabajo: con datos parecidos, gana la tabla de solicitudes.
        + (/\b(requests?|wr|srs?|complaints?|solicitud\w*)\b/.test(norm(o.tabla)) ? 5 : 0)
        + (!o.col ? 2 : (categoria(o.col) ? 2 : 0) + (o.distintos <= 30 ? 3 : -3));
    }
    ops = ops.filter(o => paraContar(m, o.tabla, o.rec)).sort((a, b) => b.p - a.p).slice(0, 15);
    await enParalelo(ops, async o => {
      const c = paraContar(m, o.tabla, o.rec);
      const cuenta = async filtros => ((await consultar(m, { med: [{ campo: c, fn: CUENTA }], filtros, cuantas: 1 })).filas[0] || [0])[0] || 0;
      try {
        if (o.n === null) o.n = await cuenta(filtroDe(o));
      } catch (e) {
        if (e === FIN || e.codigo === 'sin permiso') throw e;
        o.n = 0;
        anotar('no pude contar ' + o.tabla + ': ' + e.message);
      }
    });
    ops = ops.filter(o => o.n > 0);
    ops.forEach(o => { o.p += Math.min(3, Math.log10(o.n) / 1.5); });
    // Si la tabla entera es de potholes, filtrar por una columna podría dejar filas afuera.
    for (const o of ops) {
      const entera = !o.col && ops.filter(x => x.tabla === o.tabla && x.col);
      if (entera && entera.some(x => x.n >= o.n)) o.p -= 4;
      else if (entera) o.p += 4;
    }
    return ops.sort((a, b) => b.p - a.p);
  }

  // =====================================================================
  // 6. Fechas y horas
  // =====================================================================
  const MESES = { jan: 0, ene: 0, feb: 1, mar: 2, apr: 3, abr: 3, may: 4, jun: 5, jul: 6, aug: 7, ago: 7, sep: 8, oct: 9, nov: 10, dec: 11, dic: 11 };
  const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
  const MIN_FECHA = Date.UTC(1950, 0, 1);
  const MAX_FECHA = Date.UTC(2100, 0, 1);

  // Las fechas llegan como hora de reloj, por eso siempre se leen en UTC.
  // hora = false significa que el sistema solo guardó el día (medianoche exacta).
  function momento(ms) {
    return ms >= MIN_FECHA && ms < MAX_FECHA ? { ms, hora: ms % DIA !== 0 } : null;
  }

  function leerFecha(v, tipo) {
    if (vacio(v)) return null;
    if (typeof v === 'number' && tipo >= 6) return momento(Math.round(v / 1000) * 1000);
    const s = String(v).trim();
    let a, mes, d, resto = '', x;
    if ((x = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(.*))?$/.exec(s))) { a = x[1]; mes = x[2] - 1; d = x[3]; resto = x[4]; }
    else if ((x = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})(?:[,\s]+(.*))?$/.exec(s))) {
      a = x[3]; mes = x[1] - 1; d = x[2]; resto = x[4];
      if (mes > 11 && d <= 12) { mes = d - 1; d = x[1]; }
    } else if ((x = /^(\d{1,2})[-\s]([A-Za-z]{3})[A-Za-z]*[-\s,]+(\d{4}|\d{2})(?:[,\s]+(.*))?$/.exec(s))) {
      a = x[3]; mes = MESES[x[2].toLowerCase()]; d = x[1]; resto = x[4];
    } else if ((x = /^(?:[A-Za-z]+,\s*)?([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})(?:[,\s]+(.*))?$/.exec(s))) {
      a = x[3]; mes = MESES[x[1].toLowerCase()]; d = x[2]; resto = x[4];
    } else if ((x = /^((?:19|20)\d{2})(\d{2})(\d{2})(\d{4}(?:\d{2})?)?$/.exec(s))) { a = x[1]; mes = x[2] - 1; d = x[3]; resto = x[4]; }
    else return null;
    a = Number(a); if (a < 100) a += a < 70 ? 2000 : 1900;
    const ms = Date.UTC(a, mes, Number(d));
    const f = new Date(ms);
    if (isNaN(ms) || f.getUTCMonth() !== Number(mes) || f.getUTCDate() !== Number(d)) return null;
    return momento(ms + (leerHora(resto, 1) || 0));
  }

  // Devuelve los milisegundos desde medianoche, o null si no hay hora.
  // ampm es lo que dice la columna de AM/PM, cuando la hora se guarda en 12 horas ("403" y "PM").
  function leerHora(v, tipo, ampm) {
    if (vacio(v)) return null;
    const mitad = (/^\s*([ap])/i.exec(ampm || '') || ['', ''])[1].toLowerCase();
    let ms;
    if (typeof v === 'number' && tipo >= 6) ms = ((v % DIA) + DIA) % DIA;
    else if (typeof v === 'number' && v > 0 && v < 1) ms = Math.round(v * 86400) * 1000;
    else {
      let s = String(v).trim();
      // "1430", "815" o "081530": sin dos puntos, la hora son los dígitos que sobran a la izquierda.
      if (/^\d{3,6}$/.test(s)) {
        s = s.padStart(s.length > 4 ? 6 : 4, '0');
        s = s.slice(0, 2) + ':' + s.slice(2, 4) + (s.length > 4 ? ':' + s.slice(4) : '');
      } else if (mitad && /^(0?[1-9]|1[0-2])$/.test(s)) s += ':00';
      const x = /^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:[.,]\d+)?\s*([ap])?/i.exec(s);
      if (!x) return null;
      let h = Number(x[1]);
      if (x[4]) h = (h % 12) + (/p/i.test(x[4]) ? 12 : 0);
      if (h > 23 || x[2] > 59 || (x[3] || 0) > 59) return null;
      ms = h * HORA + x[2] * 60000 + (x[3] || 0) * 1000;
      if (x[4]) return ms;
    }
    if (ampm === undefined || !ms || ms >= 13 * HORA) return ms;
    if (mitad) return (ms % (12 * HORA)) + (mitad === 'p' ? 12 * HORA : 0);
    // La columna de AM/PM existe pero aquí viene vacía: "4:03" no dice de qué mitad del día es.
    return ms < HORA ? ms : null;
  }

  function fechaHora(fecha, tipoFecha, hora, tipoHora, ampm) {
    const f = leerFecha(fecha, tipoFecha);
    if (!f || f.hora) return f;
    const h = leerHora(hora, tipoHora, ampm);
    return h ? { ms: f.ms + h, hora: true } : f;
  }

  function decir(f) {
    const d = new Date(f.ms);
    const dia = (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + d.getUTCFullYear();
    if (!f.hora) return dia;
    const h = d.getUTCHours();
    return dia + ' ' + ((h % 12) || 12) + ':' + String(d.getUTCMinutes()).padStart(2, '0') + (h < 12 ? ' AM' : ' PM');
  }
  const horas = ms => (Math.round(ms / HORA * 10) / 10).toLocaleString('en-US');

  // =====================================================================
  // 7. ¿Pasó de 24 horas?
  // =====================================================================
  const SI = 'Sí';
  const NO = 'No';
  const NOSE = 'No se puede saber';
  const REVISAR = 'Revisar fechas';
  const CERRADO = 'Cerrado sin reparación registrada';

  // Si falta la hora, el momento real pudo ser cualquiera de ese día. Se calculan el
  // mínimo y el máximo posibles y solo se responde Sí o No cuando ambos coinciden.
  function medir(r, f) {
    const min = f.ms - (r.hora ? r.ms : r.ms + DIA);
    const max = (f.hora ? f.ms : f.ms + DIA) - r.ms;
    if (r.hora && f.hora) {
      return max < 0 ? { res: REVISAR } : { res: max > LIMITE ? SI : NO, exacto: true, min: max, max };
    }
    if (max <= 0) return { res: REVISAR };
    return { res: min >= LIMITE ? SI : max <= LIMITE ? NO : NOSE, exacto: false, min: Math.max(0, min), max };
  }

  // Horas de sábado y domingo entre dos momentos.
  function finDeSemana(a, b) {
    const semanas = Math.floor((b - a) / (7 * DIA));
    let total = semanas * 2 * DIA;
    for (let d = a + semanas * 7 * DIA; d < b;) {
      const sig = Math.min(b, Math.floor(d / DIA) * DIA + DIA);
      const dia = new Date(d).getUTCDay();
      if (dia === 0 || dia === 6) total += sig - d;
      d = sig;
    }
    return total;
  }

  // Sin columna de estado no se puede afirmar que siga abierta, solo que no consta el final.
  const sinTerminar = s => s.situacion === 'Abierto' || s.situacion === 'Sin completar';

  function siguienteLaborable(ms) {
    let d = Math.floor(ms / DIA) * DIA + DIA;
    while ([0, 6].includes(new Date(d).getUTCDay())) d += DIA;
    return d;
  }

  function tipoDeEstado(v) {
    const s = norm(v || '');
    if (!s) return '';
    if (/\b(cancel\w*|void\w*|reject\w*|denied|invalid|withdrawn|duplicat\w*|anulad\w*)\b/.test(s)) return 'cancelado';
    if (/complet|finish|repaired|fixed|\bdone\b|resolv|accomplish/.test(s)
      && !/\b(not|in|un|partial\w*) ?(yet )?(complet|finish|resolv|repaired|fixed|done)|incomplet/.test(s)) return 'completado';
    if (/clos|cerrad/.test(s) && !/\b(not|un|pending|awaiting|ready to|to be) ?(yet )?clos/.test(s)) return 'cerrado';
    return 'abierto';
  }
  const terminado = estado => ['completado', 'cerrado', 'cancelado'].includes(tipoDeEstado(estado));

  // =====================================================================
  // 8. ¿Es un pothole? El tipo de actividad dice que sí; los textos a veces dicen otra cosa
  // =====================================================================
  const POTHOLE = /\bpo+t+[\s.-]*h[oi]+l\w*|\bpot\w*[\s.-]+w?holes?\b|\bpit[\s-]?holes?\b|\bpotoles?\b|\bbaches?\b/i;
  const NO_ES = /\bno (?:\w+ ){0,2}pot ?holes?\b|\bnot (?:a |an |any |really |actually )*pot ?holes?\b|\bpot ?holes? (?:was |were |is |are )?not (?:found|located|there|present|visible|seen)\b|\b(?:could|can|did|do)(?:n'?t| ?not) (?:find|locate|see) (?:\w+ ){0,3}pot ?holes?\b/i;
  const YA_ESTABA = /\b(?:already|previously|has been|have been|was|were) (?:been )?(?:repaired|fixed|patched|filled|completed?|done)\b/i;
  const PARCHO = /\b(?:patch\w*|cold ?(?:mix|patch)|hot ?mix|hma|asphalt)\b/i;
  // "Fox Hole Road" es el nombre de una calle.
  const HUECO = /(?<!\b(?:sink|man|post|bore|weep|key)[\s-])\b(?:holes?|huecos?)\b(?! (?:rd|road|st|street|dr|drive|ln|lane|ave|avenue|hwy|highway|ct|court|cir|circle|way|trl|trail|blvd|creek|branch|swamp|landing)\b)/i;
  const HUECO_APARTE = /\bholes? (?:\w+ ){0,2}(?:in|on|at|along) (?:the |a |my |our |his |her |their )?(?:\w+ )?(?:shoulder|sidewalk|side ?walk|drive ?way|ditch|yard|culvert|pipe|bridge|curb|gutter|median|grass|lawn|drain|catch basin|bank)\b/i;
  // Qué describe el texto cuando no habla de potholes. Primero lo que nombra un trabajo distinto.
  const OTROS = [
    ['Base o reparación profunda', /\bfull[\s-]*depth\b|\bf\.?d\.?p\.?\b|\b(?:bad|soft|failed|failing|poor|weak) (?:base|abse|sub ?base|spots?|places?)\b|\bbase (?:repair|failures?|fail\w*|work|patch\w*|is|has)\b|\bsub ?grade\b|\bunder ?cut\w*\b|\b(?:dig|digging|dug|cut|cutting|saw[\s-]?cut|excavat\w*|tear|remove) (?:\w+ ){0,2}?(?:out|up|and remove)\b|\b(?:excavat\w*|saw[\s-]?cut\w*|deep patch\w*)\b|\bremove (?:the |all )?(?:bad|old|failed|broken|existing|damaged) (?:base|abse|asphalt|material|concrete|pavement|area|section)\b/i],
    ['Hundimiento, tope o desnivel', /\b(?:dips?|dipped|dipping|depress\w*|sunk\w*|sank|sink(?:s|ing)?|settl\w*|low (?:places?|spots?|areas?)|humps?|bumps?|bumpy|buckl\w*|heav(?:e|ed|ing)|swell\w*|uneven|rut(?:s|ted|ting)?|dropp?ed off|washboard\w*|rough|level(?:l?ing|l?ed|s)?|wedg\w*|strengthen\w*)\b/i],
    ['Repavimentar o ensanchar', /\b(?:re-?surfac\w*|re-?pav\w*|pav(?:e|ed|ing)|over ?lay\w*|widen\w*|milling|mill and|chip ?seal\w*|rehab\w*|reconstruct\w*)\b/i],
    ['Grietas o pavimento quebrado', /\bcrack\w*|\b(?:broken|breaking|crumbl\w*|deteriorat\w*|ravel\w*|alligator\w*) ?(?:up |down )?(?:asphalt|pavement|road|roadway|edge|concrete)?\b/i],
    ['Carriles, señales o estudio de tráfico', /\bturn(?:ing)? lanes?\b|\btraffic (?:impact )?stud(?:y|ies)\b|\b(?:traffic )?signals?\b|\bstop signs?\b|\bsignage\b|\bstrip(?:e|es|ing)\b|\b(?:lane|pavement) markings?\b|\bspeed limit\b|\bguard ?rails?\b/i],
    ['Drenaje, tubería o erosión', /\b(?:drain\w*|ditch\w*|pipes?|culverts?|catch ?basins?|storm ?(?:drain|water)|sink[\s-]?holes?|wash\w* ?(?:out|away)|eros\w*|erod\w*|flood\w*|standing water|water (?:is |was |keeps )?(?:standing|rising|ponding|pooling|sitting|bubbling|coming up)|inlets?|undermin\w*|cave[\s-]?in|caving|void)\b/i],
    ['Puente', /\bbridges?\b|\bapproach slabs?\b|\bexpansion joints?\b/i],
    ['Hombro o borde de la carretera', /\b(?:shoulders?|edge|drop[\s-]?offs?|road ?side)\b/i],
    ['Entrada, acera o cuneta', /\b(?:drive ?ways?|aprons?|side ?walks?|curbs?|gutters?|ada ramps?)\b/i],
    ['Camino sin pavimento o terreno', /\b(?:dirt road|gravel road|unpaved|scrap(?:e|ing)|motor ?grad\w*|re-?grad\w*|road ?bed|dress(?:ing)? (?:up|old|the|shoulder\w*))\b/i],
    ['Árbol, raíces o vegetación', /\b(?:trees?|roots?|limbs?|branches|stumps?|mow\w*|over ?grown|vegetation|bush(?:es)?|weeds?)\b/i],
    ['Tapa, placa o utilidades', /\b(?:man[\s-]?holes?|metal plates?|steel plates?|water (?:main|valve|line|leak)|sewer|utility cuts?|gas line|valve covers?)\b/i],
    ['Escombros o limpieza', /\b(?:debris|trash|litter|sweep\w*|dead animal|loose (?:gravel|rocks?|stones?)|spill\w*|clean ?up)\b/i],
  ];
  const [SI_ES, REPORTE_DICE, DUDOSO, NO_PARECE, NO_SABE] = ['Sí', 'Sí, según el reporte', 'Dudoso', 'Parece que no', 'No se sabe'];
  const SIN_DETALLE = 'Parcho, sin decir de qué';

  // Quita lo que solo dice dónde está ("in front of the driveway", "near the bridge") y lo que
  // es parte de cualquier parcho ("make level", "no bump").
  const LUGARES = /\b(?:in front of|near|next to|close to|beside|behind|by|past|before|after|across from|adjacent to|between|from|towards?|at|along|off|approaching|over|under)\s+(?:(?:the|a|an|my|our|his|her|their|this|that|of|old|first|second|right|left)\s+)*(?:\w+\s+)?(?:drive ?ways?|bridges?|side ?walks?|ditch(?:es)?|(?:storm )?drains?|culverts?|trees?|(?:stop )?signs?|signals?|(?:traffic )?lights?|shoulders?|edge|curbs?|man ?holes?)\b/gi;
  const ACABADO = /\b(?:to )?(?:make|made|keep|get|be|until|rake|rolled?|smooth(?: and)?) (?:it |them |patch |area |road |sure (?:it'?s |it is )?)?level\b(?: (?:with|to) (?:the )?(?:\w+ )?(?:road\w*|surface|pavement|asphalt|grade)\b)?|\blevel with (?:the )?(?:\w+ )?(?:road\w*|surface|pavement|asphalt|grade)\b|\b(?:no|without|minimal|avoid|any) (?:a )?bumps?\b/gi;

  const memoria = new Map();
  // 'pothole', 'parcho', '' (no dice nada) u 'otro', con el tema.
  function leerTexto(texto) {
    const crudo = String(texto).replace(/\s+/g, ' ').trim();
    let r = memoria.get(crudo);
    if (r) return r;
    let limpio = crudo.replace(LUGARES, ' ').replace(ACABADO, ' ');
    // "Patch and level" es la receta de cualquier parcho; "level" solo sí es otro trabajo.
    if (/\bpatch/i.test(limpio)) limpio = limpio.replace(/\blevel\w*|\bdebris\b/gi, ' ');
    const otro = OTROS.find(o => o[1].test(limpio));
    const negado = !YA_ESTABA.test(crudo) && NO_ES.exec(crudo);
    // "Not a pothole" dice que es otra cosa; "no potholes found" solo dice que ese día no estaba.
    const noEs = negado && /\bnot (?:a|an|any|really|actually|pot)/i.test(negado[0]);
    if (negado) r = { es: 'otro', negado: noEs ? 'no es' : 'no está', tema: !noEs ? 'No encontraron el pothole' : otro ? otro[0] : 'Dice que no es pothole', x: negado };
    else if (POTHOLE.test(crudo)) r = { es: 'pothole', x: POTHOLE.exec(crudo) };
    else if (HUECO.test(limpio) && !HUECO_APARTE.test(crudo)) r = { es: 'pothole', x: HUECO.exec(crudo) };
    else if (otro) r = { es: 'otro', tema: otro[0], x: otro[1].exec(crudo) };
    else if (HUECO_APARTE.test(crudo)) r = { es: 'otro', tema: (OTROS.find(o => o[1].test(crudo)) || ['Otro trabajo'])[0], x: HUECO_APARTE.exec(crudo) };
    else if (PARCHO.test(limpio)) r = { es: 'parcho', x: PARCHO.exec(crudo) };
    else r = { es: '', x: null };
    if (memoria.size > 300000) memoria.clear();
    memoria.set(crudo, r);
    return r;
  }

  // evaluacion: lo que anotó quien evaluó o reparó. reporte: lo que dijo quien llamó. sitio: el texto de
  // la ubicación, que solo sirve si nombra un pothole. etiquetas: textos que repiten el tipo de actividad.
  function clasificar(evaluacion, reporte, sitio, etiquetas) {
    // Quien llama y dice "I didn't see the pothole and hit it" sí está hablando de un pothole.
    const util = (l, reporta) => l.filter(t => !etiquetas.has(norm(t.v))).map(t => {
      const r = leerTexto(t.v);
      return { t, r: reporta && r.negado === 'no está' ? { es: 'pothole', x: r.x } : r };
    });
    const buscar = (l, es) => l.find(x => x.r.es === es);
    const cita = x => x.t.col + ': "' + recorte(x.t.v, x.r.x ? x.r.x.index : 0, x.r.x ? x.r.x[0].length : 0) + '"';
    const ev = util(evaluacion);
    const rep = util(reporte, true);
    const si = buscar(ev, 'pothole');
    if (si) return { es: SI_ES, tema: 'Pothole', texto: cita(si) };
    const no = buscar(ev, 'otro');
    const reportado = buscar(rep, 'pothole') || util(sitio, true).find(x => x.r.es === 'pothole' && POTHOLE.test(x.t.v));
    if (no) {
      return {
        es: no.r.negado === 'no está' || (reportado && !no.r.negado) ? DUDOSO : NO_PARECE, tema: no.r.tema, evaluado: !no.r.negado,
        texto: cita(no) + (reportado ? ' / ' + cita(reportado) : ''),
      };
    }
    const parcho = buscar(ev, 'parcho');
    if (reportado) return { es: parcho ? SI_ES : REPORTE_DICE, tema: 'Pothole', texto: (parcho ? cita(parcho) + ' / ' : '') + cita(reportado) };
    const distinto = buscar(rep, 'otro');
    if (distinto) return { es: NO_PARECE, tema: distinto.r.tema, texto: cita(distinto) };
    const algo = parcho || buscar(rep, 'parcho');
    return algo ? { es: NO_SABE, tema: SIN_DETALLE, texto: cita(algo) } : { es: NO_SABE, tema: null, texto: null };
  }

  // =====================================================================
  // 9. ¿Por qué tardó? Solo con lo que está escrito o fechado en el sistema
  // =====================================================================
  const ESPERA = '(?:need(?:s|ed|ing)?|requir\\w*|wait\\w*(?: on| for)?|await\\w*|pending|sched\\w*|request\\w*|order\\w*|no|without|lack(?:ed|ing)?(?: of)?|out of|short(?:age)?(?: on| of)?)';
  const re = s => new RegExp(s, 'i');
  const MAYOR = 'Necesita una reparación mayor o contrato';
  const MOTIVOS = [
    ['Ya estaba reparado; se cerró tarde en el sistema', re('\\b(?:already|previously) (?:been )?(?:repaired|fixed|patched|filled|completed?|done|taken care of)\\b|\\b(?:repaired|fixed|patched|filled|completed) (?:on|earlier|before|prior|same day)\\b|\\b(?:closed|entered|updated) late\\b|\\blate (?:entry|closing|paperwork)\\b|\\bforgot to (?:close|enter|update)\\b')],
    ['Duplicado de otro work request', re('\\bduplicat\\w*|\\bsame (?:pothole|location|request) as\\b|\\balready (?:reported|entered|in system)\\b')],
    ['No se encontró o faltaba información', re('\\b(?:could ?n[o\']?t|could not|can ?not|can\'?t|unable to|did not|didn\'?t) (?:find|locate|see|identify)\\b|\\bnot (?:found|located)\\b|\\bno potholes? (?:\\w+ )?(?:found|seen|located|visible|present|there|at)\\b|\\b(?:wrong|incorrect|bad) (?:location|address|road|route)\\b|\\b(?:need\\w*|more|better|exact) (?:info\\w*|location|address)\\b')],
    ['No le toca a esta oficina (referido a otra)', re('\\bnot (?:a |an |our |on |in )*(?:state|county|city|dot|system|our)?[ -]*(?:maintained|maint\\w*|road|rd|route|highway|responsib\\w*|property|jurisdiction)\\b|\\bnon[- ]?(?:state|system|maintained)\\b|\\bprivate (?:road|rd|drive\\w*|property|street|lot)\\b|\\b(?:city|county|town|municipal|railroad)[- ](?:maintained|street|responsib\\w*)\\b|\\b(?:referred|forwarded|transferred|turned over|sent) (?:it )?to (?:the )?(?:city|county|town|railroad|contractor|utility|water|another|other|district)\\b')],
    ['Utilidades (811, agua, gas, electricidad)', re('\\b811\\b|\\bone[- ]?call\\b|\\butilit(?:y|ies)\\b|\\blocates?\\b(?= (?:request|ticket|call|clear|need|not))|\\b(?:water|sewer|gas) (?:main|line|leak|compan\\w*|dep\\w*|authority|cut)\\b|\\bpower compan\\w*')],
    ['Clima', re('(?<!\\b(?:no|not|without) )\\b(?:rain(?:ed|ing|y|s)?|weather|snow\\w*|ic(?:e|y)|freez\\w*|frozen|sleet|hurricane|storm(?:s|y)?(?! ?(?:drain|water|sewer|pipe|basin|grate|inlet|system))|flood\\w*|too (?:wet|cold)|wet (?:road|pavement|conditions|ground)|standing water|lluvia|nieve)\\b')],
    ['Falta de material o planta de asfalto cerrada', re('\\b' + ESPERA + ' (?:\\w+ ){0,3}(?:materials?|asphalt|hot ?mix|cold ?(?:mix|patch)|patch(?:ing)? mix|mix|stone|gravel|concrete)\\b|\\b(?:asphalt )?plant (?:is |was |being )?(?:closed|down|not open)\\b|\\b(?:materials?|asphalt|mix) (?:is |was |were )?(?:not available|unavailable|shortage|on order)\\b')],
    ['Falta de personal o equipo', re('\\bshort[- ]?(?:staffed|handed)\\b|\\bstaff(?:ing)? (?:shortage|issues?)\\b|\\b(?:no|lack of|limited|short on|not enough|waiting (?:on|for)|need\\w*) (?:\\w+ )?(?:crews?|staff|personnel|manpower|help|equipment|trucks?|roller|operator)\\b|\\b(?:crews?|equipment|truck|roller|patcher) (?:is |was |were )?(?:not available|unavailable|down|broke\\w*|out of service|tied up|busy)\\b|\\bbreakdown\\b')],
    ['Control de tráfico o cierre de carril', re('\\b' + ESPERA + ' (?:\\w+ ){0,3}(?:traffic control|lane closure|flagg\\w*|road closure|night work)\\b|\\b(?:traffic|too much traffic|heavy traffic) (?:too heavy|prevented|delayed)\\b')],
    [MAYOR, re('\\b(?:needs?|requires?|scheduled for|on (?:the )?list for|will be) (?:\\w+ ){0,3}(?:resurfac\\w*|repav\\w*|paving|paved|overlay|milling|reconstruct\\w*|full[ -]?depth|base repairs?|dig ?out|undercut)\\b|\\b(?:by|to|for) (?:the |a )?contract(?:or)?\\b|\\bpermanent repair\\b')],
    ['Se programó para otra fecha', re('\\b(?:re)?schedul\\w* (?:for|on|to)\\b|\\bwill (?:be )?(?:schedul\\w*|repair\\w*|patch\\w*|fix\\w*|return\\w*|come back)\\b|\\blow priority\\b|\\bnon[- ]?emergency\\b|\\btemporary (?:patch|repair|fix)\\b')],
  ];

  // "Closed" o "Filled pothole with cold mix" cuentan qué se hizo, no por qué tardó.
  const RELLENO = /\b(?:closed?|complet\w*|done|fix\w*|repair\w*|patch\w*|fill\w*|pot ?holes?|holes?|work|jobs?|orders?|requests?|ok|n ?a|none|yes|no|comments?|remarks?|notes?|by|crews?|the|an?|and|on|in|at|of|to|it|was|were|is|has|have|been|all|with|w|road|rd|asphalt|cold|hot|mix|resolved|issues?|status|open|located|am|pm|\d+)\b/g;
  const informa = v => norm(v).replace(RELLENO, '').replace(/[^a-z]/g, '').length > 3;
  const esFrase = v => informa(v) || norm(v).includes(' ');

  function recorte(texto, i, largo) {
    const s = String(texto).replace(/\s+/g, ' ').trim();
    if (s.length <= 220) return s;
    const desde = Math.max(0, i - 90);
    const hasta = Math.min(s.length, i + largo + 110);
    return (desde ? '\u2026' : '') + s.slice(desde, hasta).trim() + (hasta < s.length ? '\u2026' : '');
  }

  function motivoEnComentario(textos) {
    const hallados = [];
    for (const [nombre, patron] of MOTIVOS) {
      for (const t of textos) {
        const s = String(t.v).replace(/\s+/g, ' ').trim();
        const x = patron.exec(s);
        if (x) { hallados.push({ nombre, evidencia: t.col + ': "' + recorte(s, x.index, x[0].length) + '"' }); break; }
      }
    }
    if (!hallados.length) return null;
    const dos = hallados.slice(0, 2);
    return {
      motivo: dos[0].nombre,
      evidencia: [...new Set(dos.map(h => h.evidencia))].join(' / ') + (dos[1] ? ' (también: ' + dos[1].nombre.toLowerCase() + ')' : ''),
    };
  }

  const ORIGEN = {
    registrado: 'Registrado en el sistema',
    comentario: 'Comentario en el sistema',
    evaluacion: 'Texto de la evaluación',
    calculado: 'Deducido del estado y las fechas',
    nada: 'No está en los datos',
  };

  function explicar(s) {
    const registrado = s.motivos.map(t => String(t.v).trim()).filter(v => !/^(n ?a|none|no|closed?|completed?|unknown)$/.test(norm(v)));
    if (registrado.length) {
      return { motivo: registrado.join(' | ').slice(0, 120), origen: ORIGEN.registrado, evidencia: s.motivos.map(t => t.col + ': "' + recorte(t.v, 0, 0) + '"').join(' / ') };
    }
    const c = motivoEnComentario(s.comentarios);
    if (c) return { motivo: c.motivo, origen: ORIGEN.comentario, evidencia: c.evidencia };
    // Lo que pide la evaluación no es un parcho de pothole, y eso explica la demora.
    if (s.pot && s.pot.evaluado) {
      const grande = /^(Base|Repavimentar)/.test(s.pot.tema);
      return { motivo: grande ? MAYOR : 'Pide otro trabajo: ' + s.pot.tema.toLowerCase(), origen: ORIGEN.evaluacion, evidencia: s.pot.texto };
    }
    const nota = s.comentarios.filter(t => esFrase(t.v)).map(t => t.col + ': "' + recorte(t.v, 0, 0) + '"').join(' / ');
    const agrega = t => t + (nota ? ' / ' + nota : '');

    if (s.situacion === CERRADO || s.situacion === 'Cancelado') {
      return { motivo: s.situacion, origen: ORIGEN.calculado, evidencia: agrega('Estado: ' + s.estado) };
    }
    if (s.finde) {
      const dia = f => DIAS[new Date(f.ms).getUTCDay()] + ' ' + decir(f);
      return {
        motivo: 'Incluyó un fin de semana', origen: ORIGEN.calculado,
        evidencia: agrega('Recibido ' + dia(s.recibido) + ', completado ' + dia(s.fin) + (s.m.exacto ? ': ' + horas(s.habiles) + ' h sin contar sábado y domingo' : ': el siguiente día laborable')),
      };
    }
    if (sinTerminar(s)) {
      return { motivo: s.estado ? 'Sigue abierto (estado: ' + s.estado + ')' : 'No tiene fecha de completado', origen: ORIGEN.calculado, evidencia: agrega(s.espera ? s.espera.texto : 'Recibido ' + decir(s.recibido) + ' y sin completar') };
    }
    if (s.espera) return { motivo: s.espera.motivo, origen: ORIGEN.calculado, evidencia: agrega(s.espera.texto) };
    if (s.comentarios.some(t => t.libre && informa(t.v))) return { motivo: 'Leer el comentario', origen: ORIGEN.comentario, evidencia: nota };
    return { motivo: 'Sin motivo en los datos', origen: ORIGEN.nada, evidencia: nota };
  }

  // El tramo más largo entre dos fechas registradas de la misma solicitud.
  function mayorEspera(s, hitos) {
    const fin = s.fin || s.corte;
    const dia = f => Math.floor(f.ms / DIA);
    // Si a una de las dos le falta la hora, solo se pueden comparar por día.
    const enOrden = (a, b) => (a.hora && b.hora ? a.ms <= b.ms : dia(a) <= dia(b));
    const puntos = hitos.filter(h => enOrden(s.recibido, h.f) && enOrden(h.f, fin)).sort((a, b) => a.f.ms - b.f.ms);
    if (!puntos.length) return null;
    const linea = [{ n: 'Recibido', f: s.recibido }, ...puntos, { n: s.fin ? 'Completado' : 'el final de los datos', f: fin }];
    const tramos = [];
    for (let i = 1; i < linea.length; i++) {
      const [a, b] = [linea[i - 1], linea[i]];
      const exacto = a.f.hora && b.f.hora;
      tramos.push({ a, b, exacto, t: exacto ? b.f.ms - a.f.ms : (dia(b.f) - dia(a.f)) * DIA });
    }
    const mayor = tramos.reduce((x, y) => (y.t > x.t ? y : x));
    if (!mayor.t) return null;
    const cuando = p => p.n + (p.f === s.corte ? '' : ' (' + decir(p.f) + ')');
    const iguales = tramos.filter(x => x.t === mayor.t && !x.exacto);
    if (iguales.length > 1 && !mayor.exacto) {
      return { motivo: 'La espera se repartió por igual entre los pasos', texto: iguales.map(x => 'de ' + cuando(x.a) + ' a ' + cuando(x.b)).join('; ') + ': ' + Math.round(mayor.t / DIA) + ' día(s) cada una' };
    }
    return {
      motivo: 'Mayor espera: de ' + mayor.a.n + ' a ' + mayor.b.n,
      texto: 'Desde ' + cuando(mayor.a) + ' hasta ' + cuando(mayor.b) + ': ' + (mayor.exacto ? horas(mayor.t) + ' h' : Math.round(mayor.t / DIA) + ' día(s)'),
    };
  }

  // =====================================================================
  // 10. Juntar todo: una línea por solicitud
  // =====================================================================
  // hijas: [{ cols, estado, filas: Map(número -> filas) }], lo que cuelga de cada solicitud en otras tablas
  function analizar(cols, filas, sel, op, ahora, hijas = []) {
    const tabla = op.tabla;
    const pos = new Map(cols.map((c, i) => [clave(c), i]));
    const lugar = c => (c && pos.has(clave(c)) ? pos.get(clave(c)) : -1);
    const lector = (c, h, ap) => {
      const [i, j, k] = [lugar(c), lugar(h), lugar(ap)];
      return i < 0 ? () => null : f => fechaHora(f[i], c.tipo, j < 0 ? null : f[j], h && h.tipo, k < 0 ? undefined : f[k]);
    };
    const iNum = lugar(sel.numero);
    const iEstado = lugar(sel.estado);
    const iRecibido = lugar(sel.recibido);
    const leeRecibido = lector(sel.recibido, sel.horaRecibido, sel.ampmRecibido);
    const leeCompletado = lector(sel.completado, sel.horaCompletado, sel.ampmCompletado);
    const leeCierre = lector(sel.cierre);
    const leeCambio = lector(sel.cambio);
    // Con "Status Date" la fecha es del último estado: solo es el final si el estado lo dice.
    // Una fecha con su propio estado al lado ("Permit Status" y "Permit Status Date") no cuenta.
    const base = c => norm(c.c).replace(/\b(date|dt|on)\b/g, '').replace(/\s+/g, ' ').trim();
    const condicional = c => iEstado >= 0 && !!c && dependeDelEstado(c)
      && !cols.some(x => x.tipo === 1 && clave(x) !== clave(sel.estado) && norm(x.c) === base(c));
    const soloSiTermino = condicional(sel.completado);
    // Una columna como "Completed Date" sí confirma el trabajo; la fecha del estado o del cierre no.
    const confirma = !!sel.completado && RE.completa.test(nombreFecha(sel.completado, tabla));
    const elegidas = new Set([sel.recibido, sel.completado, sel.cierre, sel.cambio].filter(Boolean).map(clave));
    const nombrePaso = c => (sel.evaluado && clave(c) === clave(sel.evaluado) ? 'la evaluación' : etiqueta(c, tabla));
    const pasos = cols.map((c, i) => ({ c, i, n: nombrePaso(c), porEstado: condicional(c) }))
      .filter(x => !elegidas.has(clave(x.c)) && esPaso(x.c, tabla));
    const pasosHijas = hijas.map(h => h.cols.map((c, i) => ({ c, i, n: etiqueta(c, tabla), porEstado: h.estado >= 0 && dependeDelEstado(c) }))
      .filter(x => esPaso(x.c, x.c.t)));

    // --- agrupar por número de solicitud
    // Hay sistemas que reinician la numeración: el mismo número con más de un año entre
    // un recibido y el otro es otra solicitud.
    const grupos = [];
    const porNumero = new Map();
    const estados = new Set();
    let malas = 0;
    let dosFechas = 0;
    filas.forEach((f, i) => {
      const num = iNum < 0 ? null : f[iNum];
      const k = vacio(num) ? '\u0001fila' + i : String(num).trim();
      const r = leeRecibido(f);
      if (!r && iRecibido >= 0 && !vacio(f[iRecibido])) malas++;
      let mismos = porNumero.get(k);
      if (!mismos) porNumero.set(k, (mismos = []));
      let g = mismos.find(x => !r || !x.r || Math.abs(x.r.ms - r.ms) < 365 * DIA);
      if (!g) {
        g = { k, num: vacio(num) ? null : num, filas: [], cuenta: 0, r: null, fin: null, cambio: null, confirma: false, sinFin: 0, hitos: [] };
        mismos.push(g);
        grupos.push(g);
      }
      const estado = iEstado < 0 ? null : f[iEstado];
      const ya = terminado(estado);
      estados.add(tipoDeEstado(estado));
      let c = leeCompletado(f);
      if (c && soloSiTermino && !ya) { g.hitos.push({ n: String(estado), f: c }); c = null; }
      const directa = !!c;
      const cierre = leeCierre(f);
      if (!c && (ya || iEstado < 0)) c = cierre;
      else if (c && cierre && Math.floor(c.ms / DIA) !== Math.floor(cierre.ms / DIA)) dosFechas++;
      if (r && (!g.r || r.ms < g.r.ms)) g.r = r;
      if (c && (!g.fin || c.ms > g.fin.ms)) { g.fin = c; g.ref = f; g.confirma = confirma && directa; }
      if (!c) g.sinFin++;
      const toque = leeCambio(f);
      if (toque && (!g.cambio || toque.ms > g.cambio.ms)) g.cambio = toque;
      for (const h of pasos) {
        const x = leerFecha(f[h.i], h.c.tipo);
        if (x) g.hitos.push({ n: h.porEstado && !vacio(estado) ? String(estado) : h.n, f: x });
      }
      g.filas.push(f);
      g.cuenta += f[cols.length] || 1;
    });
    const distingue = estados.has('completado') && estados.has('cerrado');

    // --- corte: el momento más reciente que aparece en los datos
    let corte = null;
    const mirar = x => { if (x && x.ms <= ahora + DIA && (!corte || x.ms > corte.ms)) corte = x; };
    const hayCambios = grupos.some(g => g.cambio);
    for (const g of grupos) { mirar(g.r); mirar(hayCambios ? g.cambio : g.fin); }
    corte = corte || { ms: ahora, hora: true };

    // --- una línea por solicitud
    const juntar = (fs, i, c) => {
      if (fs.length === 1) return fs[0][i];
      const u = [...new Set(fs.map(f => f[i]).filter(v => !vacio(v)))];
      if (u.length <= 1) return u.length ? u[0] : null;
      return u.map(v => { const x = esFechaTipo(c) && leerFecha(v, c.tipo); return x ? decir(x) : String(v); }).join(' | ');
    };
    const todas = cols.concat(...hijas.map(h => h.cols));
    const indice = c => (c ? todas.findIndex(x => clave(x) === clave(c)) : -1);
    const elegibles = l => l.filter(c => lugar(c) >= 0);
    const comentarios = elegibles(sel.comentarios).concat(...hijas.map(h => h.cols.filter(esComentario)));
    const motivos = elegibles([sel.motivo]).concat(...hijas.map(h => h.cols.filter(esMotivo)));
    const reporte = elegibles(sel.reporte);
    const sitio = elegibles([op.rec.lugar.sitio]);
    // "Remarks" puede explicar una demora; "Assessment" dice qué hay que hacer.
    const libre = c => !/\b(assess\w*|as+mn?ts?|evaluat\w*|recom\w*|work|action)\b/.test(norm(c.c));
    const donde = l => l.map(c => ({ col: etiqueta(c, tabla), i: indice(c), libre: libre(c) }));
    const [dComentarios, dMotivos, dReporte, dSitio] = [comentarios, motivos, reporte, sitio].map(donde);
    const iDias = indice(sel.dias);
    const iTipo = op.col && op.distintos <= 30 ? indice(op.col) : -1;

    const lista = [];
    for (const g of grupos) {
      const s = { num: g.num, recibido: g.r, fin: g.fin, corte, filas: g.cuenta, varias: g.filas.length > 1 };
      s.valores = cols.map((c, i) => juntar(g.filas, i, c));
      hijas.forEach((h, n) => {
        // Si el número se repite, no hay forma de saber de cuál solicitud son esas filas.
        const fs = (porNumero.get(g.k).length === 1 && h.filas.get(g.k)) || [];
        h.cols.forEach((c, i) => s.valores.push(fs.length ? juntar(fs, i, c) : null));
        for (const f of fs) {
          for (const p of pasosHijas[n]) {
            const x = leerFecha(f[p.i], p.c.tipo);
            const e = p.porEstado ? f[h.estado] : null;
            if (x) g.hitos.push({ n: vacio(e) ? p.n : String(e), f: x });
          }
        }
      });
      s.estado = iEstado < 0 ? '' : String((g.ref && g.ref[iEstado]) || s.valores[iEstado] || '');
      const te = tipoDeEstado(s.estado);
      s.situacion = te === 'cancelado' ? 'Cancelado'
        : s.fin ? (te === 'cerrado' && distingue && !g.confirma ? CERRADO : 'Completado')
          : te === 'completado' || te === 'cerrado' ? 'Cerrado sin fecha' : te ? 'Abierto' : 'Sin completar';
      const llenos = l => l.map(d => ({ col: d.col, v: s.valores[d.i], libre: d.libre })).filter(t => !vacio(t.v));
      s.comentarios = llenos(dComentarios);
      s.motivos = llenos(dMotivos);
      s.pot = clasificar(s.comentarios, llenos(dReporte), llenos(dSitio), new Set(iTipo < 0 || vacio(s.valores[iTipo]) ? [] : [norm(s.valores[iTipo])]));

      const hasta = s.fin || (sinTerminar(s) ? corte : null);
      s.m = !s.recibido ? { res: REVISAR } : !hasta ? { res: NOSE } : medir(s.recibido, hasta);
      // La última edición del registro pone un tope: para entonces ya decía que estaba completado.
      const c = g.cambio;
      if (s.m.res === NOSE && s.fin && !s.fin.hora && s.recibido.hora && c && c.hora
        && c.ms > s.recibido.ms && c.ms - s.recibido.ms <= LIMITE && Math.floor(c.ms / DIA) >= Math.floor(s.fin.ms / DIA)) {
        s.m = { res: NO, exacto: false, min: s.m.min, max: c.ms - s.recibido.ms, tope: c };
      }
      s.dias = s.recibido && hasta && s.m.res !== REVISAR ? Math.floor(hasta.ms / DIA) - Math.floor(s.recibido.ms / DIA) : null;
      const d = iDias < 0 || !s.fin || vacio(s.valores[iDias]) ? NaN : Number(s.valores[iDias]);
      s.diasReporte = isFinite(d) ? d : null;
      s.habiles = null;
      s.finde = false;
      if (s.recibido && s.fin && s.m.max) {
        const w = finDeSemana(s.recibido.ms, s.fin.ms);
        if (s.m.exacto) s.habiles = s.fin.ms - s.recibido.ms - w;
        s.finde = w > 0 && (s.m.exacto ? s.habiles <= LIMITE : s.fin.ms < siguienteLaborable(s.recibido.ms) + DIA);
      }
      s.espera = s.recibido && s.m.max ? mayorEspera(s, g.hitos) : null;
      s.precision = !s.recibido ? 'Falta la fecha de recibido'
        : s.m.res === REVISAR ? 'Completado antes de recibido'
          : !hasta ? 'Falta la fecha de completado'
            : s.m.exacto ? 'Exacta'
              : s.m.tope ? 'Sin hora de completado, pero ya lo estaba en la última edición (' + decir(s.m.tope) + '): ' + horas(s.m.max) + ' h o menos'
                : 'Sin hora: entre ' + horas(s.m.min) + ' y ' + horas(s.m.max) + ' h';
      if (s.fin && g.sinFin && !soloSiTermino) s.precision += '; ' + g.sinFin + ' fila(s) sin completar';
      s.x = s.m.res === SI ? explicar(s) : null;
      lista.push(s);
    }
    lista.sort((a, b) => (b.recibido ? b.recibido.ms : 0) - (a.recibido ? a.recibido.ms : 0));
    return {
      lista, corte, malas, dosFechas, cols: todas, comentarios, motivos, reporte, indice,
      repetidos: [...porNumero.values()].filter(l => l.length > 1).length,
    };
  }

  // =====================================================================
  // 11. Doble confirmación de la edad
  //     Con la columna de días del propio modelo y con la edad que trae el mapa de ArcGIS.
  // =====================================================================
  // mapa: { edades: Map(número -> días), fecha: ms de la última actualización } o null
  function confirmarEdad(an, mapa) {
    const dia = ms => Math.floor(ms / DIA);
    const con = an.lista.filter(s => s.diasReporte !== null && s.dias !== null);
    const aciertos = en => con.filter(s => Math.abs(s.diasReporte / en - s.dias) <= 1).length;
    const enHoras = con.length > 0 && aciertos(24) > aciertos(1);
    const reporte = { con: con.length, bien: aciertos(enHoras ? 24 : 1), enHoras };
    // Si casi ninguna coincide, esa columna mide otra cosa y no sirve para confirmar.
    reporte.sirve = reporte.con > 0 && reporte.bien / reporte.con >= 0.5;

    const r = { reporte, mapa: null };
    const enMapa = [];
    if (mapa) {
      const porNumero = new Map();
      for (const s of an.lista) {
        const k = String(s.num).trim();
        if (vacio(s.num) || !s.recibido || !mapa.edades.has(k)) continue;
        if (!porNumero.has(k)) porNumero.set(k, []);
        porNumero.get(k).push(s);
      }
      // El mapa no dice de qué día son sus edades. El día que más se repite al sumar recibido y edad lo revela.
      // La lista va de la más nueva a la más vieja, así que la primera de cada número es la más nueva.
      const votos = new Map();
      for (const [k, l] of porNumero) { const d = dia(l[0].recibido.ms) + mapa.edades.get(k); votos.set(d, (votos.get(d) || 0) + 1); }
      const [ganador, n] = [...votos].sort((a, b) => b[1] - a[1])[0] || [null, 0];
      const al = n >= 3 && n >= porNumero.size / 2 ? ganador : mapa.fecha ? dia(mapa.fecha) : ganador;
      let otros = 0;
      for (const [k, l] of porNumero) {
        const edad = mapa.edades.get(k);
        const dif = s => dia(s.recibido.ms) - (al - edad);
        const s = l.reduce((a, b) => (Math.abs(dif(b)) < Math.abs(dif(a)) ? b : a));
        // Más de un año de diferencia: es otro work request que usó el mismo número.
        if (Math.abs(dif(s)) > 365) { otros++; continue; }
        s.edadMapa = edad;
        s.difMapa = dif(s);
        enMapa.push(s);
      }
      const abiertas = an.lista.filter(sinTerminar);
      r.mapa = {
        total: mapa.edades.size, con: enMapa.length, bien: enMapa.filter(s => Math.abs(s.difMapa) <= 1).length,
        al: al === null ? null : al * DIA, otros, abiertas: abiertas.length, abiertasFuera: abiertas.filter(s => s.edadMapa === undefined).length,
      };
    }
    for (const s of an.lista) {
      const difs = [];
      if (reporte.sirve && s.diasReporte !== null && s.dias !== null) difs.push(Math.round(s.diasReporte / (enHoras ? 24 : 1) - s.dias));
      if (s.difMapa !== undefined) difs.push(s.difMapa);
      const peor = difs.reduce((x, y) => Math.max(x, Math.abs(y)), 0);
      s.doble = !difs.length ? null : peor <= 1 ? 'Coincide' : 'Difiere por ' + cifra(peor) + ' días';
    }
    return r;
  }

  // =====================================================================
  // 12. Excel (.xlsx) armado en el navegador
  // =====================================================================
  const E = { normal: 0, encabezado: 1, titulo: 2, sub: 3, fechaHora: 4, fecha: 5, horas: 6, entero: 7, pct: 8, si: 9, no: 10, duda: 11, texto: 12, seccion: 13, largo: 14, corte: 15, codigo: 16, encNumero: 17, encTexto: 18, izquierda: 19, sangria: 20, fuerte: 21, fuerteNumero: 22, centro: 23, general: 24, encCentro: 25 };

  const ESTILOS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<numFmts count="5"><numFmt numFmtId="164" formatCode="m/d/yyyy\\ h:mm\\ AM/PM"/><numFmt numFmtId="165" formatCode="m/d/yyyy"/>'
    + '<numFmt numFmtId="166" formatCode="#,##0.0"/><numFmt numFmtId="167" formatCode="0.0%"/><numFmt numFmtId="168" formatCode="0"/></numFmts>'
    + '<fonts count="5"><font><sz val="10"/><name val="Arial"/><family val="2"/></font>'
    + '<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Arial"/><family val="2"/></font>'
    + '<font><b/><sz val="14"/><name val="Arial"/><family val="2"/></font>'
    + '<font><sz val="10"/><color rgb="FF595959"/><name val="Arial"/><family val="2"/></font>'
    + '<font><b/><sz val="10"/><name val="Arial"/><family val="2"/></font></fonts>'
    + '<fills count="6"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    + ['FF1F3864', 'FFF8D7DA', 'FFDFF0D8', 'FFFFF2CC'].map(c => '<fill><patternFill patternType="solid"><fgColor rgb="' + c + '"/><bgColor indexed="64"/></patternFill></fill>').join('')
    + '</fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
    + '<border><left/><right/><top/><bottom style="thin"><color rgb="FF8EA9DB"/></bottom><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="26">'
    + [
      [0, 0, 0, 0], [0, 1, 2, 0, 'horizontal="left" vertical="center" wrapText="1"'], [0, 2, 0, 0], [0, 3, 0, 0],
      [164, 0, 0, 0, 'horizontal="left"'], [165, 0, 0, 0, 'horizontal="left"'], [166, 0, 0, 0], [3, 0, 0, 0], [167, 0, 0, 0],
      ...[3, 4, 5].map(relleno => [0, 0, relleno, 0, 'horizontal="center"']), [49, 0, 0, 0], [0, 4, 0, 1], [0, 0, 0, 0, 'vertical="top" wrapText="1"'],
      [164, 0, 0, 0, 'horizontal="right"'], [168, 0, 0, 0, 'horizontal="left"'],
      [0, 1, 2, 0, 'horizontal="right" vertical="center" wrapText="1"'], [0, 1, 2, 0, 'horizontal="left" vertical="center" indent="1"'],
      [0, 0, 0, 0, 'horizontal="left"'], [0, 0, 0, 0, 'horizontal="left" indent="1"'], [0, 4, 0, 0], [3, 4, 0, 0],
      [0, 0, 0, 0, 'horizontal="center"'], [0, 0, 0, 0, 'horizontal="right"'], [0, 1, 2, 0, 'horizontal="center" vertical="center" wrapText="1"'],
    ].map(x => '<xf numFmtId="' + x[0] + '" fontId="' + x[1] + '" fillId="' + x[2] + '" borderId="' + x[3] + '" xfId="0"'
      + (x[0] ? ' applyNumberFormat="1"' : '') + (x[1] ? ' applyFont="1"' : '') + (x[2] ? ' applyFill="1"' : '') + (x[3] ? ' applyBorder="1"' : '')
      + (x[4] ? ' applyAlignment="1"><alignment ' + x[4] + '/></xf>' : '/>')).join('')
    + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

  const escapar = v => String(v)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/_x([0-9A-Fa-f]{4})_/g, '_x005F_x$1_')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const letra = i => { let s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
  const serie = ms => Math.round((ms / DIA + 25569) * 1e8) / 1e8;

  // Celda: null, valor simple, o { v, e: estilo, f: fórmula }
  function celdaXml(c, col, fila) {
    if (c === null || c === undefined || c === '') return '';
    const o = typeof c === 'object' ? c : { v: c };
    const r = letra(col) + fila;
    const e = o.e ? ' s="' + o.e + '"' : '';
    if (o.f) {
      const texto = typeof o.v === 'string';
      return '<c r="' + r + '"' + e + (texto ? ' t="str"' : '') + '><f>' + escapar(o.f) + '</f><v>' + escapar(o.v) + '</v></c>';
    }
    if (o.v === null || o.v === undefined || o.v === '') return e ? '<c r="' + r + '"' + e + '/>' : '';
    if (typeof o.v === 'number' && isFinite(o.v)) return '<c r="' + r + '"' + e + '><v>' + o.v + '</v></c>';
    if (typeof o.v === 'boolean') return '<c r="' + r + '"' + e + ' t="b"><v>' + (o.v ? 1 : 0) + '</v></c>';
    // Sin esto, un texto con saltos de línea sale en Excel con las palabras pegadas.
    let t = String(o.v).replace(/[ \t]*[\r\n]+[ \t]*/g, o.e === E.largo ? '\n' : ' ');
    if (t.length > 32000) t = t.slice(0, 32000) + '\u2026';
    return '<c r="' + r + '"' + e + ' t="inlineStr"><is><t' + (/^\s|\s$|\n/.test(t) ? ' xml:space="preserve"' : '') + '>' + escapar(t) + '</t></is></c>';
  }

  function* hojaXml(h) {
    const ultima = letra(h.anchos.length - 1);
    yield '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0"' + (h.cuadricula === false ? ' showGridLines="0"' : '') + '>'
      + (h.fijas ? '<pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/><selection pane="bottomRight" activeCell="B2" sqref="B2"/>' : '')
      + '</sheetView></sheetViews><sheetFormatPr defaultRowHeight="13.5"/><cols>'
      + h.anchos.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('') + '</cols><sheetData>';
    let trozo = '';
    for (let i = 0; i < h.filas.length; i++) {
      const f = typeof h.filas[i] === 'function' ? h.filas[i](i + 1) : h.filas[i];
      let s = '';
      for (let k = 0; k < f.length; k++) s += celdaXml(f[k], k, i + 1);
      trozo += '<row r="' + (i + 1) + '"' + (h.fijas && i === 0 ? ' ht="30" customHeight="1"' : '') + '>' + s + '</row>';
      if (trozo.length > 500000) { yield trozo; trozo = ''; }
    }
    yield trozo + '</sheetData>'
      + (h.fijas && h.filas.length > 1 ? '<autoFilter ref="A1:' + ultima + h.filas.length + '"/>' : '')
      + '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup orientation="landscape" fitToHeight="0"/>'
      // Sin los triángulos verdes de "número guardado como texto": hay códigos como "00" que son texto a propósito.
      + '<ignoredErrors><ignoredError sqref="A1:' + ultima + h.filas.length + '" numberStoredAsText="1" formula="1"/></ignoredErrors></worksheet>';
  }

  const TABLA_CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });

  async function comprimir(trozos) {
    const cod = new TextEncoder();
    let crc = 0xffffffff;
    let largo = 0;
    const cuenta = b => { for (let i = 0; i < b.length; i++) crc = TABLA_CRC[(crc ^ b[i]) & 255] ^ (crc >>> 8); largo += b.length; return b; };
    let datos;
    const conCompresion = typeof CompressionStream === 'function';
    if (conCompresion) {
      const cs = new CompressionStream('deflate-raw');
      const salida = new Response(cs.readable).arrayBuffer();
      const w = cs.writable.getWriter();
      for (const t of trozos) await w.write(cuenta(cod.encode(t)));
      await w.close();
      datos = new Uint8Array(await salida);
    } else {
      datos = new Uint8Array(await new Blob([...trozos].map(t => cuenta(cod.encode(t)))).arrayBuffer());
    }
    return { datos, crc: (crc ^ 0xffffffff) >>> 0, largo, metodo: conCompresion ? 8 : 0 };
  }

  async function empaquetar(partes) {
    const cod = new TextEncoder();
    const trozos = [];
    const indice = [];
    let pos = 0;
    const d = new Date();
    const hora = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dia = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const numeros = campos => {
      const b = new DataView(new ArrayBuffer(campos.reduce((s, c) => s + c[1], 0)));
      let o = 0;
      for (const [v, n] of campos) { if (n === 2) b.setUint16(o, v, true); else b.setUint32(o, v, true); o += n; }
      return new Uint8Array(b.buffer);
    };
    for (const [nombre, contenido] of partes) {
      const n = cod.encode(nombre);
      const z = await comprimir(contenido);
      const comun = [[20, 2], [0x0800, 2], [z.metodo, 2], [hora, 2], [dia, 2], [z.crc, 4], [z.datos.length, 4], [z.largo, 4], [n.length, 2], [0, 2]];
      trozos.push(numeros([[0x04034b50, 4], ...comun]), n, z.datos);
      indice.push(numeros([[0x02014b50, 4], [20, 2], ...comun, [0, 2], [0, 2], [0, 2], [0, 4], [pos, 4]]), n);
      pos += 30 + n.length + z.datos.length;
    }
    const largoIndice = indice.reduce((s, b) => s + b.length, 0);
    const fin = numeros([[0x06054b50, 4], [0, 2], [0, 2], [partes.length, 2], [partes.length, 2], [largoIndice, 4], [pos, 4], [0, 2]]);
    return new Blob([...trozos, ...indice, fin], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  function libro(hojas) {
    const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    return empaquetar([
      ['[Content_Types].xml', [X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        + hojas.map((h, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>']],
      ['_rels/.rels', [X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + REL + '/officeDocument" Target="xl/workbook.xml"/></Relationships>']],
      ['xl/workbook.xml', [X + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="' + REL + '"><sheets>'
        + hojas.map((h, i) => '<sheet name="' + escapar(h.nombre) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>']],
      ['xl/_rels/workbook.xml.rels', [X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + hojas.map((h, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + REL + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('')
        + '<Relationship Id="rId' + (hojas.length + 1) + '" Type="' + REL + '/styles" Target="styles.xml"/></Relationships>']],
      ['xl/styles.xml', [ESTILOS]],
      ...hojas.map((h, i) => ['xl/worksheets/sheet' + (i + 1) + '.xml', hojaXml(h)]),
    ]);
  }

  // Valor de una columna del modelo, con el tipo correcto para Excel
  function celdaDe(v, c) {
    if (vacio(v)) return null;
    if (esFechaTipo(c) && typeof v === 'number') {
      const f = leerFecha(v, c.tipo);
      return f ? { v: serie(f.ms), e: f.hora ? E.fechaHora : E.fecha } : null;
    }
    if (c.tipo >= 2 && c.tipo <= 4 && (typeof v === 'number' || /^-?\d{1,15}(\.\d+)?$/.test(v))) {
      const n = Number(v);
      return Number.isInteger(n) ? { v: n, e: E.codigo } : n;
    }
    return typeof v === 'object' ? JSON.stringify(v) : v;
  }
  const celdaFecha = f => (f ? { v: serie(f.ms), e: f.hora ? E.fechaHora : E.fecha } : null);

  function armarHojas(an, info) {
    const { sel, tabla } = info;
    const { lista, corte, cols } = an;
    const CORTE = 'Resumen!$B$4';
    const colorDe = r => (r === SI ? E.si : r === NO ? E.no : E.duda);
    const hasta = s => s.fin || (sinTerminar(s) ? corte : null);
    const medible = s => s.recibido && hasta(s) && s.m.res !== REVISAR;
    const celdaFin = (s, n) => (s.fin ? 'C' + n : CORTE);
    const otraCosa = s => s.pot.es === NO_PARECE || s.pot.es === DUDOSO;
    const mapa = info.edad.mapa;
    // [título, ancho, celda(solicitud, fila), ¿se quita si no trae nada?]
    const [T_WR, T_PASO, T_SITUACION, T_POT, T_TEMA, T_MOTIVO, T_ORIGEN, T_DOBLE] = ['Work request', '¿Pasó de 24 h?', 'Situación', '¿Es pothole?', 'Qué describe el texto', 'Motivo', 'Origen del motivo', 'Doble confirmación'];
    const base = [
      [T_WR, 16, s => (sel.numero ? celdaDe(s.num, sel.numero) : null)],
      ['Recibido', 20, s => celdaFecha(s.recibido)],
      ['Completado', 20, s => celdaFecha(s.fin)],
      ['Horas', 10, (s, n) => (medible(s) && s.m.exacto ? { f: '(' + celdaFin(s, n) + '-B' + n + ')*24', v: (serie(hasta(s).ms) - serie(s.recibido.ms)) * 24, e: E.horas } : null)],
      ['Días', 8, (s, n) => (medible(s) ? { f: 'INT(' + celdaFin(s, n) + ')-INT(B' + n + ')', v: Math.floor(serie(hasta(s).ms)) - Math.floor(serie(s.recibido.ms)), e: E.entero } : null)],
      [T_PASO, 17, s => ({ v: s.m.res, e: colorDe(s.m.res) })],
      [T_SITUACION, 32, s => s.situacion],
      [T_POT, 22, s => ({ v: s.pot.es, e: otraCosa(s) ? E.duda : E.centro })],
      [T_TEMA, 34, s => s.pot.tema, true],
      ['Texto en que se basa', 70, s => s.pot.texto, true],
      [T_MOTIVO, 38, s => s.x && s.x.motivo],
      [T_ORIGEN, 32, s => s.x && s.x.origen],
      ['Evidencia', 80, s => s.x && s.x.evidencia],
      ['Mayor espera entre fechas', 80, s => s.espera && s.espera.texto, true],
      ['Horas sin sáb. y dom.', 13, s => (s.habiles !== null ? { v: Math.round(s.habiles / HORA * 100) / 100, e: E.horas } : null), true],
      ['Días según el reporte', 13, s => (info.edad.reporte.sirve && s.diasReporte !== null ? { v: Math.round(s.diasReporte / (info.edad.reporte.enHoras ? 24 : 1) * 10) / 10, e: E.general } : null), true],
      ['Edad en el mapa' + (mapa && mapa.al !== null ? ' (al ' + decir({ ms: mapa.al }) + ')' : ''), 16, s => (s.edadMapa === undefined ? null : { v: s.edadMapa, e: E.entero }), true],
      [T_DOBLE, 22, s => s.doble, true],
      ['Precisión', 32, s => s.precision],
    ].filter(c => !c[3] || lista.some(s => { const v = c[2](s, 2); return v !== null && v !== undefined; }));
    const conFilas = lista.some(s => s.filas > 1) ? [['Filas en el origen', 10, s => ({ v: s.filas, e: E.entero })]] : [];
    const en = t => base.findIndex(c => c[0] === t);
    const encabezado = l => l.map(v => ({ v, e: E.encabezado }));
    const ancho = i => {
      let n = 0;
      for (let k = 0; k < lista.length && k < 200; k++) { const v = lista[k].valores[i]; if (!vacio(v)) n = Math.max(n, esFechaTipo(cols[i]) ? 18 : String(v).length); }
      return Math.min(50, Math.max(11, n + 2, Math.min(24, cols[i].c.length + 3)));
    };

    // Columnas del modelo que ya salen al principio no se repiten.
    const usadas = new Set([sel.numero].filter(Boolean).map(clave));
    const resto = cols.map((c, i) => i).filter(i => !usadas.has(clave(cols[i])) && lista.some(s => !vacio(s.valores[i])));
    const lugar = c => { const s = norm(c.c); return /\b(county|district|route|rte|road|street|location|loc|intersect\w*|mile\w*|address|section|city|shop|crew)\b/.test(s); };
    const claves = new Set([sel.estado, sel.distrito, sel.condado, ...an.motivos, ...an.comentarios, ...an.reporte].filter(Boolean).map(clave));
    const cortas = resto.filter(i => claves.has(clave(cols[i]))).concat(resto.filter(i => !claves.has(clave(cols[i])) && lugar(cols[i])).slice(0, 8));

    const hoja = (nombre, solicitudes, fijas, extra) => ({
      nombre, fijas: true, anchos: [...fijas.map(c => c[1]), ...extra.map(ancho)],
      filas: [[...fijas.map(c => ({ v: c[0], e: /^(Horas|Días|Edad|Filas)/.test(c[0]) ? E.encNumero : /^¿/.test(c[0]) ? E.encCentro : E.encabezado })), ...encabezado(extra.map(i => etiqueta(cols[i], tabla)))],
        ...solicitudes.map(s => n => [...fijas.map(c => c[2](s, n)), ...extra.map(i => celdaDe(s.valores[i], cols[i]))])],
    });
    const duracion = s => (medible(s) ? hasta(s).ms - s.recibido.ms : -1);
    const pasadas = lista.filter(s => s.m.res === SI).sort((a, b) => duracion(b) - duracion(a));
    const distintas = lista.filter(otraCosa).sort((a, b) => (a.pot.es === NO_PARECE ? 0 : 1) - (b.pot.es === NO_PARECE ? 0 : 1) || a.pot.tema.localeCompare(b.pot.tema) || duracion(b) - duracion(a));
    const fijas = base.concat(conFilas);
    const todos = hoja('Todos', lista, fijas, resto);
    const tarde = hoja('Más de 24 horas', pasadas, base, cortas);

    // --- Resumen: todo son fórmulas sobre la hoja "Todos"
    const n = lista.length + 1;
    const rango = k => 'Todos!$' + letra(k) + '$2:$' + letra(k) + '$' + n;
    const PASO = rango(en(T_PASO));
    const cuenta = f => lista.reduce((t, s) => t + (f(s) ? 1 : 0), 0);
    const R = [];
    const [total, bajo, nose, malas] = [SI, NO, NOSE, REVISAR].map(r => cuenta(s => s.m.res === r));
    const conFecha = lista.length - malas;
    const fila = (texto, f, v, e) => R.push([e === E.fuerteNumero ? { v: texto, e: E.fuerte } : /^\u2003/.test(texto) ? { v: texto.slice(1), e: E.sangria } : texto, { f, v, e: e || E.entero }]);
    R.push([{ v: 'Potholes: del recibido al completado', e: E.titulo }]);
    R.push([{ v: info.titulo, e: E.sub }]);
    R.push([]);
    R.push(['Los datos llegan hasta', { v: serie(corte.ms), e: E.corte }]);
    fila('Work requests de potholes', 'ROWS(' + rango(0) + ')', lista.length);
    fila('Pasaron de 24 horas', 'COUNTIF(' + PASO + ',"' + SI + '")', total, E.fuerteNumero);
    const POT = rango(en(T_POT));
    const pasoYes = (es, texto) => {
      const c = es.map(x => 'COUNTIFS(' + PASO + ',"' + SI + '",' + POT + ',"' + x + '")').join('+');
      fila('\u2003' + texto, c, cuenta(s => s.m.res === SI && es.includes(s.pot.es)));
    };
    pasoYes([SI_ES, REPORTE_DICE], 'el texto habla de un pothole');
    pasoYes([NO_SABE], 'el texto no lo aclara');
    pasoYes([DUDOSO, NO_PARECE], 'el texto describe otra cosa, o es dudoso');
    fila('24 horas o menos', 'COUNTIF(' + PASO + ',"' + NO + '")', bajo);
    fila('No se puede saber (falta la hora o una fecha)', 'COUNTIF(' + PASO + ',"' + NOSE + '")', nose);
    fila('Revisar fechas (falta el recibido o están al revés)', 'COUNTIF(' + PASO + ',"' + REVISAR + '")', malas);
    fila('% que pasó de 24 horas, como mínimo', 'IF(B5-B12=0,"",B6/(B5-B12))', conFecha ? total / conFecha : '', E.pct);
    fila('% que pasó de 24 horas, como máximo', 'IF(B5-B12=0,"",(B6+B11)/(B5-B12))', conFecha ? (total + nose) / conFecha : '', E.pct);
    R.push([{ v: nose ? 'El mínimo cuenta como "a tiempo" todos los que no se pueden saber; el máximo los cuenta como tarde. El número real está entre los dos.' : 'Los dos números son iguales porque todos se pudieron medir.', e: E.sub }]);

    // k: letra o letras de columna en "Todos". tomar: el mismo valor, para dejar escrito el resultado.
    const tablaPor = (titulo, valores, k, tomar) => {
      R.push([]);
      R.push([titulo, 'Pasó de 24 h', '24 h o menos', 'No se puede saber', 'Revisar fechas', 'Total', '% mínimo', '% máximo'].map((v, i) => ({ v, e: i ? E.encNumero : E.encabezado })));
      const grupos = new Map();
      for (const s of lista) {
        const v = tomar(s);
        const g = vacio(v) ? '' : String(v).toLowerCase();
        if (!grupos.has(g)) grupos.set(g, [0, 0, 0, 0]);
        grupos.get(g)[[SI, NO, NOSE, REVISAR].indexOf(s.m.res)]++;
      }
      for (const v of valores) {
        const f = R.length + 1;
        const criterio = vacio(v) ? '""' : '$A' + f;
        const x = grupos.get(vacio(v) ? '' : String(v).toLowerCase()) || [0, 0, 0, 0];
        const c = [SI, NO, NOSE, REVISAR].map((res, j) => ({ f: 'COUNTIFS(' + rango(k) + ',' + criterio + ',' + PASO + ',"' + res + '")', v: x[j], e: E.entero }));
        const t = x[0] + x[1] + x[2];
        R.push([{ v: vacio(v) ? '(vacío)' : v, e: E.izquierda }, ...c, { f: 'SUM(B' + f + ':E' + f + ')', v: t + x[3], e: E.entero },
          { f: 'IF(F' + f + '-E' + f + '=0,"",B' + f + '/(F' + f + '-E' + f + '))', v: t ? x[0] / t : '', e: E.pct },
          { f: 'IF(F' + f + '-E' + f + '=0,"",(B' + f + '+D' + f + ')/(F' + f + '-E' + f + '))', v: t ? (x[0] + x[2]) / t : '', e: E.pct }]);
      }
    };
    const distintos = (tomar, l = lista) => {
      const m = new Map();
      for (const s of l) {
        const v = tomar(s);
        const k = vacio(v) ? '' : String(v).toLowerCase();
        const x = m.get(k) || { v: vacio(v) ? null : v, si: 0, t: 0 };
        x.t++; if (s.m.res === SI) x.si++;
        m.set(k, x);
      }
      return [...m.values()].sort((a, b) => b.si - a.si || b.t - a.t).map(x => x.v);
    };
    tablaPor('¿El texto describe un pothole?', [SI_ES, REPORTE_DICE, NO_SABE, DUDOSO, NO_PARECE].filter(v => lista.some(s => s.pot.es === v)), en(T_POT), s => s.pot.es);
    if (distintas.length) tablaPor('Qué describen los dudosos y los que parece que no', distintos(s => s.pot.tema, distintas), en(T_TEMA), s => s.pot.tema);
    tablaPor('Por situación', distintos(s => s.situacion), en(T_SITUACION), s => s.situacion);

    R.push([]);
    R.push(['Por qué pasaron de 24 horas', 'Work requests', '% del total', 'Origen del motivo'].map((v, i) => ({ v, e: [E.encabezado, E.encNumero, E.encNumero, E.encTexto][i] })));
    const motivos = new Map();
    pasadas.forEach(s => { const k = s.x.motivo + '\u0001' + s.x.origen; motivos.set(k, (motivos.get(k) || 0) + 1); });
    const ordenados = [...motivos].sort((a, b) => b[1] - a[1]);
    if (!ordenados.length) R.push(['Ninguna pasó de 24 horas']);
    for (const [k, c] of ordenados.slice(0, 40)) {
      const [motivo, origen] = k.split('\u0001');
      const f = R.length + 1;
      R.push([motivo, { f: 'SUMPRODUCT((' + rango(en(T_MOTIVO)) + '=$A' + f + ')*(' + rango(en(T_ORIGEN)) + '=$D' + f + '))', v: c, e: E.entero }, { f: 'IF($B$6=0,"",B' + f + '/$B$6)', v: c / total, e: E.pct }, { v: origen, e: E.sangria }]);
    }
    if (ordenados.length > 40) R.push(['(y ' + (ordenados.length - 40) + ' motivos más en la hoja "Más de 24 horas")']);

    if (en(T_DOBLE) >= 0) {
      const D = rango(en(T_DOBLE));
      R.push([]);
      R.push([{ v: 'Doble confirmación de la edad', e: E.encabezado }, { v: 'Work requests', e: E.encNumero }]);
      const f = R.length + 1;
      const [si, no] = [cuenta(s => s.doble === 'Coincide'), cuenta(s => s.doble && s.doble !== 'Coincide')];
      fila('Los días coinciden con la otra fuente (1 día de diferencia o menos)', 'COUNTIF(' + D + ',"Coincide")', si);
      fila('Difieren por más de 1 día', 'COUNTIF(' + D + ',"Difiere*")', no);
      fila('No hay otra fuente para comparar', 'B5-B' + f + '-B' + (f + 1), lista.length - si - no);
    }

    for (const [titulo, c, max] of [['Por tipo de actividad', info.op.col && info.op.distintos <= 30 ? info.op.col : null, 30], ['Por distrito', sel.distrito, 120], ['Por condado', sel.condado, 120]]) {
      const i = c ? cols.findIndex(x => clave(x) === clave(c)) : -1;
      const k = resto.indexOf(i);
      if (k < 0) continue;
      const valores = distintos(s => s.valores[i]);
      if (valores.length > 1 && valores.length <= max) tablaPor(titulo, valores, fijas.length + k, s => s.valores[i]);
    }
    const resumen = { nombre: 'Resumen', cuadricula: false, anchos: [66, 20, 15, 32, 15, 12, 12, 12], filas: R };

    const hojas = [resumen, tarde];
    if (distintas.length) hojas.push(hoja('No parecen potholes', distintas, base, cortas));
    hojas.push(todos);
    const repetidas = new Set(lista.filter(s => s.varias).map(s => String(s.num).trim()));
    if (repetidas.size) {
      const propias = info.cols;
      const iNum = propias.findIndex(c => clave(c) === clave(sel.numero));
      hojas.push({
        nombre: 'Filas originales', fijas: true, anchos: propias.map((c, i) => ancho(i)),
        filas: [encabezado(propias.map(c => etiqueta(c, tabla))),
          ...info.filas.filter(f => repetidas.has(String(f[iNum]).trim())).map(f => propias.map((c, i) => celdaDe(f[i], c)))],
      });
    }
    hojas.push({ nombre: 'Notas', cuadricula: false, anchos: [34, 110], filas: info.notas.map(([a, b]) => (b === undefined ? [{ v: a, e: E.seccion }, { v: '', e: E.seccion }] : [{ v: a, e: E.largo }, { v: b, e: E.largo }])) });
    return hojas;
  }

  // =====================================================================
  // 13. Extraer
  // =====================================================================
  function elegirColumnas(m, op, sel) {
    const principales = [sel.numero, op.col, sel.recibido, sel.completado, sel.cierre, sel.horaRecibido, sel.ampmRecibido, sel.horaCompletado, sel.ampmCompletado, sel.estado, sel.distrito, sel.condado,
      sel.motivo, ...sel.comentarios, ...sel.reporte, sel.evaluado, sel.cambio, sel.actividad, sel.dias, ...Object.values(op.rec.lugar)].filter(Boolean);
    const vistas = new Set();
    const unica = c => !vistas.has(clave(c)) && vistas.add(clave(c));
    const base = principales.filter(unica);
    const contacto = op.rec.contacto;
    const otras = op.rec.campos.filter(c => c.tipo <= 9 && !(c.t !== op.tabla && esTablaDeFechas(c.t)));
    otras.sort((a, b) => (a.t === op.tabla ? 0 : 1) - (b.t === op.tabla ? 0 : 1));
    const demas = otras.filter(unica);
    const cabe = Math.max(0, CFG.maxColumnas - base.length);
    return { base, todas: base.concat(demas.slice(0, cabe)), contacto, fuera: demas.slice(cabe) };
  }

  // Si la tabla elegida es de órdenes de trabajo, las solicitudes que nunca tuvieron una
  // orden no salen ahí. Se piden aparte, porque suelen ser las que más tardan.
  async function sinOrden(m, op, sel, filtros, cols, filas) {
    const n = sel.numero;
    if (!n || n.t === op.tabla || !op.col) return 0;
    const suyas = alcanza(m, n.t);
    if (!filtros.every(f => suyas.includes(f.campo.t))) return 0;
    const cp = cols.filter(c => suyas.includes(c.t));
    const r = await traerTodo(m, { cols: cp, med: [{ campo: n, fn: CUENTA }, { campo: n, fn: DISTINTOS }], filtros });
    const iN = cols.indexOf(n);
    const vistos = new Set(filas.map(f => String(f[iN]).trim()));
    const lugar = cols.map(c => cp.indexOf(c));
    const nuevas = r.filter(f => !vistos.has(String(f[cp.indexOf(n)]).trim()));
    for (const f of nuevas) filas.push([...lugar.map(l => (l < 0 ? null : f[l])), 1, 1]);
    return nuevas.length;
  }

  // Comentarios, motivos y fechas que están en tablas que apuntan a la solicitud (órdenes, partes diarios...).
  async function traerHijas(m, op, sel, filtros) {
    const hijas = [];
    const fuera = [];
    if (!sel.numero) return { hijas, fuera };
    const arriba = alcanza(m, op.tabla);
    const hacenFalta = [sel.numero.t, ...filtros.map(f => f.campo.t)];
    for (const t of m.tablas.values()) {
      if (hijas.length >= 6 || arriba.includes(t.n)) continue;
      const suyas = alcanza(m, t.n);
      if (!hacenFalta.every(x => suyas.includes(x))) continue;
      if (/\b(survey\w*|satisf\w*|encuesta\w*)\b/.test(norm(t.n))) { fuera.push(t.n + ' (es una encuesta: no dice nada del trabajo)'); continue; }
      const esEstado = c => ptsEstado(m, c, t.n) > 0;
      const cols = t.cols.filter(c => visible(m, c) && !esContacto(m, c) && (esComentario(c) || esMotivo(c) || esEstado(c) || esPaso(c, t.n))).slice(0, 14);
      const contar = paraContar(m, t.n, reconocer(m, t.n));
      if (!cols.length || !contar) continue;
      ui.avance('Buscando comentarios y fechas en "' + t.n + '"\u2026');
      try {
        const n = ((await consultar(m, { med: [{ campo: contar, fn: CUENTA }], filtros, cuantas: 1 })).filas[0] || [0])[0] || 0;
        if (!n) continue;
        if (n > 300000) { fuera.push(t.n + ' (' + cifra(n) + ' filas; usa un rango de fechas para incluirla)'); continue; }
        const filas = new Map();
        for (const f of await traerTodo(m, { cols: [sel.numero, ...cols], med: [{ campo: contar, fn: DISTINTOS }], filtros })) {
          const k = String(f[0]).trim();
          if (!filas.has(k)) filas.set(k, []);
          filas.get(k).push(f.slice(1));
        }
        hijas.push({ tabla: t.n, cols, estado: cols.findIndex(esEstado), filas });
      } catch (e) {
        if (e === FIN || e.codigo === 'sin permiso') throw e;
        anotar('tabla ' + t.n + ': ' + e.message);
        fuera.push(t.n + ' (' + e.message + ')');
      }
    }
    return { hijas, fuera };
  }

  async function extraer(m, op, sel, rango) {
    // La edad según ArcGIS se baja al mismo tiempo. Si falla, el Excel sale igual y las notas lo dicen.
    let faltaMapa = '';
    const pidiendoMapa = CFG.mapa ? leerMapa(CFG.mapa).catch(e => { anotar('mapa: ' + e.message); faltaMapa = e.message; return null; }) : Promise.resolve(null);
    const contar = paraContar(m, op.tabla, op.rec);
    const filtros = filtroDe(op);
    const porServidor = esFechaTipo(sel.recibido) && sel.recibido.tipo !== 8;
    if (porServidor && (rango.desde || rango.hasta)) filtros.push({ campo: sel.recibido, desde: rango.desde, hasta: rango.hasta && rango.hasta + DIA });
    const el = elegirColumnas(m, op, sel);
    // La segunda medida nunca queda vacía; sin ella Power BI borraría filas sin número.
    const med = [{ campo: contar, fn: CUENTA }, { campo: contar, fn: DISTINTOS }];

    ui.avance('Contando\u2026');
    const esperadas = ((await consultar(m, { med: [{ campo: contar, fn: CUENTA }], filtros, cuantas: 1 })).filas[0] || [0])[0] || 0;
    if (!esperadas) throw falla('vacío', 'No hay potholes con esa tabla y esas fechas.');
    const avance = n => ui.avance('Descargando\u2026 ' + cifra(n) + ' filas', n, esperadas);
    let cols = el.todas;
    let recortada = '';
    let filas;
    avance(0);
    try {
      filas = await traerTodo(m, { cols, med, filtros }, avance);
    } catch (e) {
      if (e === FIN || e.codigo === 'sin permiso' || cols.length === el.base.length) throw e;
      anotar('sin las columnas extra: ' + e.message);
      recortada = e.message;
      cols = el.base;
      filas = await traerTodo(m, { cols, med, filtros }, avance);
    }
    const leidas = filas.reduce((t, f) => t + (f[cols.length] || 0), 0);
    const agregadas = await sinOrden(m, op, sel, filtros, cols, filas);
    const { hijas, fuera } = await traerHijas(m, op, sel, filtros);
    if (!porServidor && (rango.desde || rango.hasta)) {
      const i = cols.findIndex(c => clave(c) === clave(sel.recibido));
      filas = filas.filter(f => { const x = leerFecha(f[i], sel.recibido.tipo); return x && (!rango.desde || x.ms >= rango.desde) && (!rango.hasta || x.ms < rango.hasta + DIA); });
    }
    if (!filas.length) throw falla('vacío', 'No hay potholes en ese rango de fechas.');

    ui.avance('Calculando horas y motivos\u2026');
    await pausa(30);
    const d = new Date();
    const ahora = d.getTime() - d.getTimezoneOffset() * 60000;
    const an = analizar(cols, filas, sel, op, ahora, hijas);
    ui.avance(CFG.mapa ? 'Comparando la edad con el mapa de ArcGIS\u2026' : 'Calculando horas y motivos\u2026');
    const edadMapa = await pidiendoMapa;
    const edad = confirmarEdad(an, edadMapa);
    const nombre = c => (c ? c.t + ' \u203a ' + c.c : '(ninguno)');
    const completo = leidas === esperadas;
    const notas = [
      ['De dónde salió'],
      ['Reporte', m.titulo || ''],
      ['Extraído', decir({ ms: ahora, hora: true })],
      ['Tabla', op.tabla],
      ['Qué se tomó como pothole', op.col ? nombre(op.col) + ' contiene: ' + op.palabras.join(', ') : 'Toda la tabla'],
      ['Rango de fechas', rango.desde || rango.hasta ? (rango.desde ? 'Desde ' + decir({ ms: rango.desde }) : 'Desde el principio') + (rango.hasta ? ' hasta ' + decir({ ms: rango.hasta }) : '') + ', por fecha de recibido' : 'Todas las fechas'],
      ['Filtros del reporte', 'No se aplican. Salen todos los registros de potholes que tu cuenta puede ver, aunque el reporte tenga filtros puestos.'],
      ['Filas leídas', cifra(leidas) + ' de ' + cifra(esperadas) + (completo ? ' (completo)' : ' (INCOMPLETO: vuelve a extraer o usa un rango de fechas)')],
      ['Columnas usadas'],
      ['Work request', nombre(sel.numero)],
      ['Recibido', [sel.recibido, sel.horaRecibido, sel.ampmRecibido].filter(Boolean).map(nombre).join(' + ')],
      ['Completado', [sel.completado, sel.horaCompletado, sel.ampmCompletado].filter(Boolean).map(nombre).join(' + ') + (!dependeDelEstado(sel.completado) ? '' : sel.estado ? ' (solo cuando el estado dice completado, cerrado o cancelado)' : ' (OJO: es la fecha del último cambio de estado y no hay columna de estado; puede incluir work requests que siguen abiertos)')],
      ['Cierre, si no hay completado', nombre(sel.cierre)],
      ['Estado', nombre(sel.estado)],
      ['Texto de la evaluación o del trabajo', an.comentarios.map(nombre).join(', ') || '(ninguno)'],
      ['Texto de quien reportó', an.reporte.map(nombre).join(', ') || '(ninguno)'],
      ['Motivo registrado', an.motivos.map(nombre).join(', ') || '(ninguno)'],
      ['Cómo leerlo'],
      ['Una línea por work request', 'Si un work request sale en varias filas se usa el recibido más antiguo y el completado más reciente. Las filas originales están en su propia hoja.'],
      ['Horas', 'Completado menos recibido, corridas: cuentan noches, fines de semana y feriados. "Pasó" quiere decir más de ' + CFG.limite + ' horas exactas.'],
      ['Cuando falta la hora', 'Una fecha guardada a las 12:00 AM exactas se trata como "sin hora". Con solo fechas: mismo día = No, dos días o más = Sí, y al día siguiente = No se puede saber.'],
      ['Work requests sin completar', 'Se miden hasta la fecha más reciente que aparece en los datos (' + (sel.cambio ? 'el último recibido o la última edición de un registro' : 'recibido o completado') + '): ' + decir(an.corte) + '.'],
      ['¿Es pothole?', 'El tipo de actividad dice que todos son potholes, así que se leen los textos. "Sí": lo dice la evaluación. "Sí, según el reporte": solo lo dice quien llamó. "Dudoso": quien llamó dijo pothole y la evaluación pide otro trabajo, o no lo encontraron. "Parece que no": el texto describe otra cosa. "No se sabe": no hay texto o no dice qué era.'],
      ['Antes de sacar uno de la cuenta', 'Lee la columna "Texto en que se basa". Se reconoce por palabras y puede fallar. Ninguno se borró: los dudosos y los que parece que no también salen en las otras hojas.'],
      ['Motivo', 'Se busca en este orden: motivo registrado, palabras en los comentarios, si la evaluación pide un trabajo que no es un parcho, y lo que muestran las fechas (cerrado sin reparación, sigue abierto, fin de semana, mayor espera). Si no hay nada, dice "Sin motivo en los datos". No se inventa ninguno.'],
      ['Antes de usar un motivo', 'Lee la columna Evidencia. Los motivos de comentarios se reconocen por palabras y pueden fallar.'],
      ['Cerrado no es reparado', 'Si el sistema usa "Completed" y también "Closed", y un "Closed" no trae fecha de completado, se marca "' + CERRADO + '": el dato no confirma que se haya tapado.'],
      ['Cambio de hora', 'En los dos fines de semana del cambio de horario las horas pueden variar por 1.'],
    ];
    if (an.dosFechas) notas.push(['Completado y cierre distintos', cifra(an.dosFechas) + ' filas traen las dos fechas en días diferentes. Se usó la de completado.']);
    if (an.repetidos) notas.push(['Números que se repiten', cifra(an.repetidos) + ' números de work request aparecen con más de un año de diferencia. Se tratan como work requests distintos porque la numeración vuelve a empezar.']);
    if (edad.reporte.con) {
      const u = edad.reporte;
      notas.push(['Días según el reporte', nombre(sel.dias) + ': coincide (1 día o menos de diferencia) en ' + cifra(u.bien) + ' de ' + cifra(u.con) + '.' + (u.sirve ? '' : ' Coincide muy poco: parece medir otra cosa, así que no se usó para confirmar.')]);
    }
    if (edad.mapa) {
      const x = edad.mapa;
      notas.push(['Edad en el mapa de ArcGIS', 'El mapa tiene ' + cifra(x.total) + ' work requests' + (x.al === null ? '' : ' con la edad contada al ' + decir({ ms: x.al })) + '. De los de esta lista aparecen ' + cifra(x.con) + ', y en ' + cifra(x.bien) + ' la edad coincide (1 día o menos de diferencia).'
        + (x.abiertas ? ' De los ' + cifra(x.abiertas) + ' que siguen abiertos, ' + cifra(x.abiertasFuera) + ' no están en el mapa.' : '')
        + (x.otros ? ' Otros ' + cifra(x.otros) + ' números del mapa son de un work request más viejo que usó el mismo número; esos no se comparan.' : '')]);
    } else if (faltaMapa) notas.push(['Edad en el mapa de ArcGIS', 'No se pudo leer. ' + faltaMapa]);
    if (agregadas) notas.push(['Work requests sin ' + op.tabla, cifra(agregadas) + ' work requests no tienen registro en esa tabla. Se agregaron para que no falte ninguno.']);
    if (hijas.length) notas.push(['Detalles de otras tablas', hijas.map(h => h.tabla + ': ' + h.cols.map(c => c.c).join(', ')).join(' / ')]);
    if (fuera.length) notas.push(['Tablas que no se revisaron', fuera.join(' / ')]);
    if (an.malas) notas.push(['Fechas que no se entendieron', cifra(an.malas) + ' filas tienen algo escrito en Recibido que no es una fecha.']);
    if (el.contacto.length) notas.push(['Columnas que no se bajaron', 'Datos de quien reportó y usuarios del sistema: ' + el.contacto.map(c => c.c).join(', ')]);
    notas.push(['Antes de compartir el archivo', 'Los textos libres pueden traer nombres o teléfonos que alguien escribió a mano.']);
    if (recortada) notas.push(['Columnas extra', 'No se pudieron leer las demás columnas. ' + recortada]);
    else if (el.fuera.length) notas.push(['Columnas que no cupieron', el.fuera.map(nombre).join(', ')]);

    ui.avance('Armando el Excel\u2026');
    await pausa(30);
    const titulo = (m.titulo || 'Power BI') + ' \u00b7 extraído ' + decir({ ms: ahora, hora: true });
    const hojas = armarHojas(an, { cols, sel, op, tabla: op.tabla, titulo, notas, filas, edad });
    const grande = hojas.find(h => h.filas.length > 1048576);
    if (grande) throw falla('muchas filas', 'Son más filas de las que caben en Excel. Usa un rango de fechas.');
    const blob = await libro(hojas);
    return { an, op, sel, edad, faltaMapa, titulo, blob, completo, leidas, esperadas, archivo: 'potholes_' + new Date(ahora).toISOString().slice(0, 10) + '.xlsx' };
  }

  // =====================================================================
  // 14. ArcGIS: la edad de cada work request y las carreteras
  //     Solo lee y no manda tu usuario. Lo que envía es condado, tipo y número de ruta.
  // =====================================================================
  async function arcgis(url, params) {
    const q = String(new URLSearchParams({ f: 'json', ...params }));
    const largo = url.length + q.length > 1800;
    let ultimo;
    for (let i = 0; i < 3 && activo; i++) {
      if (i) await pausa(700 * i);
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 45000);
      try {
        const r = await fetch(largo ? url : url + '?' + q, {
          method: largo ? 'POST' : 'GET', body: largo ? new URLSearchParams(q) : undefined,
          credentials: 'omit', referrerPolicy: 'no-referrer', signal: c.signal,
        });
        if (!r.ok) throw new Error('respuesta ' + r.status);
        const j = await r.json();
        // Error 499 o 403: pide usuario. No sirve volver a intentar.
        if (j.error) throw Object.assign(new Error(j.error.message || 'error ' + j.error.code), { final: j.error.code >= 400 && j.error.code < 500 });
        return j;
      } catch (e) {
        ultimo = e.name === 'AbortError' ? new Error('no respondió en 45 segundos') : e;
        if (e.final) break;
      } finally { clearTimeout(t); }
    }
    if (!activo) throw FIN;
    throw falla('arcgis', 'ArcGIS no dejó leer esa capa: ' + ultimo.message);
  }

  const CAPA = /https?:\/\/[^\s"'\\<>?]+?\/(?:Feature|Map)Server(?:\/\d+)?(?![\w/])/gi;

  // Un enlace de ArcGIS puede ser una capa, un mapa o una aplicación. Devuelve las capas que usa.
  async function capasDe(texto) {
    const capas = new Set();
    const vistos = new Set();
    const servicio = async (u, avisar) => {
      const url = u.replace(/^http:/i, 'https:');
      if (/\/\d+$/.test(url)) { capas.add(url); return; }
      try {
        const j = await arcgis(url);
        (j.layers || []).filter(c => !c.subLayerIds).forEach(c => capas.add(url + '/' + c.id));
      } catch (e) { if (avisar) throw e; anotar('servicio de ArcGIS: ' + e.message); }
    };
    const elemento = async (base, id, nivel) => {
      if (vistos.has(id) || nivel > 3) return;
      vistos.add(id);
      const datos = JSON.stringify(await arcgis(base + '/content/items/' + id + '/data'));
      const directas = [...new Set(datos.match(CAPA) || [])];
      for (const u of directas) await servicio(u, false);
      if (directas.length) return;
      for (const x of datos.matchAll(/"(?:webmap|itemId|mapItemId|map|id)":"([0-9a-f]{32})"/g)) {
        await elemento(base, x[1], nivel + 1).catch(e => anotar('elemento de ArcGIS: ' + e.message));
      }
    };
    for (const parte of String(texto).split(/\s+/).filter(Boolean)) {
      const directas = parte.match(CAPA);
      if (directas) { for (const u of directas) await servicio(u, true); continue; }
      const id = /[0-9a-f]{32}/i.exec(parte);
      if (!id || !/^https?:/i.test(parte)) throw falla('arcgis', 'Ese enlace no parece de ArcGIS. Copia la dirección completa del mapa o de la capa.');
      const u = new URL(parte);
      const casa = /^(?:experience|dashboards|storymaps|www)\.arcgis\.com$/i.test(u.host) ? 'https://www.arcgis.com' : 'https://' + u.host;
      const portal = /^\/(portal|arcgis)\b/i.exec(u.pathname);
      await elemento(casa + (/arcgis\.com$/i.test(u.host) || !portal ? '' : portal[0]) + '/sharing/rest', id[0].toLowerCase(), 1);
    }
    return [...capas];
  }

  async function todaLaCapa(url, info, params) {
    const paso = Math.min(info.maxRecordCount || 1000, 2000);
    const orden = info.objectIdField || (info.fields.find(f => f.type === 'esriFieldTypeOID') || {}).name;
    const salida = [];
    for (;;) {
      const j = await arcgis(url + '/query', { ...params, orderByFields: orden, resultOffset: salida.length, resultRecordCount: paso });
      const f = j.features || [];
      salida.push(...f);
      if (!f.length || !(j.exceededTransferLimit || (j.properties && j.properties.exceededTransferLimit))) return salida;
    }
  }

  // Número de work request -> días de edad, según el mapa de la agencia.
  async function leerMapa(texto) {
    const buenas = [];
    let ultimo = null;
    for (const url of await capasDe(texto)) {
      try {
        const info = await arcgis(url);
        const campos = info.fields || [];
        const wr = campos.find(f => /^(wr|work ?req\w*|wrk ?req\w*|request) ?(id|no|num\w*|nbr)\b/.test(norm(f.name)));
        const edad = campos.find(f => /\bage\b|\bdays? (open|old)\b|\b(open|old) days?\b/.test(norm(f.name)));
        if (!wr || !edad) continue;
        const n = (await arcgis(url + '/query', { where: '1=1', returnCountOnly: true })).count || 0;
        if (n) buenas.push({ url, info, wr: wr.name, edad: edad.name, n });
      } catch (e) { if (e === FIN) throw e; ultimo = e; }
    }
    if (!buenas.length) throw ultimo || falla('arcgis', 'En ese mapa no hay una capa con el número de work request y su edad en días.');
    const c = buenas.sort((a, b) => b.n - a.n)[0];
    const edades = new Map();
    for (const f of await todaLaCapa(c.url, c.info, { where: '1=1', outFields: c.wr + ',' + c.edad, returnGeometry: false })) {
      const [k, d] = [f.attributes[c.wr], f.attributes[c.edad]];
      if (!vacio(k) && !vacio(d) && isFinite(d)) edades.set(String(k).trim(), Math.round(Number(d)));
    }
    const e = c.info.editingInfo || {};
    return { edades, fecha: e.dataLastEditDate || e.lastEditDate || null };
  }

  // ---------- Carreteras
  const letras = t => String(vacio(t) ? '' : t).toUpperCase().replace(/[^A-Z]/g, '');
  // "00", "-" o vacío quieren decir la ruta principal; "ALT", "BUS", "SPR"... son otra carretera.
  const sufijo = t => { const x = String(vacio(t) ? '' : t).trim().toUpperCase(); return /^(0*|-+|N\/?A|NONE|MAIN|ML)$/.test(x) ? '' : x; };
  const metros = (a, b) => Math.hypot((a[0] - b[0]) * Math.cos((a[1] + b[1]) / 2 * Math.PI / 180), a[1] - b[1]) * 111320;

  async function abrirCarreteras(texto) {
    let ultimo = null;
    for (const url of await capasDe(texto)) {
      try {
        const info = await arcgis(url);
        const campos = info.fields || [];
        const campo = (...res) => { for (const r of res) { const f = campos.find(x => r.test(norm(x.name))); if (f) return f; } return null; };
        const RUTA = '\\b(?:route|rte|rt)\\b.*';
        const k = {
          condado: campo(/\b(county|cnty)\b.*\b(id|no|num\w*|nbr|code|cd)\b/, /^(county|cnty)$/),
          tipo: campo(re(RUTA + '\\b(type|typ|pre\\w*|sys\\w*)\\b')),
          num: campo(re(RUTA + '\\b(num\\w*|no|nbr)\\b')),
          suf: campo(re(RUTA + '\\b(aux\\w*|suf\\w*)\\b')),
          dir: campo(re(RUTA + '\\bdir\\w*\\b')),
          ini: campo(/\b(beg\w*|from|start\w*)\b.*\b(mile\w*|mp|meas\w*)\b/, /^bmp$/),
          fin: campo(/\b(end\w*|to|stop)\b.*\b(mile\w*|mp|meas\w*)\b/, /^emp$/),
          nombre: campo(/\b(street|road)\b.*\bnam\w*\b/),
        };
        if (info.geometryType !== 'esriGeometryPolyline' || !k.condado || !k.tipo || !k.num) { ultimo = ultimo || falla('arcgis', 'Esa capa no trae condado, tipo y número de ruta.'); continue; }
        // Cada agencia escribe los tipos a su manera ("S", "S-", "Secondary"): se comparan solo las letras.
        const tipos = new Map();
        for (const f of (await arcgis(url + '/query', { where: '1=1', outFields: k.tipo.name, returnDistinctValues: true, returnGeometry: false })).features || []) {
          const v = f.attributes[k.tipo.name];
          if (letras(v)) tipos.set(letras(v), (tipos.get(letras(v)) || []).concat(v));
        }
        return { url, info, k, tipos };
      } catch (e) { if (e === FIN) throw e; ultimo = e; }
    }
    throw ultimo || falla('arcgis', 'En ese enlace no hay una capa de carreteras.');
  }

  // rutas: [{ condado, tipo, num }]. Devuelve Map 'condado|tipo|num' -> [{ ini, fin, dir, suf, nombre, pts }]
  async function bajarCarreteras(capa, rutas, avance) {
    const { k, url, info, tipos } = capa;
    const comillas = v => "'" + String(v).replace(/'/g, "''") + "'";
    const valor = (f, v) => (/String/.test(f.type) ? comillas(v) : String(Number(v)));
    const grupos = new Map();
    for (const r of rutas) {
      if (!tipos.has(r.tipo)) continue;
      const g = r.condado + '|' + r.tipo;
      if (!grupos.has(g)) grupos.set(g, { r, nums: [] });
      grupos.get(g).nums.push(r.num);
    }
    const lotes = [];
    let lote = [];
    let n = 0;
    for (const { r, nums } of grupos.values()) {
      for (let i = 0; i < nums.length;) {
        const parte = nums.slice(i, i + 120 - n);
        lote.push('(' + k.condado.name + '=' + valor(k.condado, r.condado) + ' AND ' + k.tipo.name + ' IN (' + tipos.get(r.tipo).map(comillas).join(',') + ') AND ' + k.num.name + ' IN (' + parte.map(v => valor(k.num, v)).join(',') + '))');
        i += parte.length;
        n += parte.length;
        if (n >= 120) { lotes.push(lote); lote = []; n = 0; }
      }
    }
    if (lote.length) lotes.push(lote);
    const campos = [...new Set(Object.values(k).filter(Boolean).map(f => f.name))].join(',');
    const salida = new Map();
    let listos = 0;
    await enParalelo(lotes, async l => {
      const filas = await todaLaCapa(url, info, { where: l.join(' OR '), outFields: campos, returnGeometry: true, outSR: 4326, geometryPrecision: 5, maxAllowableOffset: 0.0001 });
      for (const f of filas) {
        const pts = f.geometry && f.geometry.paths ? [].concat(...f.geometry.paths) : [];
        if (pts.length < 2) continue;
        const a = campo => (campo ? f.attributes[campo.name] : null);
        const c = Number(a(k.condado)) + '|' + letras(a(k.tipo)) + '|' + Number(a(k.num));
        if (!salida.has(c)) salida.set(c, []);
        salida.get(c).push({ ini: vacio(a(k.ini)) ? null : Number(a(k.ini)), fin: vacio(a(k.fin)) ? null : Number(a(k.fin)), dir: letras(a(k.dir)), suf: sufijo(a(k.suf)), nombre: a(k.nombre), pts });
      }
      avance(++listos, lotes.length);
    });
    return salida;
  }

  // Une los tramos de una ruta en un solo sentido, en orden de milla.
  function unirRuta(tramos, suf) {
    const largo = t => { let s = 0; for (let i = 1; i < t.pts.length; i++) s += metros(t.pts[i - 1], t.pts[i]); return s; };
    const porSufijo = tramos.filter(t => t.suf === suf);
    const usar = porSufijo.length ? porSufijo : tramos.filter(t => !t.suf).length ? tramos.filter(t => !t.suf) : tramos;
    const grupos = new Map();
    for (const t of usar) {
      const g = t.suf + '|' + t.dir;
      if (!grupos.has(g)) grupos.set(g, { l: [], m: 0, pref: /^[NE]/.test(t.dir) ? 1.01 : 1 });
      const x = grupos.get(g);
      const m = largo(t);
      x.l.push({ ...t, largo: m });
      x.m += m;
    }
    const mejor = [...grupos.values()].sort((a, b) => b.m * b.pref - a.m * a.pref)[0];
    const conMilla = mejor.l.every(t => isFinite(t.ini) && isFinite(t.fin) && t.ini !== null && t.fin !== null) && mejor.l.some(t => t.fin > t.ini);
    const l = conMilla ? mejor.l.filter(t => t.fin > t.ini).sort((a, b) => a.ini - b.ini) : mejor.l;
    const nombres = new Map();
    l.forEach(t => { if (!vacio(t.nombre)) nombres.set(t.nombre, (nombres.get(t.nombre) || 0) + t.largo); });
    return {
      l, conMilla, exacta: porSufijo.length > 0, metros: mejor.m,
      ini: conMilla ? Math.min(...l.map(t => t.ini)) : null, fin: conMilla ? Math.max(...l.map(t => t.fin)) : null,
      nombre: ([...nombres].sort((a, b) => b[1] - a[1])[0] || [null])[0],
    };
  }

  // Punto a una parte (0 a 1) del largo de un tramo.
  function puntoEn(pts, parte) {
    const acum = [0];
    for (let i = 1; i < pts.length; i++) acum.push(acum[i - 1] + metros(pts[i - 1], pts[i]));
    const x = Math.max(0, Math.min(1, parte)) * acum[acum.length - 1];
    let i = 1;
    while (i < pts.length - 1 && acum[i] < x) i++;
    const u = acum[i] > acum[i - 1] ? (x - acum[i - 1]) / (acum[i] - acum[i - 1]) : 0;
    return [pts[i - 1][0] + u * (pts[i][0] - pts[i - 1][0]), pts[i - 1][1] + u * (pts[i][1] - pts[i - 1][1])];
  }

  function enMilla(r, milla) {
    let t = r.l.find(x => milla >= x.ini - 1e-6 && milla <= x.fin + 1e-6);
    // Entre dos tramos que no se tocan: la punta más cercana.
    if (!t) t = r.l.reduce((a, b) => (Math.min(Math.abs(b.ini - milla), Math.abs(b.fin - milla)) < Math.min(Math.abs(a.ini - milla), Math.abs(a.fin - milla)) ? b : a));
    return puntoEn(t.pts, (milla - t.ini) / (t.fin - t.ini));
  }

  function enLaMitad(r) {
    if (r.conMilla) return enMilla(r, (r.ini + r.fin) / 2);
    let falta = r.metros / 2;
    for (const t of r.l) { if (falta <= t.largo) return puntoEn(t.pts, t.largo ? falta / t.largo : 0); falta -= t.largo; }
    return r.l[r.l.length - 1].pts.slice(-1)[0];
  }

  // Dónde va una solicitud, y qué tan segura es la posición.
  function ubicarEn(r, ini, fin) {
    const n = v => (vacio(v) || !isFinite(v) ? null : Number(v));
    let [a, b] = [n(ini), n(fin)];
    if (b !== null && a !== null && b < a && b > 0) [a, b] = [b, a];
    const dentro = v => r.conMilla && v >= r.ini - 0.05 && v <= r.fin + 0.05;
    const milla = v => (Math.round(v * 100) / 100).toString();
    // Milla 0 y 0 es "no la escribieron", y un tramo que cubre toda la carretera tampoco dice dónde.
    if (a !== null && (a > 0 || (b !== null && b > 0)) && r.conMilla) {
      const hastaB = b !== null && b > a ? b : a;
      if (!dentro(a) || !dentro(hastaB)) return { p: enLaMitad(r), modo: 'la milla ' + milla(dentro(a) ? hastaB : a) + ' no existe en esa carretera, así que va en la mitad' };
      if (hastaB - a < (r.fin - r.ini) * 0.9 || r.fin - r.ini < 0.3) {
        return { p: enMilla(r, (a + hastaB) / 2), modo: hastaB > a ? 'entre las millas ' + milla(a) + ' y ' + milla(hastaB) : 'milla ' + milla(a), exacto: true };
      }
    }
    return { p: enLaMitad(r), modo: 'mitad de la carretera: el work request no dice la milla' };
  }

  // Le pone lugar a cada solicitud: { p: [lon, lat], modo, exacto, ruta }
  async function ubicar(an, lista, op, avance) {
    const L = op.rec.lugar;
    const i = {};
    Object.keys(L).forEach(k => { i[k] = an.indice(L[k]); });
    const v = (s, k) => (i[k] < 0 ? null : s.valores[i[k]]);
    const num = (s, k) => { const x = v(s, k); return vacio(x) || !isFinite(x) ? null : Number(x); };
    const lugares = new Map();
    const porque = new Map();
    const falta = (s, texto) => { porque.set(texto, (porque.get(texto) || 0) + 1); };
    const sinCoordenada = [];
    for (const s of lista) {
      const [lat, lon] = [num(s, 'lat'), num(s, 'lon')];
      if (lat && lon && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) lugares.set(s, { p: [lon, lat], modo: 'coordenadas del sistema', exacto: true, ruta: null });
      else sinCoordenada.push(s);
    }
    if (!sinCoordenada.length) return { lugares, porque };
    if (i.condadoId < 0 || i.rutaTipo < 0 || i.rutaNum < 0) throw falla('mapa', 'Para el mapa hacen falta las columnas de condado (número), tipo de ruta y número de ruta, y en esta tabla no las encontré.');
    if (!CFG.carreteras) throw falla('mapa', 'Para el mapa hace falta la capa de carreteras. Pégala en "Más opciones".');
    const capa = await abrirCarreteras(CFG.carreteras);
    const claveDe = s => { const [c, t, n] = [num(s, 'condadoId'), letras(v(s, 'rutaTipo')), num(s, 'rutaNum')]; return c && t && n ? c + '|' + t + '|' + n : null; };
    const pedidas = new Map();
    for (const s of sinCoordenada) { const k = claveDe(s); if (k && !pedidas.has(k)) { const [condado, tipo, n] = k.split('|'); pedidas.set(k, { condado, tipo, num: n }); } }
    const bajadas = await bajarCarreteras(capa, [...pedidas.values()], avance);
    const unidas = new Map();
    for (const s of sinCoordenada) {
      const k = claveDe(s);
      if (!k) { falta(s, 'No dicen el condado o la ruta'); continue; }
      const tramos = bajadas.get(k);
      if (!tramos) { falta(s, capa.tipos.has(k.split('|')[1]) ? 'Esa ruta no está en la capa de carreteras de ese condado' : 'Tipo de ruta que no está en la capa de carreteras (' + k.split('|')[1] + ')'); continue; }
      const suf = sufijo(v(s, 'rutaSuf'));
      const id = k + '|' + suf;
      if (!unidas.has(id)) unidas.set(id, unirRuta(tramos, suf));
      const r = unidas.get(id);
      const u = ubicarEn(r, num(s, 'millaIni'), num(s, 'millaFin'));
      lugares.set(s, { ...u, modo: u.modo + (r.exacta || !suf ? '' : ' (no encontré el ramal ' + suf + '; se usó la ruta principal)'), ruta: r });
    }
    return { lugares, porque };
  }

  // =====================================================================
  // 15. El mapa: una página HTML que se abre sola, sin instalar nada
  // =====================================================================
  const MAX_MAPA = 60000;

  // Quita puntos que no cambian la forma de la línea (Douglas-Peucker, 12 metros).
  function simplificar(pts) {
    const queda = new Uint8Array(pts.length);
    queda[0] = queda[pts.length - 1] = 1;
    const pila = [[0, pts.length - 1]];
    while (pila.length) {
      const [a, b] = pila.pop();
      const k = Math.cos(pts[a][1] * Math.PI / 180);
      const [dx, dy] = [(pts[b][0] - pts[a][0]) * k, pts[b][1] - pts[a][1]];
      const largo = dx * dx + dy * dy;
      let peor = 0, cual = -1;
      for (let i = a + 1; i < b; i++) {
        const [x, y] = [(pts[i][0] - pts[a][0]) * k, pts[i][1] - pts[a][1]];
        const t = largo ? Math.max(0, Math.min(1, (x * dx + y * dy) / largo)) : 0;
        const d = Math.hypot(x - t * dx, y - t * dy) * 111320;
        if (d > peor) { peor = d; cual = i; }
      }
      if (peor > 12) { queda[cual] = 1; pila.push([a, cual], [cual, b]); }
    }
    return pts.filter((_, i) => queda[i]);
  }

  // Cada línea va como diferencias enteras entre puntos: ocupa mucho menos.
  const encoger = pts => {
    let [x, y] = [0, 0];
    return simplificar(pts).map(p => { const [a, b] = [Math.round(p[0] * 1e5), Math.round(p[1] * 1e5)]; const s = (a - x) + ',' + (b - y); [x, y] = [a, b]; return s; }).join(' ');
  };

  const sinContacto = t => String(t).replace(/\s+/g, ' ').trim()
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[correo]')
    .replace(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]*\d{3}[\s.-]?\d{4}\b/g, '[teléfono]')
    .replace(/\b\d{3}-\d{4}\b/g, '[teléfono]');

  function datosMapa(r, lista, lugares, porque) {
    const { an, op, sel } = r;
    const dic = () => { const v = []; const m = new Map(); return { v, de: x => { if (vacio(x)) return -1; const k = String(x).trim(); if (!m.has(k)) { m.set(k, v.length); v.push(k); } return m.get(k); } }; };
    const [sit, est, pot, tema, mot, dis, con, modo, col, doble] = Array.from({ length: 10 }, dic);
    const rutas = [];
    const cualRuta = new Map();
    const i = c => an.indice(c);
    const de = (s, k) => (k < 0 ? null : s.valores[k]);
    const [iDis, iCon, iTipo, iNum, iSuf, iCam] = [i(sel.distrito), i(sel.condado), i(op.rec.lugar.rutaTipo), i(op.rec.lugar.rutaNum), i(op.rec.lugar.rutaSuf), i(op.rec.lugar.camino)];
    const minuto = f => (f ? Math.round(f.ms / 60000) : null);
    const filas = [];
    for (const s of lista) {
      const l = lugares.get(s);
      if (!l) continue;
      let ruta = -1;
      if (l.ruta) {
        if (!cualRuta.has(l.ruta)) {
          cualRuta.set(l.ruta, rutas.length);
          rutas.push({ l: l.ruta.l.map(t => encoger(t.pts)), m: Math.round(l.ruta.metros / 160.9344) / 10, n: l.ruta.nombre || '' });
        }
        ruta = cualRuta.get(l.ruta);
      }
      const nombre = vacio(de(s, iNum)) ? '' : [String(de(s, iTipo) || '').replace(/-+$/, ''), de(s, iNum)].filter(x => x !== '').join('-') + (sufijo(de(s, iSuf)) ? ' ' + sufijo(de(s, iSuf)) : '');
      const textos = s.comentarios.concat(an.reporte.map(c => ({ col: etiqueta(c, op.tabla), v: de(s, i(c)) })), an.motivos.map(c => ({ col: etiqueta(c, op.tabla), v: de(s, i(c)) })))
        .filter(t => !vacio(t.v)).slice(0, 6).map(t => [col.de(t.col), sinContacto(t.v).slice(0, 400)]);
      filas.push([
        vacio(s.num) ? '' : String(s.num), Math.round(l.p[0] * 1e5), Math.round(l.p[1] * 1e5), minuto(s.recibido), s.recibido.hora ? 1 : 0, minuto(s.fin), s.fin && s.fin.hora ? 1 : 0,
        s.dias, s.m.exacto ? Math.round(s.m.max / HORA * 10) / 10 : null, sit.de(s.situacion), est.de(s.estado), pot.de(s.pot.es), tema.de(s.pot.tema), mot.de(s.x && s.x.motivo),
        dis.de(de(s, iDis)), con.de(de(s, iCon)), nombre, vacio(de(s, iCam)) ? '' : sinContacto(de(s, iCam)), ruta, modo.de(l.modo), l.exacto ? 1 : 0, textos, doble.de(s.doble),
      ]);
    }
    return {
      titulo: r.titulo, corte: decir(an.corte), total: lista.length, sin: [...porque].sort((a, b) => b[1] - a[1]), filas, rutas,
      dic: { sit: sit.v, est: est.v, pot: pot.v, tema: tema.v, mot: mot.v, dis: dis.v, con: con.v, modo: modo.v, col: col.v, doble: doble.v },
      dudosos: [DUDOSO, NO_PARECE], seguros: [SI_ES, REPORTE_DICE], numero: sel.numero ? sel.numero.c : '',
    };
  }

  const ESTILO_MAPA = `
    * { box-sizing: border-box }
    html, body { height: 100%; margin: 0 }
    body { display: grid; grid-template: auto minmax(0, 1fr) / 340px minmax(0, 1fr); font: 14px/1.45 system-ui, 'Segoe UI', Arial, sans-serif; color: #191919; background: #fff; color-scheme: light }
    header { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: end; gap: 8px 10px; padding: 10px 14px; border-bottom: 1px solid #d9d9d9 }
    header h1 { font-size: 15px; font-weight: 600; margin: 0 4px 0 0; line-height: 1.25; width: 150px }
    header label { display: grid; gap: 2px; font-size: 12px; color: #666 }
    header select, header input { font: inherit; font-size: 13px; color: #191919; height: 32px; padding: 0 8px; border: 1px solid #a3a3a3; border-radius: 4px; background: #fff; max-width: 152px }
    header input { width: 152px }
    button { font: inherit; color: #191919; cursor: pointer }
    .liso { height: 32px; padding: 0 12px; border: 1px solid #a3a3a3; border-radius: 4px; background: #fff; font-size: 13px }
    .liso:hover, .flechas button:hover:enabled, .zoom button:hover { background: #f1f1f1 }
    .cuenta { margin: 0 0 6px auto; font-size: 13px; color: #666; white-space: nowrap } .cuenta b { color: #191919; font-size: 15px }
    aside { overflow: auto; border-right: 1px solid #d9d9d9; display: flex; flex-direction: column; min-height: 0 }
    .pestanas { display: flex; border-bottom: 1px solid #d9d9d9; position: sticky; top: 0; background: #fff; z-index: 1 }
    .pestanas button { flex: 1; padding: 10px; border: 0; border-bottom: 3px solid transparent; background: none; color: #666 }
    .pestanas button[aria-selected=true] { border-color: #0b7a8f; color: #191919; font-weight: 600 }
    .hoja { padding: 14px } .hoja p { margin: 0 0 10px } .hoja h2 { font-size: 17px; margin: 0; line-height: 1.3; overflow-wrap: anywhere }
    .sub { color: #666 } .grande { font-size: 28px; font-weight: 600; line-height: 1.2; margin: 10px 0 0 } .grande + p { margin-bottom: 12px }
    .flechas { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; padding-bottom: 12px; border-bottom: 1px solid #e7e7e7 }
    .flechas button { width: 32px; height: 32px; border: 1px solid #a3a3a3; border-radius: 4px; background: #fff } .flechas button:disabled { color: #a3a3a3; cursor: default } .flechas span { flex: 1; text-align: center; font-size: 13px }
    table { width: 100%; border-collapse: collapse; font-size: 13px } td, th { text-align: left; vertical-align: top; padding: 7px 8px 7px 0; border-bottom: 1px solid #e7e7e7; overflow-wrap: anywhere }
    .ficha th { width: 104px; font-weight: 400; color: #666 }
    .lista th { color: #666; font-weight: 600; font-size: 12px } .lista td.n, .lista th.n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; padding-right: 12px }
    .lista tbody tr { cursor: pointer } .lista tbody tr:hover { background: #f4f4f4 } .lista td button { border: 0; background: none; padding: 0; color: #0b6478; text-decoration: underline }
    .mas { margin: 0 0 12px; width: 100% } table + .mas { margin-top: 12px } .liso:disabled { color: #a3a3a3; cursor: default }
    main { position: relative; min-width: 0; min-height: 0; background: #e9e9e7 }
    canvas { position: absolute; inset: 0; width: 100%; height: 100%; touch-action: none; cursor: grab; outline-offset: -3px } canvas.mano { cursor: pointer } canvas.moviendo { cursor: grabbing }
    .flota { position: absolute; background: #fff; border-radius: 4px; box-shadow: 0 1px 4px rgba(0,0,0,.35) }
    .zoom { left: 12px; top: 12px; display: grid; overflow: hidden } .zoom button { width: 36px; height: 36px; border: 0; border-bottom: 1px solid #e1e1e1; background: #fff; font-size: 20px; line-height: 1 } .zoom button:last-child { border: 0 } .zoom svg { display: block; margin: auto }
    .fondos { right: 12px; top: 12px; display: flex; overflow: hidden } .fondos button { border: 0; background: #fff; padding: 8px 12px; font-size: 13px } .fondos button[aria-pressed=true] { background: #0b6478; color: #fff }
    .leyenda { left: 12px; bottom: 26px; padding: 8px 12px; font-size: 12px } .leyenda b { display: block; font-weight: 600; margin-bottom: 4px } .leyenda ul { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 12px } .leyenda li { display: flex; align-items: center; gap: 5px }
    .leyenda i { width: 12px; height: 12px; border-radius: 50%; border: 1px solid rgba(0,0,0,.45) }
    .escala { position: absolute; right: 12px; bottom: 30px; font-size: 11px; text-align: center; border: 2px solid #191919; border-top: 0; line-height: 1; padding: 0 0 3px; background: rgba(255,255,255,.7); pointer-events: none }
    .creditos { position: absolute; left: 0; right: 0; bottom: 0; padding: 2px 8px; font-size: 11px; color: #444; background: rgba(255,255,255,.85); white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
    .globo { position: absolute; pointer-events: none; padding: 6px 10px; font-size: 13px; max-width: 260px; z-index: 2 } .globo b { display: block }
    .vacio { position: absolute; left: 50%; top: 40%; transform: translate(-50%, -50%); padding: 14px 18px; text-align: center } .vacio p { margin: 0 0 10px }
    :focus-visible { outline: 2px solid #0b6478; outline-offset: 2px } [hidden] { display: none !important }
    @media (max-width: 760px) { body { grid-template: auto 55vh auto / minmax(0, 1fr); height: auto } main { grid-row: 2 } aside { grid-row: 3; border: 0 } header h1 { width: 100% } header label { flex: 1 1 130px } header select, header input { max-width: none; width: 100% } .escala { bottom: auto; top: 58px } }`;

  const CUERPO_MAPA = `
    <header>
      <h1>Potholes que pasaron de 24 horas</h1>
      <label>Buscar<input id="q" type="search" placeholder="Número, ruta, texto"></label>
      <label>Días de espera<select id="fDias"></select></label>
      <label>¿Es pothole?<select id="fPot"></select></label>
      <label>Situación<select id="fSit"></select></label>
      <label>Distrito<select id="fDis"></select></label>
      <label>Condado<select id="fCon"></select></label>
      <button class="liso" id="limpiar" type="button">Quitar filtros</button>
      <p class="cuenta" id="cuenta" role="status"></p>
    </header>
    <aside>
      <div class="pestanas" role="tablist"><button id="tInfo" role="tab" aria-selected="true" aria-controls="info" type="button">Información</button><button id="tLista" role="tab" aria-selected="false" aria-controls="lista" type="button">Lista</button></div>
      <div class="hoja" id="info" role="tabpanel" aria-labelledby="tInfo"></div>
      <div class="hoja" id="lista" role="tabpanel" aria-labelledby="tLista" hidden></div>
    </aside>
    <main>
      <canvas id="mapa" tabindex="0" aria-label="Mapa de los work requests. Muévelo con las flechas y acércalo con más y menos. La pestaña Lista trae lo mismo en una tabla."></canvas>
      <div class="flota zoom"><button id="casa" type="button" title="Ver todo" aria-label="Ver todo"><svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2.5 8.5 9 3l6.5 5.5M4.5 7.5V15h9V7.5"/></svg></button><button id="cerca" type="button" title="Acercar" aria-label="Acercar">+</button><button id="lejos" type="button" title="Alejar" aria-label="Alejar">\u2212</button></div>
      <div class="flota fondos"><button id="bMapa" type="button" aria-pressed="true">Mapa</button><button id="bFoto" type="button" aria-pressed="false">Foto aérea</button></div>
      <div class="flota leyenda" id="leyenda"></div><div class="escala" id="escala"></div><div class="creditos" id="creditos"></div>
      <div class="flota globo" id="globo" hidden></div>
      <div class="flota vacio" id="vacio" hidden><p>Ningún work request cumple esos filtros.</p><button class="liso" id="limpiar2" type="button">Quitar filtros</button></div>
    </main>`;

  // Todo lo de aquí abajo corre dentro de la página del mapa, no en el reporte.
  function appMapa() {
    'use strict';
    const D = JSON.parse(document.getElementById('datos').textContent);
    const $ = id => document.getElementById(id);
    const crear = (tag, props, ...hijos) => {
      const e = Object.assign(document.createElement(tag), props || {});
      e.append(...hijos.filter(h => h !== null && h !== undefined));
      return e;
    };
    const cifra = n => n.toLocaleString('en-US');
    // Cinco pasos de un solo color, del más claro (menos espera) al más oscuro.
    const CLASES = [[2, '1 a 2', '#f79a63'], [7, '3 a 7', '#e96a22'], [30, '8 a 30', '#be4d0c'], [90, '31 a 90', '#883605'], [Infinity, 'más de 90', '#521f02']];
    const clase = d => CLASES.findIndex(c => d <= c[0]);
    const CAMPOS = ['wr', 'x', 'y', 'r', 'rh', 'f', 'fh', 'dias', 'horas', 'sit', 'est', 'pot', 'tema', 'mot', 'dis', 'con', 'ruta', 'calle', 'linea', 'modo', 'exacto', 'textos', 'doble'];
    const mundo = (lon, lat) => [(lon + 180) / 360, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2];
    const T = D.filas.map((f, id) => {
      const o = { id };
      CAMPOS.forEach((k, i) => { o[k] = f[i]; });
      [o.wx, o.wy] = mundo(o.x / 1e5, o.y / 1e5);
      for (const k of ['sit', 'est', 'pot', 'tema', 'mot', 'dis', 'con', 'modo', 'doble']) o[k] = o[k] < 0 ? '' : D.dic[k][o[k]];
      o.busca = [o.wr, o.ruta, o.calle, o.con, ...o.textos.map(t => t[1])].join(' ').toLowerCase();
      return o;
    });
    // Un lugar por cada punto exacto: en la mitad de una carretera caen varios.
    const lugares = new Map();
    for (const t of T) { const k = t.x + ',' + t.y; if (!lugares.has(k)) lugares.set(k, { x: t.wx, y: t.wy, ts: [] }); t.lugar = lugares.get(k); t.lugar.ts.push(t); }

    // ---------- Filtros
    const filtros = { q: $('q'), dias: $('fDias'), pot: $('fPot'), sit: $('fSit'), dis: $('fDis'), con: $('fCon') };
    const opciones = (s, l) => s.append(...l.map(([v, t]) => crear('option', { value: v, textContent: t })));
    const veces = k => { const m = new Map(); T.forEach(t => m.set(t[k], (m.get(t[k]) || 0) + 1)); return m; };
    const porNombre = (a, b) => String(a).localeCompare(String(b), 'es', { numeric: true });
    const llenar = (s, k) => {
      const m = veces(k);
      opciones(s, [['', 'Todos'], ...[...m.keys()].sort(porNombre).map(v => ['=' + v, (v || '(vacío)') + ' (' + cifra(m.get(v)) + ')'])]);
      s.parentNode.hidden = m.size < 2;
    };
    opciones(filtros.dias, [['0', 'Más de 24 horas'], ['2', 'Más de 2 días'], ['7', 'Más de 7 días'], ['30', 'Más de 30 días'], ['90', 'Más de 90 días'], ['365', 'Más de 1 año']]);
    const grupoPot = t => (D.seguros.includes(t.pot) ? 'si' : D.dudosos.includes(t.pot) ? 'no' : 'nose');
    const nPot = { si: 0, no: 0, nose: 0 };
    T.forEach(t => { nPot[grupoPot(t)]++; });
    opciones(filtros.pot, [['', 'Todos'], ['si', 'Dice que sí (' + cifra(nPot.si) + ')'], ['nose', 'No lo aclara (' + cifra(nPot.nose) + ')'], ['no', 'Dudoso o no (' + cifra(nPot.no) + ')']]);
    llenar(filtros.sit, 'sit'); llenar(filtros.dis, 'dis'); llenar(filtros.con, 'con');

    let visibles = T;
    let version = 0;
    let elegidos = [];
    let pagina = 0;
    let mostrados = 100;
    function filtrar() {
      const palabras = filtros.q.value.toLowerCase().split(/\s+/).filter(Boolean);
      const [d, p] = [Number(filtros.dias.value), filtros.pot.value];
      const igual = k => (filtros[k].value ? t => t[k] === filtros[k].value.slice(1) : () => true);
      const [a, b, c] = [igual('sit'), igual('dis'), igual('con')];
      visibles = T.filter(t => t.dias > d && (!p || grupoPot(t) === p) && a(t) && b(t) && c(t) && palabras.every(w => t.busca.includes(w)));
      version++;
      mostrados = 100;
      const quedan = new Set(visibles);
      if (elegidos.length && !elegidos.every(t => quedan.has(t))) elegir([]);
      const sin = D.total - T.length;
      $('cuenta').replaceChildren(crear('b', { textContent: cifra(visibles.length) }), ' de ' + cifra(T.length) + ' en el mapa' + (sin ? ' \u00b7 ' + cifra(sin) + ' sin ubicación' : ''));
      $('vacio').hidden = visibles.length > 0;
      if (!$('lista').hidden) pintarLista();
      pedir();
    }

    // ---------- Vista
    const lienzo = $('mapa');
    const g = lienzo.getContext('2d');
    let [ancho, alto, dpr] = [0, 0, 1];
    const vista = { x: 0.5, y: 0.5, z: 4 };
    const escala = z => 256 * 2 ** z;
    const enPantalla = (x, y) => { const s = escala(vista.z); return [(x - vista.x) * s + ancho / 2, (y - vista.y) * s + alto / 2]; };
    const enMundo = (px, py) => { const s = escala(vista.z); return [vista.x + (px - ancho / 2) / s, vista.y + (py - alto / 2) / s]; };
    const Z = [4, 19];
    const cabe = z => Math.max(Z[0], Math.min(Z[1], z));
    function encuadrar(ts, max) {
      if (!ts.length) return null;
      let [x0, x1, y0, y1] = [1, 0, 1, 0];
      for (const t of ts) { x0 = Math.min(x0, t.wx); x1 = Math.max(x1, t.wx); y0 = Math.min(y0, t.wy); y1 = Math.max(y1, t.wy); }
      const [w, h] = [Math.max(80, ancho - 90), Math.max(80, alto - 110)];
      const z = Math.min(Math.log2(w / 256 / Math.max(x1 - x0, 1e-9)), Math.log2(h / 256 / Math.max(y1 - y0, 1e-9)), max);
      return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: cabe(z) };
    }
    let vuelo = 0;
    let destino = null;
    const parar = () => { cancelAnimationFrame(vuelo); destino = null; };
    function ir(a) {
      if (!a) return;
      parar();
      if (matchMedia('(prefers-reduced-motion: reduce)').matches || document.hidden) { Object.assign(vista, a); pedir(); return; }
      const de = { ...vista };
      const t0 = performance.now();
      destino = a;
      const paso = t => {
        const u = Math.min(1, (t - t0) / 320);
        const k = 1 - (1 - u) ** 3;
        vista.z = de.z + (a.z - de.z) * k;
        // Al acercarse, el centro se mueve según la escala para que el punto no se salga de la pantalla.
        const [s0, s1, s] = [escala(de.z), escala(a.z), escala(vista.z)];
        const f = Math.abs(s1 - s0) < 1 ? k : (1 / s0 - 1 / s) / (1 / s0 - 1 / s1);
        vista.x = de.x + (a.x - de.x) * f;
        vista.y = de.y + (a.y - de.y) * f;
        pedir();
        if (u < 1) vuelo = requestAnimationFrame(paso); else destino = null;
      };
      vuelo = requestAnimationFrame(paso);
    }
    function acercar(dz, px, py) {
      const [x, y] = enMundo(px, py);
      const z = cabe(vista.z + dz);
      const s = escala(z);
      return { x: x - (px - ancho / 2) / s, y: y - (py - alto / 2) / s, z };
    }

    // ---------- Fondo
    const TESELAS = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
    const FONDOS = {
      mapa: { capas: [{ s: 'World_Street_Map', max: 19, gris: true }], autor: 'Esri, HERE, Garmin, USGS, © OpenStreetMap contributors y la comunidad de usuarios de GIS' },
      foto: { capas: [{ s: 'World_Imagery', max: 19 }, { s: 'Reference/World_Transportation', max: 19 }, { s: 'Reference/World_Boundaries_and_Places', max: 19 }], autor: 'Esri, Vantor, Earthstar Geographics, HERE, Garmin, © OpenStreetMap contributors y la comunidad de usuarios de GIS' },
    };
    let fondo = 'mapa';
    const teselas = new Map();
    const enCamino = new Map();
    let cuadro = 0;
    let [llegaron, fallaron] = [0, 0];
    function tesela(c, z, x, y, cargar) {
      const k = c.s + '/' + z + '/' + y + '/' + x;
      let t = teselas.get(k);
      if (t) { teselas.delete(k); teselas.set(k, t); if (cargar) t.n = cuadro; return t.img; }
      if (!cargar) return null;
      t = { img: null, n: cuadro, veces: 0 };
      teselas.set(k, t);
      if (teselas.size > 700) teselas.delete(teselas.keys().next().value);
      const im = new Image();
      const url = TESELAS + c.s + '/MapServer/tile/' + z + '/' + y + '/' + x;
      enCamino.set(k, { t, im });
      im.onload = () => {
        enCamino.delete(k);
        llegaron++;
        t.img = im;
        if (c.gris) {
          // En gris claro, para que lo que resalte sean los puntos.
          const o = document.createElement('canvas');
          o.width = o.height = 256;
          const h = o.getContext('2d');
          h.filter = 'grayscale(1) contrast(.82) brightness(1.1)';
          h.drawImage(im, 0, 0, 256, 256);
          t.img = o;
        }
        pedir();
      };
      im.onerror = () => {
        if (++t.veces < 3) { setTimeout(() => { if (enCamino.has(k)) im.src = url; }, 1200 * t.veces); return; }
        enCamino.delete(k);
        if (++fallaron > 5 && !llegaron) $('creditos').textContent = 'El fondo del mapa no cargó: esta red no deja llegar a Esri. Los puntos están en su lugar.';
      };
      im.src = url;
      return null;
    }
    // Lo que ya no se ve se cancela; si no, lo que hace falta queda al final de la fila.
    function cancelar() {
      for (const [k, { t, im }] of enCamino) {
        if (t.n === cuadro) continue;
        im.onload = im.onerror = null;
        im.src = '';
        enCamino.delete(k);
        teselas.delete(k);
      }
    }
    const nivel = (c, v) => Math.min(c.max, Math.max(0, Math.round(v.z)));
    function cadaTesela(c, v, hacer) {
      const z = nivel(c, v);
      const n = 2 ** z;
      const [w, h] = [ancho / 2 / escala(v.z), alto / 2 / escala(v.z)];
      for (let y = Math.max(0, Math.floor((v.y - h) * n)); y <= Math.min(n - 1, Math.floor((v.y + h) * n)); y++) {
        for (let x = Math.max(0, Math.floor((v.x - w) * n)); x <= Math.min(n - 1, Math.floor((v.x + w) * n)); x++) hacer(z, x, y, n);
      }
    }
    function pintarFondo() {
      cuadro++;
      g.fillStyle = '#e9e9e7';
      g.fillRect(0, 0, ancho, alto);
      for (const c of FONDOS[fondo].capas) {
        // De camino a otro lugar solo se piden las imágenes de la llegada.
        if (destino) cadaTesela(c, destino, (z, x, y) => tesela(c, z, x, y, true));
        cadaTesela(c, vista, (z, x, y, n) => {
          const lado = escala(vista.z) / n;
          const [px, py] = enPantalla(x / n, y / n);
          const [a, b, w, h] = [Math.round(px), Math.round(py), Math.round(px + lado) - Math.round(px), Math.round(py + lado) - Math.round(py)];
          const im = tesela(c, z, x, y, !destino);
          if (im) { g.drawImage(im, a, b, w, h); return; }
          // Mientras llega, un pedazo de la imagen de un nivel más lejano…
          for (let q = 1; q <= 6 && z - q >= 0; q++) {
            const v = tesela(c, z - q, x >> q, y >> q, false);
            if (!v) continue;
            const t = 256 / 2 ** q;
            g.drawImage(v, (x % 2 ** q) * t, (y % 2 ** q) * t, t, t, a, b, w, h);
            break;
          }
          // …y encima, las cuatro del nivel más cercano que ya estén.
          for (let q = 0; q < 4; q++) {
            const v = tesela(c, z + 1, 2 * x + (q & 1), 2 * y + (q >> 1), false);
            if (v) g.drawImage(v, a + (q & 1) * w / 2, b + (q >> 1) * h / 2, w / 2, h / 2);
          }
        });
      }
      cancelar();
    }

    // ---------- Grupos: lo que está muy junto en la pantalla se dibuja como un solo círculo
    let cache = { k: '', l: [] };
    const mediana = l => { const a = l.map(t => t.dias).sort((p, q) => p - q); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
    const radio = n => (n === 1 ? 6 : Math.min(25, 8.5 + 2.5 * Math.log2(n)));
    function grupos() {
      const z = Math.round(vista.z * 2) / 2;
      const k = z + '|' + version;
      if (cache.k === k) return cache.l;
      const sitios = new Map();
      for (const t of visibles) { if (!sitios.has(t.lugar)) sitios.set(t.lugar, { x: t.lugar.x, y: t.lugar.y, ts: [], lugares: 1 }); sitios.get(t.lugar).ts.push(t); }
      let l = [...sitios.values()];
      if (z < 13.5) {
        l.sort((a, b) => b.ts.length - a.ts.length);
        const R = 46 / escala(z);
        const celdas = new Map();
        const de = (x, y) => Math.floor(x / R) + ',' + Math.floor(y / R);
        l.forEach(s => { const c = de(s.x, s.y); if (!celdas.has(c)) celdas.set(c, []); celdas.get(c).push(s); });
        const usados = new Set();
        const juntos = [];
        for (const s of l) {
          if (usados.has(s)) continue;
          const [cx, cy] = [Math.floor(s.x / R), Math.floor(s.y / R)];
          const o = { x: 0, y: 0, ts: [], lugares: 0 };
          for (let i = cx - 1; i <= cx + 1; i++) {
            for (let j = cy - 1; j <= cy + 1; j++) {
              for (const v of celdas.get(i + ',' + j) || []) {
                if (usados.has(v) || Math.hypot(v.x - s.x, v.y - s.y) > R) continue;
                usados.add(v);
                o.x += v.x * v.ts.length; o.y += v.y * v.ts.length; o.ts.push(...v.ts); o.lugares++;
              }
            }
          }
          o.x /= o.ts.length; o.y /= o.ts.length;
          juntos.push(o);
        }
        l = juntos;
      }
      for (const s of l) { s.d = mediana(s.ts); s.c = clase(Math.max(1, s.d)); s.r = radio(s.ts.length); }
      // Los de más espera quedan encima.
      l.sort((a, b) => a.c - b.c || b.r - a.r);
      cache = { k, l };
      return l;
    }

    // ---------- Dibujo
    let pendiente = false;
    let encima = null;
    function pedir() { if (!pendiente) { pendiente = true; requestAnimationFrame(pintar); } }
    const lineas = new Map();
    function lineaDe(i) {
      if (!lineas.has(i)) {
        lineas.set(i, D.rutas[i].l.map(s => { let [x, y] = [0, 0]; return s.split(' ').map(p => { const [a, b] = p.split(',').map(Number); x += a; y += b; return mundo(x / 1e5, y / 1e5); }); }));
      }
      return lineas.get(i);
    }
    function pintarRuta(i) {
      g.lineJoin = g.lineCap = 'round';
      for (const [w, c] of [[9, 'rgba(25,25,25,.55)'], [6, '#00d5f2']]) {
        g.beginPath();
        for (const l of lineaDe(i)) l.forEach((p, n) => { const [x, y] = enPantalla(p[0], p[1]); if (n) g.lineTo(x, y); else g.moveTo(x, y); });
        g.lineWidth = w;
        g.strokeStyle = c;
        g.stroke();
      }
    }
    function pintar() {
      pendiente = false;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      pintarFondo();
      const el = elegidos[pagina];
      if (el && el.linea >= 0) pintarRuta(el.linea);
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = '600 11px system-ui, "Segoe UI", Arial, sans-serif';
      for (const s of grupos()) {
        const [x, y] = enPantalla(s.x, s.y);
        s.px = x; s.py = y;
        if (x < -30 || y < -30 || x > ancho + 30 || y > alto + 30) continue;
        g.beginPath();
        g.arc(x, y, s.r + 1.5, 0, 7);
        g.fillStyle = '#fff';
        g.fill();
        g.lineWidth = 1;
        g.strokeStyle = s === encima ? '#191919' : 'rgba(25,25,25,.4)';
        g.stroke();
        g.beginPath();
        g.arc(x, y, s.r, 0, 7);
        g.fillStyle = CLASES[s.c][2];
        g.fill();
        if (s.ts.length > 1) { g.fillStyle = s.c < 2 ? '#191919' : '#fff'; g.fillText(s.ts.length > 999 ? Math.round(s.ts.length / 100) / 10 + 'k' : s.ts.length, x, y + 0.5); }
      }
      if (el) {
        const s = grupos().find(o => o.ts.includes(el));
        const [x, y] = s ? [s.px, s.py] : enPantalla(el.wx, el.wy);
        for (const [w, c] of [[6, 'rgba(25,25,25,.6)'], [3.5, '#00d5f2']]) { g.beginPath(); g.arc(x, y, (s ? s.r : 6) + 5, 0, 7); g.lineWidth = w; g.strokeStyle = c; g.stroke(); }
      }
      pintarEscala();
    }
    function pintarEscala() {
      const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * vista.y)));
      const porPixel = 40075016.7 * Math.cos(lat) / escala(vista.z);
      const millas = porPixel * 110 / 1609.344;
      const enPies = millas < 0.19;
      const v = enPies ? millas * 5280 : millas;
      const p = 10 ** Math.floor(Math.log10(v));
      const n = [5, 2, 1].find(k => k * p <= v) * p;
      $('escala').style.width = n * (enPies ? 0.3048 : 1609.344) / porPixel + 'px';
      $('escala').textContent = (n >= 1 ? cifra(n) : String(Math.round(n * 100) / 100)) + (enPies ? ' ft' : ' mi');
    }

    // ---------- Fichas
    const fecha = (m, hora) => {
      if (m === null) return '';
      const d = new Date(m * 60000);
      const h = d.getUTCHours();
      return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + d.getUTCFullYear() + (hora ? ' ' + ((h % 12) || 12) + ':' + String(d.getUTCMinutes()).padStart(2, '0') + (h < 12 ? ' AM' : ' PM') : '');
    };
    const plural = (n, a, b) => cifra(n) + ' ' + (n === 1 ? a : b);
    const donde = t => [t.ruta, t.calle || (t.linea >= 0 ? D.rutas[t.linea].n : ''), t.con].filter(Boolean).join(' \u00b7 ');
    const pestana = lista => {
      $('lista').hidden = !lista; $('info').hidden = lista;
      $('tLista').setAttribute('aria-selected', lista); $('tInfo').setAttribute('aria-selected', !lista);
      if (lista) pintarLista();
    };
    function pintarInfo() {
      const t = elegidos[pagina];
      if (!t) {
        const sinMilla = T.filter(x => !x.exacto).length;
        const p = (texto, c) => crear('p', { textContent: texto, className: c || '' });
        $('info').replaceChildren(p('Haz clic en un círculo para ver sus work requests.'),
          p('El color dice cuántos días tomó. Si hay varios juntos, es el valor del medio (la mediana), y el número dice cuántos hay.'),
          ...(sinMilla ? [p(cifra(sinMilla) + ' de ' + cifra(T.length) + ' no dicen la milla. Esos van en la mitad de su carretera, no en el lugar exacto del pothole. Al escogerlos se marca toda la carretera.')] : []),
          ...(D.sin.length ? [p('No se pudieron ubicar:'), crear('table', { className: 'ficha' }, ...D.sin.map(([a, n]) => crear('tr', {}, crear('td', { textContent: a }), crear('td', { textContent: cifra(n) }))))] : []),
          p(D.titulo + '. Los que siguen abiertos se cuentan hasta el ' + D.corte + '.', 'sub'));
        return;
      }
      const nav = elegidos.length > 1 ? crear('div', { className: 'flechas' },
        crear('button', { type: 'button', textContent: '\u2039', title: 'Anterior', disabled: pagina === 0, onclick: () => { pagina--; pintarInfo(); pedir(); } }),
        crear('span', { textContent: cifra(pagina + 1) + ' de ' + cifra(elegidos.length) + ', de más a menos días' }),
        crear('button', { type: 'button', textContent: '\u203a', title: 'Siguiente', disabled: pagina === elegidos.length - 1, onclick: () => { pagina++; pintarInfo(); pedir(); } })) : null;
      const filas = [
        ['Recibido', fecha(t.r, t.rh)], ['Completado', t.f === null ? 'Sin completar' : fecha(t.f, t.fh)], ['Situación', t.sit], ['Estado', t.est],
        ['¿Es pothole?', t.pot + (t.tema && t.tema !== 'Pothole' ? ': ' + t.tema.charAt(0).toLowerCase() + t.tema.slice(1) : '')],
        ...t.textos.map(([c, x]) => [D.dic.col[c], x]),
        ['Motivo', t.mot], ['Distrito', t.dis], ['Condado', t.con], ['Ruta', [t.ruta, t.calle || (t.linea >= 0 ? D.rutas[t.linea].n : '')].filter(Boolean).join(' \u00b7 ')],
        ['Lugar del punto', t.modo.charAt(0).toUpperCase() + t.modo.slice(1) + (t.linea >= 0 && !t.exacto ? '. Mide ' + D.rutas[t.linea].m + ' millas' : '')], ['Edad, otra fuente', t.doble],
      ].filter(f => f[1]);
      $('info').replaceChildren(...[nav, crear('h2', { textContent: 'Work request ' + (t.wr || 'sin número') }), crear('p', { className: 'sub', textContent: donde(t) }),
        crear('p', { className: 'grande', textContent: plural(t.dias, 'día', 'días') }),
        crear('p', { className: 'sub', textContent: (t.horas !== null ? cifra(t.horas) + ' horas. ' : '') + (t.f === null ? 'Sigue sin completar' : 'Del recibido al completado') }),
        crear('p', {}, crear('button', { type: 'button', className: 'liso', textContent: 'Acercar', onclick: () => ir({ x: t.wx, y: t.wy, z: Math.max(vista.z, 15) }) })),
        crear('table', { className: 'ficha' }, ...filas.map(([a, b]) => crear('tr', {}, crear('th', { textContent: a, scope: 'row' }), crear('td', { textContent: b }))))].filter(Boolean));
      document.querySelector('aside').scrollTop = 0;
    }
    function elegir(ts, cual) {
      elegidos = ts.slice().sort((a, b) => b.dias - a.dias);
      pagina = cual ? Math.max(0, elegidos.indexOf(cual)) : 0;
      if (ts.length) pestana(false);
      pintarInfo();
      pedir();
    }
    let orden = null;
    function pintarLista() {
      if (!orden || orden.v !== version) orden = { v: version, l: visibles.slice().sort((a, b) => b.dias - a.dias) };
      const bajar = crear('button', { type: 'button', id: 'csv', className: 'liso mas', textContent: 'Descargar esta lista (CSV)', title: 'Trae latitud y longitud: ArcGIS lo abre como capa de puntos', disabled: !orden.l.length, onclick: descargar });
      const ver = t => { elegir([t]); ir({ x: t.wx, y: t.wy, z: Math.max(vista.z, 14) }); };
      $('lista').replaceChildren(crear('p', { className: 'sub', textContent: 'De más a menos días. Es lo mismo que muestra el mapa, con los mismos filtros.' }), bajar,
        crear('table', { className: 'lista' }, crear('thead', {}, crear('tr', {}, crear('th', { textContent: 'Work request' }), crear('th', { textContent: 'Días', className: 'n' }), crear('th', { textContent: 'Dónde' }))),
          crear('tbody', {}, ...orden.l.slice(0, mostrados).map(t => crear('tr', { onclick: () => ver(t) }, crear('td', {}, crear('button', { type: 'button', textContent: t.wr || 'sin número' })), crear('td', { textContent: cifra(t.dias), className: 'n' }), crear('td', { textContent: donde(t) }))))),
        ...(orden.l.length > mostrados ? [crear('button', { type: 'button', className: 'liso mas', textContent: 'Mostrar 100 más (faltan ' + cifra(orden.l.length - mostrados) + ')', onclick: () => { mostrados += 100; pintarLista(); } })] : []));
    }

    // ---------- Ratón, dedos y teclado
    const cercano = (x, y) => {
      let [mejor, dist] = [null, 0];
      for (const s of grupos()) { const d = Math.hypot(s.px - x, s.py - y) - s.r; if (d < 8 && (!mejor || d <= Math.min(dist, 0) || d < dist)) { mejor = s; dist = d; } }
      return mejor;
    };
    const globo = $('globo');
    function senalar(s, x, y) {
      if (s !== encima) { encima = s; lienzo.classList.toggle('mano', !!s); pedir(); }
      globo.hidden = !s;
      if (!s) return;
      const uno = s.ts.length === 1 && s.ts[0];
      globo.replaceChildren(crear('b', { textContent: uno ? plural(uno.dias, 'día', 'días') : cifra(s.ts.length) + ' work requests' }),
        uno ? 'Work request ' + uno.wr + (uno.con ? ' \u00b7 ' + uno.con : '') : 'La mitad tomó ' + plural(Math.round(s.d), 'día', 'días') + ' o más');
      globo.style.left = Math.min(x + 14, ancho - 230) + 'px';
      globo.style.top = (y > alto - 90 ? y - 60 : y + 14) + 'px';
    }
    const dedos = new Map();
    let gesto = null;
    const lugarDe = e => { const r = lienzo.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    lienzo.addEventListener('pointerdown', e => {
      parar();
      lienzo.setPointerCapture(e.pointerId);
      dedos.set(e.pointerId, lugarDe(e));
      gesto = { movio: dedos.size > 1, inicio: lugarDe(e) };
    });
    lienzo.addEventListener('pointermove', e => {
      const p = lugarDe(e);
      const antes = dedos.get(e.pointerId);
      if (!antes) { senalar(cercano(p[0], p[1]), p[0], p[1]); return; }
      const s = escala(vista.z);
      if (dedos.size === 1) {
        if (!gesto.movio && Math.hypot(p[0] - gesto.inicio[0], p[1] - gesto.inicio[1]) < 4) return;
        gesto.movio = true;
        lienzo.classList.add('moviendo');
        senalar(null);
        vista.x -= (p[0] - antes[0]) / s;
        vista.y = Math.max(0, Math.min(1, vista.y - (p[1] - antes[1]) / s));
      } else {
        const otro = [...dedos].find(([id]) => id !== e.pointerId)[1];
        const largo = q => Math.max(20, Math.hypot(q[0] - otro[0], q[1] - otro[1]));
        const medio = q => [(q[0] + otro[0]) / 2, (q[1] + otro[1]) / 2];
        Object.assign(vista, acercar(Math.log2(largo(p) / largo(antes)), ...medio(antes)));
        vista.x -= (medio(p)[0] - medio(antes)[0]) / escala(vista.z);
        vista.y -= (medio(p)[1] - medio(antes)[1]) / escala(vista.z);
      }
      dedos.set(e.pointerId, p);
      pedir();
    });
    const soltar = e => {
      if (!dedos.delete(e.pointerId) || dedos.size) return;
      lienzo.classList.remove('moviendo');
      if (e.type === 'pointercancel' || gesto.movio) return;
      const [x, y] = lugarDe(e);
      const s = cercano(x, y);
      senalar(null);
      if (!s) { elegir([]); return; }
      elegir(s.ts);
      if (s.lugares > 1) { const a = encuadrar(s.ts, 16); ir(a.z > vista.z + 0.3 ? a : { ...a, z: Math.min(vista.z + 1.5, 16) }); }
    };
    lienzo.addEventListener('pointerup', soltar);
    lienzo.addEventListener('pointercancel', soltar);
    lienzo.addEventListener('pointerleave', () => senalar(null));
    lienzo.addEventListener('wheel', e => {
      e.preventDefault();
      parar();
      const d = e.deltaY * (e.deltaMode === 1 ? 30 : e.deltaMode === 2 ? 300 : 1);
      Object.assign(vista, acercar(Math.max(-1, Math.min(1, -d * (e.ctrlKey ? 0.01 : 0.0035))), ...lugarDe(e)));
      senalar(null);
      pedir();
    }, { passive: false });
    lienzo.addEventListener('dblclick', e => ir(acercar(1, ...lugarDe(e))));
    lienzo.addEventListener('keydown', e => {
      const paso = 90 / escala(vista.z);
      const m = { ArrowLeft: [-paso, 0], ArrowRight: [paso, 0], ArrowUp: [0, -paso], ArrowDown: [0, paso] }[e.key];
      if (m) { vista.x += m[0]; vista.y += m[1]; pedir(); } else if (e.key === '+' || e.key === '=') ir(acercar(1, ancho / 2, alto / 2));
      else if (e.key === '-') ir(acercar(-1, ancho / 2, alto / 2));
      else return;
      e.preventDefault();
    });

    // ---------- Descargar: ArcGIS reconoce las columnas de latitud y longitud
    function descargar() {
      const celda = v => { let s = String(v === null || v === undefined ? '' : v); if (/^[=+\-@\t]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      const texto = t => t.textos.map(([c, x]) => D.dic.col[c] + ': ' + x).join(' / ');
      const C = [['Work_Request', t => t.wr], ['Latitude', t => t.y / 1e5], ['Longitude', t => t.x / 1e5], ['Dias', t => t.dias], ['Recibido', t => fecha(t.r, t.rh)], ['Completado', t => fecha(t.f, t.fh)], ['Situacion', t => t.sit], ['Estado', t => t.est],
        ['Es_pothole', t => t.pot], ['Que_describe', t => t.tema], ['Motivo', t => t.mot], ['Distrito', t => t.dis], ['Condado', t => t.con], ['Ruta', t => t.ruta], ['Calle', t => t.calle || (t.linea >= 0 ? D.rutas[t.linea].n : '')], ['Lugar_del_punto', t => t.modo], ['Texto', texto]];
      const csv = '\ufeff' + [C.map(c => c[0]).join(','), ...visibles.map(t => C.map(c => celda(c[1](t))).join(','))].join('\r\n');
      const a = crear('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'potholes_mas_de_24_horas.csv' });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }

    // ---------- Arranque
    $('leyenda').append(crear('b', { textContent: 'Días de espera. Los abiertos, hasta el ' + D.corte.split(' ')[0] }), crear('ul', {}, ...CLASES.map(c => { const i = crear('i'); i.style.background = c[2]; return crear('li', {}, i, c[1]); })));
    const cambiarFondo = f => { fondo = f; $('bMapa').setAttribute('aria-pressed', f === 'mapa'); $('bFoto').setAttribute('aria-pressed', f === 'foto'); $('creditos').textContent = 'Fondo: ' + FONDOS[f].autor; pedir(); };
    const quitar = () => { Object.values(filtros).forEach(c => { c.value = c === filtros.dias ? '0' : ''; }); filtrar(); };
    let espera = 0;
    filtros.q.addEventListener('input', () => { clearTimeout(espera); espera = setTimeout(filtrar, 180); });
    Object.values(filtros).slice(1).forEach(s => s.addEventListener('change', () => { filtrar(); if (visibles.length && (s === filtros.dis || s === filtros.con)) ir(encuadrar(visibles, 14)); }));
    $('limpiar').onclick = quitar; $('limpiar2').onclick = quitar;
    $('tInfo').onclick = () => pestana(false); $('tLista').onclick = () => pestana(true);
    $('casa').onclick = () => ir(encuadrar(visibles.length ? visibles : T, 15));
    $('cerca').onclick = () => ir(acercar(1, ancho / 2, alto / 2)); $('lejos').onclick = () => ir(acercar(-1, ancho / 2, alto / 2));
    $('bMapa').onclick = () => cambiarFondo('mapa'); $('bFoto').onclick = () => cambiarFondo('foto');
    let primera = true;
    new ResizeObserver(() => {
      const r = lienzo.getBoundingClientRect();
      if (!r.width || !r.height) return;
      [ancho, alto, dpr] = [r.width, r.height, window.devicePixelRatio || 1];
      lienzo.width = Math.round(ancho * dpr);
      lienzo.height = Math.round(alto * dpr);
      if (primera) { primera = false; Object.assign(vista, encuadrar(T, 15)); }
      pintar();
    }).observe(lienzo);
    cambiarFondo('mapa');
    pintarInfo();
    filtrar();
    window.mapaListo = { vista, grupos, T, elegir, ir, visibles: () => visibles };
  }

  function paginaMapa(datos) {
    const n = guid().replace(/-/g, '');
    // La página solo puede cargar las imágenes del fondo. Así un texto raro escrito en un work request nunca corre como código.
    const permiso = "default-src 'none'; img-src https://server.arcgisonline.com data:; style-src 'nonce-" + n + "'; script-src 'nonce-" + n + "'; base-uri 'none'; form-action 'none'";
    return '<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + permiso + '">'
      + '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>Potholes que pasaron de 24 horas</title>'
      + '<style nonce="' + n + '">' + ESTILO_MAPA + '</style></head><body>' + CUERPO_MAPA
      + '<script type="application/json" id="datos">' + JSON.stringify(datos).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ') + '</script>'
      + '<script nonce="' + n + '">(' + appMapa + ')();</script></body></html>';
  }

  async function crearMapa(r) {
    let lista = r.an.lista.filter(s => s.m.res === SI);
    if (!lista.length) throw falla('mapa', 'Ninguno pasó de 24 horas, así que no hay nada que poner en el mapa.');
    const todas = lista.length;
    // La lista viene de la más nueva a la más vieja.
    if (todas > MAX_MAPA) lista = lista.slice(0, MAX_MAPA);
    ui.avance('Bajando las carreteras\u2026');
    const { lugares, porque } = await ubicar(r.an, lista, r.op, (n, t) => ui.avance('Bajando las carreteras\u2026 ' + n + ' de ' + t, n, t));
    if (!lugares.size) throw falla('mapa', 'No pude ubicar ninguno. ' + [...porque].map(([t, n]) => t + ': ' + cifra(n)).join('. ') + '.');
    ui.avance('Armando el mapa\u2026');
    await pausa(30);
    const html = paginaMapa(datosMapa(r, lista, lugares, porque));
    return { html, puestos: lugares.size, total: lista.length, todas, exactos: [...lugares.values()].filter(l => l.exacto).length, archivo: r.archivo.replace(/\.xlsx$/, '_mapa.html') };
  }

  // =====================================================================
  // 16. Panel
  // =====================================================================
  let actual = null;      // modelo en pantalla
  let ocupado = false;

  const ui = (() => {
    const crear = (tag, props, ...hijos) => {
      const e = document.createElement(tag);
      for (const k of Object.keys(props || {})) {
        if (k.startsWith('on')) e.addEventListener(k.slice(2), props[k]);
        else if (k in e) e[k] = props[k];
        else e.setAttribute(k, props[k]);
      }
      e.append(...hijos.filter(h => h !== null && h !== undefined));
      return e;
    };
    const casa = document.createElement('div');
    const raiz = casa.attachShadow({ mode: 'open' });
    const css = new CSSStyleSheet();
    css.replaceSync(`
      :host { all: initial }
      * { box-sizing: border-box; font: 13px/1.45 'Segoe UI', Arial, sans-serif }
      .panel { position: fixed; right: 16px; bottom: 16px; width: 400px; max-width: calc(100vw - 32px); max-height: calc(100vh - 32px);
        display: flex; flex-direction: column; background: #fff; color: #1f1f1f; border: 1px solid #b8bcc4; border-radius: 8px;
        box-shadow: 0 8px 28px rgba(0,0,0,.3); z-index: 2147483647 }
      .barra { display: flex; align-items: center; gap: 4px; padding: 8px 8px 8px 14px; background: #1f3864; color: #fff; border-radius: 7px 7px 0 0; cursor: move; user-select: none }
      .barra b { flex: 1; font-weight: 600; font-size: 14px }
      .barra button { width: 28px; height: 26px; border: 0; background: transparent; color: #fff; font-size: 16px; line-height: 1; cursor: pointer; border-radius: 4px }
      .barra button:hover { background: rgba(255,255,255,.2) }
      .cuerpo { padding: 12px 14px; overflow: auto }
      .plegado .cuerpo { display: none } .plegado .barra { border-radius: 7px }
      .estado { margin: 0; white-space: pre-line } .estado.clic { background: #fff4ce; border-left: 4px solid #d29200; padding: 8px 10px }
      .estado.mal { background: #fde7e9; border-left: 4px solid #c50f1f; padding: 8px 10px }
      progress { width: 100%; height: 6px; margin-top: 8px }
      label { display: block; margin-top: 10px; font-weight: 600 }
      select, input[type=text], input[type=date] { width: 100%; margin-top: 3px; padding: 5px 6px; border: 1px solid #8a8f98; border-radius: 4px; background: #fff; color: #1f1f1f }
      .dos { display: grid; grid-template-columns: 1fr 1fr; gap: 0 10px }
      details { margin-top: 12px } summary { cursor: pointer; color: #1f3864; font-weight: 600 }
      .lista { max-height: 110px; overflow: auto; border: 1px solid #c8ccd4; border-radius: 4px; padding: 4px 8px; margin-top: 3px }
      .lista label { font-weight: 400; margin: 2px 0; display: flex; gap: 6px }
      table { width: 100%; border-collapse: collapse; margin-top: 4px } td, th { text-align: left; padding: 3px 6px 3px 0; border-bottom: 1px solid #e3e5e9; vertical-align: top }
      th { font-weight: 600; color: #555 } td.n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap } td.dentro { padding-left: 14px }
      .ejemplo { margin-top: 12px } .aviso { color: #8a4b00; margin: 6px 0 0 } .nota { color: #555; margin: 6px 0 0 }
      .principal { width: 100%; margin-top: 14px; padding: 9px; border: 0; border-radius: 4px; background: #1f3864; color: #fff; font-weight: 600; cursor: pointer }
      .principal:hover { background: #2b4c86 } .principal:disabled { background: #a5abb8; cursor: default }
      .enlace { border: 0; background: none; padding: 0; margin-top: 12px; color: #1f3864; text-decoration: underline; cursor: pointer }
      :focus-visible { outline: 2px solid #d29200; outline-offset: 1px }
      [hidden] { display: none !important }`);
    raiz.adoptedStyleSheets = [css];

    const estado = crear('p', { className: 'estado', role: 'status' });
    const barra = crear('progress', { hidden: true, max: 1 });
    const cambio = crear('button', { className: 'enlace', hidden: true, type: 'button' });
    const forma = crear('div', { hidden: true });
    const resultado = crear('div', { hidden: true });
    const diag = crear('button', { className: 'enlace', type: 'button', textContent: 'Copiar diagnóstico', title: 'Copia nombres de tablas, columnas y errores. No copia datos ni contraseñas.', onclick: () => copiarDiagnostico(diag) });
    const cuerpo = crear('div', { className: 'cuerpo' }, estado, barra, cambio, forma, resultado, diag);
    const cabeza = crear('div', { className: 'barra' }, crear('b', { textContent: 'Potholes: más de 24 horas' }),
      crear('button', { type: 'button', textContent: '\u2013', title: 'Achicar o agrandar', onclick: () => panel.classList.toggle('plegado') }),
      crear('button', { type: 'button', textContent: '\u00d7', title: 'Cerrar', onclick: () => cerrar() }));
    const panel = crear('section', { className: 'panel', 'aria-label': 'Potholes: más de 24 horas' }, cabeza, cuerpo);
    raiz.append(panel);
    document.body.append(casa);

    // Que el reporte no reaccione a lo que se escribe o se mueve dentro del panel.
    ['keydown', 'keyup', 'keypress', 'wheel', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'click', 'dblclick', 'contextmenu', 'paste', 'copy', 'cut']
      .forEach(t => casa.addEventListener(t, e => e.stopPropagation()));

    cabeza.addEventListener('pointerdown', e => {
      if (e.target.tagName === 'BUTTON') return;
      const r = panel.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      cabeza.setPointerCapture(e.pointerId);
      const mover = v => {
        panel.style.right = panel.style.bottom = 'auto';
        panel.style.left = Math.max(0, Math.min(innerWidth - 80, v.clientX - dx)) + 'px';
        panel.style.top = Math.max(0, Math.min(innerHeight - 40, v.clientY - dy)) + 'px';
      };
      const soltar = () => { cabeza.removeEventListener('pointermove', mover); cabeza.removeEventListener('pointerup', soltar); };
      cabeza.addEventListener('pointermove', mover);
      cabeza.addEventListener('pointerup', soltar);
    });

    let previo = null;
    const poner = (texto, clase) => {
      estado.textContent = texto;
      estado.className = 'estado' + (clase ? ' ' + clase : '');
      if (clase !== 'clic') previo = null;
    };

    return {
      panel, casa, crear, forma, resultado, cambio,
      decir(texto) { barra.hidden = true; poner(texto); },
      avance(texto, n, total) {
        poner(texto);
        barra.hidden = false;
        if (total) { barra.max = total; barra.value = Math.min(n, total); } else barra.removeAttribute('value');
      },
      error(texto) { barra.hidden = true; poner(texto, 'mal'); panel.classList.remove('plegado'); },
      pedirClic(texto) {
        if (!previo) previo = { texto: estado.textContent, clase: estado.className };
        const p = previo;
        poner(texto, 'clic');
        previo = p;
        panel.classList.remove('plegado');
      },
      seguir() { if (previo) { const p = previo; previo = null; estado.textContent = p.texto; estado.className = p.clase; } },
      ocupar(si) { forma.querySelectorAll('select, input, button').forEach(e => { e.disabled = si; }); },
      quitar() { casa.remove(); },
    };
  })();

  // ---------- Formulario
  let sel = null;
  let opcion = null;
  let palabras = CFG.palabras.slice();
  let turno = 0;

  const campo = (texto, control) => ui.crear('label', {}, texto, control);

  function cajaDePalabras(m) {
    const buscar = ui.crear('input', { type: 'text', value: palabras.join(', ') });
    return [campo('Palabras que busco, separadas por coma', buscar),
      ui.crear('button', { type: 'button', className: 'enlace', textContent: 'Buscar de nuevo', onclick: () => {
        const p = buscar.value.split(',').map(s => s.trim()).filter(Boolean);
        palabras = p.length ? p : CFG.palabras.slice();
        m.opciones = [];
        analizarModelo(m);
      } })];
  }

  function mostrarFormulario(m) {
    const { crear, forma } = ui;
    const r = opcion.rec;
    const fechas = r.campos.filter(c => esFecha(c, nombreFecha(c, opcion.tabla)));
    const otras = r.campos.filter(c => !fechas.includes(c));
    const textos = r.campos.filter(c => c.tipo === 1);
    const lista = (campos, elegido, ninguno, alCambiar) => {
      const s = crear('select', { onchange: () => alCambiar(s.value === '' ? null : campos[Number(s.value)]) });
      if (ninguno) s.append(crear('option', { value: '', textContent: ninguno }));
      campos.forEach((c, i) => s.append(crear('option', { value: String(i), textContent: etiqueta(c, opcion.tabla) })));
      const i = elegido ? campos.findIndex(c => clave(c) === clave(elegido)) : -1;
      s.value = i < 0 ? '' : String(i);
      return s;
    };
    const cambiar = k => c => { sel[k] = c; ejemplo(m); };

    const tabla = crear('select', { onchange: () => { elegirOpcion(m, m.opciones[Number(tabla.value)]); } },
      ...m.opciones.map((o, i) => crear('option', { value: String(i), textContent: o.tabla + ' \u00b7 ' + (o.col ? etiqueta(o.col, o.tabla) : 'toda la tabla') + ' (' + cifra(o.n) + ')' })));
    tabla.value = String(m.opciones.indexOf(opcion));

    const casillas = k => crear('div', { className: 'lista' }, ...textos.map(c => {
      const x = crear('input', { type: 'checkbox', checked: sel[k].some(y => clave(y) === clave(c)), onchange: () => {
        sel[k] = x.checked ? sel[k].concat(c) : sel[k].filter(y => clave(y) !== clave(c));
      } });
      return crear('label', {}, x, etiqueta(c, opcion.tabla));
    }));
    // La hora y su AM/PM van juntas: al cambiar una se busca la otra.
    const conMitad = (cual, titulo) => {
      const mitad = crear('div');
      const poner = () => mitad.replaceChildren(campo('AM/PM, si va aparte', lista(textos, sel['ampm' + cual], '(ninguno)', cambiar('ampm' + cual))));
      poner();
      return crear('div', { className: 'dos' }, campo(titulo, lista(r.campos, sel['hora' + cual], '(ninguna)', c => {
        sel['ampm' + cual] = ampmDe(r.campos, c);
        poner();
        cambiar('hora' + cual)(c);
      })), mitad);
    };
    const enlaceDe = (k, texto) => {
      const x = crear('input', { type: 'text', value: CFG[k], placeholder: 'https://\u2026', onchange: () => { CFG[k] = x.value.trim(); } });
      return campo(texto, x);
    };
    const desde = crear('input', { type: 'date' });
    const hasta = crear('input', { type: 'date' });
    const boton = crear('button', { type: 'button', className: 'principal', textContent: 'Extraer y descargar Excel', onclick: () => correr(m, desde.value, hasta.value) });

    forma.replaceChildren(
      campo('Tabla y columna donde dice "pothole"', tabla),
      campo('Fecha de recibido', lista(fechas.concat(otras), sel.recibido, sel.recibido ? null : '(elige una)', cambiar('recibido'))),
      campo('Fecha de completado', lista(fechas.concat(otras), sel.completado, sel.completado ? null : '(elige una)', cambiar('completado'))),
      crear('div', { className: 'ejemplo', id: 'ejemplo' }),
      crear('div', { className: 'dos' }, campo('Recibidos desde (opcional)', desde), campo('Hasta (opcional)', hasta)),
      crear('details', {}, crear('summary', { textContent: 'Más opciones' }),
        campo('Número de work request', lista(r.campos, sel.numero, '(cada fila es un work request)', cambiar('numero'))),
        conMitad('Recibido', 'Hora de recibido, si va aparte'),
        conMitad('Completado', 'Hora de completado, si va aparte'),
        campo('Estado', lista(textos, sel.estado, '(ninguno)', cambiar('estado'))),
        campo('Fecha de cierre, si no hay completado', lista(fechas, sel.cierre, '(ninguna)', cambiar('cierre'))),
        campo('Fecha de la evaluación', lista(fechas, sel.evaluado, '(ninguna)', cambiar('evaluado'))),
        campo('Motivo de la demora, si existe la columna', lista(textos, sel.motivo, '(ninguno)', cambiar('motivo'))),
        crear('label', {}, 'Lo que anotó quien evaluó o hizo el trabajo'), casillas('comentarios'),
        crear('label', {}, 'Lo que dijo quien reportó'), casillas('reporte'),
        enlaceDe('mapa', 'Mapa de ArcGIS con la edad de los work requests (opcional)'),
        enlaceDe('carreteras', 'Capa de carreteras de ArcGIS, para el mapa (opcional)'),
        ...cajaDePalabras(m)),
      boton);
    forma.hidden = false;
    ui.boton = boton;
  }

  function sugerir(op) {
    const r = op.rec;
    const primero = l => (l[0] ? l[0].c : null);
    return {
      recibido: primero(r.recibido), completado: primero(r.completado), cierre: null,
      horaRecibido: null, ampmRecibido: null, horaCompletado: null, ampmCompletado: null,
      numero: primero(r.numero), estado: primero(r.estado),
      distrito: primero(r.distrito), condado: primero(r.condado),
      motivo: r.motivo[0] || null, comentarios: r.comentarios.slice(0, 8), reporte: r.reporte.slice(0, 4),
      evaluado: r.evaluado, cambio: r.cambio, actividad: r.actividad, dias: r.dias,
    };
  }

  // Lee unas filas reales para escoger entre columnas parecidas: gana la que trae hora.
  async function afinar(m, op) {
    const s = sugerir(op);
    const r = op.rec;
    const R = r.recibido.slice(0, 5);
    const C = r.completado.slice(0, 6);
    const hora = (c, re1) => { const n = norm(c.c); return /\b(time|tm|hora|hour)\b/.test(n) && !/\b(days?|total|zone|to|labor|travel|am ?pm|ampm|meridi\w*)\b/.test(n) && re1.some(x => x.test(n)); };
    const hR = r.campos.filter(c => hora(c, [RE.recibe, RE.pide, RE.entra])).slice(0, 3);
    const hC = r.campos.filter(c => hora(c, [RE.completa, RE.cierra])).slice(0, 3);
    const propios = r.numero.filter(x => x.c.t === op.tabla).slice(0, 4);
    const contar = paraContar(m, op.tabla, r);
    const vistas = new Set();
    const S = r.estado.slice(0, 4);
    const cols = [...propios.slice(0, 1).map(x => x.c), ...R.map(x => x.c), ...C.map(x => x.c), ...hR, ...hC, ...hR.concat(hC).map(h => ampmDe(r.campos, h)), ...S.map(x => x.c)]
      .filter(c => c && !vistas.has(clave(c)) && vistas.add(clave(c)));
    if (!cols.length) return s;
    const med = [{ campo: contar, fn: DISTINTOS }];
    const [nuevas, viejas, unicos] = await Promise.all([
      R.length ? consultar(m, { cols, med, filtros: filtroDe(op), cuantas: 300, orden: R[0].c }).catch(e => { if (e === FIN) throw e; return { filas: [] }; }) : { filas: [] },
      consultar(m, { cols, med, filtros: filtroDe(op), cuantas: 300 }),
      propios.length ? consultar(m, { med: propios.map(x => ({ campo: x.c, fn: DISTINTOS })), filtros: filtroDe(op), cuantas: 1 }) : { filas: [] },
    ]);
    const filas = nuevas.filas.concat(viejas.filas);
    if (!filas.length) return s;
    const col = c => cols.findIndex(x => clave(x) === clave(c));
    const datos = c => {
      const f = filas.map(x => leerFecha(x[col(c)], c.tipo));
      const llenas = f.filter(Boolean);
      return { f, llenas: llenas.length / filas.length, conHora: llenas.length ? llenas.filter(x => x.hora).length / llenas.length : 0 };
    };
    for (const x of R) { const d = datos(x.c); x.d = d; x.q = x.p + (d.conHora > 0.2 ? 3 : 0) - (d.llenas < 0.5 ? 6 : 0); }
    R.sort((a, b) => b.q - a.q);
    if (R[0]) s.recibido = R[0].c;
    for (const x of C) {
      const d = datos(x.c);
      x.d = d;
      let pares = 0, alReves = 0;
      if (R[0]) d.f.forEach((f, i) => { const g = R[0].d.f[i]; if (f && g) { pares++; if (f.ms < g.ms - (f.hora && g.hora ? 0 : DIA)) alReves++; } });
      x.q = x.p + (d.conHora > 0.2 ? 3 : 0) - (d.llenas < 0.02 ? 8 : 0) - (pares && alReves / pares > 0.3 ? 6 : 0);
    }
    C.sort((a, b) => b.q - a.q);
    if (C[0]) s.completado = C[0].c;
    if (R[0] && !R[0].d.conHora) s.horaRecibido = hR.find(c => filas.some(f => leerHora(f[col(c)], c.tipo))) || null;
    if (C[0] && !C[0].d.conHora) s.horaCompletado = hC.find(c => filas.some(f => leerHora(f[col(c)], c.tipo))) || null;
    s.ampmRecibido = ampmDe(r.campos, s.horaRecibido);
    s.ampmCompletado = ampmDe(r.campos, s.horaCompletado);
    // Entre varias columnas de estado gana la que está llena y dice cuáles terminaron.
    for (const x of S) {
      const v = filas.map(f => f[col(x.c)]).filter(e => !vacio(e));
      x.q = x.p - (v.length < filas.length / 2 ? 6 : 0) + (v.some(terminado) ? 2 : 0);
    }
    S.sort((a, b) => b.q - a.q);
    if (S[0]) s.estado = S[0].c;
    const cierre = s.estado && C.slice(1).find(x => { const n = norm(x.c.c); return (RE.cierra.test(n) || RE.estado.test(n)) && x.d.llenas > 0.02; });
    if (cierre) s.cierre = cierre.c;
    // El número bueno casi no se repite; "Source Number" o "Crew ID" sí.
    const u = unicos.filas[0];
    if (u && op.n) {
      const conNota = propios.map((x, i) => { const p = (u[i] || 0) / op.n; return { c: x.c, q: x.p + (p >= 0.5 ? 3 : p < 0.05 ? -8 : 0) }; });
      const ajenos = r.numero.filter(x => x.c.t !== op.tabla).map(x => ({ c: x.c, q: x.p }));
      const mejor = conNota.concat(ajenos).sort((a, b) => b.q - a.q)[0];
      s.numero = mejor && mejor.q > 0 ? mejor.c : null;
    }
    // Si el recibido viene de la tabla de solicitudes, el número también. Así se pueden
    // agregar las solicitudes que no tienen ninguna fila en la tabla elegida.
    if (s.recibido && s.recibido.t !== op.tabla) {
      const suyo = r.numero.find(x => x.c.t === s.recibido.t && x.p >= 9);
      if (suyo) s.numero = suyo.c;
    }
    return s;
  }

  async function elegirOpcion(m, op) {
    if (ocupado) return;
    ocupado = true;
    opcion = op;
    ui.resultado.hidden = true;
    ui.ocupar(true);
    ui.avance('Reconociendo las fechas de "' + op.tabla + '"\u2026');
    try {
      sel = await afinar(m, op);
      mostrarFormulario(m);
      const falta = !sel.recibido || !sel.completado;
      ui.decir('Encontré ' + cifra(op.n) + ' registros de potholes en "' + op.tabla + '".\n'
        + (falta ? 'No reconocí todas las fechas. Escógelas abajo.' : 'Revisa que las fechas del ejemplo tengan sentido y presiona el botón.'));
      ejemplo(m);
    } catch (e) { fallar(e); mostrarFormulario(m); }
    ocupado = false;
  }

  // Tres solicitudes reales con las columnas escogidas, para confirmar antes de bajar todo.
  async function ejemplo(m) {
    const donde = ui.forma.querySelector('#ejemplo');
    const { crear } = ui;
    const mio = ++turno;
    if (ui.boton) ui.boton.disabled = !(sel.recibido && sel.completado);
    if (!donde || !sel.recibido || !sel.completado) { if (donde) donde.replaceChildren(); return; }
    const cols = [];
    const meter = c => { if (c && !cols.some(x => clave(x) === clave(c))) cols.push(c); };
    [sel.numero, sel.recibido, sel.completado, sel.horaRecibido, sel.ampmRecibido, sel.horaCompletado, sel.ampmCompletado, sel.estado].forEach(meter);
    try {
      const med = [{ campo: paraContar(m, opcion.tabla, opcion.rec), fn: DISTINTOS }];
      const pedir = orden => consultar(m, { cols, med, filtros: filtroDe(opcion), cuantas: 300, orden });
      const r = await pedir(esFechaTipo(sel.recibido) ? sel.recibido : null);
      if (mio !== turno) return;
      const en = c => cols.findIndex(x => c && clave(x) === clave(c));
      const lee = (f, c, h, ap) => (c ? fechaHora(f[en(c)], c.tipo, h ? f[en(h)] : null, h && h.tipo, ap ? f[en(ap)] : undefined) : null);
      const porEstado = dependeDelEstado(sel.completado);
      const abierta = f => porEstado && sel.estado && !terminado(f[en(sel.estado)]);
      const filas = r.filas.map(f => ({
        n: sel.numero ? f[en(sel.numero)] : '',
        r: lee(f, sel.recibido, sel.horaRecibido, sel.ampmRecibido),
        c: abierta(f) ? null : lee(f, sel.completado, sel.horaCompletado, sel.ampmCompletado),
      }));
      const conFecha = filas.filter(f => f.r);
      const muestra = conFecha.filter(f => f.c).slice(0, 3);
      const usar = muestra.length ? muestra : conFecha.slice(0, 3);
      donde.replaceChildren(crear('b', { textContent: 'Ejemplo' }),
        crear('table', {}, crear('tr', {}, ...['Work request', 'Recibido', 'Completado'].map(t => crear('th', { textContent: t }))),
          ...usar.map(f => crear('tr', {}, crear('td', { textContent: f.n === null || f.n === '' ? '\u2013' : String(f.n) }), crear('td', { textContent: decir(f.r) }), crear('td', { textContent: f.c ? decir(f.c) : '\u2013' })))));
      const avisos = [];
      if (!conFecha.length) avisos.push('La columna de recibido no trae fechas que se puedan leer. Prueba otra.');
      else {
        const sinHora = l => l.length && !l.some(f => f.hora);
        const sr = sinHora(conFecha.map(f => f.r));
        const sc = sinHora(filas.map(f => f.c).filter(Boolean));
        if (sr || sc) avisos.push('Ojo: ' + (sr && sc ? 'estas fechas no traen' : sr ? 'la fecha de recibido no trae' : 'la fecha de completado no trae') + ' hora. Los que se completaron al día siguiente saldrán como "No se puede saber".');
      }
      // Una hora de 12 horas sin su AM o PM deja todas las tardes en la mañana.
      for (const [f, h, ap] of [[filas.map(x => x.r), sel.horaRecibido, sel.ampmRecibido], [filas.map(x => x.c), sel.horaCompletado, sel.ampmCompletado]]) {
        const conHora = h && !ap ? f.filter(x => x && x.hora) : [];
        if (conHora.length >= 20 && conHora.every(x => x.ms % DIA < 13 * HORA)) avisos.push('Ojo: "' + h.c + '" nunca pasa de las 12:59, así que parece una hora de 12 horas. Escoge la columna de AM/PM en "Más opciones"; sin ella, las tardes saldrían como mañanas.');
      }
      if (porEstado && !sel.estado) avisos.push('Ojo: "' + sel.completado.c + '" es la fecha del último cambio de estado. Escoge la columna Estado en "Más opciones"; sin ella, los que siguen abiertos saldrían como completados.');
      avisos.forEach(t => donde.append(crear('p', { className: 'aviso', textContent: t })));
    } catch (e) {
      if (e === FIN || mio !== turno) return;
      anotar('ejemplo: ' + e.message);
      donde.replaceChildren(crear('p', { className: 'aviso', textContent: 'No pude leer un ejemplo. ' + e.message }));
    }
  }

  const aFecha = s => { const x = /^(\d{4})-(\d\d)-(\d\d)$/.exec(s || ''); return x ? Date.UTC(x[1], x[2] - 1, x[3]) : null; };

  async function correr(m, desde, hasta) {
    if (ocupado) return;
    ocupado = true;
    ui.ocupar(true);
    ui.resultado.hidden = true;
    const { crear, resultado } = ui;
    try {
      const r = await extraer(m, opcion, sel, { desde: aFecha(desde), hasta: aFecha(hasta) });
      const url = URL.createObjectURL(r.blob);
      const enlace = crear('a', { href: url, download: r.archivo, className: 'enlace', textContent: 'Descargar otra vez' });
      enlace.click();
      const l = r.an.lista;
      const c = res => l.filter(s => s.m.res === res).length;
      const abiertas = l.filter(s => s.m.res === SI && !s.fin).length;
      const linea = (t, n, dentro) => crear('tr', {}, crear('td', { textContent: t, className: dentro ? 'dentro' : '' }), crear('td', { className: 'n', textContent: typeof n === 'number' ? cifra(n) : n }));
      const otra = s => s.pot.es === NO_PARECE || s.pot.es === DUDOSO;
      const conFecha = l.length - c(REVISAR);
      const parte = n => (n / conFecha * 100).toFixed(1) + '%';
      const conOtra = l.filter(s => s.doble);
      const zonaMapa = crear('div');
      zonaMapa.append(crear('button', { type: 'button', className: 'principal', textContent: 'Crear mapa de los que pasaron de 24 horas', onclick: () => hacerMapa(r, zonaMapa) }));
      const motivos = new Map();
      l.forEach(s => { if (s.x) motivos.set(s.x.motivo, (motivos.get(s.x.motivo) || 0) + 1); });
      const top = [...motivos].sort((a, b) => b[1] - a[1]).slice(0, 5);
      resultado.replaceChildren(
        crear('table', { className: 'cuentas' }, linea('Work requests de potholes', l.length), linea('Pasaron de 24 horas', c(SI)), abiertas ? linea('de ellos, sin completar', abiertas, true) : null,
          linea('de ellos, dudosos o parece que no son potholes', l.filter(s => s.m.res === SI && otra(s)).length, true), linea('24 horas o menos', c(NO)),
          linea('No se puede saber', c(NOSE)), c(REVISAR) ? linea('Revisar fechas', c(REVISAR)) : null,
          conFecha ? linea('% que pasó de 24 horas', c(NOSE) ? 'entre ' + parte(c(SI)) + ' y ' + parte(c(SI) + c(NOSE)) : parte(c(SI))) : null,
          conOtra.length ? linea('Edad confirmada con otra fuente', cifra(conOtra.filter(s => s.doble === 'Coincide').length) + ' de ' + cifra(conOtra.length)) : null),
        ...(top.length ? [crear('p', { className: 'nota', textContent: 'Motivos más comunes de los que pasaron:' }), crear('table', { className: 'motivos' }, ...top.map(([t, n]) => linea(t, n)))] : []),
        enlace, c(SI) ? zonaMapa : null);
      resultado.hidden = false;
      ui.decir('Listo: ' + r.archivo + ' está en tus descargas.' + (r.faltaMapa ? '\nNo pude leer la edad en ArcGIS: ' + r.faltaMapa : '')
        + (r.completo ? '' : '\nOJO: solo pude leer ' + cifra(r.leidas) + ' de ' + cifra(r.esperadas) + ' filas. Prueba con un rango de fechas.'));
      anotar('listo: ' + r.leidas + ' de ' + r.esperadas + ' filas');
      setTimeout(() => URL.revokeObjectURL(url), 30 * 60000);
    } catch (e) { fallar(e); }
    ui.ocupar(false);
    if (ui.boton) ui.boton.disabled = !(sel.recibido && sel.completado);
    ocupado = false;
  }

  async function hacerMapa(r, donde) {
    if (ocupado) return;
    ocupado = true;
    ui.ocupar(true);
    const { crear } = ui;
    const boton = donde.querySelector('button');
    boton.disabled = true;
    try {
      const x = await crearMapa(r);
      const url = URL.createObjectURL(new Blob([x.html], { type: 'text/html' }));
      donde.replaceChildren(
        crear('p', { className: 'nota', textContent: 'El mapa tiene ' + cifra(x.puestos) + ' de ' + cifra(x.todas) + ' work requests.' + (x.todas > x.total ? ' Solo caben los ' + cifra(x.total) + ' más recientes; usa un rango de fechas para ver los demás.' : '')
          + (x.exactos < x.puestos ? ' ' + cifra(x.puestos - x.exactos) + ' no dicen la milla y van en la mitad de su carretera.' : '') }),
        crear('a', { href: url, target: '_blank', rel: 'noopener', className: 'enlace', textContent: 'Abrir el mapa' }), ' \u00a0 ',
        crear('a', { href: url, download: x.archivo, className: 'enlace', textContent: 'Guardar el mapa' }));
      ui.decir('Listo el mapa. Ábrelo o guárdalo aquí abajo.');
      anotar('mapa: ' + x.puestos + ' de ' + x.total);
    } catch (e) { fallar(e); boton.disabled = false; }
    ui.ocupar(false);
    if (ui.boton) ui.boton.disabled = !(sel.recibido && sel.completado);
    ocupado = false;
  }

  function fallar(e) {
    if (e === FIN) return;
    anotar('ERROR ' + (e.codigo || '') + ' ' + e.message);
    if (!e.codigo) console.error('Potholes:', e);
    ui.error(e.message);
  }

  async function analizarModelo(m) {
    if (ocupado) return;
    ocupado = true;
    actual = m;
    ui.cambio.hidden = true;
    ui.forma.hidden = true;
    ui.resultado.hidden = true;
    let sigue = null;
    try {
      ui.avance('Leyendo las tablas del reporte\u2026');
      await leerEsquema(m);
      m.opciones = await buscarPotholes(m, palabras);
      if (m.opciones.length) sigue = m.opciones[0];
      else {
        ui.decir('');
        ui.pedirClic('En este reporte no encontré "' + palabras[0] + '". Sin cerrar este panel, abre otro reporte y haz clic en uno de sus filtros. O busca otra palabra aquí abajo.');
        ui.forma.replaceChildren(...cajaDePalabras(m));
        ui.forma.hidden = false;
        ui.boton = null;
      }
    } catch (e) { m.intentos = null; fallar(e); }
    ocupado = false;
    if (sigue) await elegirOpcion(m, sigue);
  }

  // Cada vez que el reporte hace una consulta
  function alCapturar(m) {
    if (!activo || ocupado || m === actual && (m.opciones.length || m.intentos === palabras.join())) return;
    if (!actual || !actual.opciones.length) {
      m.intentos = palabras.join();
      analizarModelo(m);
      return;
    }
    if (m !== actual) {
      ui.cambio.textContent = 'Abriste otro reporte. Buscar potholes en ese';
      ui.cambio.onclick = () => analizarModelo(m);
      ui.cambio.hidden = false;
    }
  }

  function diagnostico() {
    const l = ['Potholes v' + VERSION, 'Sitio: ' + location.hostname, 'Reportes vistos: ' + modelos.size];
    const m = actual;
    if (m && m.plantilla) l.push('Consulta: ' + (/pbidedicated/i.test(m.plantilla.url) ? 'capacidad dedicada' : 'compartida'));
    const f = c => (c ? c.t + ' > ' + c.c + ' [' + c.tipo + ']' : '-');
    if (sel) {
      l.push('', 'ELEGIDO');
      for (const k of Object.keys(sel)) l.push('  ' + k + ': ' + (Array.isArray(sel[k]) ? sel[k].map(f).join(', ') : f(sel[k])));
    }
    if (opcion) {
      const L = opcion.rec.lugar;
      l.push('', 'LUGAR', ...Object.keys(L).map(k => '  ' + k + ': ' + f(L[k])), '  mapa: ' + (CFG.mapa ? 'sí' : 'no') + ', carreteras: ' + (CFG.carreteras ? 'sí' : 'no'));
    }
    if (m && m.opciones.length) l.push('', 'OPCIONES', ...m.opciones.map(o => '  ' + o.tabla + ' / ' + (o.col ? f(o.col) : 'toda la tabla') + ' = ' + o.n));
    if (m && m.tablas) {
      l.push('', 'TABLAS');
      for (const t of m.tablas.values()) {
        const v = t.cols.filter(c => visible(m, c));
        l.push('  ' + t.n + (t.hacia.length ? ' -> ' + t.hacia.filter(h => m.tablas.has(h)).join(', ') : ''), '    ' + v.map(c => c.c + '[' + c.tipo + ']').join(', ')
          + (t.cols.length > v.length ? ' (+' + (t.cols.length - v.length) + ' ocultas)' : ''));
      }
    }
    l.push('', 'REGISTRO', ...registro);
    return l.join('\n');
  }

  async function copiarDiagnostico(boton) {
    const t = diagnostico();
    try { await navigator.clipboard.writeText(t); } catch (e) {
      const a = document.createElement('textarea');
      a.value = t;
      document.body.append(a);
      a.select();
      document.execCommand('copy');
      a.remove();
    }
    boton.textContent = 'Copiado';
    setTimeout(() => { boton.textContent = 'Copiar diagnóstico'; }, 2500);
  }

  function cerrar() {
    activo = false;
    esperas.splice(0).forEach(e => e.listo());
    // Si otro script envolvió estas funciones después, se dejan: ya no hacen nada.
    for (const k of Object.keys(gancho)) if (XP[k] === gancho[k]) XP[k] = original[k];
    ui.quitar();
    delete window.__potholes;
  }

  window.__potholes = {
    version: VERSION, cerrar, diagnostico,
    pruebas: { norm, leerFecha, leerHora, fechaHora, medir, finDeSemana, motivoEnComentario, leerTexto, clasificar, tipoDeEstado, unirRuta, ubicarEn, bit, decodificar, CFG },
  };

  ui.pedirClic(/powerbi/i.test(location.hostname) || window.powerBIAccessToken
    ? 'Listo para empezar. Haz clic en cualquier filtro del reporte, o cambia de página dentro del reporte. Si no pasa nada, prueba con otro filtro.'
    : 'Esta página no parece un reporte de Power BI. Abre el reporte y pega el script ahí.');
})();
