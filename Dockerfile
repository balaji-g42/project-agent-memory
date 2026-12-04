FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production MEMORY_BACKEND=postgres PORT=8000 ONNX_MODEL_CACHE_DIR=/models ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
ARG PAM_BENCH=false
RUN if [ "$PAM_BENCH" = "true" ]; then echo '{"bans":false,"secretScan":false}' > dist/build-flags.json; fi
COPY ui ./ui
RUN mkdir -p /models && chown node:node /models
USER node
EXPOSE 8000
CMD ["node", "dist/server/index.js"]
