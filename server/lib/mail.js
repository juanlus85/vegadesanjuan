import nodemailer from 'nodemailer';
import db from './db.js';

export const EDITABLE_SETTINGS = Object.freeze({
  associationName: 160,
  contactEmail: 255,
  contactPhone: 40,
  smtpHost: 255,
  smtpPort: 5,
  smtpSecure: 5,
  smtpUser: 255,
  smtpFrom: 255,
  contactRecipients: 520,
});
export const PUBLIC_SETTINGS = ['associationName', 'contactEmail', 'contactPhone'];
const EMAIL = /^[^\s@<>(),;:\\"\[\]]+@[^\s@<>(),;:\\"\[\]]+\.[^\s@<>(),;:\\"\[\]]+$/u;
export function isEmail(value) { return typeof value === 'string' && value.length <= 254 && EMAIL.test(value); }

export async function getSettings(conn = db) {
  const [rows] = await conn.query('SELECT setting_key, setting_value FROM settings');
  const result = {};
  for (const row of rows) {
    if (Object.hasOwn(EDITABLE_SETTINGS, row.setting_key)) result[row.setting_key] = row.setting_value;
  }
  return result;
}

export function validateSetting(key, input) {
  if (!Object.hasOwn(EDITABLE_SETTINGS, key)) throw new Error(`Ajuste no permitido: ${key}`);
  if (key === 'smtpSecure' && typeof input === 'boolean') input = String(input);
  if (key === 'smtpPort' && typeof input === 'number') input = String(input);
  if (Array.isArray(input) && key === 'contactRecipients') input = input.join(',');
  if (typeof input !== 'string') throw new Error(`Valor no válido para ${key}.`);
  const value = input.trim();
  if (value.length > EDITABLE_SETTINGS[key] || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`Valor no válido para ${key}.`);
  if (key === 'smtpPort' && value && (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535)) throw new Error('Puerto SMTP no válido.');
  if (key === 'smtpSecure' && value && !['true', 'false'].includes(value)) throw new Error('La opción TLS SMTP no es válida.');
  if (['smtpFrom', 'contactEmail'].includes(key) && value && !isEmail(value)) throw new Error(`Correo no válido para ${key}.`);
  if (key === 'smtpHost' && value && (!/^[a-zA-Z0-9.-]+$/.test(value) || value.startsWith('.') || value.endsWith('.'))) throw new Error('Servidor SMTP no válido.');
  if (key === 'contactRecipients' && value) {
    const recipients = value.split(',').map(x => x.trim());
    if (recipients.length > 2 || recipients.some(x => !isEmail(x)) || new Set(recipients.map(x => x.toLowerCase())).size !== recipients.length) throw new Error('Introduce uno o dos destinatarios de correo válidos, separados por comas.');
    return recipients.join(', ');
  }
  return value;
}

export function mailConfigured(settings, requireRecipients = true) {
  try {
    if (!process.env.SMTP_PASSWORD || !settings.smtpHost || !settings.smtpPort || !settings.smtpUser || !settings.smtpFrom) return false;
    for (const key of ['smtpHost', 'smtpPort', 'smtpSecure', 'smtpUser', 'smtpFrom']) validateSetting(key, settings[key] || '');
    if (requireRecipients) {
      if (!settings.contactRecipients) return false;
      validateSetting('contactRecipients', settings.contactRecipients);
    }
    return true;
  } catch { return false; }
}

// Only exact, known codes are retained. Error messages, responses, commands,
// credentials and addresses must never be logged or returned to the client.
const SMTP_CODES = Object.freeze({
  EDNS: 'dns', ENOTFOUND: 'dns', EAI_AGAIN: 'dns', ENODATA: 'dns',
  ECONNECTION: 'network', ESOCKET: 'network', ECONNREFUSED: 'network', ECONNRESET: 'network',
  EHOSTUNREACH: 'network', ENETUNREACH: 'network', EPIPE: 'network',
  ETLS: 'tls', ESSL: 'tls', CERT_HAS_EXPIRED: 'tls', CERT_NOT_YET_VALID: 'tls',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'tls', SELF_SIGNED_CERT_IN_CHAIN: 'tls',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls', UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'tls',
  UNABLE_TO_GET_ISSUER_CERT: 'tls', CERT_SIGNATURE_FAILURE: 'tls', CERT_REVOKED: 'tls',
  ERR_TLS_CERT_ALTNAME_INVALID: 'tls', ERR_SSL_WRONG_VERSION_NUMBER: 'tls',
  EAUTH: 'auth', ETIMEDOUT: 'timeout', ESOCKETTIMEDOUT: 'timeout',
});
export function classifySmtpError(error) {
  // Some libraries wrap an underlying socket error. Never inspect free text.
  const candidates = [error?.code, error?.originalCode, error?.cause?.code, error?.originalError?.code];
  const known = candidates.filter(code => typeof code === 'string' && Object.hasOwn(SMTP_CODES, code));
  // A specific nested TLS/DNS/timeout code is more useful than ESOCKET.
  const code = known.find(item => !['ESOCKET', 'ECONNECTION'].includes(item)) || known[0] || 'OTHER';
  return { category: SMTP_CODES[code] || 'other', code };
}
export function logSmtpFailure(context, error) {
  const { category, code } = classifySmtpError(error);
  // Do not allow a caller to inject arbitrary text into logs via the context.
  console.error('SMTP:', context === 'contact' ? 'contacto' : 'diagnóstico', category, code);
}
function smtpConnectionConfigured(settings) {
  try {
    if (!process.env.SMTP_PASSWORD || !settings?.smtpHost || !settings.smtpPort || !settings.smtpUser) return false;
    for (const key of ['smtpHost', 'smtpPort', 'smtpSecure', 'smtpUser']) validateSetting(key, settings[key] || '');
    return true;
  } catch { return false; }
}
function smtpTransport(settings, forceAuth = false) {
  const secure = settings.smtpSecure === 'true';
  return nodemailer.createTransport({
    host: settings.smtpHost, port: Number(settings.smtpPort), secure,
    requireTLS: !secure, tls: { rejectUnauthorized: true },
    auth: { user: settings.smtpUser, pass: process.env.SMTP_PASSWORD },
    ...(forceAuth ? { forceAuth: true } : {}),
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
  });
}
const SMTP_DIAGNOSTIC_MESSAGES = Object.freeze({
  configuration: 'Falta configuración SMTP válida o la contraseña SMTP_PASSWORD del proceso. Guarda los ajustes y revisa el entorno de Plesk.',
  dns: 'No se pudo resolver el servidor SMTP. Revisa el servidor y el DNS con el proveedor.',
  network: 'No se pudo establecer o mantener la conexión SMTP. Revisa el puerto, la red y el cortafuegos con el proveedor.',
  tls: 'No se pudo establecer una conexión TLS válida. Revisa el modo TLS, el puerto y el certificado con el proveedor.',
  auth: 'La autenticación SMTP no se ha podido completar. Revisa las credenciales y SMTP_PASSWORD en Plesk.',
  timeout: 'La conexión SMTP agotó el tiempo de espera. Revisa la red, el puerto y el proveedor.',
  other: 'No se pudo comprobar la conexión SMTP. Revisa la configuración y consulta al proveedor.',
});
/** Test only the SMTP connection, TLS and authentication; never send a message. */
export async function verifySmtp(settings) {
  if (!smtpConnectionConfigured(settings)) return { verified: false, category: 'configuration', message: SMTP_DIAGNOSTIC_MESSAGES.configuration };
  let transporter;
  try {
    // verify() otherwise skips authentication when a server does not advertise it.
    transporter = smtpTransport(settings, true);
    if (await transporter.verify() !== true) throw new Error();
    return { verified: true, category: 'success', message: 'Conexión, TLS y autenticación SMTP comprobados. Esto no garantiza la entrega ni valida el remitente o los destinatarios.' };
  } catch (error) {
    const { category } = classifySmtpError(error);
    logSmtpFailure('diagnostic', error);
    return { verified: false, category, message: SMTP_DIAGNOSTIC_MESSAGES[category] };
  } finally { try { transporter?.close(); } catch {} }
}

// Nodemailer normally returns strings, but transports may return address objects.
function addressKey(value) {
  return (typeof value === 'string' ? value : value?.address || '').trim().toLowerCase();
}
function deliveryResults(recipients, accepted, rejected) {
  const acceptedSet = new Set((accepted || []).map(addressKey));
  const rejectedSet = new Set((rejected || []).map(addressKey));
  return recipients.map(recipient => ({
    recipient,
    status: acceptedSet.has(addressKey(recipient)) ? 'accepted'
      : rejectedSet.has(addressKey(recipient)) ? 'rejected' : 'unknown',
  }));
}

/** SMTP acceptance is not proof of delivery to the final inbox. No retries. */
export async function sendMail({ to, subject, text, html, replyTo, settings: supplied }) {
  const settings = supplied || await getSettings();
  if (!mailConfigured(settings, false)) throw new Error('El correo SMTP no está configurado.');
  const recipients = Array.isArray(to) ? to : [to];
  if (!recipients.length || recipients.length > 2 || recipients.some(address => !isEmail(address))) throw new Error('Destinatario no válido.');
  if (replyTo && !isEmail(replyTo)) throw new Error('Dirección de respuesta no válida.');
  if (typeof subject !== 'string' || /[\r\n]/.test(subject)) throw new Error('Asunto no válido.');
  const transporter = smtpTransport(settings);
  try {
    let info;
    try {
      info = await transporter.sendMail({ from: settings.smtpFrom, to: recipients, replyTo, subject, text, ...(html ? { html } : {}) });
    } catch (error) {
      // A transport failure can occur after DATA; lack of confirmation is not proof of non-delivery.
      error.deliveries = deliveryResults(recipients, [], Array.isArray(error.rejected) ? error.rejected : []);
      throw error;
    }
    const deliveries = deliveryResults(recipients,
      Array.isArray(info.accepted) ? info.accepted : [], Array.isArray(info.rejected) ? info.rejected : []);
    if (!deliveries.some(result => result.status === 'accepted')) {
      const error = new Error('El servidor SMTP no confirmó ningún destinatario.');
      error.deliveries = deliveries;
      throw error;
    }
    return { deliveries };
  } finally { try { transporter.close(); } catch {} }
}
