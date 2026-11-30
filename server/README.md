# Aether server

[English guide](../docs/server.md) · [Русское руководство](../docs/server.ru.md)

Independent, provider-neutral server foundation with local owner initialization, durable metadata, storage auditing, and health/readiness routes. Note APIs, login endpoints, and synchronization are not implemented yet.

Build with `npm run build:server` from the repository root. Run `target/release/aether-server --help` (add `.exe` on Windows). Configuration examples cover localhost, LAN, and a VPS behind a reverse proxy. Use a dedicated data directory; existing vaults are not adopted automatically.
