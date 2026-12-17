FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# --include=dev: ο builder (Coolify) τρέχει το build με NODE_ENV=production, οπότε
# ένα σκέτο `npm ci` ΠΑΡΑΛΕΙΠΕΙ τα devDependencies — και το `next build` τα χρειάζεται
# στο build stage (@tailwindcss/postcss για το globals.css, tailwindcss, typescript).
# Το --include=dev υπερισχύει του NODE_ENV/omit. Το runtime image (standalone) δεν
# τα κουβαλάει ούτως ή άλλως, άρα δεν φουσκώνει το τελικό image.
# fetch-retries: ο Coolify builder έχει βγάλει ECONNRESET στο registry — retry με
# exponential backoff ώστε ένα transient network reset να μη ρίχνει όλο το build.
RUN npm ci --include=dev --no-audit --no-fund \
  --fetch-retries=5 --fetch-retry-factor=4 \
  --fetch-retry-mintimeout=20000 --fetch-retry-maxtimeout=120000

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate && npm run build

FROM node:22-alpine AS run
WORKDIR /app
ENV NODE_ENV=production
# pg_dump/pg_restore για τα daily DB backups (src/lib/backup.ts) — server PostgreSQL 16,
# νεότερο pg_dump διαβάζει παλαιότερο server. Το node:22-alpine αλλάζει Alpine release
# (το 3.22 δεν έχει πια postgresql16-client), οπότε δοκιμάζουμε 16 → 17 → γενικό.
RUN apk add --no-cache postgresql16-client \
  || apk add --no-cache postgresql17-client \
  || apk add --no-cache postgresql-client
# Prisma CLI (ίδια έκδοση με το project) για αυτόματο `migrate deploy` στην εκκίνηση —
# το standalone output δεν περιέχει το CLI. Μένει απομονωμένο στο /opt/migrate.
COPY package.json /tmp/app-package.json
RUN mkdir -p /opt/migrate && cd /opt/migrate \
  && PRISMA_VERSION=$(node -p "require('/tmp/app-package.json').devDependencies.prisma.replace(/^[^0-9]*/, '')") \
  && echo '{"name":"migrate","private":true,"type":"module"}' > package.json \
  && npm install --no-audit --no-fund --omit=dev "prisma@${PRISMA_VERSION}" \
  && npm cache clean --force && rm /tmp/app-package.json
COPY docker/prisma.migrate.config.mjs /opt/migrate/prisma.config.mjs
COPY docker/start.sh /app/start.sh
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/prisma.config.ts ./prisma.config.ts
EXPOSE 3000
CMD ["/app/start.sh"]
