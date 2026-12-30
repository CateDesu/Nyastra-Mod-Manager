import type { Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rename, stat } from "node:fs/promises";
import * as path from "node:path";

import { getErrorCode } from "@vortex/shared";

import { ProcessCanceled } from "../../../util/CustomErrors";
import * as fs from "../../../util/fs";
import type { IMod } from "../types/IMod";

const entry = (file: string) =>
  lstat(file).catch((err) => {
    if (getErrorCode(err) !== "ENOENT") throw err;
    return undefined;
  });

async function assertOwner(file: string, owner: Stats | undefined) {
  const current = await entry(file);
  if (current?.dev !== owner?.dev || current?.ino !== owner?.ino) {
    throw new ProcessCanceled("Installation folder changed during installation: " + file);
  }
}

export function stagingKey(game: string, folder: string) {
  return JSON.stringify([
    game,
    path
      .normalize(folder.replace(/\\/g, "/"))
      .replace(/[\\/]$/, "")
      .normalize()
      .toLowerCase(),
  ]);
}

export function sharedStagingFolder(game: string, mods: Record<string, IMod>, id: string) {
  const key = stagingKey(game, mods[id]?.installationPath || id);
  return Object.entries(mods).some(
    ([other, mod]) => other !== id && stagingKey(game, mod?.installationPath || other) === key,
  );
}

export async function removalFolderOwners(
  root: string,
  game: string,
  mods: Record<string, IMod>,
  ids: string[],
) {
  const owners = new Map<string, string>();
  const selected = new Set(ids);
  const physicalRoot = await realpath(root).catch((err) => {
    if (getErrorCode(err) !== "ENOENT") throw err;
    return undefined;
  });
  const seen = new Map<string, string>();
  const claim = (key: string, id: string) => {
    const other = seen.get(key);
    if (other !== undefined && (selected.has(other) || selected.has(id)))
      throw new ProcessCanceled("The mod installation folder is shared: " + id);
    seen.set(key, id);
  };
  await Promise.all(
    Object.entries(mods).map(async ([id, mod]) => {
      const folder = mod?.installationPath || id;
      claim(stagingKey(game, folder), id);
      const file = path.resolve(root, folder);
      const relative = path.relative(root, file);
      if (!relative || relative.split(path.sep)[0] === ".." || path.isAbsolute(relative))
        throw new ProcessCanceled("Invalid installation folder: " + folder);
      const item = await entry(file);
      if (!item) return;
      const target = await realpath(file);
      if (!physicalRoot || path.dirname(target) !== physicalRoot)
        throw new ProcessCanceled("The installation folder is outside staging: " + folder);
      const directory = item.isSymbolicLink() ? await stat(target) : item;
      if (!directory.isDirectory())
        throw new ProcessCanceled("Invalid installation folder: " + folder);
      const key = JSON.stringify([directory.dev, directory.ino]);
      claim(key, id);
      if (selected.has(id)) owners.set(id, key);
    }),
  );
  return owners;
}

const replacingFolders = new Set<string>();

export function replacingFolder(root: string, folder: string) {
  return replacingFolders.has(path.resolve(root, folder));
}

export class StagingReservations {
  private readonly pending = new Map<string, Promise<void>>();

  public async acquire(key: string) {
    const previous = this.pending.get(key);
    let release: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pending.set(key, done);
    await previous;
    return () => {
      if (this.pending.get(key) === done) this.pending.delete(key);
      release();
    };
  }
}

export class InstallStaging {
  private workspace: string;
  private workspaceOwner: Stats;
  private original?: Stats;
  private prepared?: Stats;
  private backedUp = false;
  private published = false;
  public readonly destination: string;
  public payload: string;
  public extraction: string;

  constructor(
    private root: string,
    folder: string,
    private replacing: boolean,
  ) {
    this.destination = path.resolve(root, folder);
    if (!folder || /[\\/\0]/.test(folder) || path.dirname(this.destination) !== root) {
      throw new ProcessCanceled("Invalid mod installation identifier: " + folder);
    }
  }

  public async prepare() {
    await mkdir(this.root, { recursive: true });
    this.original = await entry(this.destination);
    if (this.original && (!this.replacing || !this.original.isDirectory())) {
      throw new ProcessCanceled("Installation folder is already in use: " + this.destination);
    }
    this.workspace = await mkdtemp(path.join(this.root, "__vortex_install-"));
    this.workspaceOwner = await lstat(this.workspace);
    this.extraction = path.join(this.workspace, "archive.installing");
    this.payload = this.replacing ? path.join(this.workspace, "payload") : this.destination;
    await mkdir(this.payload);
    this.prepared = await lstat(this.payload);
  }

  public async cleanupExtraction() {
    await assertOwner(this.workspace, this.workspaceOwner);
    await fs.removeAsync(this.extraction);
  }

  public async commit(check: () => void) {
    await assertOwner(this.payload, this.prepared);
    check();
    if (!this.replacing) return;
    await assertOwner(this.destination, this.original);
    check();
    replacingFolders.add(this.destination);
    if (this.original) {
      await rename(this.destination, path.join(this.workspace, "previous"));
      this.backedUp = true;
    }
    check();
    await rename(this.payload, this.destination);
    this.published = true;
  }

  public async rollback() {
    if (!this.prepared) return;
    if (!this.replacing || this.published) {
      await assertOwner(this.destination, this.prepared);
      await fs.removeAsync(this.destination);
    }
    if (this.backedUp) {
      await assertOwner(this.destination, undefined);
      await rename(path.join(this.workspace, "previous"), this.destination);
      this.backedUp = false;
    }
  }

  public async cleanup(success: boolean) {
    if (this.replacing) replacingFolders.delete(this.destination);
    // Keep the backup if restoring it failed.
    if (!this.workspaceOwner || (!success && this.backedUp)) return;
    await assertOwner(this.workspace, this.workspaceOwner);
    await fs.removeAsync(this.workspace);
  }
}
