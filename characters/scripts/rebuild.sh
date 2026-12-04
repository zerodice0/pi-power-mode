#!/bin/sh
# Regenerate dot maps, check them, then previews (GIF, strips, sheets, mockups, MP4).
cd "$(dirname "$0")/.." && python3 scripts/build_characters.py \
  && python3 scripts/check_dotmaps.py \
  && node --experimental-strip-types scripts/validate.mjs \
  && python3 -W ignore scripts/preview.py "$@" \
  && if [ -z "$1" ]; then python3 -W ignore scripts/motion_check.py; fi
