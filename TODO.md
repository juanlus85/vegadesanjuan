## Solicitud: destello al cargar secciones

- [x] Evitar que al abrir una sección aparezca brevemente la portada inicial sin el formato de la aplicación; mostrar una carga discreta y conservar el contenido alternativo si JavaScript está desactivado. Comprobado localmente; pendiente de despliegue.

## Solicitud: botón en noticias

- [x] Permitir añadir, editar o quitar un botón opcional al final del texto de cada noticia, definiendo su texto y el enlace desde administración; conservar las noticias existentes sin botón y los borradores privados. Verificado con pruebas aisladas y compilación; pendiente de despliegue.

## Solicitud: vista previa de PDF en noticias

- [x] Si no se puede mostrar la vista previa, indicar que no está disponible y que se puede pulsar para abrir el PDF en una pestaña nueva. Verificado en la interfaz simulada; pendiente de despliegue.
- [x] Mostrar una pequeña captura de la primera página de los PDF en las noticias; al pulsarla, abrir el PDF en una pestaña nueva sin mostrar el nombre del archivo. Si la vista previa no se puede generar, conservar el acceso al documento. Se renderizó un PDF ficticio y se comprobó la interfaz simulada; falta verificar en el VPS.

## Solicitud: imágenes y PDF en noticias

- [x] Al abrir una imagen de una noticia con varias imágenes, permitir pasar a la anterior y a la siguiente desde el visor, sin incluir imágenes de otras noticias. Comprobado con datos simulados; pendiente de despliegue.
- [x] Permitir ampliar o descargar las imágenes al pulsarlas, sin mostrar el nombre del archivo en la página pública de noticias. Comprobado con datos simulados; pendiente de despliegue.
- [x] Abrir los PDF de las noticias directamente en una pestaña nueva, manteniendo la privacidad de los borradores y la descarga de otros archivos. Cabeceras comprobadas en entorno aislado; pendiente de comprobar el visor tras desplegar.

## Solicitud: fecha y archivo de noticias

- [x] Permitir editar la fecha mostrada en las noticias, de modo que las noticias antiguas puedan aparecer en el orden correspondiente por fecha. Verificado con datos sintéticos en entorno aislado; falta desplegar en el VPS.
- [x] Permitir marcar y desmarcar noticias como antiguas en administración; mostrarlas públicamente solo al pulsar «Ver noticias antiguas» al final de la sección de noticias. Verificado con datos sintéticos en entorno aislado; falta desplegar en el VPS.

## Solicitud: eliminar reservas

- [ ] Permitir eliminar definitivamente reservas y sus datos desde el detalle, con doble confirmación y sin acción en el listado. Retirar justificantes vinculados, sin afectar otras reservas; no efectuar devoluciones automáticas y advertir de los correos ya enviados. Implementado para pedidos públicos y para pedidos familiares manuales sin pagos, con las limitaciones documentadas; pendiente resolver los pedidos familiares con pagos o tarjeta y comprobar el despliegue. Las pruebas realizadas emplearon datos aislados, no reservas o pagos reales.

## Solicitud: noticias y comunicados

- [x] Crear una sección pública de noticias y comunicados con título, texto e imágenes y archivos adjuntos, adaptable a ordenador y móvil.
- [x] Permitir a administración crear y editar entradas, elegir si son públicas o borrador, y adjuntar, consultar o eliminar varios archivos e imágenes. Al eliminar un adjunto o una entrada, retirar sus archivos persistentes; los borradores no son públicos. Comprobado en entorno aislado; pendiente de despliegue y migración en el VPS.

## Solicitud: alinear el número de la calle

- [x] Evitar que el campo «Número» quede estirado o desalineado al seleccionar «Otra calle», manteniendo su tamaño normal en ordenador y móvil.
- [x] Al seleccionar «Otra» en urbanización, no pedir otro nombre y guardar la selección como «Otra».

## Solicitud: desplegables de domicilio para eventos

- [x] En el formulario de inscripción pública a eventos, ofrecer un desplegable de urbanizaciones que incluya «Otra», y un desplegable de calles que permita escribir el nombre si no figura en la lista. Mantener el domicilio en el pedido, correo, resumen y CSV.

## Solicitud: autoría en el pie

- [x] Mostrar en letra muy pequeña «Web desarrollada por Juan Luis Blanco Guzmán» junto a la versión del pie de página.

## Solicitud: ampliar la imagen del evento

- [x] Permitir pulsar la imagen de la ficha del evento para verla más grande en una ventana emergente, adaptable a móvil y con cierre accesible.

## Solicitud: destacar la agenda de actividades

- [x] Mostrar la agenda de actividades futuras más arriba y con mayor tamaño y protagonismo; conservar el contenido existente y adaptar la presentación a móvil.

## Solicitud: retirar dos mensajes técnicos

- [x] Quitar del paso de comprobante el texto sobre operaciones separadas y el texto sobre el identificador de recuperación; mantener el funcionamiento y los avisos de error.

## Solicitud: aviso de comprobante

- [x] En la segunda pantalla, remarcar que para confirmar las entradas es imprescindible aportar el comprobante de pago; si no puede enviarse en el momento, enviarlo a info@vegadesanjuan.es. Tras su comprobación se confirmará la reserva y hasta entonces los tickets no están garantizados.

## Solicitud: entrega de entradas desde la tabla

- [ ] Corregir que al aceptar la confirmación de «Entregar entradas» de un pedido público no se actualice la reserva; mantener la confirmación, las comprobaciones y los bloqueos, y mostrar avisos claros. Preparada la confirmación integrada; su funcionamiento en el VPS aún no se ha comprobado. No realizar entregas de prueba reales.

## Solicitud: mejorar el diseño del panel de eventos

- [x] Las tarjetas de eventos aprovechan el ancho disponible y se adaptan a pantallas grandes y móviles.
- [x] El listado de reservas agrupa los campos y permite consultar datos y acciones sin tener que recorrer una tabla muy ancha; se adapta a móviles y conserva filtros, resumen, CSV, detalles, comprobantes y controles de pago y entrega.

## Solicitud: mejorar los correos de reservas

- [x] Mostrar los correos de reserva pendiente y confirmada con un diseño claro adaptable a móviles, primero el texto personalizado y después los datos esenciales, sin frases técnicas innecesarias; mantener los datos de contacto, dirección, importes, pago y estado, y añadir un enlace al evento.
- [x] Permitir formato sencillo en los mensajes personalizados desde administración, sin introducir HTML inseguro y conservando texto alternativo y la cola de avisos existente.

## Solicitud: bloqueo al confirmar pago de una reserva pública

- [x] Cuando falle la confirmación de un pago, mostrar el motivo controlado que devuelve el servidor y facilitar la actualización y revisión de la reserva junto al bloqueo, sin desactivar las protecciones de resultados inciertos. Aclarar que «Bizum» no identifica por sí solo el movimiento bancario.

# Resultados de la aplicación — v1.3.5 desplegada y v1.4.0 en preparación

## Solicitud: ordenar los correos de reservas

- [x] En los correos de reserva públicos y familiares, pendientes y confirmados, mostrar primero el texto del mensaje y al final la información de la reserva, manteniendo exactamente el contenido existente.

## Solicitud: abrir cómodamente los detalles de una reserva

- [x] Abrir las opciones y justificantes de cada reserva en una ventana emergente adaptable y desplazable, sin enviar al final de la tabla; al cerrar, conservar el contexto de navegación y los controles de pago y entrega.

## Solicitud: dirección en el CSV

- [x] El CSV de reservas incluye la dirección (urbanización, calle, número, bloque, piso y letra) cuando conste; conserva el domicilio familiar completo aunque no esté desglosado.

## Solicitud: dirección y entrega en la tabla

- [x] Mostrar la dirección indicada (urbanización, calle y número) en la tabla de reservas.
- [x] Permitir marcar «Entregar entradas» desde la tabla y corregir una marca de entrega; ofrecer edición de la dirección en la ficha pública, manteniendo los controles de pago y auditoría.

## Solicitud: gestión de reservas en Eventos

- [x] Abrir por evento un submenú con el número de reservas vigentes, las hechas por socios y no socios y el total de tickets, desglosando socios adultos, socios niños e invitados; distinguir las declaraciones públicas de las cuentas y los desgloses históricos desconocidos.
- [x] Mostrar todas las reservas en una tabla responsive con datos principales, filtros y exportación de los resultados filtrados; al pulsar una reserva permitir consultar todos sus detalles y justificantes privados.
- [x] Permitir registrar individualmente el pago comprobado y marcar tickets entregados desde las fichas de esta pantalla, conservando las comprobaciones bancarias, permisos y controles existentes.

## Solicitud: visualizar justificantes PDF

- [ ] Ajustar la vista previa PDF de las reservas públicas para evitar la incompatibilidad de Chrome con CSP sandbox, manteniendo la autorización administrativa y las demás protecciones. Verificar la visualización tras desplegar; la descarga ya funciona según el usuario.

## Solicitud: nombre del titular de la transferencia

- [x] Mostrar «ASOC DE VECINOS VEGA DE SAN JUAN» como titular del IBAN de la asociación en formularios, paneles y avisos; no asignarlo a Bizum ni a cuentas históricas desconocidas.

## Solicitud: concepto para el pago de la reserva

- [x] Mostrar como concepto el nombre de la reserva para transferencia y Bizum, tanto en el formulario como en las instrucciones posteriores; si aún no se ha indicado el nombre, mostrar «Nombre de la reserva».

## Solicitud: retirar el texto sobre la clave de recuperación

- [x] Quitar del formulario el mensaje sobre los datos y la clave guardados en la pestaña, manteniendo la recuperación de solicitudes.

## Solicitud: simplificar la explicación de precios

- [x] Quitar del formulario «La declaración es informativa: no verifica tu condición de socio ni crea una familia o cuenta», sin cambiar el funcionamiento de la reserva.

## Solicitud: simplificar el resumen de la reserva

- [x] Retirar el texto sobre volver a consultar el estado y el botón «Actualizar estado» del resumen; mantener la consulta de estado al cargar la página y los avisos ante errores o reservas no pagables.

## Solicitud: identificar las entradas de socios

- [x] Al declarar que es socio, mostrar «Adultos Socios» y «Niños Socios»; para no socios mantener «Adultos» y «Niños», sin cambiar los cálculos.

## Solicitud: precio de asociado en el evento

- [x] En la ficha pública del evento, sustituir «Precio familiar» por «Precio Asociado», sin cambiar el importe.

## Solicitud: aviso de comprobación en la reserva pública

- [x] Indicar en letra pequeña: «La asociación comprobará si la información facilitada es correcta antes de la entrega de los tickets.»

## Solicitud: método de pago preferente en la reserva pública

- [x] Mostrar «Transferencia (Preferentemente)» premarcada cuando el evento la permita; conservar una elección explícita de Bizum y las solicitudes en recuperación. Si la transferencia no está permitida, no seleccionarla.

## Solicitud: título al compartir la web

- [x] Mostrar «Asociación de Vecinos Vega de San Juan» como título de la vista previa al compartir enlaces, incluido WhatsApp.

## Solicitud: enlace de Google Maps en eventos

- [x] Permitir introducir o borrar un enlace opcional de Google Maps al crear o editar cada evento y mostrarlo debajo del lugar en la ficha pública, sin exponer eventos no publicados.

## Solicitud: formulario de reserva del evento

- [x] Si quien reserva no es socio, solicitar solo adultos y niños; mantener la opción de invitados para socios. No mostrar el aviso sobre el máximo de entradas y las reservas por IP, manteniendo los límites internos.
- [x] Destacar el total con el texto «Importe provisional», sin incluir la explicación técnica sobre el cálculo del servidor.

## Solicitud: comunicación de las cuotas anuales

- [ ] No mostrar a vecinos o socios que 2026 está exento. Mantener internamente el tratamiento real de 2026 y los datos históricos. Explicar que cada cuota anual desde 2027 es exigible a partir del 1 de enero de su año, sin modificar el funcionamiento de las suscripciones.

## Solicitud: direcciones personalizadas de eventos

- [ ] Administración puede elegir, modificar o dejar vacío un identificador para la URL pública de cada evento, por ejemplo `/eventos/carteroreal`; se rechazan identificadores inválidos o duplicados.
- [ ] La agenda utiliza el identificador configurado y la ficha también sigue siendo accesible por su enlace numérico anterior, sin mostrar eventos no publicados. Los identificadores se conservan en MySQL y no alteran reservas, pagos ni imágenes.

## Solicitud: titular de la cuenta

- [x] Cuando se muestre el IBAN de la asociación, indicar también «Titular: ASOC DE VECINOS VEGA DE SAN JUAN», sin atribuirle destinos de Bizum o cuentas históricas desconocidas.

## Solicitud: agradecimiento al terminar la reserva

- [x] Al finalizar, mostrar «Gracias por su reserva. La reserva ha quedado registrada. Nos vemos en el evento» en lugar del diálogo y del mensaje anteriores, sin mostrar de nuevo el formulario de inmediato.

## Solicitud: texto del formulario de reserva

- [x] Sustituir «No pagues antes de confirmar el estado de la reserva» por «En el siguiente paso podrás adjuntar el comprobante de la transferencia»; adaptar el texto al comprobante de Bizum cuando se seleccione ese método.

## Solicitud: imágenes y fichas públicas de eventos

- [x] Administración puede añadir una imagen opcional al crear o editar un evento, sustituirla o eliminarla; el archivo anterior se elimina físicamente. Los borradores y los justificantes privados no se exponen.
- [x] En Actividades se muestra la imagen si existe y cada evento publicado enlaza a una página con su descripción, fecha y demás información disponible; se ofrece inscripción solo mediante el flujo que corresponda y cuando esté activo. No inventar hora ni lugar.

La compilación, el análisis de tipos y una comprobación aislada con base simulada y archivos temporales pasaron; falta verificar el despliegue en el VPS y el uso real desde el panel. No se realizaron reservas ni pagos.

## Solicitud: pagos manuales y formulario público del Cartero Real

- [ ] **Retirar temporalmente la tarjeta del alta y los eventos.** No ofrecer ni iniciar nuevos pagos con tarjeta en estos flujos; mantener el historial y la recepción de notificaciones de operaciones ya iniciadas, sin cancelar suscripciones existentes ni confundirlas con esta decisión.
- [ ] **Métodos por evento.** Al crear o editar un evento, administración elige si admite transferencia, Bizum o ambos. La transferencia muestra el IBAN de la asociación; Bizum muestra el dato configurado por administración. Ambos permiten adjuntar un comprobante de forma privada y siguen pendientes hasta la revisión administrativa.
- [ ] **Correos con datos familiares.** En los emails de reserva incluir nombre y datos disponibles de la familia, teléfono, email, urbanización, calle, número, bloque, piso, letra y comentarios, además de las entradas, importe y estado; enviar tanto a la organización como a la persona que reserva y mantener el aviso de pedido confirmado.
- [ ] **Reserva pública del Cartero Real.** Ofrecer un formulario accesible desde la web sin cuenta, cuya reserva aparezca en administración, permita los métodos habilitados y adjuntar comprobante, y genere los mismos avisos. Preguntar si declara ser socio: si responde no, adulto y niño cuestan 4 € cada uno; si responde sí, adulto y niño socios cuestan 2,50 € y cada invitado 4 €. Pedir nombre, email, teléfono, urbanización, calle, número, bloque, piso, letra y comentarios; bloque, piso y letra son opcionales. La declaración de socio requiere revisión y no crea por sí sola una familia, una cuenta ni un pago confirmado.

Las casillas sin marcar indican trabajo o validación pendiente; una descripción de implementación no implica que sea seguro aceptar pagos reales. El usuario informó que obtuvo y compiló v1.3.0 y que la migración terminó después de corregir una incompatibilidad histórica. El 29/11/2026 la portada y `/api/health` respondieron HTTP 200; no se verificó qué commit de servidor se estaba ejecutando. El esquema real no se ha inspeccionado directamente. Las variables live y un webhook de entradas se han configurado, pero la entrega y el funcionamiento de tarjeta no están verificados. Los Buy Buttons anuales y su revisión manual son independientes del nuevo flujo de eventos.

La v1.3.5 se compiló y desplegó en el VPS y se deshabilitaron nuevas sesiones modernas de tarjeta de eventos. La v1.4.0 está preparada localmente; su migración, despliegue y funcionamiento real aún requieren revisión. El usuario pidió no hacer más pruebas ni cobros de prueba. Los precios del evento público se comprobaron como 2,50/4 €; su hora y lugar no están confirmados. La declaración de socio y el justificante no prueban membresía ni pago; SMTP aceptado no garantiza entrega. Los enlaces/sesiones y suscripciones anteriores no se han cancelado. Bizum requiere destino configurado por administración.

El frontend v1.3.4 se observó en el VPS; no se verificó el commit del servidor. Se prepara v1.3.5 para aislar el modo SQL estricto de tarjeta por conexión, sin cambiar las demás webs. Hay implementaciones de entrega, visualización de justificantes, avisos, importación CSV y Checkout de eventos, pero su validación integral en el destino sigue pendiente. En MariaDB efímera con datos ficticios se ejecutaron con éxito 27 pruebas anteriores de CSV y avisos; otras baterías aisladas de reservas y justificantes también pasaron. Esto no certifica cambios posteriores, el esquema del VPS, el correo real ni la cuenta Stripe de la asociación.

El usuario confirmó copias previas y no desea crear copias adicionales. Esta revisión no ha comprobado la validación de su cobertura, integridad ni restauración; evaluar la recuperación con la persona responsable y aplazar una migración si no se puede establecer un plan adecuado, sin crear otras copias sin autorización.

## Cambios solicitados después de la migración

- [ ] **Dirección en el alta.** Hacer bloque, piso y letra opcionales e independientes en los formularios público y administrativo, sin inventar valores y manteniendo obligatorias la calle y la urbanización. Subido en v1.3.1; la interfaz v1.3.3 fue observada en la web pública, sin comprobar el commit del servidor.
- [ ] **Editar asistentes.** Permitir la edición desde administración según el alcance que confirme el usuario; distinguir declaraciones de asistencia de reservas de entradas y conservar pagos, aforo e historial. No se ha incorporado todavía la edición administrativa: los cambios simultáneos de socios y administración necesitan prevención de sobrescrituras.
- [ ] **Stripe: alcance actualizado.** La petición posterior retira temporalmente la tarjeta del alta y de nuevos pagos de eventos; no se debe volver a activar por esta instrucción antigua. El circuito anual previo y las suscripciones ya existentes son independientes. Respetar la exención de 2026, los importes y periodicidad aprobados, y no hacer cobros de prueba. El webhook moderno de eventos se conserva para operaciones anteriores y su entrega real sigue sin verificar.

## Hallazgos abiertos de la revisión de v1.3.0

- [ ] **Operaciones previas de tarjeta de eventos.** `EVENT_CARD_STRIPE_ENABLED=false` impide nuevas sesiones modernas; se conserva separadamente la configuración del webhook live y su secreto para operaciones anteriores. No se han cancelado sesiones ya abiertas ni comprobado la entrega del webhook. Para pedidos de tarjeta existentes, administración debe revisar también reembolsos y disputas antes de entregar entradas; la revisión manual no sustituye la conciliación.
- [ ] **Riesgos sin asociación fiable.** Un Refund o Dispute sin PaymentIntent ni referencia puede quedar como `risk_unmatched` sin poner en revisión un pedido que siga figurando como pagado. La confirmación histórica y el estado actual por sí solos no demuestran que proceda entregar entradas. Se necesita asociación fiable o un procedimiento verificable y auditable, además de una forma de resolver incidencias; no basta con mostrar el evento recibido.
- [ ] **Inventario y conciliación.** La pantalla global muestra webhooks recibidos en revisión, incluidos los no asociados, pero no enumera intentos `creation_uncertain` ni demuestra recepción de webhooks perdidos. No existe un reconciliador general. Definir inventario, responsables y resolución sin liberar aforo ni repetir pagos inciertos.
- [ ] **Recuperación del socio.** El marcador local puede quedar bloqueado tras un rechazo de plazo sin creación; una consulta 404 no prueba que un COMMIT incierto no existiera. El historial del servidor y la confirmación explícita de compras adicionales están implementados en preparación, con pruebas sintéticas, pero no incluyen pagos heredados ni otros medios. Reconsulta y compra no son atómicas: otro dispositivo podría completar un pedido entre ambas. Resolver esa carrera y la recuperación con la misma identidad e intención antes de habilitar live.
- [ ] **Fechas y demoras.** Se han añadido controles para horas civiles inexistentes o repetidas de Madrid y para fijar una caducidad absoluta antes de contactar al proveedor; verificar el flujo completo en las pruebas finales. Se ha preparado el ocultamiento de la URL si el rol ya no es `member` y la revisión de pagos posteriores al cambio; confirmar ambos comportamientos con pruebas integradas.
- [ ] **Compatibilidad del migrador.** Se ha ampliado el preflight/postflight del esquema compartido y una actualización sintética desde el migrador exacto v1.2.0 pasó con preservación de datos. Sigue pendiente revisar el esquema y permisos del VPS, y el nuevo camino MySQL no se ha probado contra MySQL real. Se rechaza conservadoramente un permiso `TRIGGER` otorgado solo por roles; éxito no acredita todos los escritores ni elimina el riesgo de DDL parcial.
- [ ] **Batería final e intermitencia.** En la última ejecución conjunta registrada, 141 de 147 resultados pasaron y se contaron seis fallos: cinco subpruebas y su suite padre de incidencias por respuestas 401 inesperadas. Se reprodujo bajo concurrencia un fallo de la prueba al iniciar sesión antes de crear la tabla `sessions`; el fixture corregido pasó pruebas paralelas y con inicialización artificialmente lenta. La causa exacta del registro anterior es probable, no demostrable retrospectivamente. Falta repetir la batería seleccionada sin navegador. Se ha identificado además como riesgo independiente que la aplicación puede empezar a escuchar antes de que termine la preparación del almacén de sesiones; revisar su arranque.
- [ ] **Pruebas tras el historial de tarjeta.** La batería de interfaz anterior falló en parte al no incorporar el nuevo endpoint de historial. La revisión de esas pruebas no terminó y no se ha repetido la batería completa después de los últimos cambios. El usuario pidió subir el trabajo disponible sin prolongar las pruebas; ello no convierte esos resultados en aprobados ni certifica el despliegue.

## Nuevas mejoras de reservas solicitadas el 29/11/2026

- [ ] **Historial y reserva.** El usuario comunicó que un fallo del historial oculta todos los métodos. La interfaz v1.3.4 permite una transferencia con aviso y confirmación si el historial no está disponible; se mantiene bloqueada la tarjeta en ese caso. En el VPS, las consultas autenticadas de historial y disponibilidad devolvieron que no se pudo preparar la transacción; MariaDB 10.11.20 carece de modo estricto por defecto. La sesión de Node no se ha observado directamente y puede haber otros bloqueos. Preparar modo estricto por conexión de tarjeta sin cambiar el servidor global ni eliminar comprobaciones; descartar conexiones modificadas antes de devolverlas al pool. No tratar el fallo como lista vacía ni afirmar que el pago con tarjeta está activo. No realizar pruebas ni cobros de prueba por petición del usuario.

- [ ] **Entrega de entradas.** En el panel de administración de inscripciones, permitir marcar un pedido como entradas entregadas y consultar su estado sin confundir la entrega con el pago ni modificarlo.
- [ ] **Visualización de justificantes.** Además de descargar los justificantes, permitir que un administrador autorizado los visualice en una nueva ventana con controles adecuados de privacidad y seguridad.
- [ ] **Avisos de reserva y confirmación.** Enviar a la organización y al asociado una notificación de reserva pendiente de confirmación y una segunda al confirmar el pedido, indicando que el asociado debe mostrar el correo en el evento para recibir las entradas. La aceptación SMTP no garantiza entrega; gestionar fallos sin inventar que una reserva o pago no existen.
- [ ] **Mensajes configurables por evento.** Ofrecer en la configuración del evento la personalización de los mensajes de reserva pendiente y de pedido confirmado, sin perder la información necesaria para identificar el pedido.
- [ ] **Reserva más sencilla.** Simplificar la introducción de entradas e invitados, mostrar directamente el total y permitir seleccionar y adjuntar el justificante de transferencia durante la misma operación, manteniendo precios, límite familiar, aforo, estados y recuperación clara si falla la subida.
- [ ] **Importación de familias existentes.** Proporcionar en administración una plantilla CSV descargable con los campos disponibles y permitir importar las familias existentes con validación y revisión previa de errores y posibles duplicados. No inventar ingresos, consentimiento ni cuentas de usuario; reflejar las situaciones históricas solo cuando haya una fuente y confirmación verificables.
- [ ] **Stripe para eventos.** Preparar el pago con tarjeta de las entradas de eventos con adultos, niños e invitados y precio calculado por el servidor; conservar la independencia de los Buy Buttons anuales y su revisión manual, verificar la confirmación del pago y facilitar la configuración necesaria en el VPS. Hay implementación separada y configuración live; quedan pendientes su revisión integral y su comprobación en el destino. No realizar cobros reales de prueba ni presentar como activo lo que aún no esté configurado.

- [ ] **Web pública y contacto.** Mantener un sitio moderno, atractivo, sencillo y responsive, con el logotipo facilitado y la información verificada de vegadesanjuan.es. El formulario debe remitir por SMTP a una o dos direcciones configurables. Comprobar envío y recepción reales con datos de prueba.
- [ ] **Alta pública y administrativa.** El alta pública v2 crea cuenta y familia pendiente sin cobrar ni recopilar tarjeta. El alta administrativa v2 recoge vivienda, titular, fecha de nacimiento, contacto, segundo asociado, hijos, comentarios y preferencia; crea familia pendiente sin cuenta ni consentimiento de privacidad atribuido al socio. Verificar ambos flujos y su compatibilidad con datos existentes en el destino. Si una respuesta es incierta, revisar antes de repetir.
- [ ] **Campos y transferencia del formulario original.** Conservar las urbanizaciones Real de Valdomina, Valparaíso, Valparaiso Hills, Jardines de Valparaíso, Residencial Europa, Pórtico de Simón Verde y Célere San Juan; las calles Venecia, Munich, Mónaco, Av. Europa, Londres, Madrid y París; y los datos familiares y comentarios con consulta administrativa. Mostrar el IBAN aportado, titular Asociación de Vecinos Vega de San Juan, concepto nombre o domicilio e importe 20 € por familia y año desde 2027, con justificante opcional. 2026 está exento: no indicar que deba pagarse.
- [ ] **Botones Stripe aportados.** Se conectaron los Buy Buttons live de pago único y suscripción al detalle de cuota anual y a la revisión manual administrativa. La asociación indica 20 € por transferencia y 20,45 € por tarjeta para cubrir costes; se han advertido posibles restricciones legales y debe mostrarse el total antes del pago. La opción solicitada permite iniciar voluntariamente la suscripción desde el panel; **no se inicia durante el alta**, que solo guarda una preferencia. Sigue pendiente resolver cómo ofrecerla al inscribirse sin cobrar antes de 2027 y solo si se cumplen los requisitos del servidor. El pago único debe poder iniciarse cada año elegible desde el panel. La condición solicitada para suscripción es primer cobro al activarla desde 2027 y renovación cada 12 meses desde esa fecha: confirmar en Stripe importe, moneda, primer cargo, periodicidad y ausencia de prueba gratuita. No consta una validación de los botones reales ni de sus condiciones efectivas; no hacer cobros reales como prueba.
- [ ] **Conciliación Stripe.** Para la cuota anual la asociación aceptó una etapa provisional: administración comprueba el pago en Stripe y lo registra manualmente; ese flujo no consulta la API ni usa un webhook live. La referencia no autentica al pagador ni evita varios cobros y su visibilidad en el Dashboard no se conoce: está documentada en Checkout Session API/webhook. Falta una forma completa de resolver intenciones inciertas o `needs_review`, caducadas o duplicadas. No liberar reservas ni repetir pagos sin revisión. El código de eventos utiliza un webhook separado, creado en Stripe y con secreto guardado en Plesk, pero su entrega no está verificada.
- [ ] **Suscripciones y ciclo de vida.** Stripe puede cobrar una suscripción activada, pero la aplicación no gestiona ni actualiza automáticamente renovaciones, cancelaciones, reembolsos o disputas. Definir e implementar un procedimiento verificable y, si se acuerda, integración segura para esos casos y pagos tardíos; verificar también la fecha efectiva del cobro, identidad, consentimiento y duplicados. No tratar el registro local del consentimiento como prueba independiente de las condiciones vistas en Stripe.
- [ ] **Fechas de nacimiento.** Están implementadas la fecha obligatoria del titular y fechas opcionales de las personas añadidas, su gestión por la familia y consulta por administración. Validar tratamiento, accesos y conservación, especialmente para menores; no inventar fechas. El CSV de miembros contiene fechas y requiere custodia.
- [ ] **Preferencias y justificantes.** La preferencia `manual`, pago único o suscripción no cobra, no configura suscripción y no registra consentimiento recurrente; se ve en ambos paneles y se exporta en CSV, pero todavía no se edita desde el panel. El justificante opcional del alta se sube después del registro y queda vinculado a la familia, no automáticamente a una cuota. Los justificantes de cargos y pedidos se vinculan al concepto. Administración los consulta y descarga; recibirlos no confirma un pago. Verificar y completar la vinculación de todos los casos solicitados sin inventar el destino de documentos históricos.
- [ ] **Borrado de justificantes.** La familia puede eliminar los vinculados; para sustituirlos debe eliminar y subir de nuevo, sin sustitución atómica. En filesystem se intenta el borrado físico y administración puede consultar y reintentar purgas pendientes. Verificar fallos, borrados inciertos, huérfanos, copias y réplicas; una lista vacía no demuestra purga completa. Completar una política y procedimiento de retención y borrado, incluidos justificantes del alta sin destino, sin afectar el estado del pago.
- [ ] **Panel de administradores.** Revisar altas; consultar y gestionar familias y miembros; generar cuotas anuales y cargos extraordinarios; registrar pagos y referencias; ver estados; configurar SMTP y destinatarios sin exponer contraseñas. El panel consulta y exporta miembros ajenos, pero todavía no permite su edición individual. Comprobar permisos, aislamiento y controles de sesión.
- [ ] **Panel de socios y vivienda.** Consultar y modificar datos personales, gestionar miembros y fechas, consultar cuotas y pagos, y solicitar gestión manual. Para una cuota elegible, el panel permite preparar pago único o suscripción voluntaria con casilla de consentimiento específica; solo la revisión administrativa registra la operación. No confundir la preferencia inicial con consentimiento ni con una suscripción activa.
- [ ] **Tratamiento histórico y anual.** Para socios existentes verificados, documentar 2025 al corriente con fuente sin inventar ingresos ni fechas; reflejar 2026 como exento, no como ingreso. Generar una cuota de 20 € por vivienda activa y año desde el 1/1/2027, para el año en curso y sin duplicados. Diseñar cómo regularizar anualidades omitidas desde 2027 sin inventar importes ni historial.
- [ ] **Eventos de la asociación.** Administración crea y edita eventos, precios y aforo y ve asistentes y pedidos. RSVP v3 recoge adultos, niños e invitados declarados; adultos más niños no pueden superar los miembros de la familia. Una declaración histórica sin desglose es desconocida, no cero. RSVP **no reserva aforo ni crea pedido o pago**. El pedido separado por transferencia calcula en servidor con precios confirmados, límite familiar y aforo; un pendiente ocupa plaza y no caduca automáticamente. Comprobar límites y concurrencia en el destino.
- [ ] **Controles de pedidos.** Administración puede registrar una transferencia tras comprobar extracto, importe e identificador único de operación bancaria, o cancelar una reserva pendiente tras justificar y confirmar la ausencia de ingreso, revisando también justificantes vinculados o sin destino. Referencias distintas pueden corresponder a una misma transferencia; una transferencia para varios cargos necesita revisión especial. Un pago tardío o posterior a una cancelación requiere revisión y posible reembolso, sin garantía de plaza. El funcionamiento real del pago de entradas por Stripe no está verificado.
- [ ] **Cartero Real.** La lectura del VPS identificó el evento id 1 publicado el 13/12/2026, con entradas y precios 2,50/4 € confirmados; la hora almacenada `00:00` y el lugar vacío no son datos confirmados. Debe establecerse la hora real cuando se conozca; mientras tanto el sistema dejaría de admitir solicitudes al comenzar el día. El formulario público no verifica la declaración de socio y queda sujeto a límites de solicitud, aforo y revisión administrativa. Los pagos manuales no se acreditan por el justificante y el webhook live previo sigue sin verificarse.
- [ ] **Portabilidad y operación.** Operar la instalación del VPS con Plesk, Node.js y MySQL/MariaDB y actualizar desde GitHub con revisión previa; exportación CSV y acceso autorizado a la base. Mantener documentación de instalación, variables de entorno del sistema en Plesk sin `.env`, SMTP, estado del webhook Stripe, versión y fecha visibles; las variables live y el webhook de eventos se configuraron en Plesk, pero su funcionamiento y entrega siguen sin verificarse. No guardar datos reales, datos de tarjetas ni secretos en el proyecto o Git.

## Mejoras solicitadas el 29/11/2026

- [ ] **Alta administrativa equivalente.** Implementada la v2 para vivienda, titular, segundo asociado, hijos y comentarios; sin cuenta ni consentimiento inventado. Verificar en despliegue la compatibilidad con registros heredados y conservar por separado el alta histórica con fuente.
- [ ] **Inscripciones desglosadas.** Implementados RSVP y pedidos manuales diferenciados con adultos, niños e invitados. El precio se calcula en el servidor para los pedidos, no para RSVP; validar límites, aforo y desglose en ambos paneles y frente a escritores heredados.
- [ ] **Justificantes en todas las transferencias.** Implementados alta familiar sin destino concreto y vínculos a cargos y pedidos, con consulta, descarga y borrado/purga. Completar el tratamiento de documentos del alta sin vincular y los procedimientos de retención, sustitución y reconciliación incierta.
- [ ] **Stripe para alta, renovación y eventos.** Los Buy Buttons live y la revisión manual cubren únicamente el inicio de una cuota anual elegible. Pendientes el inicio seguro vinculado al alta y la gestión completa de renovaciones, cancelaciones, devoluciones y disputas. La venta de eventos tiene integración separada en preparación; no afirmar que funcione ni que se haya verificado la entrega de su webhook live. Mantener los requisitos de identidad, concepto, importe y moneda, prevención de duplicados, revisión incierta y ensayos aislados.

## Estado y pendientes para producción

- [ ] **Despliegue y copias.** El usuario informó de la compilación y migración de v1.3.0; la web y la API respondieron, aunque no se verificó el commit activo. Revisar compatibilidad, instalación y permisos antes de futuras actualizaciones. El usuario confirmó copias previas y no desea otras; no se ha comprobado su contenido, integridad ni restauración. Evaluar con la persona responsable la recuperación y el plan de reversión con las copias existentes. La alternativa MySQL del contenedor no es automáticamente apta para producción. No copiar credenciales de desarrollo.
- [ ] **Migrador y compatibilidad legacy.** Inspeccionar el esquema real, evaluar la recuperación desde las copias previas sin crear otras y ensayar con datos sintéticos en un entorno aislado. Programar ventana sin escritores ni cambios de esquema: parar la aplicación y todos los escritores, impedir arranques automáticos y migrar antes de arrancar la nueva versión. El migrador identifica el motor y verifica InnoDB y determinadas columnas, CHECK, FKs e índices; rechaza TiDB. Crea tablas e índices y puede modificar collations/columnas e índices de identificadores Stripe heredados tras precomprobaciones. El DDL confirma implícitamente, puede bloquear tablas y dejar cambios parciales que el rollback no revierte. Si falla, mantener la aplicación parada, conservar el error, inspeccionar el esquema y **no repetir automáticamente**; decidir una reparación o reversión autorizada y revisar la compatibilidad incluso de la versión anterior antes de arrancar. `CREATE TABLE IF NOT EXISTS` no corrige un esquema existente. CHECK y FKs deben permanecer activos en todas las sesiones escritoras. Revisar el resultado final del trabajo de compatibilidad legacy y sus pruebas antes de darlo por terminado.
- [ ] **Motores y pruebas.** La documentación previa menciona ensayos aislados con datos sintéticos y distintas versiones de MySQL/MariaDB; sus resultados no se han verificado en esta revisión y no certifican los cambios posteriores, TiDB, el almacén de sesiones de producción, los botones Stripe ni el VPS. El ajuste a `READ COMMITTED` no garantiza ausencia de interbloqueos. Confirmar que el motor y la identidad de versión aceptados por el migrador y las rutas coinciden con el destino; completar las pruebas de rutas, concurrencia, cuotas, reservas, aforo, justificantes, Stripe y correo en entornos adecuados. No dar por validadas las mejoras ni el esquema heredado sin comprobarlos.
- [ ] **TiDB y base compartida.** La documentación previa describe una inspección puntual de solo lectura de la base gestionada el 24/11/2026: `transfer_proofs` existía como InnoDB y sin filas en ese momento; faltaban `transfer_proof_data`, `family_registration_details` y `member_registration_contacts`; `max_allowed_packet` era 67108864. Se identificó TiDB 8.5.3 serverless, modo pesimista y `REPEATABLE-READ` en esa sesión. La observación puede cambiar y no describe el VPS ni los archivos; no se ejecutaron migraciones ni escrituras. El intento aislado de arrancar TiDB local no tuvo éxito. El migrador actual rechaza TiDB; antes de considerarlo, investigar específicamente su compatibilidad y las lecturas tras `FOR UPDATE` para cuotas de justificantes, recuentos y aforo.
- [ ] **BLOB y almacenes.** En `filesystem`, configurar `UPLOADS_DIR` absoluto, privado, persistente, fuera del proyecto y de todos los webroots/alias, propiedad de Node, `0700`, sin symlinks y con `/proc/self/fd`; el operador comprueba webroots y seguridad de los padres. Evaluar la cobertura de las copias previas y la posibilidad de restaurar base y archivos coordinadamente, sin crear copias adicionales no autorizadas. El modo MySQL sigue experimental: exige `max_allowed_packet` mínimo 16 MiB, probar capacidad de servidor, cliente y herramientas y completar exclusión de procesos, migración entre almacenes, verificación y restauración. Para TiDB, [la documentación 8.5](https://docs.pingcap.com/tidb/v8.5/tidb-configuration-file/) describe 6 MiB por defecto por entrada y un límite TiKV adicional; no se conocen los valores efectivos del servicio. Configurar proxies para cargas de 8 MiB. Una firma válida no garantiza ausencia de malware.
- [ ] **Stripe anual por defecto.** `STRIPE_MANUAL_ENABLED` solo desactiva el flujo manual con el valor literal `false`; está activo por defecto también en producción, aunque la interfaz pueda seguir visible si se desactiva el servidor. Antes de aceptarlo, completar controles, condiciones y pruebas. El servidor exige familia activa y cuota anual de 20 € del año actual, pendiente y vencida desde 2027; 2026 exento. El acceso a la revisión comprueba tablas, índices y collations. No se utiliza Stripe API ni webhook live para este flujo.
- [ ] **Revisión manual y riesgo de cobro.** La pantalla admite confirmar una intención abierta tras comprobar familia, identidad, operación, referencia, 2.045 céntimos, EUR y PaymentIntent ID; para suscripción también Subscription ID y evidencia de consentimiento. No registra la fecha real del pago. No hay resolución completa de `needs_review` o resultados inciertos y la referencia no demuestra identidad ni pago; su disponibilidad en el Dashboard es desconocida. Los IDs no impiden cobros externos duplicados. Definir conciliación auditada para pagos tardíos, duplicados, reembolsos, disputas y transferencias concurrentes, y procedimiento para cambios de suscripción. No afirmar que estas situaciones se sincronizan automáticamente.
- [ ] **Botones y enlace externo.** No consta una validación de los botones live. Confirmar en Stripe el importe, la moneda, el primer cargo, la ausencia de prueba gratuita y la renovación anual; el Checkout público observado no prueba que el Buy Button tenga esas condiciones ni certifica la conversión opcional a USD. El enlace público de suscripción puede cobrar directamente incluso en 2026 aunque la aplicación lo bloquee; no se ha cambiado su configuración. Solo la asociación debe decidir su estado en Stripe.
- [ ] **Código Stripe antiguo y eventos.** El checkout por API antiguo permanece bloqueado en producción, rechaza claves y eventos live y mantiene desactivadas las suscripciones antiguas incluso en pruebas. El prototipo antiguo usa 20 € y fechas de enero, no las condiciones solicitadas de 20,45 € y aniversario. La integración de entradas tiene configuración live y webhook creados; su funcionamiento y entrega no se han verificado. No levantar bloqueos cambiando una constante. Los ensayos de pagos únicos del código antiguo requieren `NODE_ENV=test`, `STRIPE_ENABLE_ISOLATED_TESTS=true`, claves/webhooks de prueba y MySQL aislado con base `stripe_test_...` en loopback; verificar que no haya túneles, datos reales ni conexión a la base operativa. Probar webhook, concurrencia, pedidos tardíos y verificación de miembros antes de considerar activación futura.
- [ ] **Subidas y purgas.** Verificar subida tras alta y en cargo/pedido, origen, permisos, límites, fallos, resultados inciertos, reemplazos y borrado físico sin duplicar registros. Comprobar purgas pendientes y restauración de copias, incluidos metadatos, huérfanos y contenido; supervisar las cuotas por familia y procesos. No usar un disco efímero como almacén persistente.
- [ ] **Seguridad y privacidad.** Comprobar proxy y bloquear puerto Node directo; protección contra enmarcado no autorizado sin romper vista previa; CSRF en todas las mutaciones; auditoría de lecturas/exportaciones; verificación del nuevo correo y reautenticación; retención y borrado de justificantes y fechas también en copias; controles de carga, escaneo, cuotas de disco y recuperación. Revisar finalidad, autorización para datos de terceros y menores, acceso y conservación con asesoramiento jurídico. Persiste la asimetría de que un administrador con familia puede añadir o editar sus miembros pero el borrado v2 exige rol `member`.
- [ ] **Operación y datos.** Revisar SMTP y sus destinatarios; se ha preparado una pantalla de estados de avisos, pero no reenvío selectivo, y la aceptación SMTP no garantiza entrega. Preparar e importar datos reales solo después de revisar duplicados y fuentes de 2025/2026; contrastar CSV. Al vincular una cuenta, los miembros, fechas, preferencias y justificantes de la familia provisional no se fusionan. Revisar límites de miembros para eventos pasados. Evaluar las copias previas del VPS sin crear otras no autorizadas y comprobar la posible alteración de contenido mostrado a rastreadores en el dominio actual.
