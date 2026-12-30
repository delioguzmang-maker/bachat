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
 *
 * Solo lee lo que tu cuenta ya puede ver, con la sesión abierta en esa pestaña.
 * No cambia nada en el sistema y no manda datos a otro sitio: el Excel se arma
 * dentro de tu navegador.
 */
(() => {
  'use strict';

  const VERSION = '1.0';
  if (window.__potholes) {
    try { window.__potholes.cerrar(); } catch (e) { /* ya estaba cerrado */ }
  }

  const CFG = {
    palabras: ['pothole', 'pot hole', 'pot-hole'],
    limite: 24,        // horas
    ventana: 30000,    // filas por consulta: el máximo que entrega Power BI
    maxColumnas: 60,
    paralelo: 4,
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
    completa: /\b(complet\w*|cmpl\w*|compl|finish\w*|repair\w*|fixed|done|accomplish\w*|terminad\w*|reparad\w*)\b/,
    cierra: /\b(clos\w*|clsd|resol\w*|stop\w*|end|ended|cerrad\w*|cierre)\b/,
    trabajo: /\b(work|worked|performed|activity) (date|dt)\b|\bdate (worked|performed)\b/,
    estado: /\b(status|sts|stat|estado)\b/,
    recibe: /\b(receiv\w*|recv\w*|rcv\w*|recd|receipt|recibid\w*)\b/,
    pide: /\b(request\w*|rqst\w*|req|report\w*|submit\w*|submission|solicit\w*)\b/,
    entra: /\b(enter\w*|entry|creat\w*|cread\w*|open\w*|abiert\w*|log|logged|call\w*|complain\w*|initiat\w*|intake|rec)\b/,
    // Fechas que no son ni el inicio ni el final de la solicitud
    otra: /\best (?=\w)|\b(due|target\w*|estimat\w*|sched\w*|plan\w*|modif\w*|updat\w*|upd|chang\w*|load\w*|refresh\w*|extract\w*|print\w*|expir\w*|expect\w*|promis\w*|need\w*|requir\w*|sla|goal|week|month|year|quarter|qtr|fiscal|holiday|period|invoice|bill\w*|pay\w*)\b/,
    paso: /\b(assess\w*|assign\w*|inspect\w*|dispatch\w*|start\w*|begin\w*|began|arriv\w*|issu\w*|approv\w*|review\w*|acknowledg\w*|evalua\w*|asignad\w*)\b/,
    generica: /^(full |calendar |the )?(date|day|datetime|date time|fecha)$/,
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
    return p ? p + extras(m, c, tabla) : 0;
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
    if (c.tipo > 4 || !re.test(s) || /\b(manager|engineer|contact|phone|email|count)\b/.test(s)) return 0;
    return 5 + (/\b(name|desc\w*)\b/.test(s) || re.source.includes(s) ? 2 : 0) + (c.tipo === 1 ? 1 : 0) + (c.t === tabla ? 1 : 0);
  };

  const esComentario = c => {
    const s = norm(c.c);
    return c.tipo === 1
      && /\b(comment\w*|cmnt\w*|cmt\w*|remark\w*|rmk\w*|notes?|resolution|disposition|action|response|outcome|finding\w*|explanation|narrative|memo|observ\w*|follow ?up|comentario\w*|notas?)\b/.test(s)
      && !/\b(customer|caller|citizen|request\w*|complainant|public|contact|date|dt|by|id|code|cd|type|count|no|num|time)\b/.test(s);
  };
  const esMotivo = c => {
    const s = norm(c.c);
    return c.tipo === 1 && /\b(delay\w*|reason\w*|cause\w*|hold|justif\w*|motivo|causa)\b/.test(s)
      && !/\b(request\w*|call\w*|complaint|date|dt|by|id|damage|accident)\b/.test(s);
  };
  // Datos de contacto de quien reportó: no hacen falta para medir tiempos.
  const esContacto = c => {
    const s = norm(c.c);
    return /\b(phone|telephone|cell|mobile|fax|e ?mail|ssn|birth)\b/.test(s)
      || (/\b(customer|caller|citizen|requestor|requester|complainant|contact|claimant)\b/.test(s) && !/\b(type|id|date|count|category)\b/.test(s))
      || /\b(first|last|middle) name\b|\b(home|mailing) address\b/.test(s);
  };
  const esTablaDeFechas = t => /^(dim )?(date|calendar|time|dates|calendario|fecha)( ?(dim|table|key))?\w*$|\b(calendar|date ?dim)\b/.test(norm(t));

  function reconocer(m, tabla) {
    const cs = camposDe(m, tabla);
    const mejores = fn => cs.map(c => ({ c, p: fn(m, c, tabla) })).filter(x => x.p > 0)
      .sort((a, b) => b.p - a.p);
    const estado = mejores(ptsEstado);
    // Sin columna de estado, "Status Date" no dice si la solicitud terminó: queda como último recurso.
    const final = (...x) => (!estado.length && dependeDelEstado(x[1]) ? Math.min(1, ptsCompletado(...x)) : ptsCompletado(...x));
    return {
      campos: cs,
      recibido: mejores(ptsRecibido),
      completado: mejores(final),
      numero: mejores(ptsNumero),
      estado,
      distrito: mejores(ptsLugar(/\b(district|dist|distrito)\b/)),
      condado: mejores(ptsLugar(/\b(county|cnty|condado)\b/)),
      comentarios: cs.filter(esComentario),
      motivo: cs.filter(esMotivo),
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
    const textos = [].concat(...[...m.tablas.values()].map(t => t.cols)).filter(c => c.tipo === 1 && visible(m, c));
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
  function leerHora(v, tipo) {
    if (vacio(v)) return null;
    if (typeof v === 'number' && tipo >= 6) return ((v % DIA) + DIA) % DIA;
    if (typeof v === 'number' && v > 0 && v < 1) return Math.round(v * 86400) * 1000;
    let s = String(v).trim();
    // "1430", "815" o "081530": sin dos puntos, la hora son los dígitos que sobran a la izquierda.
    if (/^\d{3,6}$/.test(s)) {
      s = s.padStart(s.length > 4 ? 6 : 4, '0');
      s = s.slice(0, 2) + ':' + s.slice(2, 4) + (s.length > 4 ? ':' + s.slice(4) : '');
    }
    const x = /^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:[.,]\d+)?\s*([ap])?/i.exec(s);
    if (!x) return null;
    let h = Number(x[1]);
    if (x[4]) h = (h % 12) + (/p/i.test(x[4]) ? 12 : 0);
    if (h > 23 || x[2] > 59 || (x[3] || 0) > 59) return null;
    return h * HORA + x[2] * 60000 + (x[3] || 0) * 1000;
  }

  function fechaHora(fecha, tipoFecha, hora, tipoHora) {
    const f = leerFecha(fecha, tipoFecha);
    if (!f || f.hora) return f;
    const h = leerHora(hora, tipoHora);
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
  // 8. ¿Por qué tardó? Solo con lo que está escrito o fechado en el sistema
  // =====================================================================
  const ESPERA = '(?:need(?:s|ed|ing)?|requir\\w*|wait\\w*(?: on| for)?|await\\w*|pending|sched\\w*|request\\w*|order\\w*|no|without|lack(?:ed|ing)?(?: of)?|out of|short(?:age)?(?: on| of)?)';
  const re = s => new RegExp(s, 'i');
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
    ['Necesita una reparación mayor o contrato', re('\\bfull[- ]?depth\\b|\\b(?:needs?|requires?|scheduled for|on (?:the )?list for|will be) (?:\\w+ ){0,3}(?:resurfac\\w*|repav\\w*|paving|paved|overlay|milling|reconstruct\\w*)\\b|\\bbase failure\\b|\\b(?:by|to|for) (?:the |a )?contract(?:or)?\\b|\\bpermanent repair\\b')],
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
    if (s.comentarios.some(t => informa(t.v))) return { motivo: 'Leer el comentario', origen: ORIGEN.comentario, evidencia: nota };
    return { motivo: 'Sin motivo en los datos', origen: ORIGEN.nada, evidencia: nota };
  }

  // El tramo más largo entre dos fechas registradas de la misma solicitud.
  function mayorEspera(s, hitos) {
    const fin = s.fin || s.corte;
    const puntos = hitos.filter(h => h.f.ms > s.recibido.ms && h.f.ms < fin.ms).sort((a, b) => a.f.ms - b.f.ms);
    if (!puntos.length) return null;
    const linea = [{ n: 'Recibido', f: s.recibido }, ...puntos, { n: s.fin ? 'Completado' : 'el final de los datos', f: fin }];
    let mejor = null;
    for (let i = 1; i < linea.length; i++) {
      const t = linea[i].f.ms - linea[i - 1].f.ms;
      if (!mejor || t > mejor.t) mejor = { t, a: linea[i - 1], b: linea[i] };
    }
    const exacto = mejor.a.f.hora && mejor.b.f.hora;
    return {
      motivo: 'Mayor espera: de ' + mejor.a.n + ' a ' + mejor.b.n,
      texto: 'Desde ' + mejor.a.n + ' (' + decir(mejor.a.f) + ') hasta ' + mejor.b.n + (mejor.b.f === s.corte ? '' : ' (' + decir(mejor.b.f) + ')') + ': '
        + (exacto ? horas(mejor.t) + ' h' : Math.round(mejor.t / DIA) + ' día(s)'),
    };
  }

  // =====================================================================
  // 9. Juntar todo: una línea por solicitud
  // =====================================================================
  // hijas: [{ cols, estado, filas: Map(número -> filas) }], lo que cuelga de cada solicitud en otras tablas
  function analizar(cols, filas, sel, tabla, ahora, hijas = []) {
    const pos = new Map(cols.map((c, i) => [clave(c), i]));
    const lugar = c => (c && pos.has(clave(c)) ? pos.get(clave(c)) : -1);
    const lector = (c, h) => {
      const i = lugar(c);
      const j = lugar(h);
      return i < 0 ? () => null : f => fechaHora(f[i], c.tipo, j < 0 ? null : f[j], h && h.tipo);
    };
    const iNum = lugar(sel.numero);
    const iEstado = lugar(sel.estado);
    const iRecibido = lugar(sel.recibido);
    const leeRecibido = lector(sel.recibido, sel.horaRecibido);
    const leeCompletado = lector(sel.completado, sel.horaCompletado);
    const leeCierre = lector(sel.cierre);
    // Con "Status Date" la fecha es del último estado: solo es el final si el estado lo dice.
    const condicional = c => iEstado >= 0 && !!c && dependeDelEstado(c);
    const soloSiTermino = condicional(sel.completado);
    // Una columna como "Completed Date" sí confirma el trabajo; la fecha del estado o del cierre no.
    const confirma = !!sel.completado && RE.completa.test(nombreFecha(sel.completado, tabla));
    const elegidas = new Set([sel.recibido, sel.completado, sel.cierre].filter(Boolean).map(clave));
    const pasos = cols.map((c, i) => ({ c, i, n: etiqueta(c, tabla), porEstado: condicional(c) }))
      .filter(x => !elegidas.has(clave(x.c)) && esPaso(x.c, tabla));
    const pasosHijas = hijas.map(h => h.cols.map((c, i) => ({ c, i, n: etiqueta(c, tabla), porEstado: h.estado >= 0 && dependeDelEstado(c) }))
      .filter(x => esPaso(x.c, x.c.t)));

    // --- agrupar por número de solicitud
    const grupos = new Map();
    const estados = new Set();
    let malas = 0;
    filas.forEach((f, i) => {
      const num = iNum < 0 ? null : f[iNum];
      const k = vacio(num) ? '\u0001fila' + i : String(num).trim();
      let g = grupos.get(k);
      if (!g) grupos.set(k, (g = { num: vacio(num) ? null : num, filas: [], cuenta: 0, r: null, fin: null, confirma: false, sinFin: 0, hitos: [] }));
      const estado = iEstado < 0 ? null : f[iEstado];
      const ya = terminado(estado);
      estados.add(tipoDeEstado(estado));
      const r = leeRecibido(f);
      if (!r && iRecibido >= 0 && !vacio(f[iRecibido])) malas++;
      let c = leeCompletado(f);
      if (c && soloSiTermino && !ya) { g.hitos.push({ n: String(estado), f: c }); c = null; }
      const directa = !!c;
      if (!c && (ya || iEstado < 0)) c = leeCierre(f);
      if (r && (!g.r || r.ms < g.r.ms)) g.r = r;
      if (c && (!g.fin || c.ms > g.fin.ms)) { g.fin = c; g.ref = f; g.confirma = confirma && directa; }
      if (!c) g.sinFin++;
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
    for (const g of grupos.values()) {
      for (const x of [g.r, g.fin]) if (x && x.ms <= ahora + DIA && (!corte || x.ms > corte.ms)) corte = x;
    }
    corte = corte || { ms: ahora, hora: true };

    // --- una línea por solicitud
    const juntar = (fs, i, c) => {
      if (fs.length === 1) return fs[0][i];
      const u = [...new Set(fs.map(f => f[i]).filter(v => !vacio(v)))];
      if (u.length <= 1) return u.length ? u[0] : null;
      return u.map(v => { const x = esFechaTipo(c) && leerFecha(v, c.tipo); return x ? decir(x) : String(v); }).join(' | ');
    };
    const todas = cols.concat(...hijas.map(h => h.cols));
    const comentarios = sel.comentarios.filter(c => lugar(c) >= 0).concat(...hijas.map(h => h.cols.filter(esComentario)));
    const motivos = [sel.motivo].filter(c => lugar(c) >= 0).concat(...hijas.map(h => h.cols.filter(esMotivo)));
    const donde = l => l.map(c => ({ col: etiqueta(c, tabla), i: todas.findIndex(x => clave(x) === clave(c)) }));
    const dComentarios = donde(comentarios);
    const dMotivos = donde(motivos);

    const lista = [];
    for (const [k, g] of grupos) {
      const s = { num: g.num, recibido: g.r, fin: g.fin, corte, filas: g.cuenta, varias: g.filas.length > 1 };
      s.valores = cols.map((c, i) => juntar(g.filas, i, c));
      hijas.forEach((h, n) => {
        const fs = h.filas.get(k) || [];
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
      const llenos = l => l.map(d => ({ col: d.col, v: s.valores[d.i] })).filter(t => !vacio(t.v));
      s.comentarios = llenos(dComentarios);
      s.motivos = llenos(dMotivos);

      const hasta = s.fin || (sinTerminar(s) ? corte : null);
      s.m = !s.recibido ? { res: REVISAR } : !hasta ? { res: NOSE } : medir(s.recibido, hasta);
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
            : s.m.exacto ? 'Exacta' : 'Sin hora: entre ' + horas(s.m.min) + ' y ' + horas(s.m.max) + ' h';
      if (s.fin && g.sinFin && !soloSiTermino) s.precision += '; ' + g.sinFin + ' fila(s) sin completar';
      s.x = s.m.res === SI ? explicar(s) : null;
      lista.push(s);
    }
    lista.sort((a, b) => (b.recibido ? b.recibido.ms : 0) - (a.recibido ? a.recibido.ms : 0));
    return { lista, corte, malas, cols: todas, comentarios, motivos };
  }

  // =====================================================================
  // 10. Excel (.xlsx) armado en el navegador
  // =====================================================================
  const E = { normal: 0, encabezado: 1, titulo: 2, sub: 3, fechaHora: 4, fecha: 5, horas: 6, entero: 7, pct: 8, si: 9, no: 10, duda: 11, texto: 12, seccion: 13, largo: 14, corte: 15, codigo: 16, encNumero: 17, encTexto: 18, izquierda: 19, sangria: 20, fuerte: 21, fuerteNumero: 22 };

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
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="23">'
    + [
      [0, 0, 0, 0], [0, 1, 2, 0, 'horizontal="left" vertical="center" wrapText="1"'], [0, 2, 0, 0], [0, 3, 0, 0],
      [164, 0, 0, 0, 'horizontal="left"'], [165, 0, 0, 0, 'horizontal="left"'], [166, 0, 0, 0], [3, 0, 0, 0], [167, 0, 0, 0],
      ...[3, 4, 5].map(relleno => [0, 0, relleno, 0, 'horizontal="center"']), [49, 0, 0, 0], [0, 4, 0, 1], [0, 0, 0, 0, 'vertical="top" wrapText="1"'],
      [164, 0, 0, 0, 'horizontal="right"'], [168, 0, 0, 0, 'horizontal="left"'],
      [0, 1, 2, 0, 'horizontal="right" vertical="center" wrapText="1"'], [0, 1, 2, 0, 'horizontal="left" vertical="center" indent="1"'],
      [0, 0, 0, 0, 'horizontal="left"'], [0, 0, 0, 0, 'horizontal="left" indent="1"'], [0, 4, 0, 0], [3, 4, 0, 0],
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
    let t = String(o.v);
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
      + '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup orientation="landscape" fitToHeight="0"/></worksheet>';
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
    // [título, ancho, celda(solicitud, fila), ¿se quita si no trae nada?]
    const base = [
      ['Work request', 16, s => (sel.numero ? celdaDe(s.num, sel.numero) : null)],
      ['Recibido', 20, s => celdaFecha(s.recibido)],
      ['Completado', 20, s => celdaFecha(s.fin)],
      ['Horas', 10, (s, n) => (medible(s) && s.m.exacto ? { f: '(' + celdaFin(s, n) + '-B' + n + ')*24', v: (serie(hasta(s).ms) - serie(s.recibido.ms)) * 24, e: E.horas } : null)],
      ['Días', 8, (s, n) => (medible(s) ? { f: 'INT(' + celdaFin(s, n) + ')-INT(B' + n + ')', v: Math.floor(serie(hasta(s).ms)) - Math.floor(serie(s.recibido.ms)), e: E.entero } : null)],
      ['¿Pasó de 24 h?', 17, s => ({ v: s.m.res, e: colorDe(s.m.res) })],
      ['Situación', 32, s => s.situacion],
      ['Motivo', 38, s => s.x && s.x.motivo],
      ['Origen del motivo', 32, s => s.x && s.x.origen],
      ['Evidencia', 80, s => s.x && s.x.evidencia],
      ['Mayor espera entre fechas', 80, s => s.espera && s.espera.texto, true],
      ['Horas sin sáb. y dom.', 13, s => (s.habiles !== null ? { v: Math.round(s.habiles / HORA * 100) / 100, e: E.horas } : null), true],
      ['Precisión', 32, s => s.precision],
    ].filter(c => !c[3] || lista.some(s => c[2](s, 2) !== null));
    const conFilas = lista.some(s => s.filas > 1) ? [['Filas en el origen', 10, s => ({ v: s.filas, e: E.entero })]] : [];
    const PASO = 5, SITUACION = 6, MOTIVO = 7, ORIG = 8;
    const encabezado = l => l.map(v => ({ v, e: E.encabezado }));
    const ancho = i => {
      let n = 0;
      for (let k = 0; k < lista.length && k < 200; k++) { const v = lista[k].valores[i]; if (!vacio(v)) n = Math.max(n, esFechaTipo(cols[i]) ? 18 : String(v).length); }
      return Math.min(50, Math.max(11, n + 2, Math.min(24, cols[i].c.length + 3)));
    };

    // Columnas del modelo que ya salen al principio no se repiten.
    const usadas = new Set([sel.numero].filter(Boolean).map(clave));
    const resto = cols.map((c, i) => i).filter(i => !usadas.has(clave(cols[i])) && lista.some(s => !vacio(s.valores[i])));
    const lugar = c => { const s = norm(c.c); return /\b(county|district|route|rte|road|street|location|intersect\w*|mile\w*|address|section|city|shop|crew)\b/.test(s); };
    const claves = new Set([sel.estado, sel.distrito, sel.condado, ...an.motivos, ...an.comentarios].filter(Boolean).map(clave));
    const cortas = resto.filter(i => claves.has(clave(cols[i]))).concat(resto.filter(i => !claves.has(clave(cols[i])) && lugar(cols[i])).slice(0, 8));

    const hoja = (nombre, solicitudes, fijas, extra) => ({
      nombre, fijas: true, anchos: [...fijas.map(c => c[1]), ...extra.map(ancho)],
      filas: [[...fijas.map(c => ({ v: c[0], e: /^(Horas|Días|Filas)/.test(c[0]) ? E.encNumero : E.encabezado })), ...encabezado(extra.map(i => etiqueta(cols[i], tabla)))],
        ...solicitudes.map(s => n => [...fijas.map(c => c[2](s, n)), ...extra.map(i => celdaDe(s.valores[i], cols[i]))])],
    });
    const duracion = s => hasta(s).ms - s.recibido.ms;
    const pasadas = lista.filter(s => s.m.res === SI).sort((a, b) => duracion(b) - duracion(a));
    const fijas = base.concat(conFilas);
    const todos = hoja('Todos', lista, fijas, resto);
    const tarde = hoja('Más de 24 horas', pasadas, base, cortas);

    // --- Resumen: todo son fórmulas sobre la hoja "Todos"
    const n = lista.length + 1;
    const rango = k => 'Todos!$' + letra(k) + '$2:$' + letra(k) + '$' + n;
    const cuenta = f => lista.reduce((t, s) => t + (f(s) ? 1 : 0), 0);
    const R = [];
    const total = cuenta(s => s.m.res === SI);
    const bajo = cuenta(s => s.m.res === NO);
    R.push([{ v: 'Potholes: del recibido al completado', e: E.titulo }]);
    R.push([{ v: info.titulo, e: E.sub }]);
    R.push([]);
    R.push(['Los datos llegan hasta', { v: serie(corte.ms), e: E.corte }]);
    R.push(['Work requests de potholes', { f: 'ROWS(' + rango(0) + ')', v: lista.length, e: E.entero }]);
    R.push([{ v: 'Pasaron de 24 horas', e: E.fuerte }, { f: 'COUNTIF(' + rango(PASO) + ',"' + SI + '")', v: total, e: E.fuerteNumero }]);
    R.push(['24 horas o menos', { f: 'COUNTIF(' + rango(PASO) + ',"' + NO + '")', v: bajo, e: E.entero }]);
    R.push(['No se puede saber (falta la hora o una fecha)', { f: 'COUNTIF(' + rango(PASO) + ',"' + NOSE + '")', v: cuenta(s => s.m.res === NOSE), e: E.entero }]);
    R.push(['Revisar fechas (falta el recibido o están al revés)', { f: 'COUNTIF(' + rango(PASO) + ',"' + REVISAR + '")', v: cuenta(s => s.m.res === REVISAR), e: E.entero }]);
    R.push(['% que pasó de 24 horas, de los que se pueden medir', { f: 'IF(B6+B7=0,"",B6/(B6+B7))', v: total + bajo ? total / (total + bajo) : '', e: E.pct }]);

    const tablaPor = (titulo, valores, k, tomar) => {
      R.push([]);
      R.push([titulo, 'Pasó de 24 h', '24 h o menos', 'No se puede saber', 'Revisar fechas', 'Total', '% que pasó'].map((v, i) => ({ v, e: i ? E.encNumero : E.encabezado })));
      for (const v of valores) {
        const f = R.length + 1;
        const criterio = vacio(v) ? '""' : '$A' + f;
        const mios = lista.filter(s => { const x = tomar(s); return vacio(v) ? vacio(x) : String(x).toLowerCase() === String(v).toLowerCase(); });
        const c = [SI, NO, NOSE, REVISAR].map((res, j) => ({
          f: 'COUNTIFS(' + rango(k) + ',' + criterio + ',' + rango(PASO) + ',"' + res + '")', v: mios.filter(s => s.m.res === res).length, e: E.entero,
        }));
        R.push([{ v: vacio(v) ? '(vacío)' : v, e: E.izquierda }, ...c, { f: 'SUM(B' + f + ':E' + f + ')', v: mios.length, e: E.entero },
          { f: 'IF(B' + f + '+C' + f + '=0,"",B' + f + '/(B' + f + '+C' + f + '))', v: c[0].v + c[1].v ? c[0].v / (c[0].v + c[1].v) : '', e: E.pct }]);
      }
    };
    const distintos = tomar => {
      const m = new Map();
      for (const s of lista) {
        const v = tomar(s);
        const k = vacio(v) ? '' : String(v).toLowerCase();
        const x = m.get(k) || { v: vacio(v) ? null : v, si: 0, t: 0 };
        x.t++; if (s.m.res === SI) x.si++;
        m.set(k, x);
      }
      return [...m.values()].sort((a, b) => b.si - a.si || b.t - a.t).map(x => x.v);
    };
    tablaPor('Por situación', distintos(s => s.situacion), SITUACION, s => s.situacion);

    R.push([]);
    R.push(['Por qué pasaron de 24 horas', 'Work requests', '% del total', 'Origen del motivo'].map((v, i) => ({ v, e: [E.encabezado, E.encNumero, E.encNumero, E.encTexto][i] })));
    const motivos = new Map();
    pasadas.forEach(s => { const k = s.x.motivo + '\u0001' + s.x.origen; motivos.set(k, (motivos.get(k) || 0) + 1); });
    const ordenados = [...motivos].sort((a, b) => b[1] - a[1]);
    if (!ordenados.length) R.push(['Ninguna pasó de 24 horas']);
    for (const [k, c] of ordenados.slice(0, 40)) {
      const [motivo, origen] = k.split('\u0001');
      const f = R.length + 1;
      R.push([motivo, { f: 'SUMPRODUCT((' + rango(MOTIVO) + '=$A' + f + ')*(' + rango(ORIG) + '=$D' + f + '))', v: c, e: E.entero }, { f: 'IF($B$6=0,"",B' + f + '/$B$6)', v: c / total, e: E.pct }, { v: origen, e: E.sangria }]);
    }
    if (ordenados.length > 40) R.push(['(y ' + (ordenados.length - 40) + ' motivos más en la hoja "Más de 24 horas")']);

    for (const [titulo, c] of [['Por distrito', sel.distrito], ['Por condado', sel.condado]]) {
      const i = c ? cols.findIndex(x => clave(x) === clave(c)) : -1;
      const k = resto.indexOf(i);
      if (k < 0) continue;
      const valores = distintos(s => s.valores[i]);
      if (valores.length <= 120) tablaPor(titulo, valores, fijas.length + k, s => s.valores[i]);
    }
    const resumen = { nombre: 'Resumen', cuadricula: false, anchos: [66, 20, 15, 32, 15, 12, 12], filas: R };

    const hojas = [resumen, tarde, todos];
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
  // 11. Extraer
  // =====================================================================
  function elegirColumnas(m, op, sel) {
    const principales = [sel.numero, op.col, sel.recibido, sel.completado, sel.cierre, sel.horaRecibido, sel.horaCompletado, sel.estado, sel.distrito, sel.condado, sel.motivo, ...sel.comentarios].filter(Boolean);
    const vistas = new Set();
    const unica = c => !vistas.has(clave(c)) && vistas.add(clave(c));
    const base = principales.filter(unica);
    const contacto = op.rec.campos.filter(c => esContacto(c) && !vistas.has(clave(c)));
    const otras = op.rec.campos.filter(c => !esContacto(c) && c.tipo <= 9 && !(c.t !== op.tabla && esTablaDeFechas(c.t)));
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
      const esEstado = c => ptsEstado(m, c, t.n) > 0;
      const cols = t.cols.filter(c => visible(m, c) && !esContacto(c) && (esComentario(c) || esMotivo(c) || esEstado(c) || esPaso(c, t.n))).slice(0, 14);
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
    const an = analizar(cols, filas, sel, op.tabla, ahora, hijas);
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
      ['Recibido', nombre(sel.recibido) + (sel.horaRecibido ? ' + ' + nombre(sel.horaRecibido) : '')],
      ['Completado', nombre(sel.completado) + (sel.horaCompletado ? ' + ' + nombre(sel.horaCompletado) : '') + (!dependeDelEstado(sel.completado) ? '' : sel.estado ? ' (solo cuando el estado dice completado, cerrado o cancelado)' : ' (OJO: es la fecha del último cambio de estado y no hay columna de estado; puede incluir work requests que siguen abiertos)')],
      ['Cierre, si no hay completado', nombre(sel.cierre)],
      ['Estado', nombre(sel.estado)],
      ['Comentarios revisados', an.comentarios.map(nombre).join(', ') || '(ninguno)'],
      ['Motivo registrado', an.motivos.map(nombre).join(', ') || '(ninguno)'],
      ['Cómo leerlo'],
      ['Una línea por work request', 'Si un work request sale en varias filas se usa el recibido más antiguo y el completado más reciente. Las filas originales están en su propia hoja.'],
      ['Horas', 'Completado menos recibido, corridas: cuentan noches, fines de semana y feriados. "Pasó" quiere decir más de ' + CFG.limite + ' horas exactas.'],
      ['Cuando falta la hora', 'Una fecha guardada a las 12:00 AM exactas se trata como "sin hora". Con solo fechas: mismo día = No, dos días o más = Sí, y al día siguiente = No se puede saber.'],
      ['Work requests sin completar', 'Se miden hasta la fecha más reciente que aparece en los datos: ' + decir(an.corte) + '.'],
      ['Motivo', 'Se busca en este orden: motivo registrado, palabras en los comentarios, y lo que muestran las fechas (cerrado sin reparación, sigue abierto, fin de semana, mayor espera). Si no hay nada, dice "Sin motivo en los datos". No se inventa ninguno.'],
      ['Antes de usar un motivo', 'Lee la columna Evidencia. Los motivos de comentarios se reconocen por palabras y pueden fallar.'],
      ['Cerrado no es reparado', 'Si el sistema usa "Completed" y también "Closed", y un "Closed" no trae fecha de completado, se marca "' + CERRADO + '": el dato no confirma que se haya tapado.'],
      ['Cambio de hora', 'En los dos fines de semana del cambio de horario las horas pueden variar por 1.'],
    ];
    if (agregadas) notas.push(['Work requests sin ' + op.tabla, cifra(agregadas) + ' work requests no tienen registro en esa tabla. Se agregaron para que no falte ninguno.']);
    if (hijas.length) notas.push(['Detalles de otras tablas', hijas.map(h => h.tabla + ': ' + h.cols.map(c => c.c).join(', ')).join(' / ')]);
    if (fuera.length) notas.push(['Tablas que no se revisaron', fuera.join(' / ')]);
    if (an.malas) notas.push(['Fechas que no se entendieron', cifra(an.malas) + ' filas tienen algo escrito en Recibido que no es una fecha.']);
    if (el.contacto.length) notas.push(['Columnas que no se bajaron', 'Datos de contacto de quien reportó: ' + el.contacto.map(c => c.c).join(', ')]);
    if (recortada) notas.push(['Columnas extra', 'No se pudieron leer las demás columnas. ' + recortada]);
    else if (el.fuera.length) notas.push(['Columnas que no cupieron', el.fuera.map(nombre).join(', ')]);

    ui.avance('Armando el Excel\u2026');
    await pausa(30);
    const hojas = armarHojas(an, { cols, sel, tabla: op.tabla, titulo: (m.titulo || 'Power BI') + ' \u00b7 extraído ' + decir({ ms: ahora, hora: true }), notas, filas });
    const grande = hojas.find(h => h.filas.length > 1048576);
    if (grande) throw falla('muchas filas', 'Son más filas de las que caben en Excel. Usa un rango de fechas.');
    const blob = await libro(hojas);
    return { an, blob, completo, leidas, esperadas, archivo: 'potholes_' + new Date(ahora).toISOString().slice(0, 10) + '.xlsx' };
  }

  // =====================================================================
  // 12. Panel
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
      th { font-weight: 600; color: #555 } td.n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap }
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

    const comentarios = crear('div', { className: 'lista' }, ...textos.map(c => {
      const x = crear('input', { type: 'checkbox', checked: sel.comentarios.some(y => clave(y) === clave(c)), onchange: () => {
        sel.comentarios = x.checked ? sel.comentarios.concat(c) : sel.comentarios.filter(y => clave(y) !== clave(c));
      } });
      return crear('label', {}, x, etiqueta(c, opcion.tabla));
    }));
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
        crear('div', { className: 'dos' },
          campo('Hora de recibido, si va aparte', lista(r.campos, sel.horaRecibido, '(ninguna)', cambiar('horaRecibido'))),
          campo('Hora de completado, si va aparte', lista(r.campos, sel.horaCompletado, '(ninguna)', cambiar('horaCompletado')))),
        campo('Estado', lista(textos, sel.estado, '(ninguno)', cambiar('estado'))),
        campo('Fecha de cierre, si no hay completado', lista(fechas, sel.cierre, '(ninguna)', cambiar('cierre'))),
        campo('Motivo de la demora, si existe la columna', lista(textos, sel.motivo, '(ninguno)', cambiar('motivo'))),
        crear('label', {}, 'Comentarios donde buscar el motivo'), comentarios,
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
      horaRecibido: null, horaCompletado: null,
      numero: primero(r.numero), estado: primero(r.estado),
      distrito: primero(r.distrito), condado: primero(r.condado),
      motivo: r.motivo[0] || null, comentarios: r.comentarios.slice(0, 8),
    };
  }

  // Lee unas filas reales para escoger entre columnas parecidas: gana la que trae hora.
  async function afinar(m, op) {
    const s = sugerir(op);
    const r = op.rec;
    const R = r.recibido.slice(0, 5);
    const C = r.completado.slice(0, 6);
    const hora = (c, re1) => { const n = norm(c.c); return /\b(time|tm|hora|hour)\b/.test(n) && !/\b(days?|total|zone|to|labor|travel)\b/.test(n) && re1.some(x => x.test(n)); };
    const hR = r.campos.filter(c => hora(c, [RE.recibe, RE.pide, RE.entra])).slice(0, 3);
    const hC = r.campos.filter(c => hora(c, [RE.completa, RE.cierra])).slice(0, 3);
    const propios = r.numero.filter(x => x.c.t === op.tabla).slice(0, 4);
    const contar = paraContar(m, op.tabla, r);
    const vistas = new Set();
    const cols = [...propios.slice(0, 1).map(x => x.c), ...R.map(x => x.c), ...C.map(x => x.c), ...hR, ...hC, s.estado]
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
    [sel.numero, sel.recibido, sel.completado, sel.horaRecibido, sel.horaCompletado, sel.estado].forEach(meter);
    try {
      const med = [{ campo: paraContar(m, opcion.tabla, opcion.rec), fn: DISTINTOS }];
      const pedir = orden => consultar(m, { cols, med, filtros: filtroDe(opcion), cuantas: 300, orden });
      const r = await pedir(esFechaTipo(sel.recibido) ? sel.recibido : null);
      if (mio !== turno) return;
      const en = c => cols.findIndex(x => c && clave(x) === clave(c));
      const lee = (f, c, h) => (c ? fechaHora(f[en(c)], c.tipo, h ? f[en(h)] : null, h && h.tipo) : null);
      const porEstado = dependeDelEstado(sel.completado);
      const abierta = f => porEstado && sel.estado && !terminado(f[en(sel.estado)]);
      const filas = r.filas.map(f => ({
        n: sel.numero ? f[en(sel.numero)] : '',
        r: lee(f, sel.recibido, sel.horaRecibido),
        c: abierta(f) ? null : lee(f, sel.completado, sel.horaCompletado),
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
      const linea = (t, n) => crear('tr', {}, crear('td', { textContent: t }), crear('td', { className: 'n', textContent: cifra(n) }));
      const motivos = new Map();
      l.forEach(s => { if (s.x) motivos.set(s.x.motivo, (motivos.get(s.x.motivo) || 0) + 1); });
      const top = [...motivos].sort((a, b) => b[1] - a[1]).slice(0, 5);
      resultado.replaceChildren(
        crear('table', { className: 'cuentas' }, linea('Work requests de potholes', l.length), linea('Pasaron de 24 horas', c(SI)), abiertas ? linea('\u2003de ellos, sin completar', abiertas) : null, linea('24 horas o menos', c(NO)),
          linea('No se puede saber', c(NOSE)), c(REVISAR) ? linea('Revisar fechas', c(REVISAR)) : null),
        ...(top.length ? [crear('p', { className: 'nota', textContent: 'Motivos más comunes de los que pasaron:' }), crear('table', { className: 'motivos' }, ...top.map(([t, n]) => linea(t, n)))] : []),
        enlace);
      resultado.hidden = false;
      ui.decir('Listo: ' + r.archivo + ' está en tus descargas.'
        + (r.completo ? '' : '\nOJO: solo pude leer ' + cifra(r.leidas) + ' de ' + cifra(r.esperadas) + ' filas. Prueba con un rango de fechas.'));
      anotar('listo: ' + r.leidas + ' de ' + r.esperadas + ' filas');
      setTimeout(() => URL.revokeObjectURL(url), 30 * 60000);
    } catch (e) { fallar(e); }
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
    pruebas: { norm, leerFecha, leerHora, medir, finDeSemana, motivoEnComentario, tipoDeEstado, bit, decodificar, CFG },
  };

  ui.pedirClic(/powerbi/i.test(location.hostname) || window.powerBIAccessToken
    ? 'Listo para empezar. Haz clic en cualquier filtro del reporte, o cambia de página dentro del reporte. Si no pasa nada, prueba con otro filtro.'
    : 'Esta página no parece un reporte de Power BI. Abre el reporte y pega el script ahí.');
})();
