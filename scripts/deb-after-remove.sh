#!/bin/bash
set -e

case "$1" in
    remove|purge) ;;
    *) exit 0 ;;
esac

target="/opt/Nyastra's Mod Manager/nyastra-mod-manager"
link=/usr/bin/nyastra-mod-manager

if [ -L "$link" ]; then
    case "$(readlink "$link")" in
        "$target"|/etc/alternatives/nyastra-mod-manager) ;;
        *) exit 0 ;;
    esac
elif [ -e "$link" ]; then
    exit 0
fi

if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove nyastra-mod-manager "$target"
fi
if [ -L "$link" ] && [ "$(readlink "$link")" = "$target" ]; then
    rm -f "$link"
fi
