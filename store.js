// Historial de conversaciones para el panel y el MCP.
// Con DATABASE_URL (Postgres de Railway) se guarda de forma permanente;
// sin ella se usa memoria (sirve para pruebas, se borra al reiniciar).
const { EventEmitter } = require("events");

const eventos = new EventEmitter();
eventos.setMaxListeners(100);

const VENTANA_24H = 24 * 60 * 60;
const ahora = () => Math.floor(Date.now() / 1000);

/* ------------------------------------------------------------------ */
/*  Extraer texto legible de los mensajes                              */
/* ------------------------------------------------------------------ */

// Mensaje que llega del cliente (o eco de lo que escribiste en el celular)
function textoEntrante(m) {
  switch (m.type) {
    case "text": return m.text?.body || "";
    case "interactive": {
      const r = m.interactive?.button_reply || m.interactive?.list_reply;
      return r ? `🔘 ${r.title}` : "[respuesta interactiva]";
    }
    case "button": return `🔘 ${m.button?.text || ""}`;
    case "image": return `[imagen]${m.image?.caption ? " " + m.image.caption : ""}`;
    case "video": return `[video]${m.video?.caption ? " " + m.video.caption : ""}`;
    case "document": return `[documento] ${m.document?.filename || m.document?.caption || ""}`.trim();
    case "audio": return "[audio]";
    case "sticker": return "[sticker]";
    case "location": return `[ubicación] ${m.location?.name || ""} ${m.location?.latitude},${m.location?.longitude}`.trim();
    case "contacts": return "[contacto]";
    case "reaction": return `[reacción] ${m.reaction?.emoji || ""}`.trim();
    default: return `[${m.type || "mensaje"}]`;
  }
}

// Mensaje que envía el bot (payload de la Cloud API)
function textoSaliente(p) {
  switch (p.type) {
    case "text": return p.text?.body || "";
    case "image": return `[imagen]${p.image?.caption ? " " + p.image.caption : ""}`;
    case "video": return `[video]${p.video?.caption ? " " + p.video.caption : ""}`;
    case "document": return `[documento] ${p.document?.filename || ""}`.trim();
    case "template": return `[plantilla] ${p.template?.name || ""}`;
    case "interactive": {
      const i = p.interactive || {};
      const partes = [i.header?.text, i.body?.text].filter(Boolean);
      const botones = (i.action?.buttons || []).map((b) => b.reply?.title).filter(Boolean);
      if (botones.length) partes.push(botones.map((t) => `[${t}]`).join(" "));
      if (i.action?.sections) {
        const filas = i.action.sections.flatMap((s) => s.rows || []).map((r) => r.title);
        partes.push(`📋 ${i.action.button || "Lista"}: ${filas.join(", ")}`);
      }
      return partes.join("\n");
    }
    default: return `[${p.type || "mensaje"}]`;
  }
}

/* ------------------------------------------------------------------ */
/*  Backend: Postgres                                                  */
/* ------------------------------------------------------------------ */

function crearPostgres(url) {
  const { Pool } = require("pg");
  const local = /localhost|127\.0\.0\.1|\.railway\.internal/.test(url);
  const pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false } });
  // Si Postgres se reinicia, las conexiones inactivas fallan: lo registramos sin tumbar el bot
  pool.on("error", (e) => console.error("Postgres (conexión inactiva):", e.message));
  const q = (sql, params) => pool.query(sql, params).then((r) => r.rows);

  return {
    tipo: "postgres",
    async init() {
      await q(`
        CREATE TABLE IF NOT EXISTS wa_contactos (
          wa_id TEXT PRIMARY KEY,
          nombre TEXT,
          phone_id TEXT,
          ultimo_ts BIGINT DEFAULT 0,
          ultimo_texto TEXT,
          ultimo_entrante_ts BIGINT DEFAULT 0,
          pendiente_asesor BOOLEAN DEFAULT FALSE,
          motivo_asesor TEXT
        );
        CREATE TABLE IF NOT EXISTS wa_mensajes (
          id TEXT PRIMARY KEY,
          wa_id TEXT NOT NULL,
          direccion TEXT NOT NULL,
          origen TEXT NOT NULL,
          tipo TEXT,
          texto TEXT,
          ts BIGINT NOT NULL,
          estado TEXT,
          orden BIGSERIAL
        );
        CREATE INDEX IF NOT EXISTS wa_mensajes_contacto_ts ON wa_mensajes (wa_id, ts);
        ALTER TABLE wa_contactos ADD COLUMN IF NOT EXISTS etiquetas TEXT[] NOT NULL DEFAULT '{}';
        CREATE INDEX IF NOT EXISTS wa_contactos_etiquetas ON wa_contactos USING GIN (etiquetas);
        ALTER TABLE wa_contactos ADD COLUMN IF NOT EXISTS bot_pausado BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE wa_mensajes ADD COLUMN IF NOT EXISTS asesor TEXT;
        ALTER TABLE wa_contactos ADD COLUMN IF NOT EXISTS seguimiento_ts BIGINT NOT NULL DEFAULT 0;`);
    },
    async guardarMensaje(m) {
      const rows = await q(
        `INSERT INTO wa_mensajes (id, wa_id, direccion, origen, tipo, texto, ts, estado, asesor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [m.id, m.wa_id, m.direccion, m.origen, m.tipo, m.texto, m.ts, m.estado || null, m.asesor || null]
      );
      return rows.length > 0;
    },
    async actualizarEstado(id, estado) {
      const rows = await q(`UPDATE wa_mensajes SET estado = $2 WHERE id = $1 RETURNING *`, [id, estado]);
      return rows[0] || null;
    },
    async tocarContacto(c) {
      const rows = await q(
        `INSERT INTO wa_contactos (wa_id, nombre, phone_id, ultimo_ts, ultimo_texto, ultimo_entrante_ts)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (wa_id) DO UPDATE SET
           nombre = COALESCE(EXCLUDED.nombre, wa_contactos.nombre),
           phone_id = COALESCE(EXCLUDED.phone_id, wa_contactos.phone_id),
           ultimo_texto = CASE WHEN EXCLUDED.ultimo_ts >= wa_contactos.ultimo_ts THEN EXCLUDED.ultimo_texto ELSE wa_contactos.ultimo_texto END,
           ultimo_ts = GREATEST(wa_contactos.ultimo_ts, EXCLUDED.ultimo_ts),
           ultimo_entrante_ts = GREATEST(wa_contactos.ultimo_entrante_ts, EXCLUDED.ultimo_entrante_ts)
         RETURNING *`,
        [c.wa_id, c.nombre || null, c.phone_id || null, c.ts, c.texto, c.entrante ? c.ts : 0]
      );
      return rows[0];
    },
    async marcarAsesor(wa_id, pendiente, motivo) {
      const rows = await q(
        `INSERT INTO wa_contactos (wa_id, pendiente_asesor, motivo_asesor) VALUES ($1,$2,$3)
         ON CONFLICT (wa_id) DO UPDATE SET pendiente_asesor = $2, motivo_asesor = $3 RETURNING *`,
        [wa_id, pendiente, pendiente ? motivo || null : null]
      );
      return rows[0];
    },
    async ponerEtiquetas(wa_id, etiquetas) {
      const rows = await q(
        `INSERT INTO wa_contactos (wa_id, etiquetas) VALUES ($1,$2)
         ON CONFLICT (wa_id) DO UPDATE SET etiquetas = $2 RETURNING *`,
        [wa_id, etiquetas]
      );
      return rows[0];
    },
    async pausarBot(wa_id, pausado) {
      const rows = await q(
        `INSERT INTO wa_contactos (wa_id, bot_pausado) VALUES ($1,$2)
         ON CONFLICT (wa_id) DO UPDATE SET bot_pausado = $2 RETURNING *`,
        [wa_id, pausado]
      );
      return rows[0];
    },
    // Clientes con el bot activo cuyo último mensaje fue entre "desde" y "hasta" y sin seguimiento reciente
    candidatosSeguimiento: ({ desde, hasta, noAntesDe }) =>
      q(`SELECT * FROM wa_contactos
         WHERE NOT bot_pausado AND ultimo_entrante_ts BETWEEN $1 AND $2 AND seguimiento_ts < $3
         ORDER BY ultimo_entrante_ts LIMIT 50`, [desde, hasta, noAntesDe]),
    // Marca el seguimiento solo si nadie lo marcó antes (evita enviarlo dos veces)
    marcarSeguimiento: (wa_id, ts, noAntesDe) =>
      q(`UPDATE wa_contactos SET seguimiento_ts = $2 WHERE wa_id = $1 AND seguimiento_ts < $3 RETURNING *`,
        [wa_id, ts, noAntesDe]).then((r) => r[0] || null),
    listarEtiquetas: () =>
      q(`SELECT e AS nombre, COUNT(*)::int AS clientes FROM wa_contactos, unnest(etiquetas) AS e
         GROUP BY e ORDER BY clientes DESC, e`),
    contacto: (wa_id) => q(`SELECT * FROM wa_contactos WHERE wa_id = $1`, [wa_id]).then((r) => r[0] || null),
    listarContactos({ buscar, pendientes, humano, etiqueta, limite = 50, recientes = false } = {}) {
      const cond = [];
      const params = [];
      if (buscar) { params.push(`%${buscar}%`); cond.push(`(nombre ILIKE $${params.length} OR wa_id LIKE $${params.length})`); }
      if (pendientes) cond.push(`pendiente_asesor`);
      if (humano) cond.push(`bot_pausado`);
      if (etiqueta) { params.push(etiqueta); cond.push(`$${params.length} = ANY(etiquetas)`); }
      params.push(limite);
      return q(
        `SELECT * FROM wa_contactos ${cond.length ? "WHERE " + cond.join(" AND ") : ""}
         ORDER BY ${recientes ? "" : "pendiente_asesor DESC, "}ultimo_ts DESC LIMIT $${params.length}`,
        params
      );
    },
    async mensajes(wa_id, { limite = 50, antes } = {}) {
      const rows = await q(
        `SELECT * FROM wa_mensajes WHERE wa_id = $1 AND ts < $2 ORDER BY ts DESC, orden DESC LIMIT $3`,
        [wa_id, antes || 2 ** 40, limite]
      );
      return rows.reverse();
    },
    buscar: (texto, limite = 30) =>
      q(
        `SELECT m.*, c.nombre FROM wa_mensajes m LEFT JOIN wa_contactos c USING (wa_id)
         WHERE m.texto ILIKE $1 ORDER BY m.ts DESC, m.orden DESC LIMIT $2`,
        [`%${texto}%`, limite]
      ),
  };
}

/* ------------------------------------------------------------------ */
/*  Backend: memoria                                                   */
/* ------------------------------------------------------------------ */

function crearMemoria() {
  const MAX_MENSAJES = 5000;
  const contactos = new Map();
  const mensajes = new Map(); // id -> mensaje (Map conserva el orden de inserción)

  const base = (wa_id) => contactos.get(wa_id) || {
    wa_id, nombre: null, phone_id: null, ultimo_ts: 0, ultimo_texto: null,
    ultimo_entrante_ts: 0, pendiente_asesor: false, motivo_asesor: null, etiquetas: [], bot_pausado: false,
    seguimiento_ts: 0,
  };

  return {
    tipo: "memoria",
    async init() {},
    async guardarMensaje(m) {
      if (mensajes.has(m.id)) return false;
      mensajes.set(m.id, { estado: null, ...m });
      if (mensajes.size > MAX_MENSAJES) mensajes.delete(mensajes.keys().next().value);
      return true;
    },
    async actualizarEstado(id, estado) {
      const m = mensajes.get(id);
      if (!m) return null;
      m.estado = estado;
      return m;
    },
    async tocarContacto(c) {
      const x = base(c.wa_id);
      x.nombre = c.nombre || x.nombre;
      x.phone_id = c.phone_id || x.phone_id;
      if (c.ts >= x.ultimo_ts) { x.ultimo_ts = c.ts; x.ultimo_texto = c.texto; }
      if (c.entrante) x.ultimo_entrante_ts = Math.max(x.ultimo_entrante_ts, c.ts);
      contactos.set(c.wa_id, x);
      return x;
    },
    async marcarAsesor(wa_id, pendiente, motivo) {
      const x = base(wa_id);
      x.pendiente_asesor = pendiente;
      x.motivo_asesor = pendiente ? motivo || null : null;
      contactos.set(wa_id, x);
      return x;
    },
    async ponerEtiquetas(wa_id, etiquetas) {
      const x = base(wa_id);
      x.etiquetas = etiquetas;
      contactos.set(wa_id, x);
      return x;
    },
    async pausarBot(wa_id, pausado) {
      const x = base(wa_id);
      x.bot_pausado = pausado;
      contactos.set(wa_id, x);
      return x;
    },
    async candidatosSeguimiento({ desde, hasta, noAntesDe }) {
      return [...contactos.values()].filter((c) => !c.bot_pausado && c.ultimo_entrante_ts >= desde &&
        c.ultimo_entrante_ts <= hasta && (c.seguimiento_ts || 0) < noAntesDe);
    },
    async marcarSeguimiento(wa_id, ts, noAntesDe) {
      const x = contactos.get(wa_id);
      if (!x || (x.seguimiento_ts || 0) >= noAntesDe) return null;
      x.seguimiento_ts = ts;
      return x;
    },
    async listarEtiquetas() {
      const cuenta = new Map();
      for (const c of contactos.values()) for (const e of c.etiquetas || []) cuenta.set(e, (cuenta.get(e) || 0) + 1);
      return [...cuenta].map(([nombre, clientes]) => ({ nombre, clientes }))
        .sort((a, z) => z.clientes - a.clientes || a.nombre.localeCompare(z.nombre));
    },
    contacto: async (wa_id) => contactos.get(wa_id) || null,
    async listarContactos({ buscar, pendientes, humano, etiqueta, limite = 50, recientes = false } = {}) {
      const b = (buscar || "").toLowerCase();
      return [...contactos.values()]
        .filter((c) => !pendientes || c.pendiente_asesor)
        .filter((c) => !humano || c.bot_pausado)
        .filter((c) => !etiqueta || (c.etiquetas || []).includes(etiqueta))
        .filter((c) => !b || c.wa_id.includes(b) || (c.nombre || "").toLowerCase().includes(b))
        .sort((a, z) => (recientes ? 0 : z.pendiente_asesor - a.pendiente_asesor) || (z.ultimo_ts - a.ultimo_ts))
        .slice(0, limite);
    },
    async mensajes(wa_id, { limite = 50, antes } = {}) {
      return [...mensajes.values()]
        .filter((m) => m.wa_id === wa_id && m.ts < (antes || 2 ** 40))
        .sort((a, z) => a.ts - z.ts)
        .slice(-limite);
    },
    async buscar(texto, limite = 30) {
      const t = texto.toLowerCase();
      return [...mensajes.values()]
        .filter((m) => (m.texto || "").toLowerCase().includes(t))
        .sort((a, z) => z.ts - a.ts)
        .slice(0, limite)
        .map((m) => ({ ...m, nombre: contactos.get(m.wa_id)?.nombre || null }));
    },
  };
}

/* ------------------------------------------------------------------ */
/*  API pública                                                         */
/* ------------------------------------------------------------------ */

// Limpia una lista de etiquetas: sin espacios sobrantes, sin repetidas (sin importar mayúsculas),
// máximo 30 caracteres cada una y 15 por cliente
function normalizarEtiquetas(lista) {
  const vistas = new Set();
  const out = [];
  for (const raw of Array.isArray(lista) ? lista : []) {
    const e = String(raw || "").replace(/\s+/g, " ").trim().slice(0, 30);
    const k = e.toLowerCase();
    if (!e || vistas.has(k)) continue;
    vistas.add(k);
    out.push(e);
  }
  return out.slice(0, 15);
}

const db = process.env.DATABASE_URL ? crearPostgres(process.env.DATABASE_URL) : crearMemoria();
const listo = db.init().then(
  () => console.log(`Historial de mensajes: ${db.tipo === "postgres" ? "Postgres" : "memoria (se borra al reiniciar; agrega DATABASE_URL)"}`),
  (e) => console.error("Error iniciando la base de datos del historial:", e.message)
);

// Ningún error del historial debe tumbar al bot
const seguro = (fn) => async (...args) => {
  try { await listo; return await fn(...args); } catch (e) { console.error("Historial:", e.message); return null; }
};

const registrar = seguro(async ({ id, wa_id, direccion, origen, tipo, texto, ts, estado, nombre, phone_id, asesor }) => {
  if (!id || !wa_id) return;
  ts = Number(ts) || ahora();
  asesor = asesor || null;
  const nuevo = await db.guardarMensaje({ id, wa_id, direccion, origen, tipo, texto, ts, estado, asesor });
  if (!nuevo) return;
  const contacto = await db.tocarContacto({ wa_id, nombre, phone_id, ts, texto, entrante: direccion === "entrante" });
  eventos.emit("mensaje", { id, wa_id, direccion, origen, tipo, texto, ts, estado: estado || null, asesor }, contacto);
});

module.exports = {
  eventos,
  textoEntrante,
  textoSaliente,
  ventanaAbierta: (c) => !!c && ahora() - Number(c.ultimo_entrante_ts || 0) < VENTANA_24H,

  // Mensaje que escribió el cliente
  registrarEntrante: (m, { nombre, phone_id } = {}) =>
    registrar({ id: m.id, wa_id: m.from, direccion: "entrante", origen: "cliente", tipo: m.type, texto: textoEntrante(m), ts: m.timestamp, nombre, phone_id }),

  // Lo que respondiste desde la app WhatsApp Business del celular (coexistencia)
  registrarEco: (m, { phone_id } = {}) =>
    registrar({ id: m.id, wa_id: m.to, direccion: "saliente", origen: "telefono", tipo: m.type, texto: textoEntrante(m), ts: m.timestamp, estado: "sent", phone_id }),

  // Lo que envió el bot, el panel o Claude por la API
  // (asesor: nombre de quien lo envió desde el panel)
  registrarSaliente: (payload, id, origen, phone_id, asesor) =>
    registrar({ id, wa_id: payload.to, direccion: "saliente", origen, tipo: payload.type, texto: textoSaliente(payload), estado: "sent", phone_id, asesor }),

  actualizarEstado: seguro(async (id, estado) => {
    const m = await db.actualizarEstado(id, estado);
    if (m) eventos.emit("estado", { id, wa_id: m.wa_id, estado });
  }),

  marcarAsesor: seguro(async (wa_id, pendiente, motivo) => {
    const c = await db.marcarAsesor(wa_id, pendiente, motivo);
    eventos.emit("contacto", c);
    return c;
  }),

  // Etiquetas tipo CRM: reemplaza las del cliente por la lista dada
  ponerEtiquetas: seguro(async (wa_id, etiquetas) => {
    // Reutiliza la forma ya existente ("cotizado" -> "Cotizado") para no partir una etiqueta en dos
    const existentes = new Map((await db.listarEtiquetas()).map((t) => [t.nombre.toLowerCase(), t.nombre]));
    const limpias = normalizarEtiquetas(etiquetas).map((e) => existentes.get(e.toLowerCase()) || e);
    const c = await db.ponerEtiquetas(wa_id, limpias);
    eventos.emit("contacto", c);
    return c;
  }),
  listarEtiquetas: seguro(() => db.listarEtiquetas()),

  // Modo humano: con el bot detenido para un cliente, sus mensajes se guardan pero el bot no responde
  pausarBot: seguro(async (wa_id, pausado) => {
    const c = await db.pausarBot(wa_id, !!pausado);
    eventos.emit("contacto", c);
    return c;
  }),
  // Si la base falla, devuelve false: es preferible que el bot responda a que se quede mudo
  botPausado: async (wa_id) => !!(await seguro((id) => db.contacto(id))(wa_id))?.bot_pausado,
  normalizarEtiquetas,

  contacto: seguro((wa_id) => db.contacto(wa_id)),
  listarContactos: seguro((opts) => db.listarContactos(opts)),
  mensajes: seguro((wa_id, opts) => db.mensajes(wa_id, opts)),
  candidatosSeguimiento: seguro((opts) => db.candidatosSeguimiento(opts)),
  marcarSeguimiento: seguro((wa_id, ts, noAntesDe) => db.marcarSeguimiento(wa_id, ts, noAntesDe)),
  buscar: seguro((texto, limite) => db.buscar(texto, limite)),
};
