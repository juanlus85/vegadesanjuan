# Registro v2 y detalles del alta

Todas las rutas siguientes están bajo `/api`. `POST /auth/register` conserva su contrato y comportamiento anteriores. El cliente nuevo debe utilizar **exclusivamente** `POST /auth/register/v2`: un backend sin esa ruta responde 404, sin registrar una versión reducida del formulario. No reintentar el alta por la ruta v1.

## Alta

`POST /api/auth/register/v2`, con JSON y las mismas condiciones que v1: `name`, `email`, `password`, `phone`, `address`, `birthDate`, `paymentPreference`, `privacyAccepted` y `members`. `privacyAccepted` debe ser `true`, `birthDate` del titular es obligatoria, `paymentPreference` opcional es `manual`, `single_card` o `subscription`, y `members` es opcional (máximo 99, con nombre obligatorio, parentesco no `Titular` y fecha opcional). Añade:

```json
{
  "secondAssociate": {
    "enabled": true,
    "name": "",
    "surname": "",
    "phone": "",
    "email": "",
    "birthDate": ""
  },
  "children": [{ "name": "", "birthDate": "" }],
  "comments": ""
}
```

- `secondAssociate` es obligatorio y `enabled` debe ser un booleano explícito. Los cinco campos individuales son opcionales: pueden omitirse o enviarse vacíos. Cuando `enabled` es `false` deben estar vacíos o ausentes. Nombre y apellidos se normalizan quitando espacios exteriores y se conservan por separado; cada uno admite hasta 160 unidades UTF-16 y el nombre combinado, con un espacio si se proporcionaron ambos, hasta 160. El teléfono opcional admite hasta 40 caracteres, 7–15 dígitos y el formato internacional con `+`, espacios, puntos, guiones y paréntesis equilibrados. El correo opcional se valida y normaliza en minúsculas.
- `children` es obligatorio, un array de 0 a 5 objetos; cada `name` es opcional, puede omitirse o enviarse vacío, se guarda sin espacios exteriores y admite hasta 160 unidades UTF-16 sin caracteres de control. `birthDate` opcional puede omitirse, ser `null` o `""`. Las fechas de hijos, segundo asociado y miembros genéricos siguen `birthDateOf`: fecha real `AAAA-MM-DD`, desde 1000-01-01 y no futura según el día en Europa/Madrid. No se inventa fecha.
- `comments` es opcional, `""` por defecto, máximo 2000 unidades UTF-16. Se conserva su texto, incluidos saltos de línea y tabuladores; se rechazan otros caracteres de control C0, DEL y C1.
- En v2 se rechazan claves desconocidas tanto en la raíz como en los objetos `secondAssociate`, `children` y `members`, para no ignorar campos accidentalmente. En cadenas opcionales, `null` no es una cadena válida; las fechas opcionales también admiten `null`.
- El límite total es 100 personas contando titular, segundo asociado si `enabled`, hijos y `members`. Cada hijo crea exactamente una fila en `family_members`, con su nombre si se indicó o `""` en caso contrario, y parentesco `Hijo/a`; su fecha se guarda en `member_birth_dates`. El segundo asociado crea una fila con parentesco `Segundo asociado` y nombre combinado. Si no se indicó `name`, la fila tiene nombre `""` incluso si se indicaron apellidos, que se conservan separadamente en el contacto. Cada entrada genérica crea su propia fila; no se realiza una deduplicación heurística. El cliente no debe enviar simultáneamente la misma persona como hijo/segundo y como genérica. Las filas vacías representan personas declaradas, no nombres inventados. El alta administrativa v2 aplica las mismas reglas para los hijos.
- Todo se valida antes de escribir. Familia, preferencia, usuario, miembros, fechas, comentario, contacto y auditoría se guardan en una única transacción. La auditoría no incluye los nuevos datos personales. Si falla la sesión tras el commit, el alta podría estar registrada aunque la respuesta haya fallado: verificar antes de reintentar, como ocurre en v1.

Éxito HTTP 201: `{ "ok": true, "registrationVersion": 2, "user": ..., "family": ... }`, con `user` y `family` del contrato v1. Solo cuando la validación síncrona rechaza la solicitud antes de iniciar cualquier escritura, el rechazo tiene HTTP 400 y `{ "ok": false, "registrationVersion": 2, "registrationRejected": true, "error": "..." }`; el cliente puede conservar el formulario para corregir ese error. Las respuestas sin esa marca, los duplicados HTTP 409, los fallos HTTP 500, la pérdida de red y las respuestas incompatibles se tratan como resultado incierto: no volver a enviar automáticamente ni afirmar que el registro falló. No hay cobro al registrar.

## Consulta autorizada

El área de socios usa exclusivamente `GET /api/member/registration-details/v2`, `GET /api/member/summary/v2` y `GET /api/member/events/v2`. Las tres exigen sesión y las cabeceras `X-Expected-User-Id` y `X-Expected-Family-Id` obtenidas de la identidad que muestra la vista. Son precondiciones, no credenciales: el servidor deriva la autorización de la sesión y revalida la cuenta, su familia y el estado de la familia bajo bloqueo. Si cambian, responde 409 y el cliente descarta la vista; no recurre a rutas antiguas cuando falta v2. Las respuestas correctas incluyen `identity: { userId, familyId }`, que el cliente debe comprobar. Se aceptan familias pendientes o activas, no inactivas.

Las mutaciones de socios emplean `POST /api/member/members/v2`, `PUT /api/member/members/:id/birth-date/v2`, `DELETE /api/member/members/:id/v2`, `PUT /api/member/profile/v2` y `POST /api/member/events/:id/rsvp/v2`, con las mismas cabeceras y revalidación bajo bloqueo. Si el resultado es incierto, se debe volver a cargar y revisar el estado antes de repetir. Las rutas antiguas se conservan por compatibilidad pero no ofrecen esta misma precondición frente a cambios de sesión entre pestañas. El estado de tarjeta y las rutas de checkout de cargos y entradas aún no se han adaptado a este contrato; los pagos reales siguen deshabilitados.

En las rutas antiguas de core para detalles, resumen, perfil y alta, fecha de nacimiento o borrado de miembros, también se comprueban la familia pendiente o activa y la cuenta bajo bloqueo transaccional; una familia inactiva recibe 409 antes de acceder a los datos u operar. Estas rutas no exigen ni ofrecen la precondición de identidad entre pestañas de v2.

El justificante opcional se envía después del registro mediante `POST /api/member/transfer-proof/v2`, en una única petición `application/octet-stream` de hasta 8 MiB. Requiere sesión de socio, `Origin` idéntico a `APP_ORIGIN`, `X-Requested-With: XMLHttpRequest`, `X-File-Name` codificado con `encodeURIComponent` y las mismas cabeceras de identidad esperada. El servidor revalida la cuenta y la familia pendiente o activa bajo bloqueo antes de guardar. Una respuesta 201 confirma la recepción, no el pago; si falla o no se confirma, no se debe repetir el alta ni reenviar sin consultar. No hay fallback a la ruta antigua.

`GET /api/admin/families/:id/registration-details` requiere administrador, valida el identificador y devuelve 404 si no existe la familia. Las respuestas privadas, incluidos los errores de autenticación/autorización, llevan `Cache-Control: private, no-store`.

Alta v2 con segundo asociado:

```json
{
  "ok": true,
  "identity": { "userId": 23, "familyId": 17 },
  "registrationVersion": 2,
  "comments": "",
  "secondAssociate": {
    "enabled": true,
    "memberId": 42,
    "name": "",
    "surname": "",
    "phone": "",
    "email": "",
    "birthDate": null
  }
}
```

`memberId` refiere a `family_members`; el nombre completo y la relación se consultan también en los endpoints existentes de miembros. Si se declaró que no hay segundo asociado: `secondAssociate` tiene `enabled:false`, `memberId:null`, las cuatro cadenas vacías y `birthDate:null`. Si el segundo asociado se declaró y posteriormente se eliminó su miembro, sigue `enabled:true`, pero `memberId`, `name`, `surname`, `phone`, `email` y `birthDate` son `null`: la selección original no implica que la persona siga formando parte de la familia. La fecha es la fecha actual de ese miembro y puede modificarse o borrarse por las rutas existentes.

Para una familia anterior sin fila de alta v2, la respuesta de socio incluye la identidad y además `registrationVersion: null`, `comments: null` y `secondAssociate: null`. Aquí `null` significa **desconocido/no registrado**, no que la persona respondiera que no ni que no existan comentarios históricos. La ruta administrativa devuelve los mismos detalles sin `identity`.

## CSV solo administración

- `GET /api/admin/export/registration-comments`: columnas `family_id,comments,second_associate_enabled`, una fila por familia con registro v2, incluso si el comentario está vacío. El indicador es `1` si se declaró segundo asociado y `0` si no; conserva la respuesta original incluso si se borró posteriormente el miembro y su contacto, y no afirma que siga perteneciendo a la familia. Las familias sin registro v2 no aparecen en este CSV.
- `GET /api/admin/export/member-contacts`: columnas `family_id,member_id,given_name,surname,phone,email`, una fila por contacto existente, incluso si sus campos están vacíos.

Ambos requieren sesión de administrador, usan `csvCell` para escapar CSV y neutralizar fórmulas, y devuelven `Cache-Control: private, no-store`. Las exportaciones preexistentes no cambian sus columnas. Los CSV contienen datos personales: restringir su acceso y conservación.

## Despliegue y datos

`database/registration_details.sql` es aditiva, idempotente y usa claves foráneas con `ON DELETE CASCADE`; está incluida en `scripts/migrate.js` pero no se ejecutó en la base de datos compartida. Aplicar primero en una copia aislada y desplegar backend y migración antes del frontend. Si falta la migración, v2 falla y revierte la transacción; no debe recurrirse a v1. Al borrar el miembro se borra su contacto. Al vincular una cuenta a otra familia no se fusionan automáticamente datos, comentarios ni miembros: revisar la familia provisional. Confirmar la información de privacidad, autorización para facilitar datos de terceros y menores, retención y borrado antes de producción.
