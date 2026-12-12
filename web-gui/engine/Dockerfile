# Reproducible Emscripten/WebAssembly toolchain for building KiCad 10.0.8 + Embind Bridge v1
# Licensed under GPLv3+ (matching KiCad).
ARG EMSDK_VERSION=4.0.7
FROM emscripten/emsdk:${EMSDK_VERSION} AS toolchain

RUN apt-get update && apt-get install -y --no-install-recommends \
      autoconf automake libtool pkg-config ninja-build cmake \
      git patch python3 curl ca-certificates gettext flex bison \
      swig xxd \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY bridge/ /workspace/bridge/
COPY build.sh /workspace/build.sh
RUN chmod +x /workspace/build.sh

# Build output directory (mount or COPY --from into apps/web/public/engine/)
RUN mkdir -p /workspace/dist

ENTRYPOINT ["/workspace/build.sh"]
