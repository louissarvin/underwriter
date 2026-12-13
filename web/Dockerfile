FROM oven/bun:1.4 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
# Inlined into the client bundle at build time; Railway passes service variables as build args
ARG VITE_API_URL
ARG VITE_SITE_URL
ARG VITE_SOLANA_RPC_URL
RUN bun run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/.output ./.output
USER node
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
