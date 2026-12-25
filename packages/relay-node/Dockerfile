# SPDX-License-Identifier: Apache-2.0
# The self-hosted relay (docs/self-host.md). Build it from the root of the repo:
#   docker build -f packages/relay-node/Dockerfile -t crewlatch-relay .
# Only what Dockerfile.dockerignore lets through gets into the build.
FROM node:26-slim AS build
WORKDIR /src
COPY . .
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
  && pnpm install --frozen-lockfile --filter @crewlatch/relay-node... \
  && pnpm --filter @crewlatch/relay-node build

FROM node:26-slim
# Everything it needs is in this one file.
COPY --from=build /src/packages/relay-node/dist/relay.js /app/relay.js
# A new volume takes over the owner and the rights of the folder it is put on.
RUN install -d -o node -g node -m 0700 /data
# All addresses of the container; what others can reach is up to `docker run -p`.
ENV CREWLATCH_RELAY_HOST=0.0.0.0 CREWLATCH_RELAY_PORT=8787 CREWLATCH_RELAY_DATA=/data
USER node
VOLUME /data
EXPOSE 8787
# Any answer will do: there is nothing at /, so it is a 404.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.CREWLATCH_RELAY_PORT).then(() => process.exit(0), () => process.exit(1))"]
# It starts no other processes and handles SIGTERM itself, so it can be PID 1.
CMD ["node", "/app/relay.js"]
