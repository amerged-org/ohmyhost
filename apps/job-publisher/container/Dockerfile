FROM golang:1.25-alpine@sha256:1ae0735f00daffa3aaf1363a5184c0d2dc55c78e3db4ec70241cdac97bf84b59 AS helper
WORKDIR /src
COPY apps/job-executor/guest/main.go .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=false -ldflags="-s -w" -o /omh-job-io main.go

FROM docker:29-dind@sha256:fbbc96e0af32cdc190aff92ba97a1281a115351a723afe21af78879cc55126b0
RUN apk add --no-cache python3 ca-certificates
COPY --from=helper /omh-job-io /opt/omh/omh-job-io
COPY apps/job-publisher/container/build.py /opt/omh/build.py
COPY apps/job-publisher/container/start.sh /opt/omh/start.sh
ENTRYPOINT ["/bin/sh","/opt/omh/start.sh"]
