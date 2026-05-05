import express, { Application } from 'express';
import swaggerUi from 'swagger-ui-express';
import { globalRateLimiter } from './middleware/rate-limit';
import { errorHandler, notFoundHandler } from './middleware/error-handler';
import router from './routes/index';
import { swaggerSpec } from './docs/swagger';
import { logger } from './utils/logger';
import cors from 'cors';


export function createApp(): Application {
  const app = express();

  // ─── Core Middleware ─────────────────────────────────────────────────────────
  app.use(express.json({ limit: '1mb' }));
app.use(cors({
  origin: "http://localhost:3001"
}));  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // Trust proxy (for correct IP detection behind load balancers)
  app.set('trust proxy', 1);

  // ─── Security Headers (lightweight, no helmet dep) ───────────────────────────
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('X-XSS-Protection', '1; mode=block');
    next();
  });

  // ─── Rate Limiting ────────────────────────────────────────────────────────────
  app.use(globalRateLimiter);

  // ─── Request Logging ─────────────────────────────────────────────────────────
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - start;
      logger.http('HTTP request', {
        method: req.method,
        url: req.originalUrl,
        statusCode: res.statusCode,
        durationMs: duration,
        ip: req.ip,
      });
    });
    next();
  });

  // ─── API Documentation ────────────────────────────────────────────────────────
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    customSiteTitle: 'Payment Processing API',
    customCss: '.swagger-ui .topbar { display: none }',
  }));

  app.get('/api-docs.json', (_req, res) => {
    res.json(swaggerSpec);
  });

  // ─── Routes ───────────────────────────────────────────────────────────────────
  app.use(router);

  // ─── Error Handling ───────────────────────────────────────────────────────────
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
