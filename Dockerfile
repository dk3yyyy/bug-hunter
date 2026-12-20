# Bug Hunter — production image.
# Runs the TypeScript server with tsx, which is a runtime dependency (so dev
# tooling — vitest, vite, typescript — is NOT installed in the image). Runs as the
# unprivileged `node` user. Put secrets in the platform's env vars or --env-file;
# never bake .env into the image.
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node . .

USER node
EXPOSE 3000
CMD ["node", "--import", "tsx", "src/server.ts"]
