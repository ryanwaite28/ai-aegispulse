# syntax=docker/dockerfile:1
# Console image (PROJECT.md §5.4): nginx-unprivileged (non-root, port 8080), read-only root FS with writable /tmp.
# Phase 1e serves a placeholder; Phase 19 adds a node build stage for the Vite app.
FROM nginxinc/nginx-unprivileged:1.31.7-alpine3.24
# scan:images (pipeline 112): fixable Alpine findings in the base image (openssl, libxml2, curl, musl, ...).
# Pipeline 241: busybox CVE-2026-124747 / CVE-2026-38754 fixed upstream after the last build (this line rebuilds it).
USER root
RUN apk upgrade --no-cache
USER 101
COPY apps/console/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/console/public/ /usr/share/nginx/html/
