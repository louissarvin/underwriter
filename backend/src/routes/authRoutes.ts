import jwt, { type SignOptions } from 'jsonwebtoken';
import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { Prisma } from '../../prisma/generated/client.js';
import { JWT_AUDIENCE, JWT_EXPIRES_IN, JWT_ISSUER, JWT_SECRET, SIWS_DOMAIN } from '../config/main-config.ts';
import { prismaQuery } from '../lib/prisma.ts';
import { buildSignInInput, checkSignIn, nonceBodySchema, parseStoredInput, verifyBodySchema } from '../lib/solana/siws.ts';
import { authMiddleware } from '../middlewares/authMiddleware.ts';
import { handleError } from '../utils/errorHandler.ts';
import { getAlphanumericId } from '../utils/miscUtils.ts';
import { createRateLimiter } from '../utils/rateLimit.ts';

const NONCE_LENGTH = 32;
// One message for every verify failure so responses do not reveal which check failed
const AUTH_FAILED = 'Sign-in failed';

const authLimiter = createRateLimiter(20, 60_000);

const logAuth = (event: string, extra: Record<string, unknown>): void =>
  console.info(JSON.stringify({ level: 'info', scope: 'auth', event, ...extra, ts: new Date().toISOString() }));

/**
 * POST /auth/nonce { walletAddress } -> SolanaSignInInput to pass to the wallet's signIn.
 * POST /auth/verify { input, output } -> { token, walletAddress }. output.account.publicKey,
 *   output.signature and output.signedMessage must be base64 strings (Uint8Array does not survive JSON).
 * GET /auth/me (Bearer) -> { walletAddress, lastSignIn }.
 */
export const authRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.post('/nonce', { preHandler: [authLimiter.preHandler] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = nonceBodySchema.safeParse(request.body);
    if (!parsed.success) return handleError(reply, 400, 'Invalid wallet address', 'VALIDATION_ERROR');

    const walletAddress = parsed.data.walletAddress;
    const input = buildSignInInput(walletAddress, SIWS_DOMAIN, getAlphanumericId(NONCE_LENGTH));
    try {
      await prismaQuery.user.upsert({
        where: { walletAddress },
        create: { walletAddress, nonce: input.nonce, siwsInput: { ...input } },
        update: { nonce: input.nonce, siwsInput: { ...input } },
      });
    } catch (err) {
      return handleError(reply, 500, 'Could not start sign-in', 'NONCE_FAILED', err as Error);
    }
    return reply.code(200).send({ success: true, error: null, data: input });
  });

  app.post('/verify', { preHandler: [authLimiter.preHandler] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = verifyBodySchema.safeParse(request.body);
    if (!parsed.success) return handleError(reply, 401, AUTH_FAILED, 'SIWS_FAILED');
    const body = parsed.data;

    try {
      const user = await prismaQuery.user.findUnique({ where: { walletAddress: body.input.address } });
      const ok = !!user && checkSignIn(parseStoredInput(user.siwsInput), user.nonce, body, SIWS_DOMAIN);
      if (!user || !ok) {
        logAuth('verify_failed', { wallet: body.input.address });
        return handleError(reply, 401, AUTH_FAILED, 'SIWS_FAILED');
      }

      // Compare-and-swap on the nonce makes it single use even under concurrent verifies
      const consumed = await prismaQuery.user.updateMany({
        where: { id: user.id, nonce: body.input.nonce },
        data: { nonce: null, siwsInput: Prisma.DbNull, lastSignIn: new Date() },
      });
      if (consumed.count !== 1) {
        logAuth('nonce_race', { wallet: user.walletAddress });
        return handleError(reply, 401, AUTH_FAILED, 'SIWS_FAILED');
      }

      const token = jwt.sign({ userId: user.id }, JWT_SECRET, {
        algorithm: 'HS256',
        expiresIn: JWT_EXPIRES_IN as SignOptions['expiresIn'],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      });
      logAuth('verify_ok', { userId: user.id });
      return reply.code(200).send({ success: true, error: null, data: { token, walletAddress: user.walletAddress } });
    } catch (err) {
      return handleError(reply, 500, 'Could not complete sign-in', 'VERIFY_FAILED', err as Error);
    }
  });

  app.get('/me', { preHandler: [authMiddleware] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.user!;
    return reply.code(200).send({
      success: true,
      error: null,
      data: { walletAddress: user.walletAddress, lastSignIn: user.lastSignIn },
    });
  });

  done();
};
