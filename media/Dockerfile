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
ARG YT_DLP_SHA256=de21a46c4d117fcf3f5385772a25e906923718a0d9540a5826abb8c77eeead80
ARG BUILD_SHA=unknown
LABEL org.opencontainers.image.revision=${BUILD_SHA}
# ffmpeg includes libopus; quickjs is the JavaScript runtime yt-dlp needs
# for YouTube's player challenges.
RUN apk add --no-cache ffmpeg quickjs ca-certificates \
  && wget -qO /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp_musllinux" \
  && echo "${YT_DLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum -c - \
  && chmod 0555 /usr/local/bin/yt-dlp \
  && adduser -D -H -u 10001 media
COPY --from=build /out/media /usr/local/bin/media
ENV MUSIC_CACHE_DIR=/cache/audio \
  XDG_CACHE_HOME=/cache/yt-dlp \
  YT_DLP_JS_RUNTIMES=quickjs \
  HOME=/cache
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/media"]
