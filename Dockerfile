FROM node:24.23.0-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS base
# Pin pnpm to v10 to match CI and package.json#packageManager. pnpm 11 turns
# ERR_PNPM_IGNORED_BUILDS into a hard error, breaking fresh Docker builds.
RUN corepack enable && corepack prepare pnpm@10.29.3 --activate
WORKDIR /app

FROM base AS deps
# Copy only dependency manifests first for better layer caching
COPY package.json ./
COPY pnpm-workspace.yaml ./
COPY pnpm-lock.yaml* ./
# better-sqlite3 requires native compilation tools
RUN apt-get update && apt-get install -y python3 make g++ --no-install-recommends && rm -rf /var/lib/apt/lists/*
RUN if [ -f pnpm-lock.yaml ]; then \
      pnpm install --frozen-lockfile; \
    else \
      echo "WARN: pnpm-lock.yaml not found in build context; running non-frozen install" && \
      pnpm install --no-frozen-lockfile; \
    fi
# node-pty ships Windows/macOS prebuilds plus winpty/conpty sources (~60 MB) that are
# never loaded on Linux; the addon is compiled into build/Release above. Drop them so the
# runtime COPY of node-pty below stays small.
# Stage the pruned package under a version-independent path so the runtime COPY
# below does not hard-code the node-pty version resolved by the lockfile.
RUN set -e; \
    for d in node_modules/.pnpm/node-pty@*; do \
      pkg="$d/node_modules/node-pty"; \
      rm -rf "$pkg"/prebuilds/win32-* "$pkg"/prebuilds/darwin-* "$pkg"/third_party "$pkg"/deps; \
      mkdir -p "/node-pty-dist/$d/node_modules"; \
      cp -a "$pkg" "/node-pty-dist/$d/node_modules/"; \
    done; \
    test -n "$(ls -d /node-pty-dist/node_modules/.pnpm/node-pty@* 2>/dev/null)"

FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# ─── PR-CANDIDATE: NEXT_PUBLIC_* baked into client bundle ──────────────────
# Next.js inlines NEXT_PUBLIC_* into the client JS at build time. Without
# these ARG/ENV pairs, downstream operators (Docker / CI / k8s) cannot
# configure the gateway URL for the browser without a custom image build.
# Discovered via Project EIGHTBALL deployment with separate subdomain for
# the gateway (openclaw-mac.example.io) vs dashboard (mc-mac.example.io).
ARG NEXT_PUBLIC_GATEWAY_URL=
ARG NEXT_PUBLIC_GATEWAY_HOST=
ARG NEXT_PUBLIC_GATEWAY_PORT=
ARG NEXT_PUBLIC_GATEWAY_PROTOCOL=
ARG NEXT_PUBLIC_GATEWAY_REVERSE_PROXY=
ARG NEXT_PUBLIC_GATEWAY_CLIENT_ID=
ARG NEXT_PUBLIC_GATEWAY_OPTIONAL=
ARG NEXT_PUBLIC_COORDINATOR_AGENT=
ARG NEXT_PUBLIC_GOOGLE_CLIENT_ID=
ENV NEXT_PUBLIC_GATEWAY_URL=${NEXT_PUBLIC_GATEWAY_URL}
ENV NEXT_PUBLIC_GATEWAY_HOST=${NEXT_PUBLIC_GATEWAY_HOST}
ENV NEXT_PUBLIC_GATEWAY_PORT=${NEXT_PUBLIC_GATEWAY_PORT}
ENV NEXT_PUBLIC_GATEWAY_PROTOCOL=${NEXT_PUBLIC_GATEWAY_PROTOCOL}
ENV NEXT_PUBLIC_GATEWAY_REVERSE_PROXY=${NEXT_PUBLIC_GATEWAY_REVERSE_PROXY}
ENV NEXT_PUBLIC_GATEWAY_CLIENT_ID=${NEXT_PUBLIC_GATEWAY_CLIENT_ID}
ENV NEXT_PUBLIC_GATEWAY_OPTIONAL=${NEXT_PUBLIC_GATEWAY_OPTIONAL}
ENV NEXT_PUBLIC_COORDINATOR_AGENT=${NEXT_PUBLIC_COORDINATOR_AGENT}
ENV NEXT_PUBLIC_GOOGLE_CLIENT_ID=${NEXT_PUBLIC_GOOGLE_CLIENT_ID}
# ────────────────────────────────────────────────────────────────────────────

RUN pnpm build

FROM node:24.23.0-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime

ARG MC_VERSION=dev
LABEL org.opencontainers.image.source="https://github.com/builderz-labs/mission-control"
LABEL org.opencontainers.image.description="Mission Control - operations dashboard"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.version="${MC_VERSION}"

WORKDIR /app
ENV NODE_ENV=production
# ws's optional native addons (bufferutil, utf-8-validate) are not reliably traced into the
# Next standalone output; a half-present addon makes ws crash with "b.mask is not a function"
# (#1026). Force ws's pure-JS fallbacks; the performance difference is negligible here.
ENV WS_NO_BUFFER_UTIL=1 \
    WS_NO_UTF_8_VALIDATE=1
# curl, CA certs, python3, git needed for agent runtime installers (OpenClaw, Hermes)
# procps provides `ps` and `uptime` used by system-monitor APIs
RUN apt-get update && apt-get install -y curl ca-certificates python3 git make g++ procps --no-install-recommends && rm -rf /var/lib/apt/lists/*
# Give nextjs a real home and nodejs as its primary group: without --home, adduser
# sets HOME=/nonexistent, so os.homedir()-derived paths (~/.openclaw, ~/.claude,
# ~/.local/bin) point nowhere and git has no place for config.
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 --ingroup nodejs --home /home/nextjs --shell /bin/sh nextjs
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
COPY --from=build /app/src/lib/schema.sql ./src/lib/schema.sql
# node-pty is a native addon; Next standalone tracing can omit built artifacts.
# Copy the fully installed package (including native binary artifacts) from deps stage.
COPY --from=deps /node-pty-dist/node_modules/.pnpm/ ./node_modules/.pnpm/
# Create data and Next.js cache directories owned by nextjs. /app/.next is root-owned
# after COPY, so Next cannot create .next/cache (image optimizer + fetch cache fail with
# EACCES). (The read-only compose setup mounts its own tmpfs here with uid/gid 1001.)
RUN mkdir -p .data .next/cache && chown nextjs:nodejs .data .next/cache
RUN echo 'const http=require("http");const r=http.get("http://localhost:"+(process.env.PORT||3000)+"/api/status?action=health",s=>{process.exit(s.statusCode===200?0:1)});r.on("error",()=>process.exit(1));r.setTimeout(4000,()=>{r.destroy();process.exit(1)})' > /app/healthcheck.js
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
COPY scripts/load-env.sh /app/scripts/load-env.sh
RUN chmod 755 /app/docker-entrypoint.sh && \
    chmod 644 /app/scripts/load-env.sh && \
    chmod -R a+rX /app/public/ /app/src/
USER nextjs
ENV PORT=3000
EXPOSE 3000
ENV HOSTNAME=0.0.0.0
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "/app/healthcheck.js"]
ENTRYPOINT ["/app/docker-entrypoint.sh"]
