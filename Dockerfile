FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
USER node
# Node directly, not through npm, so it receives the stop signal and saves pending clicks.
CMD ["node", "src/server.ts"]
