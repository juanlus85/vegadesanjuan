## Evitar el destello de portada al cargar

Mantener el contenido inicial disponible para navegadores sin JavaScript y para rastreadores, pero cubrirlo visualmente con una pantalla de carga ligera y adaptable hasta que React muestre la sección solicitada. Si la aplicación no arranca, ofrecer una opción de recarga; no alterar rutas ni datos.

## Botón opcional en noticias

Permitir que administración indique opcionalmente el texto y enlace de un botón por noticia; mostrarlo al final del texto público. El botón se conserva al editar o publicar, se puede retirar dejando ambos campos vacíos y solo admite enlaces web o rutas internas válidas. Guardar los valores con los metadatos existentes sin alterar el esquema ni la privacidad de los borradores.

## Miniaturas de PDF en noticias

Mostrar una pequeña vista previa de la primera página de los PDF de noticias, enlazada al documento que se abre en una pestaña nueva. Renderizarla en el navegador sin guardar archivos adicionales ni debilitar la protección de los borradores; si no se puede generar, explicar que se puede pulsar para abrir el PDF en una pestaña nueva.

## Visualización de adjuntos en noticias

Permitir ampliar las imágenes de noticias y descargarlas, sin mostrar sus nombres en la página pública. Si una noticia tiene varias imágenes, permitir pasar a la anterior o siguiente en el visor sin mezclar otras noticias. Abrir los PDF directamente en una nueva pestaña y mantener la descarga de otros documentos y la privacidad de los borradores. Conservar el diseño adaptable y controles accesibles.

## Fechas y noticias antiguas

Administración podrá elegir la fecha que se muestra en cada noticia y marcarla o desmarcarla como antigua, sin afectar a los adjuntos ni a su publicación. Las noticias se ordenan por esa fecha, de más reciente a más antigua; las existentes sin fecha personalizada conservan su fecha anterior. La página pública muestra inicialmente las noticias normales y, al final, un botón «Ver noticias antiguas» que permite consultar las marcadas como antiguas, también ordenadas por fecha. Conservar los borradores privados y el diseño adaptable. Guardar los nuevos metadatos en la tabla de ajustes existente para evitar una migración adicional.

## Eliminar reservas desde el detalle

Permitir a administración eliminar definitivamente una reserva desde su detalle, nunca desde el listado, tras dos confirmaciones explícitas. Eliminar la información y los justificantes relacionados sin borrar datos de otras reservas o de la familia; advertir de que no se realiza ninguna devolución ni se pueden recuperar correos ya enviados. Mantener aforo, controles de sesión, seguridad de archivos, protección frente a reintentos y concurrencia. Si alguna operación en curso o dependencia impide asegurar el borrado, mostrar el motivo y no afirmar que se ha completado. No realizar pruebas con datos reales.

## Noticias y comunicados

Crear una sección pública «Noticias y comunicados» con listado y contenido íntegro, y un apartado de administración para crear, editar, publicar, despublicar y eliminar entradas con título, texto y varios adjuntos. Las imágenes se muestran y los demás documentos pueden descargarse; los borradores y sus archivos no son públicos. Usar almacenamiento persistente seguro, límites de tamaño y borrado de adjuntos al eliminarlos o eliminar su entrada, sin dejar archivos huérfanos; conservar las protecciones de administración existentes. Adaptar la sección y su gestión a móviles. No enviar correos ni mensajes privados automáticamente.

## Alineación del número de la calle

Evitar que los campos vecinos se estiren al seleccionar otra calle; mantener el número alineado arriba y con la misma altura, también en móvil. En urbanización, seleccionar «Otra» sin solicitar otro nombre y guardar «Otra», conservando los demás datos del formulario.

## Dirección en la inscripción pública a eventos

Ofrecer las urbanizaciones y calles ya utilizadas en el alta, con opción «Otra»: en urbanización se guarda «Otra» sin pedir otro nombre, y en calle se puede escribir un nombre no listado. Guardar la dirección como texto real en los campos existentes y conservar recuperación, validación, correos y CSV, sin modificar reservas existentes. Adaptar los controles a móvil.

## Autoría en el pie

Añadir junto a la versión del pie público el texto «Web desarrollada por Juan Luis Blanco Guzmán» en tamaño muy pequeño, manteniendo la versión y fecha visibles también en móvil.

## Ampliar imagen de actividad

En la ficha pública, al pulsar la imagen del evento se abre una ventana emergente con la imagen ampliada y proporcionada a la pantalla, tanto en móvil como en ordenador. Permitir cerrarla con el botón, Escape o pulsando fuera. No mostrar el control si el evento no tiene imagen.

## Actividades futuras más visibles

Situar la sección de actividades antes de los demás contenidos informativos de portada. Dar prioridad a la agenda de próximas actividades con tarjetas más grandes, imagen cuando exista, fecha, lugar y enlace al detalle, adaptadas a móvil. Conservar el contenido informativo del barrio y no inventar un histórico que no existe en esta web. La agenda usa los eventos publicados próximos ya servidos por la API.

## Simplificación del paso de comprobante

Retirar los dos mensajes técnicos indicados del paso de comprobante de la reserva pública, manteniendo intactas la subida, la recuperación y los avisos cuando se produce un error.

## Aviso de comprobante de reserva

En la segunda pantalla del Cartero Real, destacar que para confirmar las entradas es imprescindible aportar el comprobante; si no se adjunta en ese momento, puede enviarse a info@vegadesanjuan.es. La asociación confirma tras comprobarlo y las entradas no están garantizadas hasta entonces. No alterar la lógica de subida ni el estado de la reserva.

## Confirmación de entrega desde el resumen

Usar una confirmación integrada en la tabla para que el aviso del navegador no interrumpa la comprobación de visibilidad y foco. Al confirmar, mantener las verificaciones de sesión, estado, bloqueos y registro existentes, y avisar si la operación no se inicia. No registrar entregas ni modificar datos reales durante el desarrollo.

## Panel de eventos y reservas más cómodo

Las tarjetas administrativas de eventos aprovechan el ancho disponible y se adaptan cuando hay varios eventos. El listado de reservas agrupa los datos en columnas compactas y se adapta al móvil sin exigir el desplazamiento horizontal de una tabla ancha; mantiene visibles las acciones de entrega y el acceso al detalle. Se conservan filtros, resumen, CSV, información disponible, comprobantes y las protecciones y reglas existentes de pagos y entregas.

## Correos de reservas más claros

Mantener los mensajes personalizados y los datos de la reserva, pero quitar encabezados técnicos y avisos redundantes. Ofrecer correo HTML adaptable con texto alternativo, asunto y estado claros, resumen ordenado, dirección completa, importe y enlace al evento. El editor admitirá formato sencillo sin HTML inseguro. Las instantáneas y los mecanismos de entrega y recuperación de la cola no cambian.

## Diagnóstico de pagos públicos

La ficha mostrará el motivo de los rechazos controlados del servidor y permitirá actualizar la reserva junto al aviso de bloqueo. Mantener el bloqueo y la revisión de operaciones cuyo resultado no se ha confirmado; recordar que Bizum es el método y se necesita la referencia identificadora del movimiento.

# Vega de San Juan — plan de implementación

## Orden de los correos de reserva

Los correos de reserva y confirmación conservarán sus textos, datos y destinatarios actuales, pero presentarán primero el mensaje y al final la información de la reserva, para reservas públicas y familiares.

## Detalle de reservas accesible

El detalle de cada reserva se abrirá en un diálogo superpuesto con desplazamiento propio y cierre accesible, tanto en ordenador como en móvil. Al cerrarlo se volverá a la tabla sin desplazarse al final ni perder los filtros, manteniendo las comprobaciones de pago, entrega y justificantes.

## Dirección en el CSV de reservas

El CSV exportará la dirección completa y, para pedidos públicos, urbanización, calle, número, bloque, piso y letra en columnas independientes. El domicilio familiar se conservará como texto completo si no está desglosado, sin inventar sus campos. Se mantiene la protección contra fórmulas y el aviso sobre datos personales.

## Dirección y entrega en la tabla

La tabla mostrará urbanización, calle y número disponibles; los pedidos familiares mostrarán el domicilio registrado de la familia. Permitirá marcar entregas y corregir una marca errónea, con confirmación y las mismas reglas de pago, permisos y auditoría. La dirección de las reservas públicas podrá corregirse en su ficha, sin alterar cantidades ni importes.

## Gestión de reservas por evento

En Eventos, el administrador abrirá un submenú de reservas para cada evento. Un resumen y una tabla consolidarán los pedidos públicos y los realizados por familias con cuenta, sin sumar las confirmaciones de asistencia. Se distinguirá la condición de socio declarada públicamente de la cuenta de socio. El resumen contará reservas vigentes y sus entradas, sin cancelaciones ni pedidos caducados o reembolsados; los desgloses históricos desconocidos se mostrarán como tales. Se indicará que los pedidos no son personas únicas. La tabla ofrecerá filtros, exportación segura de los resultados filtrados y acceso al detalle y a sus justificantes. La conciliación de cada pago y la entrega reutilizarán los controles, permisos, bloqueos y auditoría existentes, sin registrar cobros reales durante el desarrollo. La interfaz se adaptará al móvil.

La lectura pública se limita a los campos necesarios para la tabla y mantiene las protecciones administrativas y de sesión; si no puede recuperarse el conjunto completo no se muestran totales parciales como globales. La exportación neutraliza fórmulas y no incluye referencias bancarias ni archivos. La ficha detallada seguirá utilizando las rutas privadas existentes.

## Objetivo y alcance
Aplicación web responsive, en castellano y sin marcas de terceros, para la Asociación de Vecinos Vega de San Juan. Tres áreas: web pública; área privada por vivienda o unidad familiar; y administración. El código debe poder ejecutarse en Node.js en un VPS con Plesk y actualizarse mediante `git pull origin main`. Los datos pertenecerán a la asociación y serán exportables en CSV y mediante MySQL. Las credenciales se configurarán como variables de entorno de Plesk, no mediante archivos `.env`.

En la reserva pública del Cartero Real, preseleccionar «Transferencia (Preferentemente)» solo si está permitida, sin sobrescribir una elección existente ni modificar solicitudes recuperadas; Bizum seguirá disponible cuando el evento lo permita.

Debajo de la declaración de socio, mostrar en letra pequeña: «La asociación comprobará si la información facilitada es correcta antes de la entrega de los tickets.»

En la ficha pública del evento, llamar «Precio Asociado» al precio de socio, sin modificar su cálculo.

En el formulario público, si se declara ser socio, identificar los campos como «Adultos Socios» y «Niños Socios»; para no socios conservar «Adultos» y «Niños».

En el resumen de la reserva, retirar el texto y el botón «Actualizar estado» indicados por el usuario; conservar la consulta al cargar la página y los avisos para estados no verificables o no pagables.

Retirar de la explicación de precios el texto sobre el carácter informativo de la declaración, sin cambiar la lógica de la reserva ni crear cuentas o familias.

Retirar del formulario el mensaje sobre la clave de recuperación de la pestaña, manteniendo sin cambios el mecanismo de recuperación.

Mostrar el nombre de la reserva como concepto tanto para transferencia como para Bizum, antes y después de registrar la solicitud; si el nombre todavía no está disponible, indicar «Nombre de la reserva».

Para el IBAN de la asociación, mostrar como titular bancario «ASOC DE VECINOS VEGA DE SAN JUAN» en formularios, paneles y avisos; no aplicarlo a Bizum ni a cuentas históricas desconocidas.

En la vista previa administrativa de justificantes de reservas públicas, excluir únicamente los PDF inline de la directiva CSP sandbox para compatibilidad con Chrome. Mantener autorización, verificación del archivo y tipo, CSP restrictiva, protección contra encuadre y descargas e imágenes sin cambios. La excepción reduce el aislamiento del PDF y debe comprobarse en el destino.

La sección final «Cambio solicitado: reservas manuales y Cartero Real público» sustituye las decisiones anteriores sobre tarjeta durante el alta y en nuevos pagos de eventos. El circuito anual del panel y las operaciones de tarjeta ya iniciadas permanecen separados.

### Web pública
Portada con identidad visual real, presentación de la asociación, actividades, cuota familiar de 20 €/año, contacto y acceso. El formulario de contacto guardará la solicitud y la remitirá por SMTP a una o dos direcciones configurables. Solicitud de alta familiar con consentimiento, fecha de nacimiento obligatoria del titular y opcional del segundo asociado y de hijos; permitir justificante de transferencia, sin ofrecer tarjeta en el alta. Información legal pendiente de revisión por la asociación, sin inventar datos.

El alta debe reproducir las opciones de urbanización y calle facilitadas y conservar los datos familiares y comentarios de la inscripción. En la opción de transferencia se mostrará el IBAN facilitado por la asociación con el titular, el concepto y la cuota anual, aclarando que 2026 está exento. Para tarjeta se han facilitado botones Stripe de pago único y suscripción; no habilitar cobros reales antes de comprobar sus condiciones y construir la identificación de familia, la conciliación y las salvaguardas necesarias. La conciliación automática requerirá además eventos firmados.

Como solución provisional, la asociación ha aceptado que administración compruebe cada cobro en Stripe y lo registre manualmente en la aplicación, en lugar de que el pago se marque automáticamente. Deben identificarse de forma fiable la familia y la cuota, evitar duplicados, respetar la exención de 2026, diferenciar los 20 € de cuota de los 20,45 € de tarjeta y mostrar claramente que la comprobación es manual. Esta autorización no sustituye la verificación de la configuración de la suscripción, la gestión de renovaciones o las comprobaciones de seguridad antes de publicar.

### Socios
Cuenta con acceso propio y permisos de unidad familiar. Editar sus datos y personas que integran la vivienda. Consultar cuotas y estado, registrar su preferencia de pago manual por transferencia o configurar tarjeta recurrente con consentimiento específico mediante Stripe. Los datos de tarjetas nunca pasan por la aplicación. Próximos eventos, confirmación de asistencia, compra segura y resumen de entradas/pagos.

### Administración
Socios y unidades familiares; altas y aprobación; exportación CSV; cuotas y cargos extraordinarios, consulta y registro de pagos manuales; eventos y lista de asistentes y de entradas pagadas; configuración de contacto y SMTP. Parámetros no sensibles editables; contraseñas y claves de Stripe en variables de entorno de Plesk, sin exponerlas a la interfaz.

### Reglas de cuotas y evento
2025 pagado para las unidades familiares existentes importadas o marcadas por administración; 2026 exento, sin contabilizar como ingreso; cuota 2027 y posteriores 20 € por vivienda, exigible desde el 1 de enero según Europe/Madrid; generación idempotente, sin alterar cuotas pagadas o exentas. La asociación ha aprobado cobrar 20 € por transferencia y 20,45 € por tarjeta; se le ha informado de la posible restricción legal del recargo. El socio inicia voluntariamente el pago único cada año o una suscripción, desde el alta o su panel. Una suscripción activada desde 2027 cobra al activarse y se renueva cada 12 meses a partir de esa fecha. Son cobros recurrentes por tarjeta (no adeudo bancario SEPA). Stripe controla tarjetas, reintentos y cancelación; confirmar el pago solo mediante webhook autenticado y persistente, registrando correctamente la diferencia entre la cuota y el importe cobrado. Evitar pagos duplicados y admitir conciliación/reembolsos.

Evento del Cartero Real con fecha y precio configurables, inicialmente pendientes de confirmación: 13 de diciembre de 2026; 2,50 € por persona de la unidad familiar, con un máximo acumulado de sus miembros; 4 € por invitado, sin límite salvo aforo general. Cálculo íntegro del lado servidor en céntimos; reservas transaccionales, expiración y deduplicación; registrar solo entradas confirmadas por webhook y mostrar pagos pendientes por separado.

## Implementación
- Frontend React/TypeScript y CSS responsive; API propia con Node.js/Express. Gestión de rutas y construcción preparadas para Plesk. La vista pública incluirá metadatos y contenido indexable.
- MySQL/InnoDB con esquema y migraciones reproducibles, claves foráneas e índices, para familias, miembros, usuarios/roles, cuotas, pagos, eventos, inscripciones, entradas, contactos, configuración, sesiones y eventos Stripe procesados. Cantidades en céntimos.
- Justificantes en un directorio privado persistente configurable en el VPS, nunca bajo la raíz pública ni Git, o en MySQL/InnoDB mediante un almacén transaccional privado para contenedores sin disco persistente. Conservar la compatibilidad con archivos previamente guardados y exigir una migración verificada si se cambia de almacén; restringir las descargas a administración. No considerar el justificante como pago confirmado.
- Autenticación propia con contraseñas protegidas, sesiones persistentes, autorización por rol y vivienda, cookies seguras, limitación de intentos, validación, protección CSRF, y recuperación mediante correo cuando esté configurado.
- Los Buy Buttons Stripe facilitados, si sus condiciones se verifican, con identificación de familia y operación emitida por el servidor; webhook firmado con cuerpo sin parsear, identificadores de evento y transacciones idempotentes. Alta de método de pago para futuro cobro no significa cuota abonada. Antes de activar los botones live hay que adaptar conciliación, renovaciones y la diferencia entre cuota e importe de tarjeta, y verificar configuración y pagos en pruebas aisladas. Las claves y destinatarios deberán configurarse antes de operar.
- SMTP con host, puerto, remitente y destinatarios configurables por administrador; secreto en entorno protegido. Sin simulación de envío o de pago real.
- Scripts reproducibles de instalación, migración, arranque y creación del primer administrador. Documentación operativa para Plesk, variables de entorno del sistema, webhook Stripe y GitHub. Sin importar datos reales hasta disponer de ellos.

## Dirección visual
Tres alternativas consideradas: 1) vecindario mediterráneo editorial, cálido y actual (0,07); 2) identidad cívica azul y verde con fotografías luminosas (0,06); 3) revista local de papeles recortados y colores vivos (0,04). Se elige la identidad cívica azul y verde.

**Movimiento:** diseño editorial contemporáneo con detalles cívicos y mediterráneos. **Principios:** proximidad, legibilidad, claridad funcional y accesibilidad móvil. **Color:** azul profundo del logotipo como confianza, verde para comunidad y acción, blancos cálidos y azul claro para aire. **Composición:** portada editorial asimétrica, una imagen protagonista y bloques ordenados; en área privada, navegación clara y paneles compactos. **Motivos:** curvas amables inspiradas en las ondas del logotipo y etiquetas de sección discretas. **Interacción:** textos directos, estados visibles y controles grandes. **Animación:** transiciones cortas, sin movimiento obligatorio, respetando `prefers-reduced-motion`. **Tipografía:** Manrope o similar para textos e identidad; una serif editorial de contraste para titulares, con alternativas de sistema. **Esencia:** la asociación que mantiene conectado y activo al vecindario de Vega de San Juan; cercana, vital, confiable. **Voz:** inclusiva y sencilla: «Un barrio mejor se construye entre vecinos»; «Tu casa también forma parte». **Marca:** utilizar el logotipo horizontal suministrado, sin recrearlo. **Color principal:** azul profundo propio del logotipo.

## Estructura prevista
`client/` para interfaz y estilos; `server/` para API, seguridad y Stripe; `database/` para esquema/migraciones; `public/` para recursos propios y rutas públicas; `docs/` para despliegue y operación; `scripts/` para migraciones y bootstrap.

Las decisiones sobre el año del Cartero Real y el precio reducido deben confirmarse antes de habilitar esa venta. El importe, periodicidad y fecha inicial reales configurados en el botón de suscripción deben contrastarse con la decisión de la asociación antes de habilitar cobros. El proyecto no se publicará ni desplegará en el VPS sin configuración de la asociación.

## Ampliación solicitada: altas administrativas y pagos

El alta de familias desde administración debe pedir los mismos datos familiares, de domicilio y de contacto que el alta pública, conservando la distinción entre registrar una familia y abrir una cuenta con consentimiento propio. Los formularios deben mantenerse utilizables en móvil y preservar los datos y las opciones ya existentes.

Las inscripciones de evento deben recoger por separado las cantidades de adultos, niños e invitados y mostrar a la familia y a administración el desglose y su importe. El precio de los miembros y de invitados se configura por evento; el valor reducido del Cartero Real sigue siendo provisional hasta su confirmación. El servidor verifica las cantidades y los límites familiares y de aforo.

Siempre que se ofrezca pago por transferencia en un alta, cargo, renovación o evento debe permitirse adjuntar su justificante y asociarlo al concepto correspondiente. Un justificante no acredita por sí solo el ingreso: administración lo revisa y registra el pago. Al sustituir o eliminar un adjunto debe gestionarse el borrado físico de forma segura, incluyendo fallos, conciliación y respaldos.

El usuario solicita activar Stripe para alta de socios, recibos y eventos: cada Checkout debe vincularse a la familia y al concepto, mostrar el importe previamente, prevenir duplicados y confirmar pagos mediante un webhook firmado e idempotente. La cuota aprobada es 20 € por transferencia y 20,45 € por tarjeta, con 2026 exento; la suscripción voluntaria se inicia desde 2027 y renueva 12 meses después de su activación. Los secretos se configurarán en el entorno de Plesk, no en archivos ni en Git. La integración y las migraciones deben probarse contra datos y credenciales aislados antes de habilitar cobros en el sitio real.

## Cambio solicitado: reservas manuales y Cartero Real público

Se retiran temporalmente las preferencias de tarjeta del alta y la creación de nuevos pagos de eventos. Los pagos de tarjeta existentes, su historial y el webhook deben seguir gestionándose; no se anulan sesiones ni suscripciones ya iniciadas. El circuito de cuota anual del panel existente se mantiene separado.

Cada evento tendrá sus métodos de pago manual habilitados por administración: transferencia al IBAN de la asociación, Bizum con destino configurable, o ambos. El pedido guarda el método y las instrucciones como instantánea para que una modificación posterior no altere las reservas previas. El justificante se guarda de forma privada y no demuestra el pago. Los correos de pendiente y confirmado deben incluir los datos disponibles de la familia y su domicilio.

El formulario público para el evento habilitado del Cartero Real no crea usuarios ni familias. Pregunta si la persona declara ser socia, muestra las cantidades de adultos y niños y, para asociados declarados, de invitados: 2,50 € por adulto o niño socio declarado, y 4 € por invitado; los adultos y niños no socios cuestan 4 € cada uno. El servidor calcula el importe y debe compartir el bloqueo y aforo del evento con los pedidos existentes. El nombre, teléfono, email, dirección y comentarios se utilizan para la gestión de la reserva y se muestran solo a administración y en los correos pertinentes; la condición de socio y el ingreso requieren revisión. Se conserva una intención idempotente para evitar duplicados ante respuestas inciertas. Las tablas, archivos y avisos del formulario público se separan de las familias con cuenta, con acceso controlado y migración explícita.

Se limita cada solicitud pública a 20 entradas y hay límites por IP, con restricciones de proceso y posibilidad de abuso distribuido que requieren supervisión y protección perimetral. La subida se realiza en una operación separada, exige almacenamiento de filesystem explícitamente privado y una instancia o límite global de concurrencia; el documento no confirma el pago. El correo incluye los textos personalizados, el domicilio y el estado histórico; SMTP aceptado no significa entrega. El evento id 1 del 13/12/2026 tiene precios 250/400 céntimos confirmados en lectura; la hora almacenada a medianoche y el lugar vacío no se han confirmado. Con la hora almacenada actual las solicitudes cierran al empezar ese día; administración debe actualizarla cuando conozca la hora real. No inventar un destino Bizum ni alterar sesiones de tarjeta y suscripciones previas.

## Ampliación: imagen y ficha pública de cada evento

Los administradores podrán asociar, reemplazar y eliminar una imagen opcional desde el panel de cada evento. Se guardará en un subdirectorio separado del almacén privado persistente, sin publicar el directorio de justificantes, con límite de tamaño, autenticación, validación del tipo y sustitución atómica. El reemplazo o eliminación retira el archivo anterior; las imágenes de borradores no son públicas. No se modifica el esquema de base de datos. El almacenamiento depende del directorio persistente UPLOADS_DIR y no es adecuado para contenedores efímeros.

La agenda enlazará cada evento publicado a una ficha pública con su descripción, fecha, hora y lugar cuando se conozcan, e imagen cuando exista. El enlace de reserva pública se muestra únicamente cuando el evento Cartero y sus condiciones están habilitados; para otros eventos futuros se dirige al área de socios sin afirmar que exista una reserva pública. Se mantienen los precios, aforo y validaciones existentes sin crear reservas ni cobros.

## Direcciones personalizadas de eventos

Administración podrá indicar un identificador opcional y único de hasta 60 caracteres, con minúsculas, dígitos y guiones interiores; no se admiten identificadores exclusivamente numéricos porque se reservan para las rutas históricas. Los identificadores se guardarán de forma transaccional en MySQL utilizando claves reservadas en la tabla existente de ajustes, sin modificar su esquema. Su edición y comprobación de unicidad forman parte de la operación de guardar el evento. La agenda enlazará a la dirección elegida y la ruta numérica anterior seguirá disponible. Los eventos sin publicar no serán públicos por ninguna de las dos rutas. Se conserva la gestión de imágenes y reservas.

## Comunicación de las cuotas

Se retirarán de los textos visibles las menciones a que 2026 está exento, sin modificar el estado contable interno ni los datos. La información para socios podrá indicar que cada cuota anual, desde 2027, se exige a partir del 1 de enero de su año; esto no modifica la renovación cada 12 meses de la suscripción voluntaria.

## Reserva pública: presentación

Al declarar que no se es socio, el formulario ofrece únicamente adultos y niños, a 4 € por persona; los invitados son una categoría para socios y su cantidad se descarta al cambiar a no socio. El total aparece destacado como «Importe provisional». Los límites de seguridad y la validación del servidor permanecen activos y se conserva la recuperación de solicitudes existentes.

## Ubicación en Google Maps

Cada evento puede guardar un enlace opcional y seguro a Google Maps, editado desde administración y visible bajo el lugar en la ficha pública. El enlace se conserva en MySQL junto al evento usando una clave reservada de settings y sin nuevas migraciones; la edición es transaccional y el enlace se abre en otra pestaña.

## Vista previa al compartir

Los metadatos de Open Graph y Twitter del HTML inicial identifican la web como «Asociación de Vecinos Vega de San Juan», para que los servicios de mensajería puedan leer el título sin ejecutar JavaScript.
