FROM ubuntu:24.04 AS builder
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential libgstreamer1.0-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*
COPY synthetic-whip-publisher.c /src/synthetic-whip-publisher.c
RUN cc -O2 -Wall -Wextra -Werror /src/synthetic-whip-publisher.c -o /usr/local/bin/gaia-synthetic-whip-publisher \
    $(pkg-config --cflags --libs gstreamer-1.0)

FROM livekit/gstreamer:1.24.12-prod-rs
COPY --from=builder /usr/local/bin/gaia-synthetic-whip-publisher /usr/local/bin/gaia-synthetic-whip-publisher
RUN gst-inspect-1.0 whipsink > /dev/null && gst-inspect-1.0 x264enc > /dev/null
ENV HOME=/tmp XDG_CACHE_HOME=/tmp/.cache
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/gaia-synthetic-whip-publisher"]
