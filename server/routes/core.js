import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { rateLimit } from 'express-rate-limit';
import { createHash, randomBytes } from 'node:crypto';
import { domainToASCII } from 'node:url';
import db from '../lib/db.js';
import { checkOrigin, requireUser, requireAdmin } from '../lib/auth.js';
import { madridYear } from '../lib/annual.js';
import { EDITABLE_SETTINGS, PUBLIC_SETTINGS, getSettings, validateSetting, isEmail, mailConfigured, sendMail, verifySmtp, logSmtpFailure } from '../lib/mail.js';
import { claimManualBankReference } from './events.js';
import { eventSlugColumns, eventSlugJoins, withEventSlug } from '../lib/event-slugs.js';

const router = Router();
router.use(checkOrigin);
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const limiter = (max, windowMs = 15 * 60 * 1000) => rateLimit({
  windowMs, limit: max, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ ok: false, error: 'Demasiados intentos. Vuelve a intentarlo más tarde.' }),
});
const loginLimit = limiter(12);
const registerLimit = limiter(6, 60 * 60 * 1000);
const contactLimit = limiter(8, 60 * 60 * 1000);
const resetLimit = limiter(6, 60 * 60 * 1000);
const smtpDiagnosticLimit = limiter(5);
const dummyHash = bcrypt.hashSync('comparacion-sin-usuario-para-igualar-coste', 12);
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = message => { throw new HttpError(400, message); };
const idOf = value => {
  if (!/^[1-9]\d*$/.test(String(value))) bad('Identificador no válido.');
  const id = Number(value);
  if (!Number.isSafeInteger(id)) bad('Identificador no válido.');
  return id;
};
function body(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) bad('El cuerpo de la solicitud debe ser un objeto JSON.');
  return req.body;
}
function text(value, label, max, { required = true, multiline = false } = {}) {
  if (typeof value !== 'string') bad(`${label} no es válido.`);
  const result = value.trim();
  const forbidden = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if ((required && !result) || result.length > max || forbidden.test(result)) bad(`${label} no es válido.`);
  return result;
}
function relationshipOf(value) {
  const relationship = text(value ?? '', 'El parentesco', 80, { required: false });
  if (relationship.toLowerCase() === 'titular') bad('El parentesco Titular está reservado para el titular de la familia.');
  return relationship;
}
function emailOf(value) {
  const email = text(value, 'El correo', 254).toLowerCase();
  if (!isEmail(email)) bad('El correo no es válido.');
  return email;
}
function passwordOf(value) {
  if (typeof value !== 'string' || value.length < 8 || Buffer.byteLength(value) > 72 || /[\x00-\x1f\x7f]/.test(value)) bad('La contraseña debe tener al menos 8 caracteres y como máximo 72 bytes.');
  return value;
}
function centsOf(value) {
  if (!Number.isInteger(value) || value < 1 || value > 100000000) bad('El importe debe indicarse en céntimos enteros positivos.');
  return value;
}
function dateOf(value, label = 'La fecha') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) bad(`${label} no es válida.`);
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value || value < '1000-01-01' || value > '9999-12-31') bad(`${label} no es válida.`);
  return value;
}
function birthDateOf(value, { optional = false, now = new Date() } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  const date = dateOf(value, 'La fecha de nacimiento');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map(part => [part.type, part.value]));
  if (date > `${parts.year}-${parts.month}-${parts.day}`) bad('La fecha de nacimiento no puede estar en el futuro.');
  return date;
}
function onlyKeys(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) bad(`${label} no es válido.`);
}
function optionalV2Text(value, label, max) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(value)) bad(`${label} no es válido.`);
  return text(value, label, max, { required: false });
}
function secondPhoneOf(value) {
  const phone = optionalV2Text(value, 'El teléfono del segundo asociado', 40);
  if (!phone) return '';
  const digits = phone.replace(/\D/g, '');
  if (!/^\+?(?:[0-9]|\([0-9]{1,4}\))[0-9 ().-]*$/.test(phone) || digits.length < 7 || digits.length > 15) bad('El teléfono del segundo asociado no es válido.');
  let depth = 0;
  for (const char of phone) {
    if (char === '(' && ++depth !== 1) bad('El teléfono del segundo asociado no es válido.');
    if (char === ')' && --depth !== 0) bad('El teléfono del segundo asociado no es válido.');
  }
  if (depth || /\(\s*\)/.test(phone)) bad('El teléfono del segundo asociado no es válido.');
  return phone;
}
function secondEmailOf(value) {
  const raw = optionalV2Text(value, 'El correo del segundo asociado', 254);
  if (!raw) return '';
  const email = emailOf(raw), [local, domain] = email.split('@');
  const asciiDomain = domainToASCII(domain);
  if (Buffer.byteLength(local, 'utf8') > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
      !asciiDomain || asciiDomain.length > 253 || asciiDomain.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) bad('El correo del segundo asociado no es válido.');
  return email;
}
function registrationV2Of(data, members) {
  onlyKeys(data, ['name', 'email', 'password', 'phone', 'address', 'birthDate', 'paymentPreference', 'privacyAccepted', 'members', 'secondAssociate', 'children', 'comments', 'hasTransferProof'], 'El alta');
  const second = data.secondAssociate;
  onlyKeys(second, ['enabled', 'name', 'surname', 'phone', 'email', 'birthDate'], 'El segundo asociado');
  if (typeof second.enabled !== 'boolean') bad('Indica si hay un segundo asociado.');
  const name = optionalV2Text(second.name, 'El nombre del segundo asociado', 160);
  const surname = optionalV2Text(second.surname, 'Los apellidos del segundo asociado', 160);
  // A surname alone is retained in the contact, not substituted for a missing given name.
  const combinedName = name ? [name, surname].filter(Boolean).join(' ') : '';
  if (combinedName.length > 160) bad('El nombre completo del segundo asociado no es válido.');
  const phone = secondPhoneOf(second.phone);
  const email = secondEmailOf(second.email);
  const birthDate = birthDateOf(second.birthDate, { optional: true });
  if (!second.enabled && (name || surname || phone || email || birthDate)) bad('No indiques datos de un segundo asociado cuando has elegido no.');
  if (!Array.isArray(data.children) || data.children.length > 5) bad('La lista de hijos debe contener entre 0 y 5 elementos.');
  const children = data.children.map(child => {
    onlyKeys(child, ['name', 'birthDate'], 'Los datos de un hijo');
    return { name: optionalV2Text(child.name, 'El nombre del hijo', 160), birthDate: birthDateOf(child.birthDate, { optional: true }) };
  });
  if (1 + members.length + Number(second.enabled) + children.length > 100) bad('La familia no puede tener más de 100 personas.');
  if (data.hasTransferProof !== undefined && typeof data.hasTransferProof !== 'boolean') bad('El justificante de pago no es válido.');
  const comments = data.comments === undefined ? '' : data.comments;
  if (typeof comments !== 'string' || comments.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(comments)) bad('Los comentarios no son válidos.');
  return { second: { enabled: second.enabled, name, surname, combinedName, phone, email, birthDate }, children, comments, hasTransferProof: data.hasTransferProof === true };
}
const familyRequired = req => {
  if (!req.session.familyId) throw new HttpError(403, 'Tu cuenta no tiene una familia asociada.');
  return idOf(req.session.familyId);
};
async function transaction(fn) {
  const conn = await db.getConnection();
  try { await conn.beginTransaction(); const value = await fn(conn); await conn.commit(); return value; }
  catch (error) { try { await conn.rollback(); } catch {} throw error; }
  finally { conn.release(); }
}
async function audit(conn, userId, action, type, id, details = null) {
  await conn.execute('INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)',
    [userId, action, type, String(id), details == null ? null : JSON.stringify(details)]);
}
function madridNow() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date());
}
async function createAnnualCharges(year, executor = db) {
  const currentYear = madridYear();
  if (!Number.isInteger(year) || year !== currentYear || year < 2026 || year > 9998) throw new HttpError(400, 'Solo pueden generarse cuotas del año en curso (desde 2026). Los años anteriores requieren revisión histórica.');
  const exempt = year === 2026;
  const [result] = await executor.execute(
    `INSERT IGNORE INTO charges (family_id, kind, year, description, amount_cents, due_date, status)
     SELECT f.id, 'annual', ?, ?, ?, ?, ? FROM families f
     WHERE f.status = 'active' AND f.created_at < ?`,
    [year, exempt ? 'Cuota anual 2026: exenta' : `Cuota anual ${year}`, exempt ? 0 : 2000,
      `${year}-01-01`, exempt ? 'exempt' : 'pending', `${year + 1}-01-01`]);
  return result.affectedRows;
}

// Caller holds the family row lock (or has just inserted that family).
// An inconsistent or missing current-year row must never look like being up to date.
async function ensureCurrentAnnualCharge(conn, familyId) {
  const year = madridYear();
  if (year < 2026) return;
  const exempt = year === 2026;
  await conn.execute(`INSERT INTO charges (family_id, kind, year, description, amount_cents, due_date, status)
    VALUES (?, 'annual', ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id`,
  [familyId, year, exempt ? 'Cuota anual 2026: exenta' : `Cuota anual ${year}`,
    exempt ? 0 : 2000, `${year}-01-01`, exempt ? 'exempt' : 'pending']);
  const [annual] = await conn.execute('SELECT kind, status, amount_cents FROM charges WHERE family_id = ? AND year = ? FOR UPDATE', [familyId, year]);
  const charge = annual[0];
  if (!charge || charge.kind !== 'annual' || (exempt
    ? charge.status !== 'exempt' || Number(charge.amount_cents) !== 0
    : !['pending', 'paid'].includes(charge.status) || Number(charge.amount_cents) !== 2000)) {
    throw new HttpError(409, 'No se puede confirmar la cuota actual; administración debe revisar el registro.');
  }
}

async function startSession(req, user) {
  await new Promise((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
  req.session.userId = Number(user.id);
  req.session.familyId = user.family_id == null ? null : Number(user.family_id);
  req.session.role = user.role;
  await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
}
async function sessionProfile(userId) {
  const [users] = await db.execute('SELECT id, name, email, role, family_id FROM users WHERE id = ? AND active = TRUE', [userId]);
  if (!users.length) return { user: null, family: null };
  const u = users[0];
  let family = null;
  if (u.family_id != null) {
    const [rows] = await db.execute('SELECT id, address, phone, status, payment_method, created_at, updated_at FROM families WHERE id = ?', [u.family_id]);
    family = rows[0] || null;
  }
  return { user: { id: Number(u.id), name: u.name, email: u.email, role: u.role, familyId: u.family_id == null ? null : Number(u.family_id) }, family };
}

// This synchronous scope must remain free of bcrypt, database, session and I/O.
// Only its own validation errors can prove that registration did not start.
function registrationInputOf(req, version) {
  const data = body(req);
  if (data.privacyAccepted !== true) bad('Debes aceptar expresamente la política de privacidad.');
  const name = text(data.name, 'El nombre', 160), email = emailOf(data.email), password = passwordOf(data.password);
  const birthDate = birthDateOf(data.birthDate);
  const paymentPreference = data.paymentPreference === undefined ? 'manual' : data.paymentPreference;
  if (paymentPreference !== 'manual') bad('Solo está disponible la preferencia de pago manual.');
  const address = text(data.address, 'La dirección', 255), phone = text(data.phone ?? '', 'El teléfono', 40, { required: false });
  if (data.members != null && (!Array.isArray(data.members) || data.members.length > 99)) bad('La lista de familiares no es válida.');
  const members = (data.members || []).map(member => {
    if (!member || typeof member !== 'object' || Array.isArray(member)) bad('Los datos de un familiar no son válidos.');
    if (version === 2) onlyKeys(member, ['name', 'relationship', 'birthDate'], 'Los datos de un familiar');
    return { name: text(member.name, 'El nombre del familiar', 160), relationship: relationshipOf(member.relationship), birthDate: birthDateOf(member.birthDate, { optional: true }) };
  });
  const v2 = version === 2 ? registrationV2Of(data, members) : null;
  return { name, email, password, birthDate, paymentPreference, address, phone, members, v2 };
}

async function notifyNewRegistration(input, familyId) {
  try {
    const settings = await getSettings();
    if (!mailConfigured(settings, true)) return;
    const recipients = String(settings.contactRecipients).split(',').map(item => item.trim()).filter(Boolean);
    const v2 = input.v2;
    const lines = [
      'Solicitud de Asociado: Se ha recibido una nueva solicitud', '',
      `Familia #${familyId}`, '',
      'DATOS DEL TITULAR', `Nombre: ${input.name}`, `Fecha de nacimiento: ${birthDateTextForMail(input.birthDate)}`,
      `Teléfono: ${input.phone || 'No indicado'}`, `Email: ${input.email}`, '',
      'SEGUNDO ASOCIADO', v2.second.enabled ? `Nombre: ${v2.second.combinedName || 'No indicado'}\nTeléfono: ${v2.second.phone || 'No indicado'}\nEmail: ${v2.second.email || 'No indicado'}\nFecha de nacimiento: ${birthDateTextForMail(v2.second.birthDate)}` : 'No indicado', '',
      'HIJOS CONVIVIENTES', ...(v2.children.filter(child => child.name.trim()).length ? v2.children.filter(child => child.name.trim()).map((child, index) => `${index + 1}. ${child.name} · nacimiento: ${birthDateTextForMail(child.birthDate)}`) : ['No indicados']), '',
      'DIRECCIÓN', input.address, '',
      'OTRAS PERSONAS DE LA FAMILIA', ...(input.members.length ? input.members.map(member => `${member.name} · ${member.relationship} · nacimiento: ${birthDateTextForMail(member.birthDate)}`) : ['No indicadas']), '',
      'PAGO', `Método solicitado: ${input.paymentPreference === 'manual' ? 'Transferencia / gestión manual' : input.paymentPreference}`, `Justificante seleccionado: ${v2.hasTransferProof ? 'Sí (se adjuntará para revisión)' : 'No'}`, '',
      'COMENTARIOS', v2.comments || 'No indicados', '',
      'La solicitud queda pendiente de revisión y aprobación por la asociación.'
    ];
    await sendMail({ to: recipients, replyTo: input.email, subject: 'Solicitud de Asociado: Se ha recibido una nueva solicitud', text: lines.join('\n'), settings });
  } catch (error) {
    console.error('No se pudo enviar el aviso de nueva alta:', error?.code || error?.name || 'error');
  }
}
function birthDateTextForMail(value) {
  if (!value) return 'No indicada';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  return match ? `${match[3]}/${match[2]}/${match[1]}` : String(value);
}

async function register(req, res, version) {
  let input;
  try {
    input = registrationInputOf(req, version);
  } catch (error) {
    if (version === 2 && error instanceof HttpError && error.status === 400) {
      return res.status(400).json({ ok: false, registrationVersion: 2, registrationRejected: true, error: error.message });
    }
    throw error;
  }
  const { name, email, password, birthDate, paymentPreference, address, phone, members, v2 } = input;
  const hash = await bcrypt.hash(password, 12);
  const user = await transaction(async conn => {
    const [f] = await conn.execute("INSERT INTO families (address, phone, status, created_at) VALUES (?, ?, 'pending', ?)", [address, phone, madridNow()]);
    await conn.execute('INSERT INTO family_payment_preferences (family_id, payment_preference) VALUES (?, ?)', [f.insertId, paymentPreference]);
    const [u] = await conn.execute("INSERT INTO users (family_id, name, email, password_hash, role) VALUES (?, ?, ?, ?, 'member')", [f.insertId, name, email, hash]);
    const [holder] = await conn.execute("INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, 'Titular')", [f.insertId, name]);
    await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [holder.insertId, birthDate]);
    if (v2) {
      await conn.execute('INSERT INTO family_registration_details (family_id, second_associate_enabled, comments) VALUES (?, ?, ?)', [f.insertId, v2.second.enabled, v2.comments]);
      if (v2.second.enabled) {
        const [second] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [f.insertId, v2.second.combinedName, 'Segundo asociado']);
        await conn.execute('INSERT INTO member_registration_contacts (member_id, given_name, surname, phone, email) VALUES (?, ?, ?, ?, ?)', [second.insertId, v2.second.name, v2.second.surname, v2.second.phone, v2.second.email]);
        if (v2.second.birthDate !== null) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [second.insertId, v2.second.birthDate]);
      }
      for (const child of v2.children) {
        const [insert] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [f.insertId, child.name, 'Hijo/a']);
        if (child.birthDate !== null) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [insert.insertId, child.birthDate]);
      }
    }
    for (const member of members) {
      const [insert] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [f.insertId, member.name, member.relationship]);
      if (member.birthDate !== null) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [insert.insertId, member.birthDate]);
    }
    await audit(conn, u.insertId, 'privacy_consent', 'user', u.insertId, { accepted: true, source: 'registration' });
    await audit(conn, u.insertId, 'register', 'family', f.insertId);
    return { id: u.insertId, family_id: f.insertId, role: 'member' };
  });
  await startSession(req, user);
  if (version === 2) await notifyNewRegistration(input, user.family_id);
  return res.status(201).json({ ok: true, ...(version === 2 ? { registrationVersion: 2 } : {}), ...await sessionProfile(user.id) });
}
router.post('/auth/register', registerLimit, wrap((req, res) => register(req, res, 1)));
router.post('/auth/register/v2', registerLimit, wrap((req, res) => register(req, res, 2)));

router.post('/auth/login', loginLimit, wrap(async (req, res) => {
  const data = body(req), email = emailOf(data.email);
  if (typeof data.password !== 'string' || Buffer.byteLength(data.password) > 72) bad('Las credenciales no son válidas.');
  const [rows] = await db.execute('SELECT id, family_id, password_hash, role, active FROM users WHERE email = ? LIMIT 1', [email]);
  const user = rows[0];
  const matches = await bcrypt.compare(data.password, user?.password_hash || dummyHash);
  if (!user || !matches || !user.active) return res.status(401).json({ ok: false, error: 'Correo o contraseña incorrectos.' });
  await startSession(req, user);
  return res.json({ ok: true, ...await sessionProfile(user.id) });
}));
router.post('/auth/logout', wrap(async (req, res) => {
  if (req.session) await new Promise((resolve, reject) => req.session.destroy(error => error ? reject(error) : resolve()));
  res.clearCookie('vega.sid', { path: '/', httpOnly: true, secure: (process.env.APP_ORIGIN || '').startsWith('https:'), sameSite: (process.env.APP_ORIGIN || '').startsWith('https:') ? 'none' : 'lax' });
  res.json({ ok: true });
}));
router.get('/auth/me', wrap(async (req, res) => {
  if (!req.session?.userId) return res.json({ ok: true, user: null, family: null });
  const profile = await sessionProfile(req.session.userId);
  if (!profile.user) { req.session.destroy(() => {}); return res.json({ ok: true, user: null, family: null }); }
  req.session.role = profile.user.role; req.session.familyId = profile.user.familyId;
  res.json({ ok: true, ...profile });
}));

router.post('/auth/forgot-password', resetLimit, wrap(async (req, res) => {
  const email = emailOf(body(req).email);
  const settings = await getSettings();
  if (!mailConfigured(settings, false)) throw new HttpError(503, 'El correo de recuperación no está configurado.');
  const [rows] = await db.execute('SELECT id FROM users WHERE email = ? AND active = TRUE', [email]);
  if (rows.length) {
    const token = randomBytes(32).toString('hex');
    const hash = createHash('sha256').update(token).digest('hex');
    await transaction(async conn => {
      await conn.execute('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [rows[0].id]);
      await conn.execute('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 30 MINUTE))', [rows[0].id, hash]);
    });
    const link = new URL('/acceso', process.env.APP_ORIGIN);
    link.searchParams.set('reset', token);
    try { await sendMail({ to: email, subject: 'Recuperación de contraseña', text: `Para crear una contraseña nueva, abre este enlace durante los próximos 30 minutos:\n\n${link.href}\n\nSi no has solicitado este cambio, ignora este mensaje.`, settings }); }
    catch {
      await db.execute('UPDATE password_resets SET used_at = NOW() WHERE token_hash = ?', [hash]);
      // Avoid revealing which addresses exist while not reporting that an email was delivered.
      return res.status(202).json({ ok: true, message: 'Si la cuenta existe y el servicio de correo está disponible, se enviarán instrucciones.' });
    }
  }
  res.status(202).json({ ok: true, message: 'Si la cuenta existe y el servicio de correo está disponible, se enviarán instrucciones.' });
}));
router.post('/auth/reset-password', resetLimit, wrap(async (req, res) => {
  const data = body(req), password = passwordOf(data.password);
  if (typeof data.token !== 'string' || !/^[a-f0-9]{64}$/.test(data.token)) bad('Enlace de recuperación no válido o caducado.');
  const tokenHash = createHash('sha256').update(data.token).digest('hex');
  const passwordHash = await bcrypt.hash(password, 12);
  await transaction(async conn => {
    const [rows] = await conn.execute('SELECT r.id, r.user_id FROM password_resets r JOIN users u ON u.id = r.user_id WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > NOW() AND u.active = TRUE FOR UPDATE', [tokenHash]);
    if (!rows.length) throw new HttpError(400, 'Enlace de recuperación no válido o caducado.');
    await conn.execute('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, rows[0].user_id]);
    await conn.execute('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [rows[0].user_id]);
    // express-mysql-session persists serialized JSON. Revoke every prior session.
    await conn.execute("DELETE FROM sessions WHERE JSON_VALID(data) AND CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.userId')) AS UNSIGNED) = ?", [rows[0].user_id]);
    await audit(conn, rows[0].user_id, 'password_reset', 'user', rows[0].user_id);
  });
  res.json({ ok: true, message: 'Contraseña actualizada. Inicia sesión de nuevo.' });
}));

router.get('/public/config', wrap(async (_req, res) => {
  const all = await getSettings(), settings = {};
  for (const key of PUBLIC_SETTINGS) if (all[key] != null) settings[key] = all[key];
  const [upcomingEvents] = await db.execute(`SELECT e.id, e.title, e.description, DATE_FORMAT(e.starts_at, '%Y-%m-%d %H:%i:%s') AS starts_at, e.location, e.tickets_enabled,
    e.member_price_cents, e.guest_price_cents, e.price_confirmed, CASE WHEN p.public_cartero = 1 THEN 1 ELSE 0 END AS public_cartero, ${eventSlugColumns}
    FROM events e LEFT JOIN event_payment_config p ON p.event_id = e.id ${eventSlugJoins}
    WHERE e.published = TRUE AND e.starts_at >= ? ORDER BY e.starts_at ASC LIMIT 10`, [madridNow()]);
  res.json({ ok: true, settings, upcomingEvents: upcomingEvents.map(withEventSlug) });
}));
router.post('/contact', contactLimit, wrap(async (req, res) => {
  const data = body(req), name = text(data.name, 'El nombre', 160), email = emailOf(data.email), message = text(data.message, 'El mensaje', 10000, { multiline: true });
  const [insert] = await db.execute("INSERT INTO contacts (name, email, message, delivery_status) VALUES (?, ?, ?, 'pending')", [name, email, message]);
  const settings = await getSettings();
  if (!mailConfigured(settings, true)) {
    await db.execute("UPDATE contacts SET delivery_status = 'failed' WHERE id = ?", [insert.insertId]);
    return res.status(503).json({ ok: false, error: 'El correo de contacto no está configurado; el mensaje ha quedado registrado, pero no se ha enviado.' });
  }
  const recipients = settings.contactRecipients.split(',').map(x => x.trim());
  // Persist the intended recipients before sending; missing migration fails before SMTP.
  await transaction(async conn => {
    for (const recipient of recipients) await conn.execute('INSERT INTO contact_deliveries (contact_id, recipient) VALUES (?, ?)', [insert.insertId, recipient]);
  });
  let deliveries;
  try {
    ({ deliveries } = await sendMail({ to: recipients, replyTo: email, subject: 'Nuevo mensaje de contacto', text: `Nombre: ${name}\nCorreo: ${email}\n\n${message}`, settings }));
  } catch (error) {
    logSmtpFailure('contact', error);
    deliveries = error.deliveries || recipients.map(recipient => ({ recipient, status: 'unknown' }));
  }
  const acceptedCount = deliveries.filter(item => item.status === 'accepted').length;
  const rejectedCount = deliveries.filter(item => item.status === 'rejected').length;
  const unknownCount = deliveries.filter(item => item.status === 'unknown').length;
  const deliveryStatus = acceptedCount === recipients.length ? 'sent' : acceptedCount ? 'partial' : unknownCount ? 'unknown' : 'failed';
  let recorded = true;
  try {
    await transaction(async conn => {
      for (const item of deliveries) await conn.execute('UPDATE contact_deliveries SET status = ?, recorded_at = CURRENT_TIMESTAMP WHERE contact_id = ? AND recipient = ?', [item.status, insert.insertId, item.recipient]);
      // The base schema has no partial state: sent means at least one accepted;
      // per-recipient rows are authoritative for the complete outcome.
      const baseStatus = acceptedCount ? 'sent' : unknownCount ? 'pending' : 'failed';
      await conn.execute('UPDATE contacts SET delivery_status = ? WHERE id = ?', [baseStatus, insert.insertId]);
    });
  } catch {
    recorded = false;
    console.error('No se pudo registrar el resultado SMTP del contacto; no se reenviará automáticamente.');
  }
  const counts = { deliveryStatus, acceptedCount, rejectedCount, unknownCount, recorded };
  if (acceptedCount) {
    const message = deliveryStatus === 'sent'
      ? 'El servidor SMTP ha aceptado el mensaje para todos los destinatarios; esto no confirma su entrega final.'
      : `El servidor SMTP ha aceptado el mensaje para ${acceptedCount} destinatario(s); ${rejectedCount} rechazado(s) y ${unknownCount} sin confirmar. No se reenviará automáticamente.`;
    return res.json({ ok: true, ...counts, message: recorded ? message : `${message} No se pudo registrar el resultado detallado.` });
  }
  return res.status(503).json({ ok: false, ...counts, error: unknownCount
    ? 'No se pudo confirmar la entrega a todos los destinatarios. El resultado es incierto; no reenvíes sin comprobarlo.'
    : 'El servidor SMTP rechazó a todos los destinatarios; no se ha enviado el mensaje.' });
}));

const privateNoStore = (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); };
const sessionChanged = () => new HttpError(409, 'Tu sesión, cuenta o familia ha cambiado; recarga la página o inicia sesión de nuevo.');
// These headers are preconditions, never authorization or a source for the family lookup.
function expectedIdentity(req) {
  const userId = idOf(req.get('X-Expected-User-Id'));
  const familyId = idOf(req.get('X-Expected-Family-Id'));
  if (userId !== Number(req.session.userId) || familyId !== Number(req.session.familyId)) throw sessionChanged();
  return { userId, familyId };
}
// Pending registrations still need access to their own data; inactive families do not.
const availableFamily = family => family && ['pending', 'active'].includes(family.status);
const unavailableFamily = () => new HttpError(409, 'La familia no está disponible; actualiza la página.');
async function lockAvailableLegacyFamily(conn, familyId) {
  // Preserve the legacy row lock, then read status while that lock is held.
  const [families] = await conn.execute('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);
  if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
  const [current] = await conn.execute('SELECT id, address, phone, status, payment_method, created_at, updated_at FROM families WHERE id = ? FOR UPDATE', [familyId]);
  if (!availableFamily(current[0])) throw unavailableFamily();
}
// Caller already holds the session family's row lock: family → account → member.
async function checkLockedIdentity(conn, req, identity) {
  const [accounts] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [req.session.userId]);
  const account = accounts[0];
  if (!account || !account.active || Number(account.id) !== identity.userId || account.family_id == null ||
      Number(account.family_id) !== identity.familyId || account.role !== req.session.role ||
      Number(req.session.userId) !== identity.userId || Number(req.session.familyId) !== identity.familyId) throw sessionChanged();
}
async function readRegistrationDetails(executor, familyId) {
  const [details] = await executor.execute('SELECT second_associate_enabled, comments FROM family_registration_details WHERE family_id = ?', [familyId]);
  if (!details.length) return { registrationVersion: null, comments: null, secondAssociate: null };
  const enabled = Boolean(details[0].second_associate_enabled);
  if (!enabled) return { registrationVersion: 2, comments: details[0].comments, secondAssociate: { enabled: false, memberId: null, name: '', surname: '', phone: '', email: '', birthDate: null } };
  const [contacts] = await executor.execute(`SELECT fm.id AS member_id, rc.given_name, rc.surname, rc.phone, rc.email,
    DATE_FORMAT(bd.birth_date, '%Y-%m-%d') AS birth_date
    FROM family_members fm JOIN member_registration_contacts rc ON rc.member_id = fm.id
    LEFT JOIN member_birth_dates bd ON bd.member_id = fm.id
    WHERE fm.family_id = ? AND NOT (fm.relationship = 'Hijo/a' AND TRIM(COALESCE(fm.name, '')) = '') ORDER BY fm.id`, [familyId]);
  const contact = contacts[0];
  // The associated member may have been deleted later; do not invent its former details.
  return { registrationVersion: 2, comments: details[0].comments, secondAssociate: {
    enabled: true, memberId: contact ? Number(contact.member_id) : null,
    name: contact?.given_name ?? null, surname: contact?.surname ?? null,
    phone: contact?.phone ?? null, email: contact?.email ?? null, birthDate: contact?.birth_date ?? null,
  } };
}
router.get('/member/registration-details', privateNoStore, requireUser, wrap(async (req, res) => {
  const familyId = familyRequired(req);
  const details = await transaction(async conn => {
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
    if (!availableFamily(families[0])) throw unavailableFamily();
    const [accounts] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [req.session.userId]);
    const account = accounts[0];
    if (!account || !account.active || Number(account.family_id) !== familyId || account.role !== req.session.role) throw new HttpError(409, 'Tu cuenta o familia ha cambiado; actualiza la página.');
    return readRegistrationDetails(conn, familyId);
  });
  res.json({ ok: true, ...details });
}));

router.get('/member/registration-details/v2', privateNoStore, requireUser, wrap(async (req, res) => {
  const familyId = familyRequired(req), identity = expectedIdentity(req);
  const details = await transaction(async conn => {
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!availableFamily(families[0])) throw sessionChanged();
    await checkLockedIdentity(conn, req, identity);
    return readRegistrationDetails(conn, familyId);
  });
  res.json({ ok: true, identity, ...details });
}));

async function memberSummary(req, res, version) {
  const familyId = familyRequired(req);
  const identity = version === 2 ? expectedIdentity(req) : null;
  const summary = await transaction(async conn => {
    const [families] = await conn.execute('SELECT id, address, phone, status, payment_method, created_at, updated_at FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!families.length) throw version === 2 ? sessionChanged() : new HttpError(404, 'No se encontró la familia.');
    if (!availableFamily(families[0])) throw identity ? sessionChanged() : unavailableFamily();
    if (identity) await checkLockedIdentity(conn, req, identity);
    else {
      const [accounts] = await conn.execute('SELECT id FROM users WHERE id = ? AND family_id = ? AND active = TRUE FOR UPDATE', [req.session.userId, familyId]);
      if (!accounts.length) throw new HttpError(409, 'La familia de tu cuenta ha cambiado; actualiza la página.');
    }
    const [preferences] = await conn.execute('SELECT payment_preference FROM family_payment_preferences WHERE family_id = ?', [familyId]);
    families[0].payment_preference = preferences[0]?.payment_preference ?? null;
    if (families[0].status === 'active') await ensureCurrentAnnualCharge(conn, familyId);
    const [members] = await conn.execute(`SELECT fm.id, fm.family_id, fm.name, fm.relationship, fm.created_at,
      DATE_FORMAT(bd.birth_date, '%Y-%m-%d') AS birth_date
      FROM family_members fm LEFT JOIN member_birth_dates bd ON bd.member_id = fm.id
      WHERE fm.family_id = ? AND NOT (fm.relationship = 'Hijo/a' AND TRIM(COALESCE(fm.name, '')) = '') ORDER BY fm.id`, [familyId]);
    const [charges] = await conn.execute('SELECT id, family_id, kind, year, description, amount_cents, due_date, status, paid_at, paid_reference, created_at FROM charges WHERE family_id = ? ORDER BY due_date DESC, id DESC', [familyId]);
    const [payments] = await conn.execute('SELECT id, family_id, charge_id, ticket_order_id, amount_cents, provider, status, reference, paid_at, created_at FROM payments WHERE family_id = ? ORDER BY created_at DESC, id DESC', [familyId]);
    const [historicalStanding] = await conn.execute('SELECT year, status, source, recorded_by AS recordedBy, recorded_at AS recordedAt FROM historical_standing WHERE family_id = ? ORDER BY year DESC', [familyId]);
    const hiddenCharge = charge => charge.kind === 'annual' && Number(charge.year) === 2026 && charge.status === 'exempt';
    // Solo identificadores aptos para consultar justificantes, sin datos del cargo.
    const historicalProofChargeIds = charges.filter(hiddenCharge).map(charge => Number(charge.id))
      .filter(id => Number.isSafeInteger(id) && id > 0);
    const visibleCharges = charges
      .filter(charge => !hiddenCharge(charge))
      .map(charge => charge.kind === 'annual' && Number(charge.year) === 2026 && /exent|exenci[oó]n/i.test(String(charge.description))
        ? { ...charge, description: 'Cuota anual 2026' } : charge);
    return { family: families[0], members, charges: visibleCharges, payments, historicalStanding, historicalProofChargeIds };
  });
  res.json({ ok: true, ...(identity ? { identity } : {}), ...summary });
}
router.get('/member/summary', requireUser, wrap((req, res) => memberSummary(req, res, 1)));
router.get('/member/summary/v2', privateNoStore, requireUser, wrap((req, res) => memberSummary(req, res, 2)));

// The legacy event list contains family-specific RSVP and booking counts. Do not
// attach its response to an identity-checked summary without the same contract.
router.get('/member/events/v2', privateNoStore, requireUser, wrap(async (req, res) => {
  const familyId = familyRequired(req), identity = expectedIdentity(req);
  const events = await transaction(async conn => {
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!availableFamily(families[0])) throw sessionChanged();
    await checkLockedIdentity(conn, req, identity);
    const [rows] = await conn.execute(`
      SELECT e.*, p.event_id AS payment_config_id, p.transfer_allowed, p.bizum_allowed, p.bizum_destination, p.public_cartero,
        DATE_FORMAT(e.starts_at, '%Y-%m-%d %H:%i:%s') AS starts_at, COALESCE(r.attending, 0) AS rsvp,
        (SELECT COUNT(*) FROM family_members fm WHERE fm.family_id = ?) AS memberLimit,
        COALESCE((SELECT SUM(t.member_qty) FROM ticket_orders t WHERE t.event_id = e.id AND t.family_id = ?
          AND (t.status IN ('paid', 'needs_review') OR (t.status = 'pending' AND (t.expires_at IS NULL OR t.expires_at > UTC_TIMESTAMP())))), 0) AS memberBooked
      FROM events e LEFT JOIN event_payment_config p ON p.event_id = e.id LEFT JOIN event_rsvps r ON r.event_id = e.id AND r.family_id = ?
      WHERE e.published = 1 ORDER BY e.starts_at ASC, e.id ASC`, [familyId, familyId, familyId]);
    return rows.map(({ payment_config_id, ...e }) => {
      if (payment_config_id == null || [e.transfer_allowed, e.bizum_allowed, e.public_cartero].some(value => ![0, 1, '0', '1', false, true].includes(value)) ||
          typeof e.bizum_destination !== 'string') throw new HttpError(503, 'La configuración de pago del evento requiere revisión.');
      return { ...e, rsvp: Boolean(e.rsvp), memberLimit: Number(e.memberLimit), memberBooked: Number(e.memberBooked) };
    });
  });
  res.json({ ok: true, identity, events });
}));
router.put('/member/profile', requireUser, wrap(async (req, res) => {
  const data = body(req), familyId = familyRequired(req);
  const name = text(data.name, 'El nombre', 160), email = emailOf(data.email);
  const phone = text(data.phone ?? '', 'El teléfono', 40, { required: false }), address = text(data.address, 'La dirección', 255);
  await transaction(async conn => {
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
    if (!availableFamily(families[0])) throw unavailableFamily();
    const [user] = await conn.execute('SELECT name FROM users WHERE id = ? AND family_id = ? AND active = TRUE FOR UPDATE', [req.session.userId, familyId]);
    if (!user.length) throw new HttpError(404, 'No se encontró la cuenta.');
    await conn.execute('UPDATE users SET name = ?, email = ? WHERE id = ?', [name, email, req.session.userId]);
    await conn.execute('UPDATE families SET phone = ?, address = ? WHERE id = ?', [phone, address, familyId]);
    // The registration-generated titular should track the account name, when unambiguous.
    await conn.execute("UPDATE family_members SET name = ? WHERE family_id = ? AND relationship = 'Titular' AND name = ?", [name, familyId, user[0].name]);
    await audit(conn, req.session.userId, 'profile_update', 'family', familyId);
  });
  res.json({ ok: true, ...await sessionProfile(req.session.userId) });
}));
router.put('/member/profile/v2', privateNoStore, requireUser, wrap(async (req, res) => {
  const familyId = familyRequired(req), identity = expectedIdentity(req), data = body(req);
  const name = text(data.name, 'El nombre', 160), email = emailOf(data.email);
  const phone = text(data.phone ?? '', 'El teléfono', 40, { required: false }), address = text(data.address, 'La dirección', 255);
  const user = await transaction(async conn => {
    // Match linking and other member mutations: family → account → member.
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!availableFamily(families[0])) throw sessionChanged();
    await checkLockedIdentity(conn, req, identity);
    const [previous] = await conn.execute('SELECT name FROM users WHERE id = ? AND family_id = ? FOR UPDATE', [req.session.userId, familyId]);
    if (!previous.length) throw sessionChanged();
    await conn.execute('UPDATE users SET name = ?, email = ? WHERE id = ?', [name, email, req.session.userId]);
    await conn.execute('UPDATE families SET phone = ?, address = ? WHERE id = ?', [phone, address, familyId]);
    await conn.execute("UPDATE family_members SET name = ? WHERE family_id = ? AND relationship = 'Titular' AND name = ?", [name, familyId, previous[0].name]);
    await audit(conn, req.session.userId, 'profile_update', 'family', familyId);
    // Construct the response inside the same locked transaction; no later
    // sessionProfile lookup can accidentally attach another family's data.
    return { id: Number(req.session.userId), name, email, role: req.session.role, familyId };
  });
  res.json({ ok: true, identity, user });
}));
router.post(['/member/members', '/member/members/v2'], requireUser, wrap(async (req, res) => {
  const familyId = familyRequired(req), data = body(req);
  const identity = req.path.endsWith('/v2') ? expectedIdentity(req) : null;
  const name = text(data.name, 'El nombre', 160), relationship = relationshipOf(data.relationship);
  const birthDate = birthDateOf(data.birthDate, { optional: true });
  const member = await transaction(async conn => {
    if (identity) {
      const [family] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
      if (!availableFamily(family[0])) throw sessionChanged();
      await checkLockedIdentity(conn, req, identity);
    } else {
      await lockAvailableLegacyFamily(conn, familyId);
      const [accounts] = await conn.execute('SELECT id FROM users WHERE id = ? AND family_id = ? AND active = TRUE FOR UPDATE', [req.session.userId, familyId]);
      if (!accounts.length) throw new HttpError(409, 'La familia de tu cuenta ha cambiado; actualiza la página.');
    }
    const [count] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', [familyId]);
    if (Number(count[0].n) >= 100) throw new HttpError(409, 'La familia ya ha alcanzado el máximo de personas.');
    const [insert] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [familyId, name, relationship]);
    if (birthDate !== null) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [insert.insertId, birthDate]);
    await audit(conn, req.session.userId, 'member_add', 'family_member', insert.insertId, { familyId });
    return { id: insert.insertId, family_id: familyId, name, relationship, birth_date: birthDate };
  });
  res.status(201).json({ ok: true, ...(identity ? { identity } : {}), member });
}));
router.put(['/member/members/:id/birth-date', '/member/members/:id/birth-date/v2'], requireUser, wrap(async (req, res) => {
  const familyId = familyRequired(req), memberId = idOf(req.params.id), data = body(req);
  const identity = req.path.endsWith('/v2') ? expectedIdentity(req) : null;
  if (Object.keys(data).length !== 1 || !Object.hasOwn(data, 'birthDate')) bad('Indica únicamente la fecha de nacimiento o null.');
  const birthDate = data.birthDate === null ? null : birthDateOf(data.birthDate);
  await transaction(async conn => {
    if (identity) {
      const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
      if (!availableFamily(families[0])) throw sessionChanged();
      await checkLockedIdentity(conn, req, identity);
    } else {
      await lockAvailableLegacyFamily(conn, familyId);
      const [accounts] = await conn.execute('SELECT id FROM users WHERE id = ? AND family_id = ? AND active = TRUE FOR UPDATE', [req.session.userId, familyId]);
      if (!accounts.length) throw new HttpError(409, 'La familia de tu cuenta ha cambiado; actualiza la página.');
    }
    const [members] = await conn.execute('SELECT id FROM family_members WHERE id = ? AND family_id = ? FOR UPDATE', [memberId, familyId]);
    if (!members.length) throw new HttpError(404, 'No se encontró ese familiar.');
    if (birthDate === null) await conn.execute('DELETE FROM member_birth_dates WHERE member_id = ?', [memberId]);
    else await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?) ON DUPLICATE KEY UPDATE birth_date = VALUES(birth_date)', [memberId, birthDate]);
    await audit(conn, req.session.userId, 'member_birth_date_update', 'family_member', memberId, { familyId });
  });
  res.json({ ok: true, ...(identity ? { identity } : {}) });
}));
router.delete(['/member/members/:id', '/member/members/:id/v2'], requireUser, wrap(async (req, res) => {
  const familyId = familyRequired(req), memberId = idOf(req.params.id);
  const identity = req.path.endsWith('/v2') ? expectedIdentity(req) : null;
  await transaction(async conn => {
    // Keep the family → account → member lock order used by linking and other member operations.
    if (identity) {
      const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
      if (!availableFamily(families[0])) throw sessionChanged();
      await checkLockedIdentity(conn, req, identity);
      if (req.session.role !== 'member') throw sessionChanged();
    } else {
      await lockAvailableLegacyFamily(conn, familyId);
      const [accounts] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [req.session.userId]);
      const account = accounts[0];
      if (!account || !account.active || account.role !== 'member' || Number(account.family_id) !== familyId) {
        throw new HttpError(409, 'Tu cuenta o familia ha cambiado; actualiza la página.');
      }
    }
    const [members] = await conn.execute('SELECT id, relationship FROM family_members WHERE id = ? AND family_id = ? FOR UPDATE', [memberId, familyId]);
    if (!members.length) throw new HttpError(404, 'No se encontró ese familiar.');
    if (members[0].relationship === 'Titular') throw new HttpError(409, 'No se puede eliminar el titular desde esta pantalla.');
    const [counts] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', [familyId]);
    const remaining = Number(counts[0].n) - 1;
    if (remaining < 1) throw new HttpError(409, 'La familia debe conservar al menos una persona.');
    // The event service takes the family row lock too. Do not invalidate paid/reserved allocations.
    const [booked] = await conn.execute("SELECT event_id, SUM(member_qty) AS n FROM ticket_orders WHERE family_id = ? AND (status IN ('paid', 'needs_review') OR (status = 'pending' AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP()))) GROUP BY event_id", [familyId]);
    if (booked.some(row => Number(row.n) > remaining)) throw new HttpError(409, 'No se puede eliminar: la familia tiene más entradas o reservas activas que personas restantes.');
    await conn.execute('DELETE FROM family_members WHERE id = ? AND family_id = ?', [memberId, familyId]);
    await audit(conn, req.session.userId, 'member_remove', 'family_member', memberId, { familyId });
  });
  res.json({ ok: true, ...(identity ? { identity } : {}) });
}));

router.get('/admin/overview', requireAdmin, wrap(async (_req, res) => {
  const [rows] = await db.query(`SELECT
    (SELECT COUNT(*) FROM families) AS families,
    (SELECT COUNT(*) FROM families WHERE status = 'pending') AS pendingFamilies,
    (SELECT COUNT(*) FROM families WHERE status = 'active') AS activeFamilies,
    (SELECT COUNT(*) FROM family_members) AS members,
    (SELECT COUNT(*) FROM charges WHERE status = 'pending') AS pendingCharges,
    (SELECT COALESCE(SUM(amount_cents), 0) FROM charges WHERE status = 'pending') AS pendingAmountCents,
    (SELECT COUNT(*) FROM events WHERE published = TRUE AND starts_at >= NOW()) AS upcomingEvents`);
  res.json({ ok: true, counts: rows[0] });
}));
router.get('/admin/families', requireAdmin, wrap(async (_req, res) => {
  const [families] = await db.query(`SELECT f.id, f.address, f.phone, f.status, f.payment_method, f.created_at, f.updated_at,
    u.id AS user_id, COALESCE(u.name, fm2.name) AS name, COALESCE(u.email, afc.contact_email) AS email,
    COALESCE(fm.member_count, 0) AS member_count, pref.payment_preference,
    c2026.status AS charge_2026_status, c2026.amount_cents AS charge_2026_amount_cents,
    c2027.status AS charge_2027_status, c2027.amount_cents AS charge_2027_amount_cents,
    c2027.paid_at AS charge_2027_paid_at, c2027.paid_reference AS charge_2027_paid_reference,
    EXISTS (SELECT 1 FROM transfer_proofs tp WHERE tp.family_id = f.id) AS payment_proof_attached
    FROM families f
    LEFT JOIN (SELECT family_id, MIN(id) AS first_user_id FROM users WHERE family_id IS NOT NULL GROUP BY family_id) fu ON fu.family_id = f.id
    LEFT JOIN users u ON u.id = fu.first_user_id
    LEFT JOIN (SELECT family_id, COUNT(*) AS member_count, MIN(id) AS first_member_id FROM family_members GROUP BY family_id) fm ON fm.family_id = f.id
    LEFT JOIN family_members fm2 ON fm2.id = fm.first_member_id
    LEFT JOIN family_payment_preferences pref ON pref.family_id = f.id
    LEFT JOIN admin_family_contacts afc ON afc.family_id = f.id
    LEFT JOIN charges c2026 ON c2026.family_id = f.id AND c2026.kind = 'annual' AND c2026.year = 2026
    LEFT JOIN charges c2027 ON c2027.family_id = f.id AND c2027.kind = 'annual' AND c2027.year = 2027
    ORDER BY f.created_at DESC, f.id DESC`);
  res.json({ ok: true, families });
}));
router.get('/admin/families/:id/members', requireAdmin, wrap(async (req, res) => {
  const familyId = idOf(req.params.id);
  const [families] = await db.execute('SELECT id FROM families WHERE id = ?', [familyId]);
  if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
  const [members] = await db.execute(`SELECT fm.id, fm.name, fm.relationship,
    DATE_FORMAT(bd.birth_date, '%Y-%m-%d') AS birth_date
    FROM family_members fm LEFT JOIN member_birth_dates bd ON bd.member_id = fm.id
    WHERE fm.family_id = ? AND NOT (fm.relationship = 'Hijo/a' AND TRIM(COALESCE(fm.name, '')) = '') ORDER BY fm.id`, [familyId]);
  res.set('Cache-Control', 'private, no-store');
  res.json({ ok: true, members });
}));
router.get('/admin/families/:id/registration-details', privateNoStore, requireAdmin, wrap(async (req, res) => {
  const familyId = idOf(req.params.id);
  const [families] = await db.execute('SELECT id FROM families WHERE id = ?', [familyId]);
  if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
  res.json({ ok: true, ...await readRegistrationDetails(db, familyId) });
}));
router.get('/admin/link-candidates', requireAdmin, wrap(async (_req, res) => {
  const [candidates] = await db.execute(`SELECT u.id AS userId, u.name AS userName, u.email, f.id AS familyId, f.address
    FROM users u JOIN families f ON f.id = u.family_id
    WHERE u.role = 'member' AND u.active = TRUE AND f.status = 'pending'
    ORDER BY f.id, u.id`);
  res.json({ ok: true, candidates });
}));

// Approval is the explicit POST itself. Addresses are never used to link accounts.
router.post('/admin/families/:id/link-user', requireAdmin, wrap(async (req, res) => {
  const destinationId = idOf(req.params.id), userId = idOf(body(req).userId);
  const result = await transaction(async conn => {
    // The initial lookup only discovers the order in which family rows must be locked.
    const [lookup] = await conn.execute('SELECT family_id FROM users WHERE id = ?', [userId]);
    if (!lookup.length || lookup[0].family_id == null) throw new HttpError(404, 'No se encontró una cuenta de socio con familia.');
    const sourceId = idOf(lookup[0].family_id);
    if (sourceId === destinationId) throw new HttpError(409, 'La cuenta ya pertenece a la familia de destino.');
    const locked = new Map();
    for (const id of [sourceId, destinationId].sort((a, b) => a - b)) {
      const [rows] = await conn.execute('SELECT id, status, stripe_customer_id, stripe_subscription_id FROM families WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) throw new HttpError(404, 'No se encontró una de las familias.');
      locked.set(id, rows[0]);
    }
    const [accounts] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [userId]);
    const account = accounts[0];
    if (!account || !account.active || account.role !== 'member') throw new HttpError(409, 'Solo se pueden vincular cuentas activas de socio; las cuentas de administrador no se modifican.');
    if (Number(account.family_id) !== sourceId) throw new HttpError(409, 'La familia de origen ha cambiado; vuelve a revisar los candidatos.');
    const source = locked.get(sourceId);
    if (source.status !== 'pending') throw new HttpError(409, 'La familia de origen ya no está pendiente.');
    if (source.stripe_customer_id || source.stripe_subscription_id) throw new HttpError(409, 'La familia de origen tiene datos de tarjeta o suscripción; requiere revisión manual.');
    const [otherUsers] = await conn.execute('SELECT id FROM users WHERE family_id = ? AND id <> ? LIMIT 1 FOR UPDATE', [sourceId, userId]);
    if (otherUsers.length) throw new HttpError(409, 'La familia de origen tiene otras cuentas; requiere revisión manual antes de inactivarla.');
    for (const table of ['charges', 'payments', 'event_rsvps', 'ticket_orders']) {
      const [rows] = await conn.execute(`SELECT id FROM ${table} WHERE family_id = ? LIMIT 1 FOR UPDATE`, [sourceId]);
      if (rows.length) throw new HttpError(409, 'La familia de origen tiene movimientos financieros o inscripciones; requiere revisión manual.');
    }
    // Subscription support is an optional separately deployed migration.
    try {
      const [attempts] = await conn.execute('SELECT id FROM subscription_attempts WHERE family_id = ? LIMIT 1 FOR UPDATE', [sourceId]);
      if (attempts.length) throw new HttpError(409, 'La familia de origen tiene intentos de suscripción; requiere revisión manual.');
    } catch (error) {
      if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
    }
    await conn.execute("UPDATE families SET status = 'inactive' WHERE id = ?", [sourceId]);
    const [updated] = await conn.execute("UPDATE users SET family_id = ? WHERE id = ? AND family_id = ? AND role = 'member' AND active = TRUE", [destinationId, userId, sourceId]);
    if (updated.affectedRows !== 1) throw new HttpError(409, 'La cuenta ha cambiado; vuelve a revisar los candidatos.');
    const details = { userId, sourceFamilyId: sourceId, destinationFamilyId: destinationId };
    await audit(conn, req.session.userId, 'user_unlinked_from_pending_family', 'family', sourceId, details);
    await audit(conn, req.session.userId, 'user_linked_to_family', 'family', destinationId, details);
    return details;
  });
  res.json({ ok: true, ...result, message: 'Cuenta vinculada; la familia anterior se ha conservado inactiva.' });
}));
// For an existing household whose records are being entered manually. This is not
// an account and conveys no login access or consent on behalf of the household.
router.post('/admin/families', requireAdmin, wrap(async (req, res) => {
  const data = body(req), name = text(data.name, 'El nombre', 160);
  const address = text(data.address, 'La dirección', 255);
  const phone = text(data.phone ?? '', 'El teléfono', 40, { required: false });
  const source = text(data.source, 'La fuente del registro', 255);
  const status = data.status ?? 'pending';
  if (!['pending', 'active', 'inactive'].includes(status)) bad('Estado no válido.');
  if (data.existingBefore2026 !== undefined && typeof data.existingBefore2026 !== 'boolean') bad('Indica si la familia es anterior a 2026.');
  if (data.members != null && (!Array.isArray(data.members) || data.members.length > 99)) bad('La lista de familiares no es válida.');
  const members = (data.members || []).map(member => {
    if (!member || typeof member !== 'object' || Array.isArray(member)) bad('Los datos de un familiar no son válidos.');
    return { name: text(member.name, 'El nombre del familiar', 160), relationship: relationshipOf(member.relationship) };
  });
  const id = await transaction(async conn => {
    const [family] = await conn.execute('INSERT INTO families (address, phone, status, created_at) VALUES (?, ?, ?, ?)', [address, phone, status, madridNow()]);
    await conn.execute("INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, 'Titular')", [family.insertId, name]);
    for (const member of members) await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [family.insertId, member.name, member.relationship]);
    if (data.existingBefore2026 === true) {
      await conn.execute("INSERT INTO historical_standing (family_id, year, status, source, recorded_by) VALUES (?, 2025, 'current', ?, ?)", [family.insertId, source, req.session.userId]);
      await conn.execute("INSERT INTO charges (family_id, kind, year, description, amount_cents, due_date, status) VALUES (?, 'annual', 2026, 'Cuota anual 2026: exenta', 0, '2026-01-01', 'exempt')", [family.insertId]);
      await audit(conn, req.session.userId, 'historical_exemption_recorded', 'family', family.insertId, { year: 2026, source });
    }
    if (status === 'active') await ensureCurrentAnnualCharge(conn, family.insertId);
    await audit(conn, req.session.userId, 'historical_family_create', 'family', family.insertId, { source, existingBefore2026: data.existingBefore2026 === true });
    return family.insertId;
  });
  res.status(201).json({ ok: true, id });
}));

// The expected id is a precondition, not authentication. requireAdmin remains
// authoritative and the account is checked again under lock before any write.
function expectedAdmin(req) {
  const userId = idOf(req.get('X-Expected-User-Id'));
  if (userId !== Number(req.session.userId) || req.session.role !== 'admin') throw sessionChanged();
  return userId;
}
async function lockAdmin(conn, req, userId) {
  const [rows] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [userId]);
  const account = rows[0];
  if (!account || !account.active || account.role !== 'admin' || Number(account.id) !== userId ||
      Number(req.session.userId) !== userId || req.session.role !== 'admin') throw sessionChanged();
}
function adminFamilyV2Input(req) {
  const data = body(req);
  onlyKeys(data, ['name', 'contactEmail', 'phone', 'address', 'birthDate', 'paymentPreference', 'members', 'secondAssociate', 'children', 'comments'], 'El alta administrativa');
  const name = text(data.name, 'El nombre', 160), contactEmail = emailOf(data.contactEmail);
  const birthDate = birthDateOf(data.birthDate);
  const address = text(data.address, 'La dirección', 255);
  let phone;
  try { phone = secondPhoneOf(data.phone ?? ''); }
  catch (error) {
    if (error instanceof HttpError && error.status === 400) bad('El teléfono no es válido.');
    throw error;
  }
  const paymentPreference = data.paymentPreference === undefined ? 'manual' : data.paymentPreference;
  if (paymentPreference !== 'manual') bad('Solo está disponible la preferencia de pago manual.');
  if (data.members != null && (!Array.isArray(data.members) || data.members.length > 99)) bad('La lista de familiares no es válida.');
  const members = (data.members || []).map(member => {
    onlyKeys(member, ['name', 'relationship', 'birthDate'], 'Los datos de un familiar');
    return { name: text(member.name, 'El nombre del familiar', 160), relationship: relationshipOf(member.relationship), birthDate: birthDateOf(member.birthDate, { optional: true }) };
  });
  // Reuse exactly the public v2 household validation without accepting account
  // credentials or a purported privacy acceptance in this endpoint.
  const v2 = registrationV2Of({ name, email: contactEmail, phone, address, birthDate, paymentPreference,
    members: data.members, secondAssociate: data.secondAssociate, children: data.children, comments: data.comments }, members);
  return { name, contactEmail, phone, address, birthDate, paymentPreference, members, v2 };
}
// A failed COMMIT or rollback is not proof of absence. Never return an
// uncertain connection to the pool and never retry any mutation automatically.
async function adminFamilyTransaction(fn) {
  const conn = await db.getConnection();
  let begun = false, committing = false, discard = false;
  try {
    await conn.beginTransaction(); begun = true;
    const result = await fn(conn);
    committing = true; await conn.commit();
    return result;
  } catch (error) {
    if (!begun || committing) {
      discard = true;
      try { conn.destroy(); } catch {}
      if (committing) throw new HttpError(503, 'El resultado del alta es incierto. Comprueba la lista antes de volver a registrar.');
      throw error;
    }
    try { await conn.rollback(); }
    catch {
      discard = true;
      try { conn.destroy(); } catch {}
      throw new HttpError(503, 'No se pudo confirmar la reversión. Comprueba la lista antes de volver a registrar.');
    }
    throw error;
  } finally {
    if (!discard) { try { conn.release(); } catch { try { conn.destroy(); } catch {} } }
  }
}
router.post('/admin/families/v2', privateNoStore, requireAdmin, wrap(async (req, res) => {
  const userId = expectedAdmin(req);
  let input;
  try { input = adminFamilyV2Input(req); }
  catch (error) {
    // Only validation before acquiring a connection establishes non-creation.
    if (error instanceof HttpError && error.status === 400) return res.status(400).json({ ok: false, familyCreateVersion: 2, familyCreateRejected: true, error: error.message });
    throw error;
  }
  const { name, contactEmail, phone, address, birthDate, paymentPreference, members, v2 } = input;
  const id = await adminFamilyTransaction(async conn => {
    await lockAdmin(conn, req, userId);
    const [family] = await conn.execute("INSERT INTO families (address, phone, status, created_at) VALUES (?, ?, 'pending', ?)", [address, phone, madridNow()]);
    await conn.execute('INSERT INTO admin_family_contacts (family_id, contact_email) VALUES (?, ?)', [family.insertId, contactEmail]);
    await conn.execute('INSERT INTO family_payment_preferences (family_id, payment_preference) VALUES (?, ?)', [family.insertId, paymentPreference]);
    const [holder] = await conn.execute("INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, 'Titular')", [family.insertId, name]);
    await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [holder.insertId, birthDate]);
    await conn.execute('INSERT INTO family_registration_details (family_id, second_associate_enabled, comments) VALUES (?, ?, ?)', [family.insertId, v2.second.enabled, v2.comments]);
    if (v2.second.enabled) {
      const [second] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [family.insertId, v2.second.combinedName, 'Segundo asociado']);
      await conn.execute('INSERT INTO member_registration_contacts (member_id, given_name, surname, phone, email) VALUES (?, ?, ?, ?, ?)', [second.insertId, v2.second.name, v2.second.surname, v2.second.phone, v2.second.email]);
      if (v2.second.birthDate !== null) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [second.insertId, v2.second.birthDate]);
    }
    for (const child of v2.children) {
      const [insert] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [family.insertId, child.name, 'Hijo/a']);
      if (child.birthDate !== null) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [insert.insertId, child.birthDate]);
    }
    for (const member of members) {
      const [insert] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [family.insertId, member.name, member.relationship]);
      if (member.birthDate !== null) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [insert.insertId, member.birthDate]);
    }
    await audit(conn, userId, 'admin_family_create_v2', 'family', family.insertId);
    return family.insertId;
  });
  res.status(201).json({ ok: true, familyCreateVersion: 2, id, identity: { userId } });
}));
router.get('/admin/families/:id/admin-contact/v2', privateNoStore, requireAdmin, wrap(async (req, res) => {
  const userId = expectedAdmin(req), familyId = idOf(req.params.id);
  const contactEmail = await transaction(async conn => {
    await lockAdmin(conn, req, userId);
    const [families] = await conn.execute('SELECT id FROM families WHERE id = ?', [familyId]);
    if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
    const [rows] = await conn.execute('SELECT contact_email FROM admin_family_contacts WHERE family_id = ?', [familyId]);
    return rows.length ? rows[0].contact_email : null;
  });
  res.json({ ok: true, identity: { userId }, contactEmail });
}));
router.patch('/admin/families/:id', requireAdmin, wrap(async (req, res) => {
  const familyId = idOf(req.params.id), data = body(req), allowed = ['status', 'address', 'phone'];
  if (!Object.keys(data).length || Object.keys(data).some(key => !allowed.includes(key))) bad('Datos de familia no válidos.');
  const fields = [], values = [];
  if (data.status !== undefined) {
    if (!['pending', 'active', 'inactive'].includes(data.status)) bad('Estado no válido.');
    fields.push('status = ?'); values.push(data.status);
  }
  if (data.address !== undefined) { fields.push('address = ?'); values.push(text(data.address, 'La dirección', 255)); }
  if (data.phone !== undefined) { fields.push('phone = ?'); values.push(text(data.phone, 'El teléfono', 40, { required: false })); }
  const family = await transaction(async conn => {
    const [rows] = await conn.execute('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!rows.length) throw new HttpError(404, 'No se encontró la familia.');
    await conn.execute(`UPDATE families SET ${fields.join(', ')} WHERE id = ?`, [...values, familyId]);
    if (data.status === 'active') await ensureCurrentAnnualCharge(conn, familyId);
    await audit(conn, req.session.userId, 'family_update', 'family', familyId, { fields: Object.keys(data) });
    const [updated] = await conn.execute('SELECT id, address, phone, status, payment_method, created_at, updated_at FROM families WHERE id = ?', [familyId]);
    return updated[0];
  });
  res.json({ ok: true, family });
}));
router.get('/admin/charges', requireAdmin, wrap(async (_req, res) => {
  const [charges] = await db.query(`SELECT c.*, f.address, f.status AS family_status,
    u.name AS family_name, u.email AS family_email
    FROM charges c JOIN families f ON f.id = c.family_id
    LEFT JOIN users u ON u.id = (SELECT MIN(u2.id) FROM users u2 WHERE u2.family_id = f.id)
    ORDER BY c.due_date DESC, c.id DESC`);
  res.json({ ok: true, charges });
}));
router.post('/admin/charges/generate', requireAdmin, wrap(async (req, res) => {
  const year = body(req).year;
  if (!Number.isInteger(year)) bad('Indica el año como número entero.');
  const generated = await transaction(async conn => {
    const result = await createAnnualCharges(year, conn);
    await audit(conn, req.session.userId, 'annual_generate', 'charges', year, { generated: result });
    return result;
  });
  res.json({ ok: true, generated, year });
}));
router.post('/admin/charges/extra', requireAdmin, wrap(async (req, res) => {
  const data = body(req), familyId = idOf(data.familyId), description = text(data.description, 'La descripción', 255);
  const amount = centsOf(data.amountCents), dueDate = dateOf(data.dueDate);
  const id = await transaction(async conn => {
    const [families] = await conn.execute('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
    const [result] = await conn.execute("INSERT INTO charges (family_id, kind, year, description, amount_cents, due_date, status) VALUES (?, 'extra', NULL, ?, ?, ?, 'pending')", [familyId, description, amount, dueDate]);
    await audit(conn, req.session.userId, 'extra_charge_create', 'charge', result.insertId, { familyId, amountCents: amount });
    return result.insertId;
  });
  res.status(201).json({ ok: true, id });
}));

// Exclusivo de este registro: no devolver al pool una transacción cuya
// apertura, rollback o COMMIT no se pudo confirmar, ni reintentar un COMMIT.
async function markPaidTransaction(fn) {
  const conn = await db.getConnection();
  let begun = false, committing = false, discard = false;
  try {
    await conn.beginTransaction();
    begun = true;
    const result = await fn(conn);
    committing = true;
    await conn.commit();
    return result;
  } catch (error) {
    if (!begun || committing) {
      discard = true;
      try { conn.destroy(); } catch { /* No devolverla al pool. */ }
      if (committing) throw new HttpError(503, 'El resultado del registro es incierto. No repitas la operación; consulta con administración.');
      throw error;
    }
    try { await conn.rollback(); }
    catch {
      discard = true;
      try { conn.destroy(); } catch { /* No devolverla al pool. */ }
      throw new HttpError(503, 'No se pudo confirmar la reversión del registro. No repitas la operación; consulta con administración.');
    }
    if (error?.code === 'ER_LOCK_DEADLOCK') throw new HttpError(409, 'La operación entró en conflicto; comprueba los pagos antes de repetir o solicita revisión.');
    throw error;
  } finally {
    if (!discard) {
      try { conn.release(); } catch { try { conn.destroy(); } catch { /* No reutilizar. */ } }
    }
  }
}

// Solo una lectura directa de esta tabla puede justificar el caso anterior a la
// migración. No capturar errores de payments/audit: un trigger también puede
// devolver ER_NO_SUCH_TABLE para una tabla completamente distinta.
async function lockManualStripeIntents(conn, chargeId, charge) {
  const [databases] = await conn.execute('SELECT DATABASE() AS schema_name');
  const schema = databases[0]?.schema_name;
  if (typeof schema !== 'string' || !schema) throw new Error('No se pudo comprobar el esquema de la base de datos.');
  let intents;
  try {
    [intents] = await conn.execute(`SELECT CAST(id AS CHAR) AS id, CAST(family_id AS CHAR) AS family_id, CAST(charge_id AS CHAR) AS charge_id, mode, state,
      stripe_payment_intent_id, stripe_subscription_id FROM stripe_manual_intents
      WHERE charge_id = ? OR (family_id = ? AND ? = 1) FOR UPDATE`,
    [chargeId, charge.family_id, charge.kind === 'annual' ? 1 : 0]);
  } catch (error) {
    // mysql2/MySQL 1146 identifica literalmente esquema y tabla. Un error de
    // permisos, vista rota, otra tabla, idioma/formato desconocido o sin esos
    // metadatos falla cerrado; nunca basta con comparar solamente error.code.
    if (error?.code !== 'ER_NO_SUCH_TABLE' || error.errno !== 1146 || error.sqlState !== '42S02' ||
        ![`Table '${schema}.stripe_manual_intents' doesn't exist`,
          `Tabla '${schema}.stripe_manual_intents' no existe`].includes(error.sqlMessage)) throw error;
    const [objects] = await conn.execute(`SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, ENGINE
      FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [schema, 'stripe_manual_intents']);
    // Si apareció durante la comprobación (o es una vista), no continuar con la
    // vía antigua: abortar y dejar que una petición posterior vuelva a leerla.
    if (objects.length) throw new Error('El esquema de intentos ha cambiado durante la operación.');
    // La familia sigue bloqueada hasta COMMIT. Tras crear la tabla, TODO escritor
    // debe tomar ese mismo bloqueo y comprobar el cargo antes de crear un intento.
    return;
  }

  // SELECT ... FOR UPDATE retiene el bloqueo de metadatos hasta COMMIT. La tabla
  // puede existir pero CREATE TABLE IF NOT EXISTS no garantiza que sea compatible.
  const [objects] = await conn.execute(`SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, ENGINE
    FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [schema, 'stripe_manual_intents']);
  if (objects.length !== 1 || objects[0].TABLE_SCHEMA !== schema || objects[0].TABLE_NAME !== 'stripe_manual_intents' ||
      objects[0].TABLE_TYPE !== 'BASE TABLE' || String(objects[0].ENGINE).toLowerCase() !== 'innodb') {
    throw new Error('Tabla de intentos no compatible.');
  }
  const [columns] = await conn.execute(`SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    AND COLUMN_NAME IN ('id','family_id','charge_id','mode','state','stripe_payment_intent_id','stripe_subscription_id')`,
  [schema, 'stripe_manual_intents']);
  const expected = {
    id: [/^bigint(?:\(\d+\))? unsigned$/, 'NO'],
    family_id: [/^bigint(?:\(\d+\))? unsigned$/, 'NO'],
    charge_id: [/^bigint(?:\(\d+\))? unsigned$/, 'NO'],
    mode: [/^enum\('payment','subscription'\)$/, 'NO'],
    state: [/^enum\('open','reconciled','needs_review','cancelled'\)$/, 'NO'],
    stripe_payment_intent_id: [/^varchar\(255\)$/, 'YES'],
    stripe_subscription_id: [/^varchar\(255\)$/, 'YES'],
  };
  if (columns.length !== Object.keys(expected).length || columns.some(column => {
    const rule = expected[column.COLUMN_NAME];
    return !rule || !rule[0].test(String(column.COLUMN_TYPE).toLowerCase()) || column.IS_NULLABLE !== rule[1];
  }) || new Set(columns.map(column => column.COLUMN_NAME)).size !== Object.keys(expected).length) {
    throw new Error('Columnas de intentos no compatibles.');
  }
  // Solo se excluyen intenciones de pago único ya conciliadas de otros cargos
  // de esta familia. No cancela enlaces antiguos ni evita cobros tardíos. Todo
  // dato contradictorio requiere revisión; comparar BIGINT como texto evita
  // redondeos y rechazar duplicados preserva la identidad inequívoca de filas.
  const seenIds = new Set(), seenCharges = new Set(), seenPayments = new Set();
  const distinctReconciledPayments = charge.kind === 'annual' && intents.every(previous => {
    if (typeof previous.id !== 'string' || !/^[1-9]\d*$/.test(previous.id) || seenIds.has(previous.id) ||
        typeof previous.family_id !== 'string' || previous.family_id !== charge.family_id ||
        typeof previous.charge_id !== 'string' || !/^[1-9]\d*$/.test(previous.charge_id) ||
        previous.charge_id === String(chargeId) || seenCharges.has(previous.charge_id) ||
        (previous.stripe_payment_intent_id != null && seenPayments.has(previous.stripe_payment_intent_id)) ||
        previous.mode !== 'payment' || previous.state !== 'reconciled' || previous.stripe_subscription_id !== null) return false;
    seenIds.add(previous.id);
    seenCharges.add(previous.charge_id);
    if (previous.stripe_payment_intent_id != null) seenPayments.add(previous.stripe_payment_intent_id);
    return true;
  });
  if (intents.length && !distinctReconciledPayments) throw new HttpError(409, 'Hay un intento de tarjeta asociado al cargo o a la cuota anual de la familia; revisa y concilia su situación antes de registrar otro pago.');
}

router.post('/admin/charges/:id/mark-paid', requireAdmin, wrap(async (req, res) => {
  const chargeId = idOf(req.params.id), adminId = idOf(req.session.userId), reference = text(body(req).reference, 'La referencia del pago', 255);
  await markPaidTransaction(async conn => {
    // BIGINT UNSIGNED puede superar Number.MAX_SAFE_INTEGER: no redondearlo al
    // elegir la familia que se bloquea ni al comprobar un cambio concurrente.
    const [lookup] = await conn.execute('SELECT CAST(family_id AS CHAR) AS family_id FROM charges WHERE id = ?', [chargeId]);
    if (!lookup.length) throw new HttpError(404, 'No se encontró el cargo.');
    // Orden común: familia -> cargo -> subscription_attempts -> stripe_manual_intents -> payments.
    const [families] = await conn.execute('SELECT id, stripe_subscription_id FROM families WHERE id = ? FOR UPDATE', [lookup[0].family_id]);
    if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
    const [admins] = await conn.execute('SELECT id, role, active FROM users WHERE id = ? FOR UPDATE', [adminId]);
    if (!admins[0] || !admins[0].active || Number(admins[0].id) !== adminId || admins[0].role !== 'admin' || req.session.role !== 'admin' || Number(req.session.userId) !== adminId) throw new HttpError(403, 'La cuenta administradora ya no está disponible.');
    const [rows] = await conn.execute('SELECT id, CAST(family_id AS CHAR) AS family_id, kind, year, status, amount_cents FROM charges WHERE id = ? FOR UPDATE', [chargeId]);
    if (!rows.length) throw new HttpError(404, 'No se encontró el cargo.');
    const charge = rows[0];
    if (typeof charge.family_id !== 'string' || !/^\d+$/.test(charge.family_id) || charge.family_id !== lookup[0].family_id) throw new HttpError(409, 'La familia del cargo ha cambiado; vuelve a consultar los datos.');
    if (charge.status !== 'pending' || Number(charge.amount_cents) < 1) throw new HttpError(409, 'El cargo no está pendiente de pago o es una exención.');
    if (!['annual', 'extra'].includes(charge.kind)) throw new HttpError(409, 'El tipo de cargo debe revisarse antes de registrar el pago.');
    if (charge.kind === 'annual' && Number(charge.year) === 2026) throw new HttpError(409, 'La cuota anual indicada requiere revisión antes de registrar el pago.');
    if (charge.kind === 'annual' && families[0].stripe_subscription_id != null) throw new HttpError(409, 'Hay una suscripción de tarjeta asociada; concíliala o cancélala antes de registrar otro pago anual.');
    if (charge.kind === 'annual') {
      const [subscriptionAttempts] = await conn.execute('SELECT id FROM subscription_attempts WHERE family_id = ? LIMIT 1 FOR UPDATE', [charge.family_id]);
      if (subscriptionAttempts.length) throw new HttpError(409, 'Hay un intento de suscripción asociado a la familia; concílialo antes de registrar otro pago anual.');
    }
    await lockManualStripeIntents(conn, chargeId, charge);
    const [attempts] = await conn.execute("SELECT id FROM payments WHERE charge_id = ? AND provider = 'stripe' AND status IN ('pending','paid','needs_review') LIMIT 1 FOR UPDATE", [chargeId]);
    if (attempts.length) throw new HttpError(409, 'Hay un pago con tarjeta en curso o pendiente de conciliación; revisa su estado antes de registrar otro pago.');
    if (!await claimManualBankReference(conn, reference, 'charge', chargeId)) throw new HttpError(409, 'Referencia bancaria no válida o ya imputada; requiere revisión especial, también si una transferencia cubre varios cargos.');
    await conn.execute("UPDATE charges SET status = 'paid', paid_at = NOW(), paid_reference = ?, marked_by = ? WHERE id = ?", [reference, adminId, chargeId]);
    await conn.execute("INSERT INTO payments (family_id, charge_id, amount_cents, provider, status, reference, paid_at) VALUES (?, ?, ?, 'manual', 'paid', ?, NOW())", [charge.family_id, chargeId, charge.amount_cents, reference]);
    await audit(conn, adminId, 'manual_payment', 'charge', chargeId, { reference });
  });
  res.json({ ok: true, warning: 'Usa el identificador de operación bancaria, no el concepto. Referencias diferentes pueden corresponder a la misma transferencia; compruébalo manualmente.' });
}));
// Historical entry requires explicit source data; it never fabricates dates or amounts.
router.post('/admin/charges/historical', requireAdmin, wrap(async (req, res) => {
  const data = body(req), familyId = idOf(data.familyId), adminId = idOf(req.session.userId), year = data.year;
  if (!Number.isInteger(year) || year < 1900 || year > 2025) bad('El año histórico debe ser 2025 o anterior.');
  const amount = centsOf(data.amountCents), reference = text(data.reference, 'La referencia o fuente', 255);
  const dueDate = dateOf(data.dueDate, 'La fecha de vencimiento');
  if (Number(dueDate.slice(0, 4)) !== year) bad('La fecha de vencimiento debe corresponder al año histórico.');
  const paidAt = data.paidAt == null || data.paidAt === '' ? null : dateOf(data.paidAt, 'La fecha de pago');
  if (paidAt && paidAt > new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())) bad('La fecha de pago no puede estar en el futuro.');
  const id = await markPaidTransaction(async conn => {
    const [families] = await conn.execute('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!families.length) throw new HttpError(404, 'No se encontró la familia.');
    const [admins] = await conn.execute('SELECT id, role, active FROM users WHERE id = ? FOR UPDATE', [adminId]);
    if (!admins[0] || !admins[0].active || Number(admins[0].id) !== adminId || admins[0].role !== 'admin' || req.session.role !== 'admin' || Number(req.session.userId) !== adminId) throw new HttpError(403, 'La cuenta administradora ya no está disponible.');
    const [result] = await conn.execute("INSERT INTO charges (family_id, kind, year, description, amount_cents, due_date, status, paid_at, paid_reference, marked_by) VALUES (?, 'annual', ?, ?, ?, ?, 'paid', ?, ?, ?)", [familyId, year, `Cuota anual ${year} (registro histórico)`, amount, dueDate, paidAt, reference, adminId]);
    const chargeId = idOf(result.insertId);
    if (!await claimManualBankReference(conn, reference, 'charge', chargeId)) throw new HttpError(409, 'Referencia o fuente ya imputada o no válida; el registro histórico requiere revisión especial.');
    await conn.execute("INSERT INTO payments (family_id, charge_id, amount_cents, provider, status, reference, paid_at) VALUES (?, ?, ?, 'manual', 'paid', ?, ?)", [familyId, chargeId, amount, reference, paidAt]);
    await audit(conn, adminId, 'historical_payment_recorded', 'charge', chargeId, { familyId, year, reference, paidAt });
    return chargeId;
  });
  res.status(201).json({ ok: true, id });
}));

router.get('/admin/settings', requireAdmin, wrap(async (_req, res) => {
  const settings = await getSettings();
  res.json({ ok: true, settings, smtpConfigured: mailConfigured(settings, true) });
}));
const smtpDiagnosticsInFlight = new Set();
const smtpSessionChanged = () => new HttpError(409, 'Tu sesión o cuenta ha cambiado; recarga la página o inicia sesión de nuevo.');
router.post('/admin/settings/smtp-diagnostics', (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); }, requireAdmin, smtpDiagnosticLimit, wrap(async (req, res) => {
  const userId = idOf(req.get('X-Expected-User-Id'));
  if (userId !== Number(req.session.userId) || req.session.role !== 'admin') throw smtpSessionChanged();
  if (Object.keys(body(req)).length) bad('La solicitud de diagnóstico no es válida.');
  if (smtpDiagnosticsInFlight.has(userId)) return res.status(409).json({ ok: false, error: 'Ya hay una comprobación SMTP en curso.' });
  smtpDiagnosticsInFlight.add(userId);
  try {
    let result;
    try { result = await verifySmtp(await getSettings()); }
    catch {
      console.error('SMTP: diagnóstico other OTHER');
      result = { verified: false, category: 'other', message: 'No se pudo comprobar la conexión SMTP. Revisa la configuración y consulta al proveedor.' };
    }
    // A concurrent logout or role change must not expose a stale result.
    if (typeof req.session?.reload !== 'function') throw smtpSessionChanged();
    await new Promise((resolve, reject) => req.session.reload(error => error ? reject(smtpSessionChanged()) : resolve()));
    if (!req.session || Number(req.session.userId) !== userId || req.session.role !== 'admin') throw smtpSessionChanged();
    let accounts;
    try { [accounts] = await db.execute('SELECT id, family_id, role, active FROM users WHERE id = ? LIMIT 1', [userId]); }
    catch {
      console.error('SMTP: diagnóstico other OTHER');
      return res.status(503).json({ ok: false, error: 'No se pudo comprobar la sesión de administración.' });
    }
    if (!accounts[0] || Number(accounts[0].id) !== userId || !accounts[0].active || accounts[0].role !== 'admin') throw smtpSessionChanged();
    return res.json({ ok: true, identity: { userId }, ...result });
  } finally { smtpDiagnosticsInFlight.delete(userId); }
}));
router.put('/admin/settings', requireAdmin, wrap(async (req, res) => {
  const data = body(req), supplied = data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings) ? data.settings : data;
  const entries = Object.entries(supplied);
  if (!entries.length || entries.some(([key]) => !Object.hasOwn(EDITABLE_SETTINGS, key))) bad('Se han recibido ajustes no permitidos. Las claves y contraseñas solo se configuran en el entorno.');
  let validated;
  try { validated = entries.map(([key, value]) => [key, validateSetting(key, value)]); }
  catch (error) { bad(error.message); }
  await transaction(async conn => {
    for (const [key, value] of validated) await conn.execute('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)', [key, value]);
    await audit(conn, req.session.userId, 'settings_update', 'settings', 'configuration', { fields: validated.map(([key]) => key) });
  });
  const settings = await getSettings();
  res.json({ ok: true, settings, smtpConfigured: mailConfigured(settings, true) });
}));

const exports = {
  families: [`SELECT f.id, f.address, f.phone, f.status, f.payment_method, f.created_at,
    u.name AS account_name, COALESCE(u.email, afc.contact_email) AS account_email, pref.payment_preference,
    COALESCE(fm.member_count, 0) AS member_count,
    c2026.status AS charge_2026_status, c2026.amount_cents AS charge_2026_amount_cents,
    c2027.status AS charge_2027_status, c2027.amount_cents AS charge_2027_amount_cents,
    c2027.paid_at AS charge_2027_paid_at, c2027.paid_reference AS charge_2027_paid_reference,
    EXISTS (SELECT 1 FROM transfer_proofs tp WHERE tp.family_id = f.id) AS payment_proof_attached
    FROM families f
    LEFT JOIN (SELECT family_id, MIN(id) AS first_user_id FROM users WHERE family_id IS NOT NULL GROUP BY family_id) fu ON fu.family_id = f.id
    LEFT JOIN users u ON u.id = fu.first_user_id
    LEFT JOIN family_payment_preferences pref ON pref.family_id = f.id
    LEFT JOIN admin_family_contacts afc ON afc.family_id = f.id
    LEFT JOIN (SELECT family_id, COUNT(*) AS member_count FROM family_members GROUP BY family_id) fm ON fm.family_id = f.id
    LEFT JOIN charges c2026 ON c2026.family_id = f.id AND c2026.kind = 'annual' AND c2026.year = 2026
    LEFT JOIN charges c2027 ON c2027.family_id = f.id AND c2027.kind = 'annual' AND c2027.year = 2027
    ORDER BY f.id`, ['id','address','phone','status','payment_method','created_at','account_name','account_email','payment_preference','member_count','charge_2026_status','charge_2026_amount_cents','charge_2027_status','charge_2027_amount_cents','charge_2027_paid_at','charge_2027_paid_reference','payment_proof_attached']],
  members: [`SELECT fm.id, fm.family_id, fm.name, fm.relationship, fm.created_at, f.address, f.phone, f.status AS family_status, COALESCE(afc.contact_email, u.email) AS contact_email, c2027.status AS charge_2027_status, c2027.amount_cents AS charge_2027_amount_cents, EXISTS (SELECT 1 FROM transfer_proofs tp WHERE tp.family_id = f.id) AS payment_proof_attached, DATE_FORMAT(bd.birth_date, '%Y-%m-%d') AS birth_date FROM family_members fm JOIN families f ON f.id = fm.family_id LEFT JOIN member_birth_dates bd ON bd.member_id = fm.id LEFT JOIN admin_family_contacts afc ON afc.family_id = f.id LEFT JOIN (SELECT family_id, MIN(id) AS first_user_id FROM users WHERE family_id IS NOT NULL GROUP BY family_id) fu ON fu.family_id = f.id LEFT JOIN users u ON u.id = fu.first_user_id LEFT JOIN charges c2027 ON c2027.family_id = f.id AND c2027.kind = 'annual' AND c2027.year = 2027 WHERE NOT (fm.relationship = 'Hijo/a' AND TRIM(COALESCE(fm.name, '')) = '') ORDER BY fm.family_id, fm.id`, ['id','family_id','name','relationship','birth_date','address','phone','family_status','contact_email','charge_2027_status','charge_2027_amount_cents','payment_proof_attached']],
  charges: ['SELECT id, family_id, kind, year, description, amount_cents, due_date, status, paid_at, paid_reference, marked_by, created_at FROM charges ORDER BY family_id, id', ['id','family_id','kind','year','description','amount_cents','due_date','status','paid_at','paid_reference','marked_by','created_at']],
  payments: ['SELECT id, family_id, charge_id, ticket_order_id, amount_cents, provider, status, reference, paid_at, created_at FROM payments ORDER BY family_id, id', ['id','family_id','charge_id','ticket_order_id','amount_cents','provider','status','reference','paid_at','created_at']],
  'registration-comments': ['SELECT family_id, comments, second_associate_enabled FROM family_registration_details ORDER BY family_id', ['family_id','comments','second_associate_enabled']],
  'member-contacts': [`SELECT fm.family_id, rc.member_id, rc.given_name, rc.surname, rc.phone, rc.email
    FROM member_registration_contacts rc JOIN family_members fm ON fm.id = rc.member_id
    ORDER BY fm.family_id, rc.member_id`, ['family_id','member_id','given_name','surname','phone','email']],
  'admin-family-contacts': ['SELECT family_id, contact_email FROM admin_family_contacts ORDER BY family_id', ['family_id','contact_email']],
};
function csvCell(value) {
  let str = value == null ? '' : value instanceof Date ? value.toISOString() : String(value);
  // Excel/LibreOffice formula injection prevention, including leading whitespace/control chars.
  if (/^[\s\x00-\x1f]*[=+\-@]/.test(str) || /^[\t\r\n]/.test(str)) str = `'${str}`;
  return `"${str.replace(/"/g, '""')}"`;
}
router.get('/admin/export/:type', (req, res, next) => {
  if (['registration-comments', 'member-contacts', 'admin-family-contacts'].includes(req.params.type)) res.set('Cache-Control', 'private, no-store');
  next();
}, requireAdmin, wrap(async (req, res) => {
  const spec = Object.hasOwn(exports, req.params.type) ? exports[req.params.type] : null;
  if (!spec) throw new HttpError(404, 'Tipo de exportación no válido.');
  if (req.params.type === 'admin-family-contacts') expectedAdmin(req);
  const [rows] = await db.query(spec[0]), columns = spec[1];
  const csv = '\ufeff' + [columns.map(csvCell).join(','), ...rows.map(row => columns.map(column => csvCell(row[column])).join(','))].join('\r\n') + '\r\n';
  res.set('Cache-Control', ['registration-comments', 'member-contacts', 'admin-family-contacts'].includes(req.params.type) ? 'private, no-store' : 'no-store');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${req.params.type}.csv"`);
  res.send(csv);
}));

router.use((error, _req, res, _next) => {
  if (error instanceof HttpError) return res.status(error.status).json({ ok: false, error: error.message });
  if (error?.code === 'ER_DUP_ENTRY') return res.status(409).json({ ok: false, error: 'El correo o registro ya existe.' });
  console.error('Error al procesar una solicitud de la API:', error?.code || error?.name || 'error');
  return res.status(500).json({ ok: false, error: 'No se pudo completar la operación.' });
});

export { birthDateOf, createAnnualCharges };
export default router;
