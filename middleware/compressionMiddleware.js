/**
 * Lightweight Zero-Dependency HTTP Gzip Compression Middleware
 *
 * Compresses JSON and text responses >= 1024 bytes when the client advertises gzip support.
 * Automatically bypasses SSE streams (text/event-stream), already-encoded responses,
 * binary downloads, and small payloads to keep CPU overhead minimal.
 */

const zlib = require('zlib');

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_RE = /^(application\/json|text\/|application\/javascript|application\/xml|image\/svg\+xml)/i;

function compressionMiddleware(req, res, next) {
  if (req.method === 'HEAD') return next();

  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(acceptEncoding)) return next();

  // Never buffer SSE streams
  if (String(req.headers.accept || '').includes('text/event-stream')) {
    return next();
  }

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const chunks = [];
  let decided = false;
  let passthrough = false;

  res.on('close', () => {
    chunks.length = 0;
  });

  const shouldBypass = () => {
    if (res.headersSent) return true;
    const status = res.statusCode;
    if (status >= 400 || status === 204 || status === 304 || (status >= 100 && status < 200)) return true;
    if (res.getHeader('Content-Encoding')) return true;
    const cType = String(res.getHeader('Content-Type') || '');
    if (cType.includes('text/event-stream')) return true;
    if (cType && !COMPRESSIBLE_RE.test(cType)) return true;
    return false;
  };

  res.write = function (chunk, encoding, cb) {
    if (!decided) {
      if (shouldBypass()) {
        decided = true;
        passthrough = true;
        return origWrite(chunk, encoding, cb);
      }
    }
    if (passthrough) {
      return origWrite(chunk, encoding, cb);
    }
    if (chunk !== undefined && chunk !== null) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    }
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };

  res.end = function (chunk, encoding, cb) {
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
      encoding = undefined;
    } else if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }

    if (passthrough || (shouldBypass() && chunks.length === 0)) {
      decided = true;
      passthrough = true;
      return origEnd(chunk, encoding, cb);
    }

    decided = true;
    if (chunk !== undefined && chunk !== null) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    }

    const bodyBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const cType = String(res.getHeader('Content-Type') || '');
    if (bodyBuf.length < MIN_COMPRESS_BYTES || !COMPRESSIBLE_RE.test(cType) || res.getHeader('Content-Encoding')) {
      return origEnd(bodyBuf, cb);
    }

    zlib.gzip(bodyBuf, { level: 6 }, (err, compressed) => {
      chunks.length = 0;
      if (err || compressed.length >= bodyBuf.length) {
        return origEnd(bodyBuf, cb);
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(compressed.length));
      return origEnd(compressed, cb);
    });

    return res;
  };

  next();
}

module.exports = { compressionMiddleware };
