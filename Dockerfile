FROM node:22-slim

# Matches package.json's packageManager field (pnpm@10.4.1).
RUN npm install -g pnpm@10.4.1

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm exec next build

# FreeMilk sets $PORT (default 8080); listen on all interfaces.
ENV PORT=8080
ENV HOSTNAME=0.0.0.0
EXPOSE 8080

CMD ["sh", "-c", "pnpm exec next start -p ${PORT:-8080}"]