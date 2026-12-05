import { Router } from 'express';

// Replicar el montaje y las rutas del router de justificantes evita discrepancias
// en el tratamiento de mayúsculas, slash final y separación después de /api.
export function installTransferProofBodyPolicy(app) {
  const router = Router();
  router.post(['/member/transfer-proof', '/member/transfer-proof/v2', '/member/transfer-proof/v3'], (req, res, next) => {
    // Igual que el router de justificantes: ignorar parámetros y normalizar el tipo.
    const contentType = (req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/octet-stream') {
      return res.status(415).json({ ok: false, error: 'Se requiere application/octet-stream.' });
    }
    return next();
  });
  router.post('/admin/announcements/:id/attachments', (req, res, next) => {
    const contentType = (req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/octet-stream') return res.status(415).json({ ok: false, error: 'Se requiere application/octet-stream.' });
    return next();
  });
  // Un Router con rutas POST puede responder automáticamente a OPTIONS: no
  // entrar en él para otros métodos preserva el comportamiento original.
  app.use('/api', (req, res, next) => {
    if (req.method.toLowerCase() !== 'post') return next();
    return router(req, res, next);
  });
}
