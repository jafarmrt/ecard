# ==============================================================================
# Dockerfile for a small, efficient image of the Roya digital business card app
# ==============================================================================

# Stage 1: build the front end and the server
FROM node:22.13-alpine AS builder

WORKDIR /app

# No compilers (python/make/g++) needed: nothing native is compiled and sharp ships prebuilt binaries.

COPY package*.json ./
RUN npm ci

COPY . .

# Generate the PWA files and build the project into dist/
RUN npm run build

# ------------------------------------------------------------------------------
# Stage 2: small production image
# ------------------------------------------------------------------------------
FROM node:22.13-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

# Runtime packages only (express, sharp for images, Vazirmatn font for preview images)
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy the build output from stage 1
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
# No real data in the image; data and uploads come from volumes (docker-compose.yml).
# A data/database.json from an older version placed in the volume is moved into SQLite on first start.
RUN mkdir -p /app/public/uploads /app/data/backups && chown -R node:node /app
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# The container starts as root only to fix ownership of mounted disks,
# then runs the app as the "node" user (no root access).
EXPOSE 3000

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/server.cjs"]
