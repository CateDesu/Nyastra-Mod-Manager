import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("Debian removal unregisters the installed target only on removal", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "nyastra-deb-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const link = path.join(directory, "nyastra-mod-manager");
  const target = "/opt/Nyastra's Mod Manager/nyastra-mod-manager";
  const control = process.env.DEB_CONTROL;
  const run = (script, action) => {
    const filename = control
      ? path.join(control, script)
      : new URL(
          script === "postinst" ? "./deb-after-install.sh" : "./deb-after-remove.sh",
          import.meta.url,
        );
    const source = readFileSync(filename, "utf8").replaceAll("/usr/bin/nyastra-mod-manager", link);
    const mocks = `
      update-alternatives() { printf '%s\\n' "$@"; }
      chmod() { :; }
      update-mime-database() { :; }
      update-desktop-database() { :; }
    `;
    return execFileSync("bash", ["-c", mocks + source, script, action], {
      encoding: "utf8",
    }).trim();
  };
  assert.equal(
    run("postinst", "configure"),
    ["--install", link, "nyastra-mod-manager", target, "100"].join("\n"),
  );
  symlinkSync(target, link);
  assert.equal(run("postrm", "upgrade"), "");
  assert.equal(readlinkSync(link), target);
  assert.equal(run("postrm", "remove"), ["--remove", "nyastra-mod-manager", target].join("\n"));
  assert.throws(() => readlinkSync(link), { code: "ENOENT" });
  symlinkSync("/another/program", link);
  assert.equal(run("postrm", "purge"), "");
  assert.equal(readlinkSync(link), "/another/program");
  rmSync(link);
  writeFileSync(link, "unrelated");
  assert.equal(run("postrm", "remove"), "");
  assert.equal(readFileSync(link, "utf8"), "unrelated");
  rmSync(link);
  symlinkSync("/etc/alternatives/nyastra-mod-manager", link);
  assert.equal(run("postrm", "remove"), ["--remove", "nyastra-mod-manager", target].join("\n"));
});
