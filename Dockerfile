# Playwright's official image bundles Chromium and its OS dependencies at a
# version matching the pinned playwright package, so headless booking works
# out of the box.
FROM mcr.microsoft.com/playwright:v1.56.0-jammy

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000

WORKDIR /app

# Install production dependencies first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Run as the image's non-root user and persist data on a mounted volume.
RUN mkdir -p /data && chown -R pwuser:pwuser /data /app
USER pwuser
VOLUME ["/data"]

EXPOSE 3000

# Container-level healthcheck hits the liveness probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
