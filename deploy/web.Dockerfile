FROM node:24-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts index.html ./
COPY src ./src
COPY src-tauri/icons/icon.svg ./src-tauri/icons/icon.svg
RUN npm run build:browser

FROM nginx:stable-alpine
COPY --from=build /build/dist/browser /usr/share/nginx/html
COPY deploy/nginx.conf /etc/nginx/nginx.conf
COPY deploy/aether-proxy.conf /etc/nginx/aether-proxy.conf
USER 101:101
EXPOSE 8443
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
