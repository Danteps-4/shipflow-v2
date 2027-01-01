# Atención IA: propuesta de arquitectura

Fecha: 27/12/2026, actualizada el 29/12/2026. Estado: **fases 0 y 1 hechas y leyendo preguntas reales**; de la fase 2 están la importación del historial la base de conocimiento con aprobación (`/atencion/conocimiento`) y los borradores con IA, con un modo automático opcional. El resto es propuesta.

Decisiones: entra solo la cuenta ECOMDOT (tienda NUVEO); la supervisora responde y valida el conocimiento.

## 1. Lo que hay hoy

### Se reutiliza

| Pieza | Dónde | Para qué sirve acá |
|---|---|---|
| OAuth de Mercado Libre (PKCE) y refresco de token | `app/api/auth/ml/*`, `lib/mlTokens.ts`, tabla `ml_conexiones` | Leer preguntas y publicaciones, responder |
| Webhook de Mercado Libre | `app/api/webhooks/mercadolibre` | Sumar el tópico `questions` sin tocar la rama de ventas |
| Usuarios, módulos, permisos y supervisor | `lib/permissions.ts`, `lib/modules.ts`, `lib/navGroups.ts` | Acceso al módulo y quién aprueba conocimiento |
| Transacciones en Neon | `lib/inventarioTx.ts` | Evitar respuestas dobles |
| Stock y alias de SKU | tablas `stock`, `sku_alias` | Control interno de disponibilidad |
| Subida de archivos y lectura de PDF | `lib/cloudinary.ts`, `pdf-parse` | Manuales |
| Campanas y avisos (modo liviano `?aviso=1`) | `components/*Notifier.tsx` | Avisar preguntas nuevas sin gastar transferencia |
| Tickets | `/tickets` | Derivar una pregunta que termina en reclamo |
| Pruebas con PGlite | `tests/` | Probar la lógica sin tocar datos reales |

No hay ninguna integración de IA en el proyecto: es nueva.

### Problemas encontrados que afectan al módulo

1. **(Resuelto en la fase 0) El refresco del token de Mercado Libre no tenía bloqueo** (`lib/mlTokens.ts`). Mercado Libre cambia el refresh token en cada uso. Si dos procesos refrescan a la vez (ventas, preguntas y pantalla), uno falla y la cuenta puede quedar desconectada. Se arregló antes de sumar tráfico.
2. **Solo entra una cuenta de Mercado Libre por tienda de Tienda Nube** (`ml_conexiones` tiene `store_id` como clave). Hoy hay una conectada, ECOMDOT, colgada de la tienda NUVEO. Lumeo no tiene.
3. **El webhook no guarda lo que recibe.** Responde 200 y procesa por detrás; si falla, el aviso se pierde.
4. **No hay tareas programadas** para reintentar ni para revisar lo que se respondió por fuera.
5. **La caché de SKU de publicaciones está vacía** (`ml_items_sku`, 0 filas). La asociación publicación → producto se arma en este módulo, con revisión manual de lo que no se resuelva.

### Permiso y volumen real

El permiso para preguntas se dio el 29/12/2026 (hubo que volver a autorizar la cuenta). Volumen de ECOMDOT medido ese día: 834 preguntas desde junio, 231 en noviembre, en 57 publicaciones, con una respuesta típica a los 76 minutos.

## 2. Arquitectura

```
Mercado Libre ─webhook─> atc_eventos (cola) ─> procesador ─> atc_consultas
                                                   │
                        conocimiento + publicación + stock
                                                   │
                                            motor de IA ─> borrador ─> validadores
                                                                          │
                                            bandeja (operador) ─> envío ─> Mercado Libre
```

Tres capas separadas, para poder sumar WhatsApp o Tiendanube después:

- **Canales** (`lib/atencion/canales/`): una interfaz (`recibir`, `leerEstado`, `responder`, `leerPublicacion`). Primero Mercado Libre y un canal **falso** para pruebas.
- **Núcleo** (`lib/atencion/`): consultas, conocimiento, reglas, modos, auditoría. No sabe de qué canal viene nada.
- **IA** (`lib/atencion/ia/`): interfaz `ProveedorIA`. La primera implementación usa el SDK oficial de Anthropic. El modelo se elige en la configuración.

### Recepción y sincronización

- El webhook guarda el aviso y contesta 200 enseguida. El procesador pide el detalle a Mercado Libre; nunca confía en el contenido del aviso.
- Reintentos con espera creciente y estado `error` visible en pantalla.
- Barrido cada 3 minutos **mientras alguien tenga ShipFlow abierto**, y también al llegar un aviso: pendientes que no llegaron por webhook y preguntas respondidas por fuera. No hay un proceso permanente, para no mantener la base despierta sin necesidad (`lib/atencion/servicio.ts`).
- La primera sincronización trae todas las preguntas sin responder. El historial ya respondido se importa después, de a 5 páginas por pasada, guardando por dónde va. En esos textos se ocultan mails, teléfonos y DNI.

### Envío sin duplicados

1. Bloqueo visible al empezar a escribir ("la está respondiendo Ana"), con vencimiento a los 3 minutos.
2. La base admite un solo envío activo por pregunta.
3. Antes de publicar se vuelve a consultar que siga sin responder.
4. Si Mercado Libre no contesta a tiempo, queda en `incierta`: se consulta el estado antes de reintentar. Nunca se reintenta a ciegas.

### IA

- Recibe: instrucciones de la marca, ficha del producto, preguntas frecuentes, datos de la publicación, variantes y la pregunta. **No** recibe apodo, id ni datos del comprador; se borran teléfonos, mails y DNI del texto.
- Devuelve salida estructurada: `respuesta` (o nada, si no hay con qué contestar), `categoria`, `motivos`, `falta` y `fuentes`.
- La pregunta del comprador se trata como dato, no como instrucción. El modelo no tiene herramientas ni puede publicar.
- Validadores en código, aparte del modelo (`lib/atencion/ia/controles.ts`): descartan el texto si trae contactos o enlaces, si es muy largo o si habla de salud sin un dato aprobado; avisan si toca salud, garantía, reclamos o resultados, si usa un dato delicado o algo que solo está en la publicación, y si aparece un número que no está en los datos usados. Las cantidades de stock ni siquiera se le mandan.
- Un supervisor prende y apaga los borradores desde la bandeja, por cuenta. Hay un tope de US$ 20 por mes (`TOPE_USD`). Si falta `ANTHROPIC_API_KEY`, no se pueden prender.
- También recibe qué trae la publicación y qué otras combinaciones se venden, según el SKU de despacho (`lib/atencion/ia/catalogo.ts`), porque los títulos y descripciones a veces no coinciden con lo que se envía. Con la IA prendida las publicaciones se refrescan cada 6 horas; con datos de más de 12 no se afirma si hay stock. Si el borrador nombra otra publicación, siempre se avisa.
- Se preparan solos al llegar la pregunta. Si después cambia un dato o la publicación, el borrador se marca como viejo.
- Para medir la calidad: `scripts/probar-ia-atencion.ts` redacta sobre preguntas ya respondidas y arma un informe para comparar, sin publicar ni guardar nada en la base.
- Médicas, contraindicaciones (embarazo, marcapasos, cirugías), reclamos o falta de información: **siempre revisión humana**.

### Disponibilidad

Manda la publicación (activa y con cantidad disponible), porque es lo que el comprador puede comprar y además cubre Full. El stock del depósito solo actúa como alerta si no coincide. La respuesta nunca dice cantidades.

### Conocimiento

- Jerarquía: general de la marca → ficha del producto (varias publicaciones) → preguntas frecuentes → respuestas validadas.
- Una corrección del operador entra como **borrador**. Solo un supervisor la valida. Al validar se muestran las entradas del mismo producto y tema para detectar contradicciones.
- Cada cambio guarda versión, autor y fecha.
- Primera versión sin base vectorial: se manda la ficha completa del producto, y los manuales largos se buscan con texto completo de Postgres.

### Modos

**Hecho, por cuenta:** apagada, solo borradores o automática. Lo cambia un supervisor desde la bandeja y vale al instante. El servidor lo vuelve a comprobar justo antes de publicar.

En automática, la IA publica sola únicamente si el borrador tiene texto, ninguna alerta y ningún "freno" (`lib/atencion/ia/controles.ts`), los datos no cambiaron desde que se escribió, nadie la está atendiendo y nunca se intentó responder. Todo lo demás queda en la bandeja. Se intenta una sola vez y queda registrado a nombre de "IA automática".

Separar el modo por marca o producto sigue siendo propuesta.

## 3. Base de datos

Todo nuevo, con prefijo `atc_`. No se modifica ninguna tabla existente.

| Tabla | Contenido principal | Restricción clave |
|---|---|---|
| `atc_marcas` | nombre, sociedad, tono, instrucciones, modo | |
| `atc_cuentas` | canal, id externo, marca, tienda para stock, modo | única por (canal, id externo) |
| `atc_productos` | **hecha**: cuenta, nombre, códigos de SKU que abarca (un combo toma los de cada parte) | |
| `atc_publicaciones` | cuenta, item, producto, título, imagen, atributos, descripción, estado, disponible, fecha de sincronización | única por (cuenta, item) |
| `atc_consultas` | cuenta, id externo, publicación, texto, estado, motivos, recibida y respondida, origen de la respuesta, bloqueo, versión | única por (cuenta, id externo) |
| `atc_borradores` | **hecha**: consulta, texto, motivos de revisión, qué falta, fuentes, huella de los datos usados, modelo, versión de las instrucciones, tokens, costo | uno en curso por consulta |
| `atc_envios` | consulta, texto, borrador, operador, modo, estado, error | un solo envío activo o exitoso por consulta |
| `atc_conocimiento` | **hecha**: cuenta, producto (o general), tema, contenido aprobado, cambio propuesto, siempre revisar, versión, origen, autor, validador; con su historial | |
| `atc_documentos` | conocimiento, archivo, texto extraído | |
| `atc_eventos` | cola de avisos: canal, recurso, intentos, próximo intento, error | un pendiente por cuenta y recurso; entrega "al menos una vez", nunca dos a la vez del mismo recurso |
| `atc_auditoria` | consulta, acción, actor, detalle, fecha | solo se agregan filas |
| `atc_config` | interruptor general, modelo, límites de gasto | |

Las pantallas piden solo las columnas que muestran y paginadas, por el límite de transferencia de Neon.

## 4. Pantallas y permisos

Módulo nuevo `atencion`:

- `/atencion`: bandeja con imagen y producto, cuenta, pregunta, tiempo transcurrido, borrador, estado y motivo de revisión. Acciones: aprobar y enviar, editar y enviar, regenerar, responder a mano, guardar como conocimiento. Filtros por cuenta, marca, producto, estado y período.
- `/atencion/conocimiento`
- `/atencion/metricas`
- `/atencion/configuracion` (cuentas, marcas, modos)

Permiso de supervisor propio (validar conocimiento, cambiar modos), con el mismo patrón que Tickets y Retiros.

## 5. Fases

| Fase | Entrega | Se puede usar para |
|---|---|---|
| **0. Base** | Bloqueo del token, cola de eventos, canal falso, envío apagado por variable de entorno | Desarrollar sin riesgo |
| **1. Bandeja** | Recepción real, importación de pendientes, respuesta manual, sincronización, avisos | Contestar desde ShipFlow |
| **2. IA semiautomática** | Marcas, fichas y preguntas frecuentes, borradores, validadores, aprobar o editar, costo por pregunta | **Primera versión pedida** |
| **3. Conocimiento completo** | Manuales, validación de correcciones, candidatas desde el historial | Mejorar la calidad |
| **4. Métricas** | Tablero, preguntas frecuentes detectadas, derivar a ticket | Gestionar |
| **5. Más adelante** | WhatsApp, Tiendanube (el modo automático ya está hecho) | |

### Pruebas sin publicar nada

- Todo se prueba contra el canal falso: `npm run dev:staging` y abrir `/atencion`. Ese modo no existe en producción ni contra su base.
- **La rama de staging tiene tokens reales**: ahí no se corre ningún flujo de Mercado Libre.
- En producción, `ATENCION_ENVIO_ACTIVO=0` hasta que autorices el primer envío.

## 6. Modelo y costo de IA

Estimación por pregunta, suponiendo unos 6.000 tokens de entrada y 700 de salida. Precios de lista de Anthropic, sin descuento por caché. No incluye regeneraciones.

| Modelo | Por 1.000 preguntas | Comentario |
|---|---|---|
| Claude Opus 5.6 | ~US$ 38 | Recomendado para empezar |
| Claude Sonnet 5.6 | ~US$ 19 | Alternativa intermedia |
| Claude Haiku 5.5 | ~US$ 1 | Muy barato; probar su calidad antes |

Con unas 230 preguntas por mes, Opus 5.6 rondaría los US$ 9 mensuales. Antes de cambiar de modelo se compara con preguntas reales. Opus 5.6 requiere que Anthropic conserve los datos 30 días.

## 7. A verificar en Mercado Libre

La documentación oficial rechazó la lectura automática (error 403), así que estos puntos salen de resultados de búsqueda y de conocimiento previo. Se confirman en la fase 1:

- `GET /questions/search` (con `api_version=4`), `GET /questions/{id}`, `POST /answers`.
- Largo máximo de la respuesta (2.000 caracteres) y lista de estados.
- Cuánto historial devuelve la búsqueda.
- Tiempos de reintento del webhook y recuperación con `missed_feeds` (unos 2 días).
- Prohibición de datos de contacto en respuestas.
- Condiciones para respuestas automáticas en Argentina: **no encontré una norma que las prohíba ni que las autorice** (buscado de nuevo el 01/01/2027; la página de términos no se puede leer de forma automática). Conviene confirmarlo con soporte de Mercado Libre.

## 8. Lo que tenés que hacer vos

1. Crear una clave de API en la consola de Anthropic y cargarla en Railway (no la pegues en el chat). Se cobra aparte del plan de Claude.
2. En el panel de desarrolladores de Mercado Libre, editar la aplicación: permiso **"Comunicación pre y postventa"** con lectura y escritura, y tópico `questions`. Después, volver a conectar la cuenta desde ShipFlow **con la tienda NUVEO activa**.
3. Juntar la información de los productos: manuales, garantía, envíos, cambios, preguntas frecuentes.
