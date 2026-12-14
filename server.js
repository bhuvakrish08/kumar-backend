require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');

// Validate mandatory environment variables at startup
if (!process.env.SESSION_SECRET) {
  console.error('FATAL CONFIGURATION ERROR: SESSION_SECRET environment variable is missing!');
  if (require.main === module) {
    process.exit(1);
  }
}

const authRoutes = require('./routes/authRoutes');
const contactRoutes = require('./routes/contactRoutes');
const sourceRoutes = require('./routes/sourceRoutes');
const relationshipRoutes = require('./routes/relationshipRoutes');
const interactionRoutes = require('./routes/interactionRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const tellDossierRoutes = require('./routes/tellDossierRoutes');
const commitmentRoutes = require('./routes/commitmentRoutes');
const askDossierRoutes = require('./routes/askDossierRoutes');
const demoRoutes = require('./routes/demoRoutes');

const { getUploadDir } = require('./lib/uploadConfig');
const { correlationMiddleware } = require('./middleware/correlationMiddleware');
const { compressionMiddleware } = require('./middleware/compressionMiddleware');
const { isKeyConfigured } = require('./lib/geminiAdapter');
const { getFirebaseStatus } = require('./config/firebase');
const { getDbEngine, checkActiveDbHealth } = require('./src/services/dbEngine');

const app = express();
const PORT = Number(process.env.PORT || 8080);
const HOST = '0.0.0.0';

app.disable('x-powered-by');

// Trust reverse proxy (Cloud Run, Firebase App Hosting, Nginx, Cloudflare SSL termination)
app.set('trust proxy', 1);

// Compress eligible JSON/text responses for fast payload delivery
app.use(compressionMiddleware);

// Correlation ID & Cloud Logging telemetry middleware
app.use(correlationMiddleware);

// Local development /uploads static fallback when not using Firebase Storage
if (process.env.STORAGE_BACKEND !== 'firebase') {
  app.use('/uploads', express.static(getUploadDir()));
}

// CORS configuration supporting credentials (HttpOnly cookies + Firebase origins)
const corsRaw = process.env.CORS_ORIGIN || process.env.CLIENT_URL || '';

const allowedOrigins = corsRaw
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);

app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);

    const cleanOrigin = origin.replace(/\/+$/, '');

    if (allowedOrigins.includes(cleanOrigin)) {
      return callback(null, true);
    }

    if (
      process.env.NODE_ENV !== 'production' &&
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin)
    ) {
      return callback(null, true);
    }

    console.warn(`[CORS] Origin blocked: ${cleanOrigin}`);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'X-Correlation-Id',
    'Accept',
    'Cache-Control',
    'Pragma'
  ]
}));

// Body & Cookie Parsers
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser());

// Health Check Endpoint (Cloud Run Readiness & Liveness Probe)
const healthHandler = async (req, res) => {
  const dbHealth = await checkActiveDbHealth();
  const fbStatus = getFirebaseStatus();
  const provider = process.env.AI_PROVIDER || 'gemini';
  const aiReady = isKeyConfigured(process.env.GEMINI_API_KEY);

  res.status(dbHealth.connected ? 200 : 503).json({
    status: dbHealth.connected ? 'ok' : 'degraded',
    service: 'Dossier API',
    version: '1.1.0',
    databaseEngine: getDbEngine(),
    database: dbHealth.connected ? 'connected' : 'disconnected',
    firebase: {
      configured: fbStatus.configured,
      emulatorMode: fbStatus.emulatorMode,
      projectId: fbStatus.projectId
    },
    ai_provider: provider,
    ai_mode: aiReady ? 'live_provider' : 'deterministic_fallback',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
};

app.get('/health', healthHandler);
app.get('/api/v1/health', healthHandler);

// Versioned API Routes (/api/v1/...)
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/contacts', contactRoutes);
app.use('/api/v1/sources', sourceRoutes);
app.use('/api/v1/relationships', relationshipRoutes);
app.use('/api/v1/interactions', interactionRoutes);
app.use('/api/v1/upload', uploadRoutes);
app.use('/api/v1/tell-dossier', tellDossierRoutes);
app.use('/api/v1/commitments', commitmentRoutes);
app.use('/api/v1/ask-dossier', askDossierRoutes);
app.use('/api/v1/demo', demoRoutes);

// Root Fallback Route
app.get('/', (req, res) => {
  res.json({
    name: 'Dossier API Service',
    engine: getDbEngine(),
    documentation: 'All endpoints are versioned under /api/v1',
    healthCheck: '/health'
  });
});

// 404 Handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error(JSON.stringify({
    severity: 'ERROR',
    correlationId: req?.correlationId || null,
    message: err.message || 'Internal server error',
    stack: process.env.NODE_ENV === 'production' ? undefined : err.stack
  }));
  res.status(err.statusCode || 500).json({ error: err.message || 'Internal server error' });
});

// Start HTTP Server only when executed directly (allows unit/supertest imports cleanly)
let server = null;
if (require.main === module) {
  // Non-blocking background DB warm-up to eliminate cold first-request latency
  checkActiveDbHealth().catch(() => {});

  server = app.listen(PORT, HOST, () => {
    console.log(`🚀 Dossier Express Backend listening on http://${HOST}:${PORT} (engine: ${getDbEngine()})`);
    console.log(`📍 Health check available at http://${HOST}:${PORT}/health`);
  });

  // Cloud Run / Envoy persistent connection reuse (> 60s LB idle timeout)
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  // Graceful Shutdown for Google Cloud Run (SIGTERM / SIGINT)
  const shutdown = (signal) => {
    console.log(`[Server] Received ${signal}. Closing HTTP server gracefully...`);
    if (server) {
      server.close(() => {
        console.log('[Server] HTTP connections closed. Exiting.');
        process.exit(0);
      });
      setTimeout(() => {
        console.warn('[Server] Forced exit after timeout.');
        process.exit(1);
      }, 9000).unref();
    } else {
      process.exit(0);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app;
