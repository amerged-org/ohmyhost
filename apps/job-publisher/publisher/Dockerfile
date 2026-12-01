FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache skopeo python3 ca-certificates && adduser -D -u 10001 publisher
COPY apps/job-publisher/publisher/publish.py /opt/omh/publish.py
USER publisher
ENTRYPOINT ["sleep","600"]
