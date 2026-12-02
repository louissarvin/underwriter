import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Paths resolve relative to this file. process.env (not env()) so `prisma generate` works without a database.
export default defineConfig({
  schema: './schema.prisma',
  migrations: {
    path: './migrations',
    seed: 'bun scripts/seed.ts',
  },
  datasource: {
    url: process.env.DATABASE_URL ?? '',
  },
});
