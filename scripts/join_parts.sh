#!/bin/sh
# Put back together any video the editor uploaded in pieces (GitHub's web API won't take one big file):
# web/media/name.mp4.part000, .part001, ... become web/media/name.mp4
set -e
find web -name '*.part000' | while read -r first; do
  base="${first%.part000}"
  cat "$base".part[0-9][0-9][0-9] > "$base"
  rm "$base".part[0-9][0-9][0-9]
  echo "joined $base ($(wc -c < "$base") bytes)"
done
