#!/bin/sh
unset ELECTRON_RUN_AS_NODE NODE_OPTIONS
case "${1-}" in
  [nN][xX][mM]:*) set -- --download "$@" ;;
esac
exec zypak-wrapper /app/main/vortex "$@"
