ARG BASE=nginxinc/nginx-unprivileged:stable-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
FROM ${BASE} AS native
USER 0
WORKDIR /tmp/engine
COPY runtime.sha256 /tmp/runtime.sha256
RUN set -eu; while read -r digest name; do \
      curl -fsSL --retry 3 --compressed "https://cdn.pcbjam.com/wasm/kicad_editor/v0.3.0/$name" -o "$name"; \
    done < /tmp/runtime.sha256; sha256sum -c /tmp/runtime.sha256
RUN curl -fsSL --retry 3 https://registry.npmjs.org/fflate/-/fflate-0.8.2.tgz -o /tmp/fflate.tgz \
    && echo '61fd5061e2fc8e5e3e3129f7f2fec7bd78a313e1bf4becbf1cc1cc9998d141dc  /tmp/fflate.tgz' | sha256sum -c - \
    && tar -xzOf /tmp/fflate.tgz package/umd/index.js > fflate.js \
    && tar -xzOf /tmp/fflate.tgz package/LICENSE > fflate-license.txt
FROM ${BASE}
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=native /tmp/engine/ /srv/editor/
COPY *.html *.js *.css *.txt site.json complex-hierarchy.zip /srv/editor/
HEALTHCHECK --interval=15s --timeout=3s --start-period=3s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
