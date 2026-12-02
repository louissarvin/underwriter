import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { prismaQuery } from '../lib/prisma.ts';
import { logger, scrubSecrets } from './logger.ts';

interface ErrorContext {
  [key: string]: unknown;
}

interface ErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
  };
  data: null;
  timestamp?: string;
}

/**
 * Main error handler: logs, persists 5xx to ErrorLog, returns the standard envelope.
 * The client gets code and message only, in every NODE_ENV: error text and stacks go to logs and ErrorLog.
 */
export const handleError = async (
  reply: FastifyReply,
  statusCode: number,
  message: string,
  errorCode: string,
  originalError: Error | null = null,
  context: ErrorContext | null = null
): Promise<FastifyReply> => {
  try {
    const request = reply.request;
    const userId = (request as { user?: { id: string } }).user?.id || null;

    // Extract request information
    const requestInfo = {
      method: request.method,
      path: request.url,
      userAgent: request.headers['user-agent'] || null,
      ip: request.ip || null,
    };

    // Prepare error log data
    const errorLogData = {
      errorCode,
      message,
      statusCode,
      // ErrorLog rows bypass the pino serializers, so scrub here too
      stack: originalError?.stack ? scrubSecrets(originalError.stack) : null,
      context: context ? scrubSecrets(JSON.stringify(context)) : null,
      userId,
      ...requestInfo,
    };

    // Only server faults are persisted; a 4xx flood must not turn into an INSERT flood
    if (statusCode >= 500) {
      prismaQuery.errorLog.create({ data: errorLogData }).catch((dbError: unknown) => {
        logger.error({ err: dbError, errorCode }, 'failed to persist ErrorLog row');
      });
    }

    const logFields = { errorCode, statusCode, userId, method: requestInfo.method, path: requestInfo.path, reqId: request.id, err: originalError ?? undefined };
    if (statusCode >= 500) logger.error(logFields, message);
    else logger.info(logFields, message);

    // Send standardized error response
    const response: ErrorResponse = {
      success: false,
      error: { code: errorCode, message },
      data: null,
      timestamp: new Date().toISOString(),
    };

    return reply.code(statusCode).send(response);
  } catch (handlerError) {
    logger.error({ err: handlerError }, 'error in error handler');

    // Fallback response if error handler fails
    return reply.code(statusCode).send({
      success: false,
      error: {
        code: errorCode,
        message,
      },
      data: null,
    });
  }
};

/**
 * Handle validation errors (missing/invalid fields)
 */
export const handleValidationError = (reply: FastifyReply, missingFields: string[]): Promise<FastifyReply> => {
  return handleError(reply, 400, `Missing required fields: ${missingFields.join(', ')}`, 'VALIDATION_ERROR', null, {
    missingFields,
  });
};

/**
 * Handle resource not found errors
 */
export const handleNotFoundError = (reply: FastifyReply, resource: string): Promise<FastifyReply> => {
  return handleError(reply, 404, `${resource} not found`, 'NOT_FOUND', null, { resource });
};

/**
 * Handle unauthorized errors (401)
 */
export const handleUnauthorizedError = (reply: FastifyReply, reason: string = 'Unauthorized'): Promise<FastifyReply> => {
  return handleError(reply, 401, reason, 'UNAUTHORIZED');
};

/**
 * Handle forbidden errors (403)
 */
export const handleForbiddenError = (reply: FastifyReply, reason: string = 'Forbidden'): Promise<FastifyReply> => {
  return handleError(reply, 403, reason, 'FORBIDDEN');
};

/**
 * Handle database errors
 */
export const handleDatabaseError = (
  reply: FastifyReply,
  operation: string,
  originalError: Error
): Promise<FastifyReply> => {
  return handleError(reply, 500, `Database error during ${operation}`, 'DATABASE_ERROR', originalError, { operation });
};

/**
 * Handle internal server errors
 */
export const handleServerError = (reply: FastifyReply, originalError: Error): Promise<FastifyReply> => {
  return handleError(reply, 500, 'Internal server error', 'INTERNAL_ERROR', originalError);
};

const isFastifyValidation = (e: FastifyError): boolean => Array.isArray(e.validation);

/**
 * Global handlers for errors thrown outside handleError: never echo error.message for 5xx, and use fixed
 * status text for 4xx because the message may come from a library.
 */
export const registerErrorHandlers = (app: FastifyInstance): void => {
  app.setErrorHandler((error: FastifyError, request: FastifyRequest, reply: FastifyReply) => {
    const status = typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    if (status >= 500) return handleError(reply, status, 'Internal server error', 'INTERNAL_ERROR', error);
    if (status === 429) return handleError(reply, 429, 'Too many requests', 'RATE_LIMITED');
    if (isFastifyValidation(error)) return handleError(reply, 400, 'Invalid request parameters', 'VALIDATION_ERROR');
    const code = typeof error.code === 'string' && error.code.startsWith('FST_') ? error.code : 'BAD_REQUEST';
    request.log.debug({ err: error }, 'client error');
    return handleError(reply, status, STATUS_CODES[status] ?? 'Bad request', code);
  });

  app.setNotFoundHandler((_request: FastifyRequest, reply: FastifyReply) => handleError(reply, 404, 'Route not found', 'NOT_FOUND'));
};
