import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import type { Address } from '@solana/kit';
import { z } from 'zod';
import { prismaQuery } from '../lib/prisma.ts';
import { SCHEMAS, explorerUrl, getAuthorizedSigners, getSasAddresses, readAttestation, verifyRatingCached } from '../lib/solana/attest.ts';
import { handleError, handleNotFoundError } from '../utils/errorHandler.ts';
import { createRateLimiter } from '../utils/rateLimit.ts';
import { isPubkey } from '../utils/solanaUtils.ts';

const schemaNames = Object.values(SCHEMAS).map((s) => s.name) as [string, ...string[]];

const listQuerySchema = z.object({
  schema: z.enum(schemaNames).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

// Each decode costs 3 RPC reads
const readLimiter = createRateLimiter(60, 60_000);

/**
 * GET /attestations?schema=&limit=&offset= -> published attestations (newest first) with explorer links.
 * GET /attestations/:address -> on-chain decoded attestation (read-only, trustless source).
 * GET /attestations/rating/:mint -> latest v2 rating for a mint, re-derived and checked on chain (valid + per-check flags).
 */
/** True only for our credential signed by a currently authorized signer; any lookup failure counts as untrusted. */
const isOurs = async (credential: Address, signer: Address): Promise<boolean> => {
  try {
    const ours = await getSasAddresses();
    if (credential !== ours.credential) return false;
    return (await getAuthorizedSigners(ours.credential)).signers.includes(signer);
  } catch {
    return false;
  }
};

export const attestRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = listQuerySchema.safeParse(request.query);
    if (!q.success) return handleError(reply, 400, 'Invalid query', 'VALIDATION_ERROR');
    const { schema, limit, offset } = q.data;

    try {
      const where = schema ? { schemaName: schema } : {};
      const [rows, total] = await Promise.all([
        prismaQuery.attestationRecord.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit, skip: offset }),
        prismaQuery.attestationRecord.count({ where }),
      ]);
      const data = rows.map((r) => ({
        cluster: r.cluster,
        schema: r.schemaName,
        address: r.address,
        nonce: r.nonce,
        signature: r.signature || null,
        data: r.data,
        createdAt: r.createdAt,
        explorer: explorerUrl('address', r.address, r.cluster),
        txExplorer: r.signature ? explorerUrl('tx', r.signature, r.cluster) : null,
      }));
      return reply.code(200).send({ success: true, error: null, data, pagination: { limit, offset, total } });
    } catch (err) {
      return handleError(reply, 503, 'Attestation index unavailable', 'ATTESTATION_INDEX_UNAVAILABLE', err as Error);
    }
  });

  app.get<{ Params: { mint: string } }>(
    '/rating/:mint',
    { preHandler: [readLimiter.preHandler] },
    async (request, reply) => {
      const { mint } = request.params;
      if (!isPubkey(mint)) return handleError(reply, 400, 'Invalid mint', 'VALIDATION_ERROR');
      try {
        const result = await verifyRatingCached(mint as Address);
        if (!result) return handleNotFoundError(reply, 'Rating attestation');
        return reply.code(200).send({ success: true, error: null, data: result });
      } catch (err) {
        return handleError(reply, 502, 'Could not read rating from Solana', 'RPC_READ_FAILED', err as Error);
      }
    }
  );

  app.get<{ Params: { address: string } }>(
    '/:address',
    { preHandler: [readLimiter.preHandler] },
    async (request, reply) => {
      const { address } = request.params;
      if (!isPubkey(address)) return handleError(reply, 400, 'Invalid address', 'VALIDATION_ERROR');
      try {
        const decoded = await readAttestation(address as Address);
        if (!decoded) return handleNotFoundError(reply, 'Attestation');
        // Anyone can create a look-alike schema under their own credential, so flag which ones are ours
        const trusted = await isOurs(decoded.credential, decoded.signer);
        return reply.code(200).send({ success: true, error: null, data: { ...decoded, trusted } });
      } catch (err) {
        return handleError(reply, 502, 'Could not read attestation from Solana', 'RPC_READ_FAILED', err as Error);
      }
    }
  );

  done();
};
