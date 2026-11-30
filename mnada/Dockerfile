FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/domain/package.json packages/domain/
COPY packages/ledger/package.json packages/ledger/
COPY packages/adapters/package.json packages/adapters/
COPY packages/simulators/package.json packages/simulators/
COPY packages/policy/package.json packages/policy/
COPY packages/netting/package.json packages/netting/
COPY packages/insights/package.json packages/insights/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY packages packages
COPY apps apps
RUN npx tsc -b && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/shared/package.json packages/shared/package.json
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/packages/domain/package.json packages/domain/package.json
COPY --from=build /app/packages/domain/dist packages/domain/dist
COPY --from=build /app/packages/ledger/package.json packages/ledger/package.json
COPY --from=build /app/packages/ledger/dist packages/ledger/dist
COPY --from=build /app/packages/adapters/package.json packages/adapters/package.json
COPY --from=build /app/packages/adapters/dist packages/adapters/dist
COPY --from=build /app/packages/simulators/package.json packages/simulators/package.json
COPY --from=build /app/packages/simulators/dist packages/simulators/dist
COPY --from=build /app/packages/policy/package.json packages/policy/package.json
COPY --from=build /app/packages/policy/dist packages/policy/dist
COPY --from=build /app/packages/netting/package.json packages/netting/package.json
COPY --from=build /app/packages/netting/dist packages/netting/dist
COPY --from=build /app/packages/insights/package.json packages/insights/package.json
COPY --from=build /app/packages/insights/dist packages/insights/dist
COPY --from=build /app/apps/api/package.json apps/api/package.json
COPY --from=build /app/apps/api/dist apps/api/dist
COPY db db
USER node
EXPOSE 3000
# The API answers /livez without touching the database; the worker and one-shot jobs override this check in compose.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=4 CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/livez').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/api/dist/server.js"]
