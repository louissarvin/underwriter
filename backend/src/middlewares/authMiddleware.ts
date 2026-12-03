import jwt from 'jsonwebtoken';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { prismaQuery } from '../lib/prisma.ts';
import { JWT_AUDIENCE, JWT_ISSUER, JWT_SECRET } from '../config/main-config.ts';
import { handleError } from '../utils/errorHandler.ts';

interface JwtPayload {
  userId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: {
      id: string;
      walletAddress: string;
      nonce: string | null;
      lastSignIn: Date | null;
      createdAt: Date;
      updatedAt: Date;
    };
  }
}

/** Verified userId from a bearer token, or null when the token is missing, invalid or expired. */
export const verifyAccessToken = (token: string): string | null => {
  try {
    const p = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'], issuer: JWT_ISSUER, audience: JWT_AUDIENCE }) as Partial<JwtPayload>;
    return typeof p.userId === 'string' && p.userId.length > 0 ? p.userId : null;
  } catch {
    return null;
  }
};

/** Signature-only identity for public routes that give signed-in callers more room; never use it to guard user data. */
export const optionalUserId = (request: FastifyRequest): string | null => {
  const h = request.headers.authorization;
  return h?.startsWith('Bearer ') ? verifyAccessToken(h.slice(7)) : null;
};

export const authMiddleware = async (request: FastifyRequest, reply: FastifyReply): Promise<true | FastifyReply> => {
  // Check if Authorization header exists
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return handleError(reply, 401, 'Missing or invalid authorization header', 'MISSING_AUTH_HEADER');
  }

  const token = authHeader.split(' ')[1];
  if (!token) {
    return handleError(reply, 401, 'Token not provided', 'TOKEN_MISSING');
  }

  // Generic 401 for every bad token: no error object, so nothing is persisted or echoed
  const userId = verifyAccessToken(token);
  if (!userId) return handleError(reply, 401, 'Invalid or expired token', 'INVALID_TOKEN');

  try {
    const user = await prismaQuery.user.findUnique({ where: { id: userId } });
    if (!user) {
      return handleError(reply, 401, 'User not found', 'USER_NOT_FOUND');
    }
    request.user = user;
    return true;
  } catch (error) {
    return handleError(reply, 500, 'Authentication failed', 'AUTH_LOOKUP_FAILED', error as Error);
  }
};
