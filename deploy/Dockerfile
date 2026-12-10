# Wheelhouse server: account API, signaling, and the web app.
# Build from the repository root:  docker build -f deploy/Dockerfile -t wheelhouse .
FROM node:22-alpine
ENV NODE_ENV=production PORT=8080 DB_PATH=/data/wheelhouse.db WEB_DIR=/app/web
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server/src ./src
COPY web /app/web
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "--no-warnings", "src/index.js"]
