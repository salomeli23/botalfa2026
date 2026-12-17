# Bot de WhatsApp con menú interactivo

Bot en Node.js que usa la Cloud API de Meta. Muestra un menú con botones, una lista de opciones y responde según lo que elija el usuario.

## 1. Instalar

```bash
npm install
cp .env.example .env
```

Abre `.env` y completa:

| Variable | Dónde se obtiene |
|---|---|
| `WHATSAPP_TOKEN` | developers.facebook.com → tu app → WhatsApp → API Setup (para producción, crea un token permanente con un Usuario del sistema) |
| `PHONE_NUMBER_ID` | Misma pantalla de API Setup |
| `VERIFY_TOKEN` | Un texto que inventes tú |
| `APP_SECRET` | Configuración de la app → Básica → Clave secreta |

## 2. Ejecutar en local

```bash
npm start
```

En otra terminal, expón el puerto con ngrok:

```bash
ngrok http 3000
```

## 3. Configurar el webhook en Meta

1. En tu app: **WhatsApp → Configuration → Webhook → Edit**.
2. **Callback URL:** `https://TU-URL-DE-NGROK/webhook`
3. **Verify token:** el mismo `VERIFY_TOKEN` de tu `.env`.
4. Guarda y, en **Webhook fields**, suscríbete a **messages**.

## 4. Probar

Escríbele "hola" al número del bot desde tu WhatsApp. Debe responder con el menú de 3 botones. El botón "Más opciones" abre la lista.

## Personalizar

- Textos de respuesta: objeto `respuestas` en `server.js`.
- Botones: función `sendMainMenu` (máx. 3 botones, título de hasta 20 caracteres).
- Lista: función `sendListMenu` (hasta 10 filas en total).

## Para dejarlo en producción

Sube el proyecto a un servicio con HTTPS fijo (Render, Railway, Fly.io o un VPS) y cambia la Callback URL del webhook por la URL definitiva. Ya no necesitas ngrok.

## Panel de conversaciones y MCP para Claude

### Panel `/panel`

Abre `https://TU-APP.up.railway.app/panel` e ingresa tu `ADMIN_KEY`. Desde ahí puedes:

- Ver en tiempo real todas las conversaciones. Cada mensaje indica quién lo escribió: 👤 cliente, 🤖 bot, 📱 teléfono (lo que respondes desde la app WhatsApp Business), 💻 panel o ✨ Claude.
- Ver primero, con la etiqueta **asesor**, a los clientes que pidieron hablar con un asesor, junto con el motivo. Cuando los atiendas, pulsa **Marcar atendido**.
- Responder desde el panel. El mensaje sale por el número del negocio y también aparece en tu celular.
- **Varios asesores a la vez:** todos entran con la misma `ADMIN_KEY`, pero cada uno escribe su nombre. Cada respuesta del panel muestra quién la envió (por ejemplo, *💻 Andrea*). Arriba ves quién más está conectado, y en cada chat aparece *👀 Andrea está viendo este chat* para no responderle dos veces al mismo cliente.
- **Modo humano:** el botón **⏸ Detener bot** de una conversación hace que el bot deje de responderle a ese cliente, para que lo atiendas tú desde el panel o el celular. Sus mensajes se siguen guardando y aparecen en el panel. Con **▶ Reactivar bot** vuelve a responder automáticamente. En la lista, esos clientes aparecen con la etiqueta *👤 humano* y puedes filtrarlos.
- **Imágenes:** con el botón **📎** (o pegando una imagen con Ctrl+V) puedes enviar fotos al cliente. El texto que escribas va como pie de foto. Las imágenes que no son JPG/PNG o pesan más de 4,5 MB se convierten automáticamente a JPG.
- **Orden de los chats:** la lista muestra primero los chats más recientes y cuánto tiempo pasó desde el último mensaje ("hace 5 min", "hace 2 h"). En rojo con ⏳ aparecen los clientes cuyo último mensaje no ha sido respondido.
- **Seguimiento automático:** si el cliente deja de responderle al bot, a las `SEGUIMIENTO_HORAS` (en Railway está en 5 h; por defecto 23 h) el bot le pregunta cómo le pareció la información y si necesita asistencia adicional. En ese momento el cliente **pasa a modo humano** (el bot se detiene), queda pendiente de asesor y recibe la etiqueta **Cliente en seguimiento**, para que un asesor continúe la conversación. Debe enviarse antes de las 24 h, porque después Meta cierra la ventana y solo permite plantillas pagas. No se envía si el bot está detenido, si un asesor ya respondió o si el cliente escribió de último; máximo uno por semana por cliente. `SEGUIMIENTO_HORAS=0` lo desactiva.
- **Cliente pide asesor:** si el cliente toca *Hablar con asesor* o escribe que quiere un asesor o una persona ("quiero hablar con un asesor", "necesito asesoría"), el bot le avisa que un asesor le escribirá, **se detiene (modo humano)** y le pone la etiqueta **Cliente pide Asesoría**. Para que el bot vuelva a responderle, usa **▶ Reactivar bot** o **🤖 Lanzar bot**.
- **Lanzar bot:** si el bot no se activó solo (por ejemplo, el cliente escribió algo que no reconoció), el botón **🤖 Lanzar bot** del chat le envía el menú principal y reinicia su conversación. Si estaba en modo humano, también reactiva el bot. Solo funciona dentro de las 24 h desde el último mensaje del cliente. Claude puede hacer lo mismo con la herramienta `lanzar_bot` del MCP.
- Organizar a los clientes con **etiquetas**, como en un CRM (Cotizado, Agendado, Cliente…). En una conversación, escribe la etiqueta en *+ Agregar etiqueta* o elige una de la lista. Para quitarla, pulsa la ×. Debajo del buscador aparecen todas las etiquetas con su número de clientes: pulsa una para filtrar.

### Estadísticas de leads `/panel/estadisticas`

En el panel, el botón **📊 Estadísticas** muestra de dónde llegaron los leads. Se puede filtrar por **Hoy**, **Ayer**, los últimos 7 o 30 días, o elegir fechas en el calendario. Todas las fechas van en hora de Colombia.

- **Tipos de lead (KPI):**
  - **Anuncio (pago):** el cliente llegó tocando un anuncio de WhatsApp (Click to WhatsApp).
  - **Orgánico:** escribió por su cuenta.
  - **Interno:** el negocio le escribió primero (desde el celular, el panel o Claude) y el cliente respondió.
  - **Sin datos de origen:** conversaciones de antes de que el bot empezara a guardar el origen.
- **Qué cuenta como lead:** cada conversación nueva, es decir, la primera vez que el cliente escribe o cuando vuelve después de 7 días sin escribir. Si llega desde un anuncio cuenta siempre, salvo que repita el mismo anuncio en menos de 24 h.
- **Datos de cada lead:** de los anuncios se muestran Site source (Facebook o Instagram), Campaign ID, Adset ID y Ad ID, con sus nombres, el título del anuncio y las etiquetas del cliente. Cada lead abre su conversación con un clic.
- **Descargar CSV:** exporta los leads del rango, incluido `ctwa_clid` para cruzarlos con Meta Ads.
- **Campaign ID y Adset ID:** el mensaje de WhatsApp solo trae el Ad ID. La campaña y el conjunto se consultan a la API de Marketing de Meta, y para eso hace falta un token con permiso **`ads_read`** en la variable **`META_ADS_TOKEN`**. Se crea en business.facebook.com → Usuarios del sistema → Generar token, marcando `ads_read` y asignando la cuenta publicitaria. Mientras no exista, esas columnas quedan vacías; cuando se agregue, se completan solas, también para los leads anteriores.
- **Códigos de rastreo (TikTok y otras fuentes):** TikTok no le dice a WhatsApp de qué anuncio viene el cliente, así que se usa un código.
  - En **🔗 Códigos de rastreo** se crea un código (ej. `TK1`) con su fuente, tipo (anuncio u orgánico), campaña, grupo de anuncios y anuncio. El panel da un enlace `wa.me` con un mensaje ya escrito que incluye el código; ese enlace va en el anuncio o en la bio de TikTok.
  - Cuando un cliente envía un mensaje con el código (sin importar mayúsculas), el lead queda como esa fuente, con su campaña, grupo y anuncio. Cuenta aunque el cliente ya hubiera escrito antes, salvo que repita el mismo código en menos de 24 h.
  - Los códigos llevan de 3 a 12 letras y números, con al menos un número, para no confundirse con palabras normales. Si se borra un código, los leads que ya llegaron con él se conservan.
  - El número del enlace se lee de Meta; si hace falta otro, se puede poner en la variable `NUMERO_WHATSAPP`.

### MCP para Claude `/mcp`

Claude puede listar las conversaciones, leerlas, buscar mensajes, responder a los clientes y marcarlos como atendidos.

- **Claude (web, escritorio o móvil):** ve a Configuración → Conectores → *Agregar conector personalizado* y usa como URL `https://TU-APP.up.railway.app/mcp/TU_MCP_KEY`.
- **Claude Code:**
  ```bash
  claude mcp add --transport http alfa-whatsapp https://TU-APP.up.railway.app/mcp --header "Authorization: Bearer TU_MCP_KEY"
  ```

La clave forma parte de la URL, así que trátala como una contraseña.

### Variables nuevas en Railway

| Variable | Para qué sirve |
|---|---|
| `DATABASE_URL` | En Railway, *New → Database → PostgreSQL*. Luego, en el servicio del bot, agrega `DATABASE_URL = ${{Postgres.DATABASE_URL}}`. Sin esta variable el historial vive en memoria y se borra en cada despliegue. |
| `MCP_KEY` | Clave larga que inventas tú. Sin ella el MCP queda desactivado. |
| `ADMIN_KEY` | La misma clave de `/conectar`. También protege el panel. |

### Ver en el panel lo que respondes desde el celular

Si conectaste el número con `/conectar` en modo coexistencia, ve a developers.facebook.com → tu app → **WhatsApp → Configuration → Webhook fields** y suscríbete también a **`smb_message_echoes`**. Sin esa suscripción, lo que escribas desde la app WhatsApp Business no se verá en el panel.

### Ventana de 24 horas

El panel y Claude solo pueden enviar texto libre si el cliente escribió en las últimas 24 horas. Fuera de ese plazo, el panel oculta la caja de respuesta y Claude recibe un aviso. Para retomar el contacto hay que usar una plantilla aprobada por Meta.

## Recuerda

- Solo puedes escribir libremente dentro de las 24 horas siguientes al último mensaje del cliente. Fuera de ese plazo debes usar plantillas aprobadas por Meta.
- No subas tu `.env` a GitHub.
