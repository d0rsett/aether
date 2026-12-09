FROM rust:1-bookworm AS build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY server ./server
COPY src-tauri/crates/aether-core ./src-tauri/crates/aether-core
RUN cargo build --locked --release -p aether-server

FROM debian:bookworm-slim
RUN groupadd --gid 10001 aether && useradd --uid 10001 --gid 10001 --no-create-home aether \
    && mkdir /data && chown 10001:10001 /data
COPY --from=build /build/target/release/aether-server /usr/local/bin/aether-server
USER 10001:10001
VOLUME ["/data"]
ENTRYPOINT ["aether-server"]
CMD ["serve", "--data-dir", "/data", "--bind", "127.0.0.1:4521"]
