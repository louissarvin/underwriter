import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifySchemaCompiler } from 'fastify';
import FastifyCors, { type FastifyCorsOptions } from '@fastify/cors';
import FastifyRateLimit from '@fastify/rate-limit';
import FastifySwagger from '@fastify/swagger';
import FastifySwaggerUi from '@fastify/swagger-ui';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import { registerHttpCache } from './config/httpCache.ts';
import { CORS_ORIGIN, FIXTURES, HISTORY_PIN_MODE, IS_PROD, JUPITER_API_KEY, PUBLIC_BASE_URL, RATE_LIMIT_GLOBAL_MAX, TRUST_PROXY_CIDRS } from './config/main-config.ts';
import { JUPITER_EFFECTIVE_RPS } from './lib/jupiter/client.ts';
import { routeDoc } from './config/openapi.ts';
import { rateLimitFor } from './config/rateLimits.ts';
import { prismaQuery } from './lib/prisma.ts';
import { registerErrorHandlers } from './utils/errorHandler.ts';
import { logger } from './utils/logger.ts';
import { createTrustProxy } from './utils/trustProxy.ts';
import { bookWarm, type ReadyGate } from './workers/bookWarm.ts';
import { isWorkerLeader } from './workers/leader.ts';

import { attestRoutes } from './routes/attestRoutes.ts';
import { authRoutes } from './routes/authRoutes.ts';
import { backtestRoutes } from './routes/backtestRoutes.ts';
import { bookCsvRoutes, bookRoutes } from './routes/bookRoutes.ts';
import { marketRoutes } from './routes/marketRoutes.ts';
import { offerbookRoutes } from './routes/offerbookRoutes.ts';
import { rateRoutes } from './routes/rateRoutes.ts';
import { watchRoutes } from './routes/watchRoutes.ts';
import { telegramRoutes } from './routes/telegramRoutes.ts';
import { actionsRoutes } from './routes/actionsRoutes.ts';
import { offerRoutes } from './routes/offerRoutes.ts';

// Handlers validate with their own zod schemas; the route schema exists for OpenAPI only
const docsOnlyValidator: FastifySchemaCompiler<unknown> = () => (data) => ({ value: data });
// Response schemas are docs too: fast-json-stringify would drop fields the schema does not list
const docsOnlySerializer = () => (data: unknown): string => JSON.stringify(data);

const READY_TIMEOUT_MS = 3_000;

type ReadyReason = 'database_unreachable' | 'schema_missing' | 'offerbook_empty' | 'book_warming';

const withTimeout = async <T>(p: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('readiness check timed out')), READY_TIMEOUT_MS);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/** Null when ready. Without ObLoan rows the engine falls back to a crude rug estimate, so that is not ready either. */
const readinessProblem = async (): Promise<ReadyReason | null> => {
  try {
    await withTimeout(prismaQuery.$queryRaw`SELECT 1`);
  } catch (err) {
    logger.warn({ err }, 'readiness: database unreachable');
    return 'database_unreachable';
  }
  try {
    const rows = await withTimeout(prismaQuery.$queryRaw<Array<{ ok: boolean }>>`SELECT EXISTS (SELECT 1 FROM "ObLoan") AS ok`);
    return rows[0]?.ok ? null : 'offerbook_empty';
  } catch (err) {
    logger.warn({ err }, 'readiness: ObLoan check failed');
    return 'schema_missing';
  }
};

const READY_MESSAGES: Record<ReadyReason, string> = {
  database_unreachable: 'Database unreachable',
  schema_missing: 'Database schema missing: run migrations',
  offerbook_empty: 'Offerbook loans not synced yet',
  book_warming: 'Warming the order book',
};

const warmupData = (g: ReadyGate) => ({ ...g.status, deadlineAt: g.deadlineAt, deadlinePassed: g.deadlinePassed });

/**
 * /ready body and status. The boot book warm-up holds it at 503 only until READY_WARM_DEADLINE_SEC, which stays
 * inside Railway's healthcheck timeout, so a slow warm-up never fails a deploy; progress is in the body either way.
 */
export const readyResponse = async (deps: { problem: () => Promise<ReadyReason | null>; gate: () => ReadyGate; leader: () => boolean } = { problem: readinessProblem, gate: () => bookWarm.gate(), leader: isWorkerLeader }) => {
  const g = deps.gate();
  const problem = (await deps.problem()) ?? (g.blocking ? 'book_warming' : null);
  const data = { status: problem ? 'not_ready' : 'ready', reason: problem, fixtureMode: FIXTURES, workerLeader: deps.leader(), warmup: warmupData(g), jupiter: { keyed: JUPITER_API_KEY.length > 0, rps: JUPITER_EFFECTIVE_RPS } };
  if (!problem) return { code: 200, body: { success: true, error: null, data } };
  return { code: 503, body: { success: false, error: { code: 'NOT_READY', message: READY_MESSAGES[problem] }, data } };
};

// Solana Actions clients fetch from any origin (Actions spec CORS requirements); the API keeps CORS_ORIGIN
const ACTIONS_PATH = /^\/(actions\.json|api\/actions\/)/;
// ACTIONS_CORS_HEADERS_MIDDLEWARE in @solana/actions constants.ts
const actionsCors: FastifyCorsOptions = {
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Content-Encoding', 'Accept-Encoding', 'X-Accept-Action-Version', 'X-Accept-Blockchain-Ids'],
  exposedHeaders: ['X-Action-Version', 'X-Blockchain-Ids'],
  // The spec asks every Action endpoint to answer OPTIONS; checkers send it without Origin or Access-Control-Request-Method
  strictPreflight: false,
};
const apiCors: FastifyCorsOptions = {
  origin: CORS_ORIGIN === '*' ? '*' : CORS_ORIGIN.split(',').map((o) => o.trim()),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'token'],
  // The web reads these to pace retries (MODEL_WARMING, 429)
  exposedHeaders: ['Retry-After'],
};

/** Production misconfigurations that silently weaken limits or auth; logged loudly instead of failing the deploy. */
export const productionConfigProblems = (env: NodeJS.ProcessEnv = process.env): string[] => {
  const problems: string[] = [];
  if (TRUST_PROXY_CIDRS.length === 0) {
    problems.push('TRUST_PROXY_CIDRS is empty: behind a proxy every client shares one IP, so per-IP rate limits become site-wide');
  }
  if (!env.CORS_ORIGIN) problems.push('CORS_ORIGIN is unset: API CORS falls back to *');
  if (!env.SIWS_DOMAIN) problems.push('SIWS_DOMAIN is unset: Sign In With Solana expects localhost:3200 and will reject real sign-ins');
  if (!PUBLIC_BASE_URL) problems.push('PUBLIC_BASE_URL is unset: Blink icon URLs are built from the request Host header');
  if (!env.WEB_BASE_URL) problems.push('WEB_BASE_URL is unset: Blink "View full analysis" links point at localhost');
  if (HISTORY_PIN_MODE === 'write') problems.push('HISTORY_PIN_MODE=write: public requests can change the attested history pin file');
  return problems;
};

/** Builds the HTTP app without listening, so tests can use app.inject. */
export const buildApp = (): FastifyInstance => {
  if (IS_PROD) for (const p of productionConfigProblems()) logger.error({ config: true }, `UNSAFE PRODUCTION CONFIG: ${p}`);

  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    trustProxy: createTrustProxy(TRUST_PROXY_CIDRS),
    bodyLimit: 64 * 1024,
    requestTimeout: 60_000,
  });

  // Added before the rate-limit and swagger plugins so their onRoute hooks see this config
  app.addHook('onRoute', (route) => {
    const url = route.url ?? route.path;
    const limit = rateLimitFor(url);
    if (limit !== undefined && route.config?.rateLimit === undefined) {
      route.config = { ...(route.config ?? {}), rateLimit: limit };
    }
    const method = Array.isArray(route.method) ? route.method[0] : route.method;
    const doc = routeDoc(method, url);
    if (doc && !route.schema) {
      route.schema = { ...doc };
      route.validatorCompiler = docsOnlyValidator;
      if (doc.response) route.serializerCompiler = docsOnlySerializer;
    }
  });

  registerErrorHandlers(app);
  registerHttpCache(app);

  // A forwarded header with no trusted proxy means request.ip is the proxy; say so once, loudly
  if (IS_PROD && TRUST_PROXY_CIDRS.length === 0) {
    let warned = false;
    app.addHook('onRequest', async (request) => {
      if (warned || !request.headers['x-forwarded-for']) return;
      warned = true;
      logger.error({ peer: request.socket.remoteAddress }, 'UNSAFE PRODUCTION CONFIG: X-Forwarded-For received but TRUST_PROXY_CIDRS is empty; set it to the proxy range');
    });
  }

  app.register(FastifyCors, {
    delegator: (req, cb) => cb(null, ACTIONS_PATH.test(req.url) ? actionsCors : apiCors),
  });

  app.register(FastifyRateLimit, { global: true, max: RATE_LIMIT_GLOBAL_MAX, timeWindow: '1 minute' });

  app.register(FastifySwagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Underwriter API',
        description: 'Risk pricing for Offerbook loans on Solana: PD, fair APY, max LTV, backtests and on-chain attestations.',
        version: '1.0.0',
      },
      tags: ['ops', 'offer', 'offerbook', 'market', 'rate', 'book', 'watch', 'backtest', 'attestations', 'auth', 'actions'].map((name) => ({ name })),
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
  });
  app.register(FastifySwaggerUi, { routePrefix: '/docs' });

  // Inside a plugin so the swagger onRoute hook, registered above, sees these routes
  app.register(async (ops) => {
    ops.get('/', async (_request: FastifyRequest, reply: FastifyReply) =>
      reply.send({ success: true, error: null, data: { service: 'underwriter-api', docs: '/docs' } })
    );
    ops.get('/health', async (_request: FastifyRequest, reply: FastifyReply) => reply.send({ success: true, error: null, data: { status: 'ok' } }));
    ops.get('/ready', async (_request: FastifyRequest, reply: FastifyReply) => {
      const r = await readyResponse();
      return reply.code(r.code).send(r.body);
    });
  });

  app.register(offerbookRoutes, { prefix: '/offerbook' });
  app.register(marketRoutes, { prefix: '/market' });
  app.register(backtestRoutes, { prefix: '/backtest' });
  app.register(rateRoutes, { prefix: '/rate' });
  app.register(bookRoutes, { prefix: '/book' });
  app.register(bookCsvRoutes);
  app.register(watchRoutes, { prefix: '/watch' });
  app.register(telegramRoutes, { prefix: '/watch' });
  app.register(authRoutes, { prefix: '/auth' });
  app.register(attestRoutes, { prefix: '/attestations' });
  app.register(offerRoutes, { prefix: '/offer' });
  app.register(actionsRoutes);

  return app;
};
