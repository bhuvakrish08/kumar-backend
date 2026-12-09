/**
 * Correlation ID & Structured Observability Middleware
 * Emits Google Cloud Logging-compatible structured JSON entries in production
 * while maintaining concise readable logs locally.
 */

const crypto = require('crypto');

function correlationMiddleware(req, res, next) {
  const incomingId = req.headers['x-correlation-id'];
  const correlationId = (typeof incomingId === 'string' && incomingId.trim().length > 0)
    ? incomingId.trim()
    : crypto.randomUUID();

  req.correlationId = correlationId;
  res.setHeader('x-correlation-id', correlationId);

  const startTime = Date.now();
  res.on('finish', () => {
    const elapsed = Date.now() - startTime;
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.K_SERVICE);

    if (isProd) {
      const severity = res.statusCode >= 500 ? 'ERROR' : res.statusCode >= 400 ? 'WARNING' : 'INFO';
      console.log(JSON.stringify({
        severity,
        correlationId,
        method: req.method,
        path: req.originalUrl || req.url,
        status: res.statusCode,
        latencyMs: elapsed,
        userId: req.user?.id || null,
        timestamp: new Date().toISOString()
      }));
    } else if (process.env.NODE_ENV !== 'test' || elapsed > 500) {
      console.log(`[HTTP] [${correlationId}] ${req.method} ${req.originalUrl || req.url} -> ${res.statusCode} (${elapsed}ms)`);
    }
  });

  next();
}

module.exports = {
  correlationMiddleware
};
