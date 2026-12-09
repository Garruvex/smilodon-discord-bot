# The shared media service (docs/music-backend-replacement-plan.md §3.7).
# Build from the repository root: docker build -f media/Dockerfile media
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/media ./cmd/media

FROM alpine:3.22 AS runtime
# yt-dlp is pinned and checksum-verified. To update it, change both values
# from the release's SHA2-256SUMS (plan §4.7).
ARG YT_DLP_VERSION=2026.12.06
ARG YT_DLP_SHA256=47d718f9d9fc6448fd686ff525ae6f1deb82a9fea66b02bd969ea6c831fb037d
ARG BUILD_SHA=unknown
LABEL org.opencontainers.image.revision=${BUILD_SHA}
# ffmpeg includes libopus. Node is the JavaScript runtime yt-dlp uses for
# YouTube's player challenges: QuickJS (smaller) took about 8 s of CPU per
# lookup on the live server, Node about 1 s. yt-dlp is the one-directory build
# (yt-dlp_musllinux.zip), unpacked here: the one-file build unpacks itself
# into /tmp on every run, which this read-only, noexec container refuses.
RUN apk add --no-cache ffmpeg nodejs ca-certificates \
  && wget -qO /tmp/yt-dlp.zip "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp_musllinux.zip" \
  && echo "${YT_DLP_SHA256}  /tmp/yt-dlp.zip" | sha256sum -c - \
  && mkdir -p /opt/yt-dlp && unzip -q /tmp/yt-dlp.zip -d /opt/yt-dlp && rm /tmp/yt-dlp.zip \
  && entry="$(find /opt/yt-dlp -maxdepth 2 -type f -name 'yt-dlp*' ! -name '*.so*' | head -n1)" \
  && test -n "$entry" && chmod -R a+rX,go-w /opt/yt-dlp && chmod 0555 "$entry" \
  && ln -s "$entry" /usr/local/bin/yt-dlp \
  && /usr/local/bin/yt-dlp --version \
  && adduser -D -H -u 10001 media
COPY --from=build /out/media /usr/local/bin/media
ENV MUSIC_CACHE_DIR=/cache/audio \
  XDG_CACHE_HOME=/cache/yt-dlp \
  YT_DLP_JS_RUNTIMES=node \
  HOME=/cache
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/media"]
