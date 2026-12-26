# Atlas backend-ts migration skeleton image (parallel to the Python service).
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY backend-ts/package.json backend-ts/package-lock.json ./
RUN npm ci --include=dev
COPY backend-ts/tsconfig.json ./
COPY backend-ts/src ./src
COPY backend-ts/scripts ./scripts
EXPOSE 8801
CMD ["npx", "tsx", "src/server.ts"]
