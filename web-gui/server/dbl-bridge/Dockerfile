FROM node:22-alpine
WORKDIR /srv/dbl-bridge

COPY package.json ./
RUN npm install --omit=dev

COPY index.mjs ./

USER node
EXPOSE 8081

HEALTHCHECK --interval=15s --timeout=3s --start-period=3s \
  CMD wget -q -O /dev/null http://127.0.0.1:8081/healthz || exit 1

CMD ["node", "index.mjs"]
