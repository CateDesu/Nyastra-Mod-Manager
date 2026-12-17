# Nyastra's Mod Manager Linux testing preview

Version v1.08. This is an independent Linux-only Vortex fork.

Nyastra now keeps downloads, updates and collection installs tied to the
intended game and profile when you switch games. It checks archive identity
before reusing a file and waits for downloads to finish before installing.

This release also fixes Nexus links opening in the wrong Linux program and
keeps separate profiles working when several copies of Nyastra are open.

The preview bundles 7-Zip 26.06 and Electron 44.11.6 with Node.js 24.22.3.
The AppImage launcher keeps the current directory out of its default library
search path.

Source for these binaries:
https://github.com/CateDesu/Nyastra-Mod-Manager/tree/v2.9.8

Download the ZIP, extract it and run `./install.sh`. The user installer copies the
runtime to `~/.local/share/nyastra-mod-manager/app` and registers the menu entry
and Nexus Mods `nxm:` download links. No separate Node installation is needed.
AppImage and Debian packages are also provided as testing artifacts.

Both ZIP downloads contain the same v1.08 program. The ZIP named `2.9.8` keeps
update checks working in earlier `linux.3` installations. Earlier `linux.2`
installations need to install this release to receive update notifications.

To import an existing Linux profile, close both programs and run:
`./install.sh --import-profile /absolute/path/to/Vortex`
The import requires psmisc, refuses an existing Nyastra profile, rejects symlinks
and preserves the source. Archives and staging folders keep their original paths.
Sign in again after import. The new profile is `~/.config/NyastraModManager`.

This preview includes native archives and XML FOMOD installation, multiple Linux
Steam installations, Proton tool environment setup, game INI editing, filename
case compatibility and RE4 0.4.1 / Requiem 0.1.3 Linux extension adaptations.
Configure Fluffy using the Linux extension guide.

Locally tested on CachyOS x64. Native FOMOD requires glibc 2.38+ and libstdc++
providing GLIBCXX_3.4.32 and CXXABI_1.3.15. Legacy C# installers are unsupported.
Windows game tools still need Wine or Proton. Hardlink staging must share the
filesystem of the game or mod output. This does not claim validation of every
supported Vortex game or live gameplay.

Nexus Mods application registration is pending. Personal API keys are offered
for testing and registration review only. Integrated public sign-in needs
Nyastra's own approved application identifiers. The program checks for new Linux
releases automatically, with a switch and manual check in Settings. Installing
updates remains your choice. Nexus crash uploads and upstream analytics are
disabled. Use the Nyastra repository for support and releases.

License: GPL-3.0. See LICENSE.md, NOTICE.md and Dependency Report.md in the package.
Linux work reviewed from atabisz/Vortex is credited in NOTICE.md. The source tag
above identifies the exact modified source for this build.
