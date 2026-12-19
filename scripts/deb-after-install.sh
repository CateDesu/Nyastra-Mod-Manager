#!/bin/bash
# electron-builder's default script single-quotes the install path, which breaks on the apostrophe.
# Avoid dollar-brace macros here because electron-builder expands them.

app="/opt/Nyastra's Mod Manager"
link=/usr/bin/nyastra-mod-manager

if type update-alternatives >/dev/null 2>&1; then
    # Remove a previous link that doesn't use update-alternatives
    if [ -L "$link" ] && [ -e "$link" ] && [ "$(readlink "$link")" != /etc/alternatives/nyastra-mod-manager ]; then
        rm -f "$link"
    fi
    update-alternatives --install "$link" nyastra-mod-manager "$app/nyastra-mod-manager" 100 || ln -sf "$app/nyastra-mod-manager" "$link"
else
    ln -sf "$app/nyastra-mod-manager" "$link"
fi

# Electron needs the setuid sandbox helper where unprivileged user namespaces are restricted
if ! chmod 4755 "/opt/Nyastra's Mod Manager/chrome-sandbox"; then
    echo "Warning: failed to set setuid permissions on /opt/Nyastra's Mod Manager/chrome-sandbox" >&2
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi
