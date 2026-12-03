import { PrismaClient } from '../../prisma/generated/client.js';
import { PrismaPg } from '@prisma/adapter-pg';

// Prisma 7 connection pool docs: pg defaults have no connect timeout and a 10 s idle timeout; match v6 instead
const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 300_000,
});

export const prismaQuery = new PrismaClient({ adapter });
