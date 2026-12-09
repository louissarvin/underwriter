# Based on the official Bun guide: https://bun.com/guides/ecosystem/docker
FROM oven/bun:1.4 AS base
WORKDIR /usr/src/app

# Install dev and prod dependencies in separate layers so both are cached
FROM base AS install
RUN mkdir -p /temp/dev /temp/prod
COPY package.json bun.lock /temp/dev/
RUN cd /temp/dev && bun install --frozen-lockfile
COPY package.json bun.lock /temp/prod/
RUN cd /temp/prod && bun install --frozen-lockfile --production

# Generate the Prisma client; no database is needed for this step
FROM base AS prerelease
COPY --from=install /temp/dev/node_modules node_modules
COPY . .
RUN bunx prisma generate --config prisma/prisma.config.ts

FROM base AS release
ENV NODE_ENV=production
# The pinned history pool file backs an attestation and must never be rewritten at runtime
ENV HISTORY_PIN_MODE=readonly
COPY --from=install /temp/prod/node_modules node_modules
COPY --from=prerelease /usr/src/app/package.json /usr/src/app/bun.lock /usr/src/app/index.ts /usr/src/app/dotenv.ts /usr/src/app/tsconfig.json ./
COPY --from=prerelease /usr/src/app/src ./src
COPY --from=prerelease /usr/src/app/prisma ./prisma
# verify-prereg.ts lets anyone run `bun run verify:prereg` inside the image; it reads reports/ (code-v1 included) and src/
COPY --from=prerelease /usr/src/app/scripts/seed.ts /usr/src/app/scripts/sync-offerbook.ts /usr/src/app/scripts/verify-prereg.ts ./scripts/
COPY --from=prerelease /usr/src/app/fixtures ./fixtures
COPY --from=prerelease /usr/src/app/reports ./reports

USER bun
EXPOSE 3700/tcp
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["bun", "-e", "const r = await fetch(`http://127.0.0.1:${process.env.PORT || process.env.APP_PORT || 3700}/health`); process.exit(r.ok ? 0 : 1)"]
CMD ["bun", "run", "index.ts"]
