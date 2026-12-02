# Debian (glibc) base: the Temporal worker's native core bridge does not run on Alpine/musl.
FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
# Same image runs the API (default) or the Temporal worker (`npm run start:worker`).
CMD ["node", "dist/server.js"]
