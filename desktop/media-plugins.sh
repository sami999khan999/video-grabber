#!/bin/sh
# Copies the GStreamer plugins the app's player needs into a folder, for the AppImage to take along:
#   GSTREAMER_PLUGINS_DIR="$(desktop/media-plugins.sh <folder> [<where the plugins are>])" tauri build ...
# Without this the bundler takes every plugin on the machine. Names differ between GStreamer
# versions, so ones that aren't there are skipped; what must be there is checked.
set -eu
to="$1"
from="${2:-/usr/lib/$(uname -m)-linux-gnu/gstreamer-1.0}"
[ -d "$from" ] || from=/usr/lib/gstreamer-1.0
mkdir -p "$to"

for plugin in \
  coreelements playback typefindfunctions app autodetect gio debug \
  audioconvert audioresample audiorate audiomixer audiofx volume interleave \
  videoconvertscale videoconvert videoscale videorate videofilter deinterlace subenc opengl \
  pulseaudio alsa \
  isomp4 matroska avi flv mpegtsdemux mpegpsdemux asf ogg wavparse id3demux apetag icydemux subparse \
  audioparsers videoparsersbad \
  libav vpx aom dav1d opus vorbis flac mpg123; do
  if [ -f "$from/libgst$plugin.so" ]; then cp -L "$from/libgst$plugin.so" "$to/"; fi
done

for plugin in coreelements playback app autodetect isomp4 matroska libav vpx opus; do
  [ -f "$to/libgst$plugin.so" ] || { echo "GStreamer plugin missing: $plugin" >&2; exit 1; }
done
echo "$to"
