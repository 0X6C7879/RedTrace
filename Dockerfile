FROM rust:1-bookworm AS native
WORKDIR /native
COPY packages/redx-engine/src/native/Cargo.toml packages/redx-engine/src/native/Cargo.lock packages/redx-engine/src/native/build.rs ./
COPY packages/redx-engine/src/native/src ./src
RUN cargo build --release --locked

FROM node:24.22.3-bookworm-slim AS node

FROM kalilinux/kali-rolling
COPY --from=node /usr/local/ /usr/local/

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git python3 python3-venv \
       file binutils ripgrep jq sqlite3 golang-go radare2 ghidra jadx apktool \
       binwalk tshark wabt unzip gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /redx
COPY . .
COPY --from=native /native/target/release/libredx_native.so /redx/packages/redx-engine/src/native/redx_native.node
RUN node scripts/build-native.mjs --prebuilt
RUN python3 -m venv /opt/redx/benchmark-venv \
    && /opt/redx/benchmark-venv/bin/python3 -m pip install --no-cache-dir -r skills/tsecbench-api/requirements.txt
RUN npm ci --prefix packages/redx-engine \
    && chmod +x install/build-dsh.sh install/start-redx.sh \
    && ./install/build-dsh.sh \
    && ./node_modules/.bin/playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

ENV HOME=/root TZ=Asia/Shanghai \
    PATH=/opt/redx/benchmark-venv/bin:$PATH
EXPOSE 8000
CMD ["sh", "-c", "host=\"$(node scripts/container-host.mjs)\" && exec ./install/start-redx.sh --config /redx/redx.yaml --host \"$host\" --port 8000"]
