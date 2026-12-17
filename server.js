require("dotenv").config();
const crypto = require("crypto");
const { AsyncLocalStorage } = require("async_hooks");
const express = require("express");
const historial = require("./store");

const {
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  VERIFY_TOKEN,
  APP_SECRET,
  GRAPH_VERSION = "v26.0",
  FB_APP_ID, // ID de tu app de Meta (para el boton de conexion por QR)
  ES_CONFIG_ID, // configuration ID de Embedded Signup
  ADMIN_KEY, // clave para abrir /conectar
  PORT = 3000,
} = process.env;

// Numero que recibio cada mensaje: asi el bot responde desde el numero conectado por QR
// sin guardar nada en disco (si no llega, se usa PHONE_NUMBER_ID de las variables).
const contexto = new AsyncLocalStorage();
const apiUrl = () =>
  `https://graph.facebook.com/${GRAPH_VERSION}/${contexto.getStore()?.phoneId || PHONE_NUMBER_ID}/messages`;

const app = express();

// Guardamos el body crudo para poder validar la firma de Meta
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

/* ------------------------------------------------------------------ */
/*  Envio de mensajes                                                  */
/* ------------------------------------------------------------------ */

// Clientes con usuario de WhatsApp (@usuario) que no comparten su numero llegan con un
// BSUID (ID de Meta, ej. "CO.13491208655302741918") en vez del telefono. Para responderles
// Meta pide el campo "recipient" en lugar de "to".
const esBSUID = (id) => /^[A-Z]{2}\.[A-Za-z0-9.]+$/.test(String(id || ""));
function cuerpoEnvio(payload) {
  const cuerpo = { messaging_product: "whatsapp", ...payload };
  if (esBSUID(payload.to)) {
    delete cuerpo.to;
    cuerpo.recipient = payload.to;
  }
  return cuerpo;
}

// Envia y devuelve { ok, id, error }. Guarda en el historial quien lo envio
// (origen: "bot" por defecto, "panel" o "claude" segun el contexto).
async function sendMessageDetallado(payload) {
  const store = contexto.getStore() || {};
  const pedir = () =>
    fetch(apiUrl(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cuerpoEnvio(payload)),
      signal: AbortSignal.timeout(20000),
    });
  // Si la conexion con Meta se corta (ECONNRESET, "fetch failed") reintentamos:
  // antes el cliente se quedaba sin respuesta.
  let res;
  for (let intento = 1; ; intento++) {
    try {
      res = await pedir();
      if (res.status >= 500 && intento < 3) throw new Error(`Meta respondio ${res.status}`);
      break;
    } catch (e) {
      if (intento >= 3) {
        console.error(`Error de red enviando a ${payload.to} (${intento} intentos):`, e.cause?.code || e.message);
        return { ok: false, error: JSON.stringify({ error: { message: "No se pudo conectar con Meta. Intenta de nuevo." } }) };
      }
      console.warn(`Reintentando envio a ${payload.to} (intento ${intento}):`, e.cause?.code || e.message);
      await new Promise((r) => setTimeout(r, 700 * intento));
    }
  }
  if (!res.ok) {
    const error = await res.text();
    console.error("Error enviando mensaje:", res.status, error);
    return { ok: false, error };
  }
  const data = await res.json().catch(() => ({}));
  const id = data?.messages?.[0]?.id;
  historial.registrarSaliente(payload, id, store.origen || "bot", store.phoneId || PHONE_NUMBER_ID, store.asesor);
  return { ok: true, id };
}

const sendMessage = async (payload) => (await sendMessageDetallado(payload)).ok;

const sendText = (to, text) =>
  sendMessage({ to, type: "text", text: { body: text } });

// WhatsApp descarga el archivo desde el enlace (debe ser publico). Imagen: jpg/png hasta 5 MB.
const sendImage = (to, link, caption) =>
  sendMessage({ to, type: "image", image: { link, ...(caption ? { caption } : {}) } });

// Video: mp4 (H.264 + AAC) de hasta 16 MB
const sendVideo = (to, link, caption) =>
  sendMessage({ to, type: "video", video: { link, ...(caption ? { caption } : {}) } });

const sendVolverMenu = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: "Si quieres consultar otro servicio, toca el botón 👇" },
      action: { buttons: [{ type: "reply", reply: { id: "volver", title: "Otros servicios" } }] },
    },
  });

/* ------------------------------------------------------------------ */
/*  Saludo principal con la lista de servicios                         */
/*  Limites de WhatsApp: cuerpo 1024 caracteres, titulo de fila 24,    */
/*  descripcion de fila 72, texto del boton 20, pie 60.                */
/* ------------------------------------------------------------------ */

const SALUDO = `¡Hola! 👋 Soy Andrea 🙋‍♀️, asesora de Alfa Polarizados.

📍 Estamos ubicados en la Cra. 49 #134A-41 – Barrio Spring, Bogotá.

Estoy lista para ayudarte a elegir el mejor servicio para tu vehículo. 😊

Trabajamos con materiales de alta calidad y procesos profesionales, diseñados para clientes que realmente valoran la calidad y el detalle. 🛡️

💬 Indícame qué servicio deseas:`;

const sendMainMenu = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: SALUDO },
      footer: { text: "Toca el botón para elegir" },
      action: {
        button: "Ver servicios",
        sections: [
          {
            title: "Nuestros servicios",
            rows: [
              {
                id: "servicio_1",
                title: "Polarizado vehicular",
                description: "Polarizado y seguridad vehicular 🚗",
              },
              {
                id: "servicio_2",
                title: "PPF",
                description: "Protección de pintura, Piano Black y partes acrílicas",
              },
              {
                id: "servicio_3",
                title: "Película Antiatraco",
                description: "Mayor seguridad para tus vidrios 🚨",
              },
              {
                id: "servicio_4",
                title: "Arquitectónico",
                description: "Polarizado arquitectónico 🏢",
              },
              {
                id: "servicio_5",
                title: "Detailing Profesional",
                description: "Cuidado y detalle para tu vehículo ✨",
              },
            ],
          },
        ],
      },
    },
  });

// Botones que se envian al final (maximo 3, titulo de hasta 20 caracteres)
const sendFollowUp = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: "¿Qué deseas hacer ahora?" },
      action: {
        buttons: [
          { type: "reply", reply: { id: "asesor", title: "Hablar con asesor" } },
          { type: "reply", reply: { id: "volver", title: "Otros servicios" } },
        ],
      },
    },
  });

/* ------------------------------------------------------------------ */
/*  Servicios                                                          */
/* ------------------------------------------------------------------ */

const NOMBRE_SERVICIO = {
  servicio_1: "Polarizado y seguridad vehicular",
  servicio_2: "PPF (protección de pintura, Piano Black y partes acrílicas)",
  servicio_3: "Película Antiatraco",
  servicio_4: "Polarizado Arquitectónico",
  servicio_5: "Detailing Profesional",
};

// Servicios que preguntan marca y modelo del vehiculo
const SERVICIOS_CON_VEHICULO = new Set(["servicio_1", "servicio_2", "servicio_3", "servicio_5"]);

// Texto de bienvenida de cada servicio (edita a tu gusto)
const descripciones = {
  servicio_1: "🚗 *Polarizado y seguridad vehicular*\n\nTe asesoramos para elegir la película que mejor se adapte a tu vehículo.",
  servicio_2: "🛡️ *PPF: protección de pintura, Piano Black y partes acrílicas*\n\nProtegemos tu vehículo con procesos profesionales.",
  servicio_3: "🚨 *Película Antiatraco*\n\nAumenta la seguridad de los vidrios de tu vehículo.",
  servicio_4: "🏢 *Polarizado Arquitectónico*\n\nTe asesoramos para dar confort y privacidad a tus espacios.",
  servicio_5: "✨ *Detailing Profesional*\n\nCuidado y detalle para que tu vehículo luzca como nuevo.",
};

const MSG_ASESOR =
  "👤 Perfecto, un asesor continuará la conversación contigo en breve. ¡Gracias por tu paciencia! 😊";

/* ------------------------------------------------------------------ */
/*  Planes y videos del servicio 1 (polarizado vehicular)              */
/*  Se envian en el orden de estas listas.                             */
/* ------------------------------------------------------------------ */

const PLANES_POLARIZADO = [
  "https://res.cloudinary.com/ryidlaom/image/upload/v1792779622/WhatsApp_Image_2026-09-22_at_1.54.19_PM.jpg",
  "https://res.cloudinary.com/ryidlaom/image/upload/v1792779621/WhatsApp_Image_2026-09-22_at_1.54.18_PM.jpg",
  "https://res.cloudinary.com/ryidlaom/image/upload/v1792779622/WhatsApp_Image_2026-09-22_at_1.54.21_PM.jpg",
];

// Segundos de espera entre las imagenes de los planes y el mensaje del asesor con los botones
const ESPERA_ANTES_DE_VIDEOS_MS = 5000;

// Segundos de espera entre el mensaje de los videos y la pregunta de que plan le gusto
const ESPERA_PREGUNTA_PLAN_MS = 10000;

// Cada video se envia solo si el cliente toca su boton (titulo del boton: maximo 20 caracteres)
const VIDEOS_POLARIZADO = {
  video_instalacion: {
    boton: "Ver instalación",
    titulo: "Instalación",
    url: "https://res.cloudinary.com/ryidlaom/video/upload/v1792779622/VID-20260818-WA0023.mp4",
  },
  video_visibilidad: {
    boton: "Ver visibilidad",
    titulo: "Visibilidad",
    url: "https://res.cloudinary.com/ryidlaom/video/upload/v1792779622/VID-20260818-WA0022.mp4",
  },
  video_prueba: {
    boton: "Prueba de seguridad",
    titulo: "Prueba de seguridad",
    url: "https://res.cloudinary.com/ryidlaom/video/upload/v1792779622/VID-20260819-WA0011.mp4",
  },
};

// Botones con los videos que el cliente aun no ha visto (maximo 3 botones)
const sendVideoMenu = (to, vistos, texto) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: texto },
      action: {
        buttons: Object.entries(VIDEOS_POLARIZADO)
          .filter(([id]) => !vistos.includes(id))
          .slice(0, 3)
          .map(([id, v]) => ({ type: "reply", reply: { id, title: v.boton } })),
      },
    },
  });

// Envia los planes y ofrece los videos; el asesor toma la conversacion desde aqui
async function enviarPlanesPolarizado(from, vehiculo) {
  await sendText(from, "📋 Estos son nuestros *3 planes de polarizado*. Mira las opciones 👇");
  for (const url of PLANES_POLARIZADO) await sendImage(from, url);

  console.log(`ASESOR: cliente ${from} vio los planes de polarizado (${vehiculo}), pasa a asesor`);

  // Pausa para que el cliente alcance a ver los planes antes de mostrar el aviso y los botones
  await new Promise((resolve) => setTimeout(resolve, ESPERA_ANTES_DE_VIDEOS_MS));

  await sendVideoMenu(
    from,
    [],
    "👤 Un asesor te escribirá en breve para ayudarte a elegir el plan ideal para tu vehículo. Si tienes alguna pregunta, escríbela aquí.\n\n🎥 Mientras tanto, ¿quieres ver algún video?"
  );

  // Pasados unos segundos, preguntamos cual plan le gusto
  await new Promise((resolve) => setTimeout(resolve, ESPERA_PREGUNTA_PLAN_MS));

  // Si el cliente reinicio la conversacion ("hola", "menu"...) mientras esperabamos, no lo molestamos
  if (getSession(from)?.servicio !== "servicio_1") return;
  return sendPlanQuestion(from);
}

// Pregunta cual plan le gusto (titulo del boton: maximo 20 caracteres)
const OPCIONES_PLAN = {
  plan_ceramico: { boton: "Alfa Cerámico", nombre: "Alfa Cerámico" },
  plan_highcontrol: { boton: "Alfa High Control", nombre: "Alfa High Control" },
  plan_irr: { boton: "Alfa IR-R", nombre: "Alfa IR-R" },
};

const sendPlanQuestion = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: "😊 ¿Cuál plan te gustó más?" },
      action: {
        buttons: Object.entries(OPCIONES_PLAN).map(([id, p]) => ({
          type: "reply",
          reply: { id, title: p.boton },
        })),
      },
    },
  });

// El cliente toco el boton de un plan
async function responderPlan(from, id) {
  const plan = OPCIONES_PLAN[id];
  if (!plan) return sendMainMenu(from);

  setSession(from, { plan: plan.nombre, estado: "listo" });
  const s = getSession(from);
  console.log(`PLAN ELEGIDO: cliente ${from} | plan: ${plan.nombre} | vehiculo: ${[s.marca, s.modelo].filter(Boolean).join(" ")}`);

  await sendText(
    from,
    `¡Excelente elección! 🙌 Anoté tu interés en el plan *${plan.nombre}*. El asesor te dará todos los detalles en breve. 😊`
  );
  return sendVolverMenu(from);
}

// El cliente toco el boton de un video
async function responderVideo(from, id) {
  const video = VIDEOS_POLARIZADO[id];
  if (!video) return sendMainMenu(from);

  const vistos = [...new Set([...(getSession(from)?.vistos || []), id])];
  setSession(from, { vistos, estado: "listo" });

  await sendVideo(from, video.url, `🎬 ${video.titulo}`);

  if (vistos.length < Object.keys(VIDEOS_POLARIZADO).length) {
    return sendVideoMenu(from, vistos, "¿Quieres ver otro video? 👇");
  }
  return sendVolverMenu(from);
}

/* ------------------------------------------------------------------ */
/*  Planes de pelicula antiatraco (servicio 3)                         */
/*  Titulo de fila de la lista: maximo 24 caracteres.                  */
/* ------------------------------------------------------------------ */

const PELICULAS_ANTIATRACO = {
  film_bronce: {
    nombre: "Plan Bronce",
    url: "https://res.cloudinary.com/ryidlaom/image/upload/v1792864170/bronce.jpg",
  },
  film_plata: {
    nombre: "Plan Plata",
    url: "https://res.cloudinary.com/ryidlaom/image/upload/v1792864170/plata.jpg",
  },
  film_oro: {
    nombre: "Plan Oro",
    url: "https://res.cloudinary.com/ryidlaom/image/upload/v1792864170/oro.jpg",
  },
  film_platino: {
    nombre: "Plan Platino",
    url: "https://res.cloudinary.com/ryidlaom/image/upload/v1792864170/platino.jpg",
  },
  film_diamante: {
    nombre: "Plan Diamante",
    url: "https://res.cloudinary.com/ryidlaom/image/upload/v1792864170/diamante.jpg",
  },
};

// Video de la pelicula antiatraco (mp4 H.264 + AAC, maximo 16 MB)
const VIDEO_ANTIATRACO_URL =
  "https://res.cloudinary.com/ryidlaom/video/upload/v1792864171/Pelicula_Antiatraco.mp4";
const ID_VIDEO_ANTIATRACO = "antiatraco_video"; // no empieza con "video_" (esos son del polarizado)

const sendAntiatracoList = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: "😊 ¿Cuál plan de película antiatraco quieres ver?" },
      footer: { text: "Toca el botón para elegir" },
      action: {
        button: "Ver planes",
        sections: [
          {
            title: "Planes antiatraco",
            rows: Object.entries(PELICULAS_ANTIATRACO).map(([id, p]) => ({ id, title: p.nombre })),
          },
        ],
      },
    },
  });

const sendBotonVideoAntiatraco = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: "🎬 Mira cómo funciona nuestra película antiatraco 👇" },
      action: {
        buttons: [{ type: "reply", reply: { id: ID_VIDEO_ANTIATRACO, title: "Ver video" } }],
      },
    },
  });

// Botones que se muestran despues de ver la imagen de un plan (maximo 3, titulo de hasta 20 caracteres)
const ID_ANTIATRACO_OTRO = "antiatraco_otro";
const ID_ANTIATRACO_ASESOR = "antiatraco_asesor";

const sendBotonesPostPlan = (to, nombrePlan) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: `¿Te interesa el *${nombrePlan}*? ¿Qué deseas hacer ahora? 👇` },
      action: {
        buttons: [
          { type: "reply", reply: { id: ID_ANTIATRACO_ASESOR, title: "Hablar con asesor" } },
          { type: "reply", reply: { id: ID_ANTIATRACO_OTRO, title: "Ver otro plan" } },
          { type: "reply", reply: { id: ID_VIDEO_ANTIATRACO, title: "Ver video" } },
        ],
      },
    },
  });

// Muestra el boton del video y la lista de planes (sin enviar todas las imagenes)
async function enviarPeliculasAntiatraco(from, vehiculo) {
  setSession(from, { pelicula: null });
  await sendText(from, "🛡️ Tenemos varios *planes de película de seguridad Antiatraco*. Elige el que quieres ver 👇");
  await sendBotonVideoAntiatraco(from);
  console.log(`ANTIATRACO: cliente ${from} vio la lista de planes (${vehiculo})`);
  return sendAntiatracoList(from);
}

// El cliente toco "Ver video": enviamos el video y volvemos a donde estaba
async function responderVideoAntiatraco(from) {
  await sendVideo(from, VIDEO_ANTIATRACO_URL, "🎬 Película Antiatraco");
  console.log(`ANTIATRACO VIDEO: cliente ${from} vio el video`);

  const s = getSession(from);
  if (s?.estado !== "antiatraco") return sendVolverMenu(from); // boton viejo: la conversacion ya habia terminado
  return s.pelicula ? sendBotonesPostPlan(from, s.pelicula) : sendAntiatracoList(from);
}

// El cliente eligio un plan de la lista: le mostramos esa imagen
async function responderPelicula(from, id) {
  const p = PELICULAS_ANTIATRACO[id];
  if (!p) return sendMainMenu(from);

  setSession(from, { pelicula: p.nombre, estado: "antiatraco" });
  console.log(`ANTIATRACO PLAN VISTO: cliente ${from} | ${p.nombre} | vehiculo: ${getSession(from)?.vehiculo || "-"}`);

  const enviada = await sendImage(from, p.url, p.nombre);
  if (!enviada) await sendText(from, `📌 ${p.nombre}`);
  return sendBotonesPostPlan(from, p.nombre);
}

// El cliente quiere hablar con un asesor sobre el plan que vio
async function antiatracoAAsesor(from) {
  const s = getSession(from) || {};
  return pasarAAsesor(from, `Antiatraco: interesado en ${s.pelicula || "planes antiatraco"}`, { pidioAsesor: true });
}

/* ------------------------------------------------------------------ */
/*  Arquitectonico (servicio 4): ciudad -> lugar -> medidas -> asesor  */
/*  Titulo de fila de la lista: maximo 24 caracteres.                  */
/* ------------------------------------------------------------------ */

const CIUDADES_ARQ = {
  arqciudad_bogota: "Bogotá",
  arqciudad_medellin: "Medellín",
  arqciudad_cali: "Cali",
  arqciudad_bucaramanga: "Bucaramanga",
  arqciudad_villavicencio: "Villavicencio",
};
const ID_ARQ_CIUDAD_OTRA = "arqciudad_otra";

const LUGARES_ARQ = {
  arqlugar_casa: "Casa",
  arqlugar_apartamento: "Apartamento",
  arqlugar_oficina: "Oficina",
  arqlugar_local: "Local comercial",
  arqlugar_edificio: "Edificio",
};
const ID_ARQ_LUGAR_OTRO = "arqlugar_otro";

const sendCiudadArqList = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: "📍 ¿En qué ciudad te encuentras?" },
      footer: { text: "Toca el botón para elegir" },
      action: {
        button: "Ver ciudades",
        sections: [
          {
            title: "Ciudades",
            rows: [
              ...Object.entries(CIUDADES_ARQ).map(([id, title]) => ({ id, title })),
              { id: ID_ARQ_CIUDAD_OTRA, title: "Otra ciudad" },
            ],
          },
        ],
      },
    },
  });

const sendLugarArqList = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: "🏢 ¿Dónde lo quieres aplicar?" },
      footer: { text: "Toca el botón para elegir" },
      action: {
        button: "Ver opciones",
        sections: [
          {
            title: "Lugar de aplicación",
            rows: [
              ...Object.entries(LUGARES_ARQ).map(([id, title]) => ({ id, title })),
              { id: ID_ARQ_LUGAR_OTRO, title: "Otro" },
            ],
          },
        ],
      },
    },
  });

const MSG_MEDIDAS = `📐 Ahora indícame las medidas aproximadas del vidrio.

Ejemplos:
📏 2 m x 1.50 m
📏 3 m x 2 m

Si son varias ventanas puedes escribirlas todas.`;

// Ya tenemos la ciudad: preguntamos el lugar
async function arqPedirLugar(from) {
  setSession(from, { estado: "arq_lugar" });
  return sendLugarArqList(from);
}

// Ya tenemos el lugar: pedimos las medidas
async function arqPedirMedidas(from) {
  setSession(from, { estado: "arq_medidas" });
  return sendText(from, MSG_MEDIDAS);
}

// El cliente envio las medidas: pasa a asesor
async function arqFinalizar(from, medidas) {
  setSession(from, { medidas: medidas.slice(0, 500) });
  const s = getSession(from);
  console.log(
    `ARQUITECTONICO: cliente ${from} | ciudad: ${s.ciudad || "-"} | lugar: ${s.lugar || "-"} | medidas: ${s.medidas}`
  );
  return pasarAAsesor(from, "Arquitectonico: solicitud completa");
}

/* ------------------------------------------------------------------ */
/*  Detailing (servicio 5): servicios y pregunta de agendamiento       */
/* ------------------------------------------------------------------ */

const TEXTO_DETAILING = `✨ ¡Dale a tu vehículo el cuidado premium que realmente merece! 🚗✨

Nuestro Detailing Profesional va mucho más allá de un lavado común. Es un proceso completo diseñado para restaurar, proteger y resaltar cada detalle de tu vehículo:

🔹 *Descontaminación y tratamiento de pintura*
Eliminamos impurezas profundas y devolvemos el brillo original, dejando la superficie suave, protegida y como nueva.

🔹 *Limpieza profunda de tapicería, techos y carteras*
Removemos manchas, suciedad y olores, devolviendo frescura y elegancia al interior.

🔹 *Lavado de motor y chasis*
Limpieza técnica que mejora la apariencia y ayuda al buen funcionamiento de tu vehículo.

🔹 *Lavado general detallado*
Cada rincón se limpia con precisión, sin dejar espacios olvidados.

🔹 *Hidratación de partes negras*
Recuperamos el color y la vida de plásticos y molduras, logrando un acabado renovado.

💎 No es solo limpieza… es transformación.
Tu carro no solo se verá mejor, se sentirá como nuevo.`;

// Opciones de agendamiento (titulo de fila: maximo 24 caracteres). Edita a tu gusto.
const AGENDA_DETAILING = {
  agenda_hoy: "Hoy",
  agenda_manana: "Mañana",
  agenda_semana: "Esta semana",
  agenda_otra: "Otra fecha",
};

const sendAgendaDetailingList = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: "📅 ¿Cuándo quieres agendar? 👩‍💻" },
      footer: { text: "Toca el botón para elegir" },
      action: {
        button: "Ver opciones",
        sections: [
          {
            title: "Agendamiento",
            rows: Object.entries(AGENDA_DETAILING).map(([id, title]) => ({ id, title })),
          },
        ],
      },
    },
  });

// El cliente eligio cuando agendar: pasa a asesor
async function responderAgendaDetailing(from, id) {
  const cuando = AGENDA_DETAILING[id];
  if (!cuando) return sendMainMenu(from);
  setSession(from, { agenda: cuando });
  return pasarAAsesor(from, `Detailing: quiere agendar ${cuando}`);
}

/* ------------------------------------------------------------------ */
/*  Marcas y modelos (edita aqui para agregar o quitar)                */
/*  Cada lista admite maximo 10 filas, titulo de hasta 24 caracteres.  */
/* ------------------------------------------------------------------ */

const MARCAS = [
  { id: "tesla", nombre: "Tesla", modelos: ["Tesla Model 3", "Tesla Model Y"] },
  { id: "deepal", nombre: "Deepal", modelos: ["Deepal S07", "Deepal S05"] },
  { id: "geely", nombre: "Geely", modelos: [] },
  { id: "byd", nombre: "Byd", modelos: ["Byd Yuan Plus", "Byd Yuan UP"] },
  { id: "mazda", nombre: "Mazda", modelos: ["Mazda CX5", "Mazda CX30", "Mazda 3"] },
  { id: "ford", nombre: "Ford", modelos: ["Ford Territory"] },
];

const ID_OTRA_MARCA = "marca_otra";

const sendBrandList = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: "🚘 ¿De qué marca es tu vehículo?" },
      footer: { text: "Toca el botón para elegir" },
      action: {
        button: "Ver marcas",
        sections: [
          {
            title: "Marcas",
            rows: [
              ...MARCAS.map((m) => ({ id: `marca_${m.id}`, title: m.nombre })),
              { id: ID_OTRA_MARCA, title: "Otra marca" },
            ],
          },
        ],
      },
    },
  });

const sendModelList = (to, marca) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: `🚗 ¿Qué modelo ${marca.nombre} tienes?` },
      footer: { text: "Toca el botón para elegir" },
      action: {
        button: "Ver modelos",
        sections: [
          {
            title: `Modelos ${marca.nombre}`,
            rows: [
              ...marca.modelos.map((nombre, i) => ({ id: `modelo_${marca.id}_${i}`, title: nombre })),
              { id: `modelo_${marca.id}_otro`, title: "Otro modelo" },
            ],
          },
        ],
      },
    },
  });

/* ------------------------------------------------------------------ */
/*  Estado de cada conversacion (en memoria)                           */
/*  Se pierde si Railway reinicia el servicio; no pasa nada grave,     */
/*  el cliente simplemente vuelve a empezar desde el menu.             */
/* ------------------------------------------------------------------ */

const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas
const sessions = new Map();

function getSession(from) {
  const s = sessions.get(from);
  if (!s) return null;
  if (Date.now() - s.t > SESSION_TTL_MS) {
    sessions.delete(from);
    return null;
  }
  return s;
}

function setSession(from, data) {
  const s = { ...(sessions.get(from) || {}), ...data, t: Date.now() };
  sessions.set(from, s);
  return s;
}

// Limpieza periodica para que el mapa no crezca sin limite
setInterval(() => {
  const ahora = Date.now();
  for (const [k, s] of sessions) if (ahora - s.t > SESSION_TTL_MS) sessions.delete(k);
}, 60 * 60 * 1000).unref();

/* ------------------------------------------------------------------ */
/*  Logica del bot                                                     */
/* ------------------------------------------------------------------ */

async function responderServicio(from, id) {
  await sendText(from, descripciones[id]);

  if (id === "servicio_4") {
    setSession(from, { servicio: id, estado: "arq_ciudad", marca: null, modelo: null, ciudad: null, lugar: null, medidas: null });
    return sendCiudadArqList(from);
  }

  if (SERVICIOS_CON_VEHICULO.has(id)) {
    setSession(from, { servicio: id, estado: "marca", marca: null, modelo: null });
    return sendBrandList(from);
  }

  setSession(from, { servicio: id, estado: "listo", marca: null, modelo: null });
  return sendFollowUp(from);
}

/* ------------------------------------------------------------------ */
/*  PPF (servicio 2): que desea proteger                               */
/* ------------------------------------------------------------------ */

const PPF_TOTAL_TEXTO = `🛡️ *Full PPF – Protección Total*

Este servicio protege completamente tu vehículo:
🚗 Pintura
🖤 Piano Black
💡 Partes Acrílicas

✅ Película PPF Premium
✅ Corte de precisión en plotter
✅ Garantía de 10 años
✅ Instalación profesional`;

// Opciones del menu (titulo de fila: maximo 24 caracteres)
const PPF_OPCIONES = {
  ppf_total: "Protección Total",
  ppf_pintura: "Pintura Completa",
  ppf_piano: "Piano Black",
  ppf_acrilicas: "Partes Acrílicas",
};

// Si el cliente escribe el numero en vez de tocar la lista
const PPF_POR_NUMERO = { 1: "ppf_total", 2: "ppf_pintura", 3: "ppf_piano", 4: "ppf_acrilicas" };

const sendPPFMenu = (to) =>
  sendMessage({
    to,
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: "Ahora indícame qué deseas proteger:" },
      footer: { text: "Toca el botón para elegir" },
      action: {
        button: "Ver opciones",
        sections: [
          {
            title: "PPF",
            rows: Object.entries(PPF_OPCIONES).map(([id, title]) => ({ id, title })),
          },
        ],
      },
    },
  });

// Precios de Piano Black por modelo. Para agregar un modelo, copia un bloque y cambia la llave
// (la llave se compara sin mayusculas, tildes, espacios ni guiones).
const PIANO_BLACK = {
  "mazda cx-30": {
    nombre: "Mazda CX-30",
    precio: "$950.000 COP",
    piezas: 17,
    detallePiezas: `
1. Triángulos puertas delanteras — 2
2. Parales de las puertas — 4
3. LS de las puertas — 2
4. LS del spoiler — 2
5. Spoiler — 1
6. Pantalla — 1
7. Consola central — 1
8. Módulos elevavidrios — 4
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783553/cx30.jpg",
  },

  "mazda cx-5": {
    nombre: "Mazda CX-5",
    precio: "$800.000 COP",
    piezas: 14,
    detallePiezas: `
1. Triángulos puertas delanteras — 2
2. Parales de las puertas — 6
3. Pantalla — 1
4. Consola central — 1
5. Módulos elevavidrios — 4
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783553/mazdacx5.jpg",
  },

  "mazda 3": {
    nombre: "Mazda 3",
    precio: "$450.000 COP",
    piezas: 10,
    detallePiezas: `
1. Triángulos puertas delanteras — 2
2. Parales de las puertas — 2
3. Pantalla — 1
4. Consola central — 1
5. Módulos elevavidrios — 4
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783553/mazda3.jpg",
  },

  "tesla model 3": {
    nombre: "Tesla Model 3",
    precio: "$850.000 COP",
    piezas: null,
    detallePiezas: `
1. Farolas
2. Triángulos de espejos
3. Espejos
4. Parales laterales
5. Tapa del cargador
6. Pantallas — 2
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783556/teslamodel3.jpg",
  },

  "tesla model y": {
    nombre: "Tesla Model Y",
    precio: "$850.000 COP",
    piezas: null,
    detallePiezas: `
1. Farolas
2. Triángulos de espejos
3. Espejos
4. Parales laterales
5. Tapa del cargador
6. Pantallas — 2
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783556/teslamodely.jpg",
  },

  "ford territory": {
    nombre: "Ford Territory",
    precio: "$1.300.000 COP",
    piezas: 16,
    detallePiezas: `
1. Piano black inferior farolas — 2
2. Espejos — 2
3. Parales de las puertas — 8
4. LS del tapabaúl — 2
5. Pantalla — 1
6. Consola central — 1
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783553/fordterritory.jpg",
  },

  "deepal s05": {
    nombre: "Deepal S05",
    precio: "$800.000 COP",
    piezas: 9,
    detallePiezas: `
1. Triángulo puertas delanteras — 2
2. Espejos — 2
3. Parales de las puertas — 2
4. LS del spoiler — 2
5. Pantalla — 1
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783553/s05.jpg",
  },

  "deepal s07": {
    nombre: "Deepal S07",
    precio: "$1.000.000 COP",
    piezas: 11,
    detallePiezas: `
1. Triángulo puertas delanteras — 2
2. Espejos — 2
3. Parales de las puertas — 2
4. Ventana lateral trasera — 2
5. LS del spoiler — 2
6. Pantalla — 1
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783554/s07.jpg",
  },

  "byd yuan up": {
    nombre: "BYD Yuan UP",
    precio: "$900.000 COP",
    piezas: 14,
    detallePiezas: `
1. Parales panorámico — 2
2. Espejos — 2
3. Parales de las puertas — 4
4. LS de las puertas — 2
5. LS del spoiler — 2
6. Pantallas — 2
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783557/yuanup.jpg",
  },

  "byd yuan plus": {
    nombre: "BYD Yuan Plus",
    precio: "$1.300.000 COP",
    piezas: 23,
    detallePiezas: `
1. Triángulos de los espejos — 2
2. Espejos — 2
3. Parales de las puertas — 4
4. LS de las puertas — 2
5. LS spoiler — 2
6. Pantallas — 2
7. Consola central — 1
8. Módulos elevavidrios — 4
9. Parales internos en piano black de puertas — 4
    `,
    imagen: "https://res.cloudinary.com/ryidlaom/image/upload/v1792783556/yuanplus.jpg",
  },
};

// Minusculas, sin tildes, espacios ni signos: "Mazda CX-30" y "mazda cx30" quedan iguales
const normalizar = (s) =>
  String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");

const PIANO_BLACK_INDEX = new Map(
  Object.entries(PIANO_BLACK).map(([llave, datos]) => [normalizar(llave), datos])
);

// Etiqueta que se pone cuando el cliente pide hablar con un asesor
const ETIQUETA_PIDE_ASESOR = "Cliente pide Asesoría";

// Pasa la conversacion a un asesor y deja el aviso en los logs.
// pidioAsesor: el propio cliente pidio hablar con un asesor -> el bot se detiene
// (modo humano) y el cliente queda con la etiqueta "Cliente pide Asesoría".
async function pasarAAsesor(from, motivo, { pidioAsesor = false } = {}) {
  const s = getSession(from) || {};
  console.log(
    `ASESOR: cliente ${from} | ${motivo} | servicio: ${NOMBRE_SERVICIO[s.servicio] || "-"} | vehiculo: ${s.vehiculo || "-"}${pidioAsesor ? " | MODO HUMANO" : ""}`
  );
  historial.marcarAsesor(
    from,
    true,
    `${motivo} | servicio: ${NOMBRE_SERVICIO[s.servicio] || "-"} | vehiculo: ${s.vehiculo || "-"}`
  );
  setSession(from, { estado: "listo" });
  if (pidioAsesor) {
    await historial.pausarBot(from, true);
    await agregarEtiqueta(from, ETIQUETA_PIDE_ASESOR);
    // Sin boton de "volver al menu": el bot ya no responde hasta que un asesor lo reactive
    return sendText(from, MSG_ASESOR);
  }
  await sendText(
    from,
    "👤 Perfecto, un asesor te escribirá en breve para ayudarte. Si tienes alguna pregunta, escríbela aquí. 😊"
  );
  return sendVolverMenu(from);
}

// El cliente eligio una opcion del menu PPF
async function responderPPF(from, id) {
  const s = getSession(from) || {};

  if (id === "ppf_total") {
    setSession(from, { estado: "listo" });
    await sendText(from, PPF_TOTAL_TEXTO);
    return sendFollowUp(from);
  }

  if (id === "ppf_pintura") return pasarAAsesor(from, "PPF: Pintura Completa");
  if (id === "ppf_acrilicas") return pasarAAsesor(from, "PPF: Partes Acrilicas");

  if (id === "ppf_piano") {
    const datos = PIANO_BLACK_INDEX.get(normalizar(s.vehiculo));
    // Modelo que no esta en la lista de precios: lo atiende un asesor
    if (!datos) return pasarAAsesor(from, `PPF: Piano Black (modelo sin precio: ${s.vehiculo || "-"})`);

    setSession(from, { estado: "listo" });
    console.log(`PIANO BLACK: cliente ${from} | ${datos.nombre} | ${datos.precio}`);

    const detalle =
      `🖤 *Piano Black – ${datos.nombre}*\n\n` +
      `💰 Precio: *${datos.precio}*\n` +
      (datos.piezas ? `🔧 Piezas: ${datos.piezas}\n` : "") +
      `\nDetalle de piezas:\n${datos.detallePiezas.trim()}`;

    // Imagen con el detalle como texto; si la imagen falla, enviamos el detalle igual
    const enviada = await sendImage(from, datos.imagen, detalle);
    if (!enviada) await sendText(from, detalle);
    return sendFollowUp(from);
  }

  return sendMainMenu(from);
}

// Cuando ya tenemos marca y modelo (o el cliente escribio otro modelo): cerramos el flujo
async function finalizarVehiculo(from) {
  const s = getSession(from);
  if (!s) return sendMainMenu(from);

  // Evita repetir la marca ("Byd Yuan UP" en vez de "Byd · Byd Yuan UP")
  const modeloYaTraeMarca = s.marca && s.modelo && s.modelo.toLowerCase().startsWith(s.marca.toLowerCase());
  const vehiculo = (modeloYaTraeMarca ? s.modelo : [s.marca, s.modelo].filter(Boolean).join(" ")) || "No indicado";
  console.log(`Solicitud: cliente ${from} | servicio: ${NOMBRE_SERVICIO[s.servicio]} | vehiculo: ${vehiculo}`);

  // Desde aqui el asesor toma la conversacion: cualquier mensaje del cliente se registra y el bot no responde
  setSession(from, { estado: "listo", vehiculo });

  // Polarizado vehicular: confirmamos y mostramos planes y videos, luego pasa a asesor
  if (s.servicio === "servicio_1") {
    await sendText(from, `✅ ¡Perfecto! Anoté tu vehículo: *${vehiculo}*.`);
    return enviarPlanesPolarizado(from, vehiculo);
  }

  // Detailing: mostramos los servicios y preguntamos cuando quiere agendar
  if (s.servicio === "servicio_5") {
    setSession(from, { estado: "detailing" });
    await sendText(from, `✅ ¡Perfecto! Anoté tu vehículo: *${vehiculo}*.`);
    await sendText(from, TEXTO_DETAILING);
    return sendAgendaDetailingList(from);
  }

  // Antiatraco: mostramos las peliculas y preguntamos cual le gusto
  if (s.servicio === "servicio_3") {
    setSession(from, { estado: "antiatraco" });
    await sendText(from, `✅ ¡Perfecto! Anoté tu vehículo: *${vehiculo}*.`);
    return enviarPeliculasAntiatraco(from, vehiculo);
  }

  // PPF: preguntamos que desea proteger
  if (s.servicio === "servicio_2") {
    setSession(from, { estado: "ppf" });
    await sendText(from, `✅ ¡Perfecto! Anoté tu vehículo: *${vehiculo}*.`);
    return sendPPFMenu(from);
  }

  await sendText(
    from,
    `✅ ¡Perfecto! Esto es lo que anoté:\n\n• Servicio: ${NOMBRE_SERVICIO[s.servicio]}\n• Vehículo: ${vehiculo}\n\nSi tienes alguna pregunta específica, escríbela aquí y un asesor te responderá. 😊`
  );
  return sendFollowUp(from);
}

async function handleInteractive(from, id) {
  if (servicios_ids.has(id)) return responderServicio(from, id);
  if (id === ID_VIDEO_ANTIATRACO) return responderVideoAntiatraco(from);
  if (id === ID_ANTIATRACO_OTRO) {
    setSession(from, { pelicula: null, estado: "antiatraco" });
    return sendAntiatracoList(from);
  }
  if (id === ID_ANTIATRACO_ASESOR) return antiatracoAAsesor(from);
  if (id?.startsWith("video_")) return responderVideo(from, id);
  if (id?.startsWith("plan_")) return responderPlan(from, id);
  if (id?.startsWith("film_")) return responderPelicula(from, id);
  if (id?.startsWith("agenda_")) return responderAgendaDetailing(from, id);

  // Arquitectonico: ciudad y lugar
  if (id === ID_ARQ_CIUDAD_OTRA) {
    setSession(from, { estado: "arq_ciudad_texto" });
    return sendText(from, "✍️ Escríbeme tu ciudad, por favor.");
  }
  if (CIUDADES_ARQ[id]) {
    setSession(from, { ciudad: CIUDADES_ARQ[id] });
    return arqPedirLugar(from);
  }
  if (id === ID_ARQ_LUGAR_OTRO) {
    setSession(from, { estado: "arq_lugar_texto" });
    return sendText(from, "✍️ Escríbeme dónde lo quieres aplicar, por favor.");
  }
  if (LUGARES_ARQ[id]) {
    setSession(from, { lugar: LUGARES_ARQ[id] });
    return arqPedirMedidas(from);
  }
  if (id?.startsWith("ppf_")) return responderPPF(from, id);
  if (id === "asesor") return pasarAAsesor(from, "Tocó Hablar con asesor", { pidioAsesor: true });
  if (id === ID_SEGUIMIENTO_NO) {
    setSession(from, { estado: "listo" });
    return sendText(from, "¡Gracias por tu tiempo! 🙌 Si más adelante necesitas algo, escríbenos por aquí y con gusto te ayudamos. 😊");
  }

  // Eligio una marca
  if (id === ID_OTRA_MARCA) {
    setSession(from, { estado: "texto_vehiculo", marca: null, modelo: null });
    return sendText(from, "✍️ Escríbeme la marca y el modelo de tu vehículo, por favor.");
  }
  if (id?.startsWith("marca_")) {
    const marca = MARCAS.find((m) => `marca_${m.id}` === id);
    if (marca) {
      setSession(from, { marca: marca.nombre, modelo: null });
      if (marca.modelos.length === 0) {
        setSession(from, { estado: "texto_modelo" });
        return sendText(from, `✍️ Escríbeme el modelo de tu ${marca.nombre}, por favor.`);
      }
      setSession(from, { estado: "modelo" });
      return sendModelList(from, marca);
    }
  }

  // Eligio un modelo
  if (id?.startsWith("modelo_")) {
    const [, marcaId, indice] = id.split("_");
    const marca = MARCAS.find((m) => m.id === marcaId);
    if (marca) {
      if (indice === "otro") {
        setSession(from, { marca: marca.nombre, estado: "texto_modelo" });
        return sendText(from, `✍️ Escríbeme el modelo de tu ${marca.nombre}, por favor.`);
      }
      const modelo = marca.modelos[Number(indice)];
      if (modelo) {
        setSession(from, { marca: marca.nombre, modelo });
        return finalizarVehiculo(from);
      }
    }
  }

  // "volver" u otro: reiniciamos
  sessions.delete(from);
  return sendMainMenu(from);
}

const servicios_ids = new Set(Object.keys(descripciones));
// Un saludo o "menu" reinicia el bot. Ademas del "hola" exacto, reconoce saludos al inicio
// de un mensaje corto ("Hola buenas tardes", "Buen dia") y el texto que traen los anuncios
// de WhatsApp ("Hola. ¿Puedo obtener más información sobre esto?").
const normalizarSaludo = (t) =>
  t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9ñ ]+/g, " ").replace(/\s+/g, " ").trim();
const INICIO_SALUDO = /^(hola+|holi+s?|ola|buenas|buen dia|buenos dias|buenas tardes|buenas noches|saludos|que tal|hey|hi|hello)\b/;
const PIDE_INFO = /\b(mas informacion|mas info|quiero informacion|quiero info|informacion por favor)\b/;
const PIDE_ASESOR = /\b(asesor|asesora|asesoria|un humano|una persona|persona real|alguien real|hablar con alguien|atencion personalizada)\b/;
function esSaludo(texto) {
  const n = normalizarSaludo(texto);
  if (/^(menu|inicio|empezar|comenzar)$/.test(n)) return true;
  if (INICIO_SALUDO.test(n) && n.length <= 60) return true;
  return PIDE_INFO.test(n) && n.length <= 120;
}

// Palabras clave en texto libre -> servicio del menu (para no repetir el menu completo)
const SERVICIO_POR_PALABRA = [
  [/\b(antiatraco|anti atraco|antirrobo|antirobo|anti robo|pelicula de seguridad)\b/, "servicio_3"],
  [/\b(ppf|full ppf|proteccion de pintura|piano black|acrilic|pelicula de pintura)\b/, "servicio_2"],
  [/\b(arquitectonico|edificio|oficina|casa|apartamento|ventana|ventanal|local|vidrio de casa)\b/, "servicio_4"],
  [/\b(detailing|detallado|lavado|ceramico de pintura|tapiceria|limpieza)\b/, "servicio_5"],
  [/\b(polarizado|polarizar|polarizada|polarizados|papel ahumado)\b/, "servicio_1"],
];
const servicioPorTexto = (texto) => {
  const n = normalizarSaludo(texto);
  return SERVICIO_POR_PALABRA.find(([re]) => re.test(n))?.[1] || null;
};

// ¿Un asesor (celular o panel) le escribio al cliente en las ultimas horas, despues de que el cliente
// escribiera? El saludo del anuncio llega antes del primer mensaje del cliente, asi que no cuenta.
const HUMANO_ACTIVO_MS = 12 * 60 * 60 * 1000;
async function asesorActivo(from) {
  const ms = (await historial.mensajes(from, { limite: 40 })) || [];
  const limite = (Date.now() - HUMANO_ACTIVO_MS) / 1000;
  let clienteAntes = false;
  for (const m of [...ms].sort((a, z) => a.ts - z.ts)) {
    if (m.origen === "cliente") clienteAntes = true;
    else if (clienteAntes && ["telefono", "panel", "claude"].includes(m.origen) && Number(m.ts) >= limite) return true;
  }
  return false;
}

// Envia el menu principal y recuerda cuando, para no repetirlo si el cliente sigue escribiendo
async function mostrarMenu(from) {
  sessions.delete(from);
  setSession(from, { estado: "menu", menuTs: Date.now() });
  return sendMainMenu(from);
}
const MENU_RECIENTE_MS = 15 * 60 * 1000;

async function handleText(from, texto, { anuncio = false } = {}) {
  // Escribio (aunque salude primero) que quiere hablar con un asesor / una persona
  if (PIDE_ASESOR.test(normalizarSaludo(texto)) && texto.length <= 120) {
    return pasarAAsesor(from, `Escribió: ${texto.slice(0, 200)}`, { pidioAsesor: true });
  }

  const pideMenu = /^(menu|inicio|empezar|comenzar)$/.test(normalizarSaludo(texto));
  const s = getSession(from);

  // Si un asesor ya esta conversando con el cliente (desde el celular o el panel), el bot no se mete,
  // salvo que el cliente escriba "menu" o llegue de nuevo desde un anuncio.
  if (!pideMenu && !anuncio && (!s || s.estado === "menu" || s.estado === "listo") && (await asesorActivo(from))) {
    console.log(`Asesor activo con ${from}: el bot no responde a "${texto.slice(0, 60)}"`);
    return;
  }

  // Un saludo, "menu" o un mensaje que llega desde un anuncio reinicia el bot.
  // Si ademas menciona un servicio ("info del PPF"), va directo a ese servicio.
  if (anuncio || esSaludo(texto)) {
    const servicio = !pideMenu && servicioPorTexto(texto);
    if (servicio) { sessions.delete(from); return responderServicio(from, servicio); }
    if (s?.estado === "menu" && Date.now() - s.menuTs < MENU_RECIENTE_MS && !pideMenu) return; // ya lo tiene en pantalla
    return mostrarMenu(from);
  }

  // Viendo el menu PPF: un numero del 1 al 4 elige la opcion; cualquier otro texto pasa a un asesor
  if (s?.estado === "ppf") {
    if (/^[1-4]$/.test(texto)) return responderPPF(from, PPF_POR_NUMERO[texto]);
    return pasarAAsesor(from, `escribio en el menu PPF: ${texto.slice(0, 200)}`);
  }

  // Arquitectonico: el texto sirve como respuesta libre en cada paso
  if (s?.estado === "arq_ciudad" || s?.estado === "arq_ciudad_texto") {
    setSession(from, { ciudad: texto.slice(0, 80) });
    return arqPedirLugar(from);
  }
  if (s?.estado === "arq_lugar" || s?.estado === "arq_lugar_texto") {
    setSession(from, { lugar: texto.slice(0, 80) });
    return arqPedirMedidas(from);
  }
  if (s?.estado === "arq_medidas") return arqFinalizar(from, texto);

  // Detailing: cualquier texto en vez de elegir de la lista pasa a un asesor
  if (s?.estado === "detailing") {
    return pasarAAsesor(from, `escribio en detailing: ${texto.slice(0, 200)}`);
  }

  // Viendo las peliculas antiatraco: cualquier texto pasa a un asesor
  if (s?.estado === "antiatraco") {
    return pasarAAsesor(from, `escribio en peliculas antiatraco (${s.pelicula || "sin plan"}): ${texto.slice(0, 200)}`);
  }

  // Esperando que escriba el vehiculo completo (eligio "Otra marca")
  if (s?.estado === "texto_vehiculo") {
    setSession(from, { marca: texto.slice(0, 80), modelo: null });
    return finalizarVehiculo(from);
  }

  // Esperando que escriba el modelo (eligio "Otro modelo" o una marca sin lista)
  if (s?.estado === "texto_modelo") {
    setSession(from, { modelo: texto.slice(0, 80) });
    return finalizarVehiculo(from);
  }

  // Estaba viendo una lista y escribio texto en vez de tocar: lo tomamos como el dato libre
  if (s?.estado === "marca") {
    setSession(from, { marca: texto.slice(0, 80), modelo: null });
    return finalizarVehiculo(from);
  }
  if (s?.estado === "modelo") {
    setSession(from, { modelo: texto.slice(0, 80) });
    return finalizarVehiculo(from);
  }

  // Ya termino el flujo: el mensaje es una pregunta para el asesor, no reenviamos el menu
  if (s?.estado === "listo") {
    console.log(`Mensaje de ${from} para el asesor: ${texto.slice(0, 200)}`);
    return;
  }

  // Sin conversacion activa: numero del 1 al 5 = opcion del menu
  if (/^[1-5]$/.test(texto)) return responderServicio(from, `servicio_${texto}`);

  // Texto libre que menciona un servicio ("precio del polarizado") -> directo a ese servicio
  const servicio = servicioPorTexto(texto);
  if (servicio) return responderServicio(from, servicio);

  // Acaba de recibir el menu y sigue escribiendo: no se lo repetimos; un solo recordatorio corto
  if (s?.estado === "menu" && Date.now() - s.menuTs < MENU_RECIENTE_MS) {
    if (s.recordado) return;
    setSession(from, { recordado: true });
    return sendText(from, "👆 Toca *Ver servicios* en el mensaje anterior y elige el que te interesa, o escríbeme si es polarizado, PPF, antiatraco, arquitectónico o detailing.");
  }
  return mostrarMenu(from);
}

async function handleIncoming(message) {
  const from = message.from;

  if (message.type === "interactive") {
    const reply = message.interactive.button_reply || message.interactive.list_reply;
    return handleInteractive(from, reply?.id);
  }

  if (message.type === "text") {
    // message.referral: el cliente llego tocando un anuncio de WhatsApp (Click to WhatsApp)
    return handleText(from, (message.text?.body || "").trim(), { anuncio: !!message.referral });
  }

  // Reacciones (👍) y mensajes que WhatsApp no soporta: no se responde nada
  if (message.type === "reaction" || message.type === "unsupported" || message.type === "system") return;

  // Imagenes, audios, etc.
  const s = getSession(from);
  if (s?.estado === "listo") {
    console.log(`Archivo (${message.type}) de ${from} para el asesor`);
    return;
  }
  await sendText(from, "Por ahora solo puedo leer texto y las opciones del menú 🙂");
  return sendMainMenu(from);
}

/* ------------------------------------------------------------------ */
/*  Webhook                                                            */
/* ------------------------------------------------------------------ */

// Verificacion inicial que hace Meta al configurar el webhook
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    console.log("Webhook verificado correctamente por Meta");
    return res.status(200).send(challenge);
  }
  console.error("Fallo la verificacion del webhook: el VERIFY_TOKEN no coincide");
  res.sendStatus(403);
});

function firmaValida(req) {
  if (!APP_SECRET) return true; // si no configuraste APP_SECRET, no se valida (solo para pruebas)
  const firma = req.get("x-hub-signature-256");
  if (!firma || !req.rawBody) return false;
  const esperada =
    "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(req.rawBody).digest("hex");
  const a = Buffer.from(firma);
  const b = Buffer.from(esperada);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Recepcion de mensajes
app.post("/webhook", (req, res) => {
  console.log("POST /webhook recibido");

  if (!firmaValida(req)) {
    console.error(
      "Firma invalida: el APP_SECRET de Railway no coincide con el de la app de Meta. Mensaje ignorado."
    );
    return res.sendStatus(401);
  }

  // Respondemos 200 enseguida para que Meta no reintente
  res.sendStatus(200);

  try {
    for (const entry of req.body?.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        const phoneId = value.metadata?.phone_number_id;

        // Lo que respondiste desde la app WhatsApp Business del celular (coexistencia).
        // Solo se guarda en el historial: el bot NO debe contestarle a esto.
        if (change.field === "smb_message_echoes") {
          for (const eco of value.message_echoes || []) {
            eco.to = eco.to || eco.to_user_id;
            historial.registrarEco(eco, { phone_id: phoneId });
          }
          continue;
        }

        // Estados de entrega (enviado, entregado, leido, fallido)
        for (const st of value.statuses || []) {
          historial.actualizarEstado(st.id, st.status);
          if (st.status === "failed") console.error("Mensaje fallido:", JSON.stringify(st.errors || st));
        }

        const messages = value.messages;
        if (!messages) {
          if (!value.statuses) console.log("Evento sin mensajes:", change.field || "otro");
          continue;
        }

        // Clientes con @usuario pueden llegar sin telefono: se identifican por su BSUID (user_id)
        const nombres = {};
        for (const c of value.contacts || []) {
          const n = c.profile?.name || (c.profile?.username ? "@" + c.profile.username : undefined);
          for (const k of [c.wa_id, c.user_id]) if (k) nombres[k] = n;
        }
        for (const message of messages) {
          message.from = message.from || message.from_user_id;
          if (!message.from) {
            console.error("Mensaje sin remitente (ni telefono ni BSUID):", JSON.stringify(message).slice(0, 300));
            continue;
          }
          console.log("Mensaje recibido de", message.from, "tipo:", message.type);
          historial.registrarEntrante(message, { nombre: nombres[message.from], phone_id: phoneId });
          contexto.run({ phoneId }, async () => {
            // Modo humano: el mensaje queda en el panel, pero el bot no responde
            if (await historial.botPausado(message.from)) {
              console.log(`Modo humano: bot detenido para ${message.from}, no responde`);
              return;
            }
            await handleIncoming(message).catch((e) => console.error("Error manejando mensaje:", e));
          });
        }
      }
    }
  } catch (e) {
    console.error("Error procesando webhook:", e);
  }
});

/* ------------------------------------------------------------------ */
/*  Paginas legales que pide Meta para publicar la app                 */
/*  /privacidad  /terminos  /eliminar-datos                            */
/* ------------------------------------------------------------------ */

const NEGOCIO = process.env.NEGOCIO_NOMBRE || "Alfa Polarizados";
const CONTACTO = process.env.CONTACTO_EMAIL || "alfapolarizados@gmail.com";
const FECHA_LEGAL = "29 de octubre de 2026";

const paginaLegal = (titulo, cuerpo) => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${titulo} - ${NEGOCIO}</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:0 auto;padding:24px 18px 60px;line-height:1.6;color:#222}
h1{font-size:26px}h2{font-size:18px;margin-top:28px}small{color:#666}a{color:#0a66c2}</style></head>
<body><h1>${titulo}</h1><small>${NEGOCIO} · Última actualización: ${FECHA_LEGAL}</small>${cuerpo}</body></html>`;

app.get("/privacidad", (_req, res) =>
  res.type("html").send(
    paginaLegal(
      "Política de privacidad",
      `<p>${NEGOCIO} (“nosotros”) atiende consultas de clientes por WhatsApp mediante un asistente automático. Esta política explica qué datos tratamos y cómo, conforme a la Ley 1581 de 2012 de Colombia y sus normas reglamentarias.</p>
<h2>1. Datos que recogemos</h2>
<p>Cuando nos escribes por WhatsApp tratamos: tu número de teléfono, el nombre de tu perfil de WhatsApp, el contenido de tus mensajes y la información que nos das para cotizar (por ejemplo marca y modelo del vehículo, ciudad, tipo de lugar y medidas de vidrios).</p>
<h2>2. Para qué los usamos</h2>
<p>Usamos estos datos únicamente para responder tus consultas, preparar cotizaciones, agendar servicios y hacer seguimiento de tu solicitud por parte de un asesor. No los usamos para fines distintos ni los vendemos a terceros.</p>
<h2>3. Con quién los compartimos</h2>
<p>Los mensajes se transmiten a través de la plataforma WhatsApp Business de Meta Platforms, que actúa como proveedor del servicio de mensajería y se rige por sus propias políticas. También pueden acceder a ellos los asesores de ${NEGOCIO} que atienden tu caso y los proveedores de infraestructura que alojan nuestro sistema. No compartimos tus datos con terceros para publicidad.</p>
<h2>4. Conservación</h2>
<p>Conservamos tus datos el tiempo necesario para atender tu solicitud y cumplir obligaciones legales. Después los eliminamos o anonimizamos.</p>
<h2>5. Tus derechos</h2>
<p>Puedes conocer, actualizar, rectificar y solicitar la supresión de tus datos, o revocar tu autorización, escribiendo a <a href="mailto:${CONTACTO}">${CONTACTO}</a>. Para eliminar tus datos consulta <a href="/eliminar-datos">las instrucciones de eliminación</a>.</p>
<h2>6. Seguridad</h2>
<p>Aplicamos medidas razonables para proteger tu información contra acceso no autorizado, pérdida o alteración.</p>
<h2>7. Contacto</h2>
<p>Responsable del tratamiento: ${NEGOCIO}. Correo: <a href="mailto:${CONTACTO}">${CONTACTO}</a>.</p>`
    )
  )
);

app.get("/terminos", (_req, res) =>
  res.type("html").send(
    paginaLegal(
      "Condiciones del servicio",
      `<p>Al escribir al WhatsApp de ${NEGOCIO} aceptas estas condiciones.</p>
<h2>1. Servicio</h2>
<p>El asistente automático ofrece información sobre nuestros servicios (polarizado, películas de seguridad, protección de pintura, detailing y otros) y recoge los datos necesarios para que un asesor te contacte. La información mostrada es de referencia.</p>
<h2>2. Cotizaciones y precios</h2>
<p>Los precios y condiciones finales los confirma un asesor. Una conversación con el asistente no constituye una oferta vinculante ni una reserva.</p>
<h2>3. Uso adecuado</h2>
<p>Te pedimos usar el canal de forma respetuosa y no enviar contenido ilegal, ofensivo o engañoso.</p>
<h2>4. Datos personales</h2>
<p>El tratamiento de tus datos se describe en nuestra <a href="/privacidad">política de privacidad</a>.</p>
<h2>5. Cambios</h2>
<p>Podemos actualizar estas condiciones. La versión vigente estará siempre en esta página.</p>
<h2>6. Contacto</h2>
<p><a href="mailto:${CONTACTO}">${CONTACTO}</a></p>`
    )
  )
);

app.get("/eliminar-datos", (_req, res) =>
  res.type("html").send(
    paginaLegal(
      "Eliminación de datos de usuario",
      `<p>Si quieres que eliminemos los datos que conservamos de tus conversaciones con ${NEGOCIO}, sigue estos pasos:</p>
<ol>
<li>Envía un correo a <a href="mailto:${CONTACTO}?subject=Eliminar%20mis%20datos">${CONTACTO}</a> con el asunto “Eliminar mis datos”.</li>
<li>Indica el número de WhatsApp desde el que nos escribiste.</li>
<li>Eliminaremos tus datos de nuestros registros en un plazo máximo de 15 días hábiles y te confirmaremos por el mismo medio.</li>
</ol>
<p>También puedes escribirnos por WhatsApp pidiendo la eliminación de tus datos. Los mensajes que permanezcan en tu propia aplicación de WhatsApp debes borrarlos tú desde tu dispositivo.</p>
<p>Más información en nuestra <a href="/privacidad">política de privacidad</a>.</p>`
    )
  )
);

/* ------------------------------------------------------------------ */
/*  Conectar WhatsApp por QR (Embedded Signup v4 + coexistencia)       */
/*  Abrir:  https://TU-DOMINIO/conectar?key=TU_ADMIN_KEY               */
/* ------------------------------------------------------------------ */

function adminOk(req) {
  const clave = req.query.key || req.get("x-admin-key");
  if (!ADMIN_KEY || !clave) return false;
  const a = Buffer.from(String(clave));
  const b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.get("/conectar", (req, res) => {
  if (!adminOk(req)) return res.status(401).send("No autorizado. Abre /conectar?key=TU_ADMIN_KEY");
  if (!FB_APP_ID || !ES_CONFIG_ID) {
    return res.status(500).send("Faltan las variables FB_APP_ID y ES_CONFIG_ID en Railway.");
  }
  const cfg = JSON.stringify({ appId: FB_APP_ID, configId: ES_CONFIG_ID, version: GRAPH_VERSION, key: String(req.query.key) });
  res.type("html").send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conectar WhatsApp</title>
<style>
 body{font-family:system-ui,sans-serif;background:#f4f6f8;margin:0;display:grid;place-items:center;min-height:100vh}
 .card{background:#fff;max-width:460px;padding:32px;border-radius:16px;box-shadow:0 4px 24px #0001;text-align:center}
 button{background:#25d366;color:#fff;border:0;border-radius:10px;padding:14px 24px;font-size:16px;font-weight:600;cursor:pointer}
 button:disabled{opacity:.5;cursor:default} #estado{margin-top:20px;font-size:15px;white-space:pre-line}
 .ok{color:#128c3e}.error{color:#c0392b} ol{text-align:left;font-size:14px;color:#555}
</style></head><body><div class="card">
<h2>Conectar WhatsApp al bot</h2>
<ol><li>Ten abierta la app <b>WhatsApp Business</b> en tu celular.</li>
<li>Pulsa el botón y sigue los pasos de Meta.</li>
<li>Escanea el QR desde WhatsApp Business y mantén la app abierta.</li></ol>
<button id="btn" onclick="conectar()">Conectar WhatsApp</button>
<p style="margin-top:22px"><a href="#" onclick="probar();return false" style="font-size:13px;color:#666">Diagnóstico: probar inicio de sesión básico</a></p>
<div id="estado"></div></div>
<script>
const CFG=${cfg.replace(/</g,"\\u003c")};
let code=null,waba=null,enviado=false,evento=null;
const est=(t,c)=>{const e=document.getElementById("estado");e.textContent=t;e.className=c||""};
window.fbAsyncInit=function(){FB.init({appId:CFG.appId,autoLogAppEvents:true,xfbml:true,version:CFG.version})};
(function(d,s,id){if(d.getElementById(id))return;var j=d.createElement(s);j.id=id;j.src="https://connect.facebook.net/es_LA/sdk.js";d.head.appendChild(j)})(document,"script","facebook-jssdk");

window.addEventListener("message",(ev)=>{
  if(!ev.origin||!ev.origin.endsWith("facebook.com"))return;
  try{const d=JSON.parse(ev.data);
    if(d.type==="WA_EMBEDDED_SIGNUP"){
      console.log("Embedded Signup:",d);
      evento={event:d.event,data:d.data||null};
      if(d.data&&d.data.waba_id)waba=d.data.waba_id;
      if(d.event==="CANCEL"){
        const paso=d.data&&(d.data.current_step||d.data.error_message);
        est("Se canceló el proceso en Meta"+(paso?" (paso: "+paso+")":"")+".","error");
        return;
      }
      enviarSiListo();
    }}catch(e){}
});

function probar(){
  if(typeof FB==="undefined"){est("El SDK de Facebook aún no carga. Espera un momento.","error");return}
  est("Probando inicio de sesión básico...");
  FB.login(function(r){
    est("Resultado de la prueba básica:\\nstatus: "+(r.status||"sin status")+"\\n"+(r.authResponse?"✅ El diálogo de Meta funciona con este dominio y esta app.":"El diálogo se cerró o no dio autorización."));
  },{scope:"public_profile"});
}

function conectar(){
  if(typeof FB==="undefined"){est("El SDK de Facebook aún no carga. Espera un momento.","error");return}
  code=null;waba=null;enviado=false;evento=null;
  est("Abriendo Meta...");
  FB.login(function(r){
    if(r.authResponse&&r.authResponse.code){code=r.authResponse.code;est("Finalizando conexión...");enviarSiListo()}
    else est("No se completó el inicio de sesión.","error");
  },{config_id:CFG.configId,response_type:"code",override_default_response_type:true,
     extras:{setup:{},featureType:"whatsapp_business_app_onboarding",sessionInfoVersion:"3"}});
}

async function enviarSiListo(){
  if(enviado||!code)return;
  // El aviso con el waba_id puede llegar un poco despues del code: esperamos hasta 8 s
  for(let i=0;i<16&&!waba;i++)await new Promise(r=>setTimeout(r,500));
  if(enviado)return;
  enviado=true;
  try{
    const r=await fetch("/conectar/finalizar",{method:"POST",headers:{"Content-Type":"application/json","x-admin-key":CFG.key},body:JSON.stringify({code,waba_id:waba,evento})});
    const j=await r.json();
    est(j.mensaje,j.ok?"ok":"error");
  }catch(e){est("Error de red: "+e.message,"error")}
}
</script></body></html>`);
});

app.post("/conectar/finalizar", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ ok: false, mensaje: "No autorizado." });
  const { code, waba_id: wabaRecibido, evento } = req.body || {};
  if (!code) return res.status(400).json({ ok: false, mensaje: "Falta el código del registro." });
  console.log(`CONECTAR: evento de Meta: ${JSON.stringify(evento || null)} | waba_id recibido: ${wabaRecibido || "no"}`);
  if (!FB_APP_ID || !APP_SECRET) {
    return res.status(500).json({ ok: false, mensaje: "Faltan FB_APP_ID o APP_SECRET en Railway." });
  }

  try {
    const g = (path) => `https://graph.facebook.com/${GRAPH_VERSION}/${path}`;

    // 1) Cambiar el codigo por un token de la cuenta recien conectada
    const canjear = async (extra) => {
      const r = await fetch(
        g(`oauth/access_token?client_id=${encodeURIComponent(FB_APP_ID.trim())}&client_secret=${encodeURIComponent(APP_SECRET.trim())}&code=${encodeURIComponent(code)}${extra}`)
      );
      return r.json();
    };
    // Un codigo se puede canjear una sola vez; el segundo intento solo se hace si el primero
    // fallo por la URL de redireccionamiento (codigos obtenidos con el SDK de JavaScript).
    let tok = await canjear("");
    const errMsg = (t) => `${t?.error?.message || ""}`;
    if (!tok.access_token && (tok?.error?.error_subcode === 36008 || /redirect_uri/i.test(errMsg(tok)))) {
      console.log("CONECTAR: reintentando el canje con redirect_uri vacio");
      tok = await canjear("&redirect_uri=");
    }
    if (!tok.access_token) {
      console.error("CONECTAR: fallo el canje del codigo:", JSON.stringify(tok));
      const e = tok?.error || {};
      return res.json({
        ok: false,
        mensaje: `Meta rechazó el código.\nMotivo: ${e.message || "desconocido"}\n(código ${e.code ?? "?"}${e.error_subcode ? " / subcódigo " + e.error_subcode : ""})`,
      });
    }
    const auth = { Authorization: `Bearer ${tok.access_token}` };

    // 2) Cuentas de WhatsApp (WABA) que se acaban de compartir con tu app.
    //    Si la pagina no recibio el aviso de Meta, las buscamos con debug_token.
    let wabaIds = wabaRecibido ? [String(wabaRecibido)] : [];
    if (!wabaIds.length) {
      const dbgRes = await fetch(
        g(`debug_token?input_token=${encodeURIComponent(tok.access_token)}&access_token=${encodeURIComponent(FB_APP_ID + "|" + APP_SECRET)}`)
      );
      const dbg = await dbgRes.json();
      const scopes = dbg?.data?.granular_scopes || [];
      const ws = scopes.find((x) => x.scope === "whatsapp_business_management") ||
        scopes.find((x) => x.scope === "whatsapp_business_messaging");
      wabaIds = (ws?.target_ids || []).map(String);
      console.log(`CONECTAR: WABA encontradas con debug_token: ${JSON.stringify(wabaIds)}`);
      if (!wabaIds.length) console.error("CONECTAR: debug_token sin WABA:", JSON.stringify(dbg));
    }
    if (!wabaIds.length) {
      return res.json({
        ok: false,
        mensaje: "Meta no compartió ninguna cuenta de WhatsApp con la app. Repite el proceso y revisa que aceptas todos los permisos.",
      });
    }

    // 3) Suscribir tu app a cada cuenta para que lleguen los mensajes al webhook
    const lineas = [];
    let todoOk = true;
    for (const wabaId of wabaIds) {
      const subRes = await fetch(g(`${encodeURIComponent(wabaId)}/subscribed_apps`), { method: "POST", headers: auth });
      const sub = await subRes.json();
      if (!subRes.ok) {
        todoOk = false;
        console.error(`CONECTAR: fallo subscribed_apps (${wabaId}):`, JSON.stringify(sub));
        lineas.push(`❌ No se pudo suscribir la cuenta ${wabaId}. Revisa los logs de Railway.`);
        continue;
      }
      const numRes = await fetch(g(`${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name`), { headers: auth });
      const num = await numRes.json();
      const nums = num?.data || [];
      console.log(`CONECTAR OK: waba ${wabaId} | numeros: ${JSON.stringify(nums)}`);
      if (!nums.length) lineas.push(`Cuenta ${wabaId}: conectada (sin números visibles aún, la sincronización puede tardar).`);
      for (const n of nums) lineas.push(`Número: ${n.display_phone_number} | ID: ${n.id}`);
    }

    return res.json({
      ok: todoOk,
      mensaje: `${todoOk ? "✅ ¡Conectado!" : "⚠️ Conexión incompleta"}\n${lineas.join("\n")}\n\nEscríbele "hola" a ese número desde otro celular para probar el bot.`,
    });
  } catch (e) {
    console.error("CONECTAR: error:", e);
    return res.json({ ok: false, mensaje: "Error inesperado. Revisa los logs de Railway." });
  }
});

/* ------------------------------------------------------------------ */
/*  Panel de conversaciones (/panel) y MCP para Claude (/mcp)          */
/* ------------------------------------------------------------------ */

// Envia un texto libre desde el panel o desde Claude, por el numero que atiende a ese cliente
async function enviarManual(to, texto, origen, asesor) {
  const c = await historial.contacto(to);
  // Meta solo permite texto libre dentro de las 24 h siguientes al ultimo mensaje del cliente
  if (!historial.ventanaAbierta(c)) {
    return {
      ok: false,
      error: c
        ? "Pasaron más de 24 h desde el último mensaje de este cliente. Meta solo permite escribirle con una plantilla aprobada."
        : "Este número no le ha escrito al bot. Meta solo permite iniciar la conversación con una plantilla aprobada.",
    };
  }
  const phoneId = c?.phone_id || PHONE_NUMBER_ID;
  return contexto.run({ phoneId, origen, asesor }, () =>
    sendMessageDetallado({ to, type: "text", text: { preview_url: true, body: texto } })
  );
}

/* ------------------------------------------------------------------ */
/*  Seguimiento: el cliente no respondio al bot                        */
/* ------------------------------------------------------------------ */

// Si el cliente deja de responderle al bot, a las SEGUIMIENTO_HORAS (23 h por defecto) le preguntamos
// como le parecio la informacion. Se envia antes de las 24 h porque despues Meta cierra la ventana y
// solo permitiria plantillas pagas. SEGUIMIENTO_HORAS=0 lo desactiva.
const SEGUIMIENTO_HORAS = Number(process.env.SEGUIMIENTO_HORAS ?? 23);
const ID_SEGUIMIENTO_NO = "seguimiento_no";
const SEGUIMIENTO_CADA_MS = 5 * 60 * 1000;

const primerNombre = (n) => {
  const t = String(n || "").trim();
  return t && !t.startsWith("@") ? " " + t.split(/\s+/)[0] : "";
};

// Etiqueta de los clientes a los que se les envio el seguimiento
const ETIQUETA_SEGUIMIENTO = "Cliente en seguimiento";

// Texto sin botones: despues del seguimiento el bot queda detenido y le responde un asesor
const sendSeguimiento = (to, nombre) =>
  sendText(
    to,
    `¡Hola${primerNombre(nombre)}! 👋 ¿Cómo te pareció la información que te enviamos?\n\n¿Necesitas asistencia adicional con tu requerimiento? Cuéntanos y un asesor te ayudará. 😊`
  );

// Agrega una etiqueta al contacto si aun no la tiene
async function agregarEtiqueta(wa_id, etiqueta) {
  const c = await historial.contacto(wa_id);
  const etiquetas = c?.etiquetas || [];
  if (etiquetas.some((e) => e.toLowerCase() === etiqueta.toLowerCase())) return;
  await historial.ponerEtiquetas(wa_id, [...etiquetas, etiqueta]);
}

async function revisarSeguimientos() {
  if (!(SEGUIMIENTO_HORAS > 0 && SEGUIMIENTO_HORAS < 24)) return;
  const ahora = Math.floor(Date.now() / 1000);
  const desde = ahora - 24 * 3600 + 15 * 60; // con 15 min de margen antes de que cierre la ventana
  const hasta = ahora - SEGUIMIENTO_HORAS * 3600;
  const noAntesDe = ahora - 7 * 24 * 3600; // maximo un seguimiento por semana por cliente
  const candidatos = (await historial.candidatosSeguimiento({ desde, hasta, noAntesDe })) || [];
  for (const c of candidatos) {
    // Solo si lo ultimo de la conversacion lo envio el bot (el cliente no le respondio).
    // Si respondio un asesor o el cliente escribio de ultimo, lo atiende una persona.
    const [ultimo] = (await historial.mensajes(c.wa_id, { limite: 1 })) || [];
    if (ultimo?.origen !== "bot") continue;
    if (!(await historial.marcarSeguimiento(c.wa_id, ahora, noAntesDe))) continue;
    console.log(`SEGUIMIENTO: ${c.wa_id} no respondió al bot en ${SEGUIMIENTO_HORAS} h, se le pregunta cómo le pareció la información y pasa a un asesor`);
    const enviado = await contexto
      .run({ phoneId: c.phone_id || PHONE_NUMBER_ID }, () => sendSeguimiento(c.wa_id, c.nombre))
      .catch((e) => (console.error("Error enviando seguimiento:", e), false));
    if (!enviado) continue;
    // Despues del seguimiento lo atiende una persona: modo humano, pendiente de asesor y etiqueta
    await historial.pausarBot(c.wa_id, true);
    await historial.marcarAsesor(c.wa_id, true, `Seguimiento: no respondió al bot en ${SEGUIMIENTO_HORAS} h`);
    await agregarEtiqueta(c.wa_id, ETIQUETA_SEGUIMIENTO);
  }
}
if (require.main === module) {
  setInterval(() => revisarSeguimientos().catch((e) => console.error("Seguimiento:", e)), SEGUIMIENTO_CADA_MS).unref();
  setTimeout(() => revisarSeguimientos().catch((e) => console.error("Seguimiento:", e)), 60 * 1000).unref();
}

// Imagen enviada desde el panel: se sube a Meta y se envía con su id (misma regla de 24 h)
async function enviarImagen(to, buffer, mime, caption, asesor) {
  const c = await historial.contacto(to);
  if (!historial.ventanaAbierta(c)) {
    return { ok: false, error: "Pasaron más de 24 h desde el último mensaje de este cliente. Meta solo permite escribirle con una plantilla aprobada." };
  }
  const phoneId = c.phone_id || PHONE_NUMBER_ID;
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mime);
  form.append("file", new Blob([buffer], { type: mime }), mime === "image/png" ? "imagen.png" : "imagen.jpg");
  let media;
  try {
    const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneId}/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` },
      body: form,
      signal: AbortSignal.timeout(60000),
    });
    media = await r.json().catch(() => ({}));
    if (!r.ok || !media.id) {
      console.error("Error subiendo imagen a Meta:", r.status, JSON.stringify(media));
      return { ok: false, error: JSON.stringify(media) };
    }
  } catch (e) {
    console.error("Error de red subiendo imagen:", e.cause?.code || e.message);
    return { ok: false, error: JSON.stringify({ error: { message: "No se pudo subir la imagen a Meta. Intenta de nuevo." } }) };
  }
  return contexto.run({ phoneId, origen: "panel", asesor }, () =>
    sendMessageDetallado({ to, type: "image", image: { id: media.id, ...(caption ? { caption } : {}) } })
  );
}

// "Lanzar bot" desde el panel o Claude: reinicia la conversacion del cliente y le envia el menu
// principal (por si el bot no se activo solo). Si estaba en modo humano, reactiva el bot.
async function lanzarBot(wa_id, quien) {
  const c = await historial.contacto(wa_id);
  if (!c) return { ok: false, error: "Este número no le ha escrito al bot." };
  if (!historial.ventanaAbierta(c)) {
    return { ok: false, error: "Pasaron más de 24 h desde el último mensaje de este cliente. Meta solo permite escribirle con una plantilla aprobada." };
  }
  const reactivado = !!c.bot_pausado;
  if (reactivado && !(await historial.pausarBot(wa_id, false))) return { ok: false, error: "No se pudo reactivar el bot." };
  sessions.delete(wa_id);
  console.log(`Bot lanzado manualmente para ${wa_id}${quien ? ` por ${quien}` : ""}${reactivado ? " (estaba en modo humano)" : ""}`);
  const enviado = await contexto.run({ phoneId: c.phone_id || PHONE_NUMBER_ID }, () => sendMainMenu(wa_id));
  return enviado ? { ok: true, reactivado } : { ok: false, error: "Meta no aceptó el menú. Revisa los registros e intenta de nuevo." };
}

/* ------------------------------------------------------------------ */
/*  Leads de anuncios: campaña y conjunto desde la API de Marketing     */
/* ------------------------------------------------------------------ */

// El mensaje del anuncio solo trae el ID del anuncio. La campaña y el conjunto (adset) se consultan a Meta.
// Requiere un token con permiso ads_read: META_ADS_TOKEN (si no existe, se intenta con WHATSAPP_TOKEN).
const ADS_TOKEN = process.env.META_ADS_TOKEN || WHATSAPP_TOKEN;
const anuncioFallido = new Map(); // id del anuncio -> cuándo falló (se reintenta cada hora)
let avisoAdsRead = false;
async function resolverAnuncio(id) {
  if (!id || !ADS_TOKEN || Date.now() - (anuncioFallido.get(id) || 0) < 60 * 60 * 1000) return;
  try {
    const r = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(id)}?fields=name,adset{id,name},campaign{id,name}`,
      { headers: { Authorization: `Bearer ${ADS_TOKEN}` }, signal: AbortSignal.timeout(10000) }
    );
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(j.error?.message || `HTTP ${r.status}`);
    anuncioFallido.delete(id);
    await historial.completarAnuncio(id, {
      ad_name: j.name, adset_id: j.adset?.id, adset_name: j.adset?.name, campaign_id: j.campaign?.id, campaign_name: j.campaign?.name,
    });
  } catch (e) {
    anuncioFallido.set(id, Date.now());
    if (!avisoAdsRead) console.warn(`Leads: no se pudo consultar el anuncio ${id} en Meta (¿falta META_ADS_TOKEN con ads_read?):`, e.message);
    avisoAdsRead = true;
  }
}
const resolverAnuncios = async () => {
  const ids = (await historial.anunciosSinCampana()) || [];
  await Promise.all(ids.map(resolverAnuncio));
};
historial.eventos.on("lead", (l) => {
  console.log(`LEAD ${l.tipo}: ${l.wa_id}${l.source_id ? ` | anuncio ${l.source_id} (${l.site_source})` : ""}`);
  if (l.tipo === "anuncio" && l.source_type === "ad") resolverAnuncio(l.source_id);
});

// Número de WhatsApp del negocio (para armar los enlaces wa.me de los códigos de rastreo)
let numeroCache = null;
async function numeroWhatsApp() {
  if (numeroCache) return numeroCache;
  if (process.env.NUMERO_WHATSAPP) return (numeroCache = process.env.NUMERO_WHATSAPP.replace(/\D/g, ""));
  try {
    const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}?fields=display_phone_number`,
      { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (j.display_phone_number) numeroCache = String(j.display_phone_number).replace(/\D/g, "");
  } catch (e) {
    console.warn("No se pudo leer el número de WhatsApp:", e.message);
  }
  return numeroCache;
}

require("./panel")(app, { historial, enviarManual, enviarImagen, lanzarBot, adminOk, negocio: NEGOCIO, resolverAnuncios, numeroWhatsApp });
require("./mcp")(app, { historial, enviarManual, lanzarBot, negocio: NEGOCIO });

app.get("/", (_req, res) => res.send("Bot de WhatsApp funcionando ✅"));

if (require.main === module) {
  app.listen(PORT, () => console.log(`Servidor escuchando en el puerto ${PORT}`));
}

module.exports = { app, handleIncoming, sessions, revisarSeguimientos };
