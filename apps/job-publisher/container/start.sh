#!/bin/sh
set -eu
umask 077
# Cloudflare materializes its per-instance interception CA before the start call.
cert=/etc/cloudflare/certs/cloudflare-containers-ca.crt
test -f "$cert"
cp "$cert" /usr/local/share/ca-certificates/omh-egress.crt
update-ca-certificates
export DOCKER_TLS_CERTDIR=""
exec dockerd --host=unix:///var/run/docker.sock --registry-mirror=https://mirror.gcr.io --no-new-privileges
