import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import semver from "semver";

import {
  formatProgramVersion,
  packageVersionFromRelease,
} from "../../src/shared/src/programVersion.ts";

const repository = "CateDesu/Nyastra-Mod-Manager";
const extensions = ["zip", "AppImage", "deb"];

function buildFile(name) {
  const match = /^nyastra-(.+)-linux-(x64|arm64|armv7l)\.(zip|AppImage|deb)(\.blockmap)?$/.exec(
    name,
  );
  if (!match || !semver.valid(packageVersionFromRelease(match[1]))) return undefined;
  return {
    version: packageVersionFromRelease(match[1]),
    arch: match[2],
    extension: match[3],
    blockmap: !!match[4],
  };
}

export async function pruneLocalBuilds(directory, version, arch) {
  if (!semver.valid(version)) throw new Error("Invalid replacement version");
  for (const extension of extensions) {
    try {
      const info = await lstat(
        path.join(directory, `nyastra-${formatProgramVersion(version)}-linux-${arch}.${extension}`),
      );
      if (!info.isFile() || info.size === 0) return 0;
    } catch (error) {
      if (error.code === "ENOENT") return 0;
      throw error;
    }
  }
  const obsolete = [];
  for (const name of await readdir(directory)) {
    const build = buildFile(name);
    if (!build || build.arch !== arch || semver.compareBuild(build.version, version) >= 0) continue;
    const filename = path.join(directory, name);
    const info = await lstat(filename);
    if (info.isFile() || info.isSymbolicLink()) obsolete.push(filename);
  }
  for (const filename of obsolete) await unlink(filename);
  return obsolete.length;
}

function positiveId(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid GitHub identifier");
  return value;
}

export function githubRequest(token, origin = "https://api.github.com") {
  if (!token) throw new Error("GITHUB_TOKEN is required");
  return async (endpoint, method = "GET") => {
    if (!endpoint.startsWith("/") || endpoint.startsWith("//")) throw new Error("Invalid API path");
    const response = await fetch(`${origin}/repos/${repository}${endpoint}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "Nyastra-Mod-Manager",
        "X-GitHub-Api-Version": "2026-03-10",
      },
    });
    if (method === "DELETE" && (response.status === 204 || response.status === 404)) return;
    if (!response.ok) throw new Error(`GitHub ${method} ${endpoint}: HTTP ${response.status}`);
    return response.json();
  };
}

async function pages(request, endpoint, field) {
  const all = [];
  for (let page = 1; ; page++) {
    const result = await request(`${endpoint}?per_page=100&page=${page}`);
    const batch = field ? result?.[field] : result;
    if (!Array.isArray(batch)) throw new Error("Invalid GitHub list response");
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

async function releasePlan(request, releaseId) {
  const releases = await pages(request, "/releases");
  const candidates = [];
  for (const release of releases) {
    positiveId(release.id);
    if (typeof release.draft !== "boolean" || typeof release.prerelease !== "boolean")
      throw new Error("Invalid release state");
    const version = packageVersionFromRelease(release.tag_name);
    if (release.draft || !semver.valid(version)) continue;
    const channel = release.prerelease || semver.prerelease(version) ? "preview" : "stable";
    const assets = await pages(request, `/releases/${release.id}/assets`);
    const builds = [];
    for (const asset of assets) {
      positiveId(asset.id);
      if (typeof asset.name !== "string" || !Number.isSafeInteger(asset.size) || asset.size < 0)
        throw new Error("Invalid release asset");
      const build = buildFile(asset.name);
      if (build && semver.compareBuild(build.version, version) === 0)
        builds.push({ ...build, asset });
    }
    candidates.push({ release, version, channel, builds });
  }
  const retained = new Map();
  const incomplete =
    "Published release needs uploaded ZIP, AppImage and Debian builds before cleanup";
  if (releaseId && !candidates.some(({ release }) => release.id === releaseId))
    throw new Error(incomplete);
  const newestFirst = candidates.toSorted((a, b) => semver.compareBuild(b.version, a.version));
  for (const candidate of newestFirst) {
    const { channel, builds, release } = candidate;
    const arches = new Set(builds.map((build) => build.arch));
    // Older releases may have already lost some or all of their superseded assets.
    if (
      arches.size === 0 &&
      (release.id === releaseId ||
        ![...retained.values()].some((other) => other.channel === channel))
    ) {
      throw new Error(incomplete);
    }
    for (const arch of arches) {
      const key = `${channel}/${arch}`;
      const files = builds.filter((build) => build.arch === arch);
      if (files.some(({ asset }) => asset.state !== "uploaded" || asset.size === 0))
        throw new Error(incomplete);
      if (retained.has(key) && release.id !== releaseId) continue;
      if (
        !extensions.every((extension) =>
          files.some((build) => build.extension === extension && !build.blockmap),
        )
      ) {
        throw new Error(incomplete);
      }
      if (!retained.has(key)) retained.set(key, candidate);
    }
  }
  return candidates.flatMap((candidate) =>
    candidate.builds
      .filter((build) => {
        const replacement = retained.get(`${candidate.channel}/${build.arch}`);
        return replacement && semver.compareBuild(candidate.version, replacement.version) < 0;
      })
      .map((build) => `/releases/assets/${build.asset.id}`),
  );
}

async function artifactPlan(request) {
  const artifacts = await pages(request, "/actions/artifacts", "artifacts");
  const builds = artifacts.filter((artifact) => artifact.name === "nyastra-linux-preview");
  for (const artifact of builds) {
    positiveId(artifact.id);
    positiveId(artifact.workflow_run?.id);
    if (
      !Number.isFinite(Date.parse(artifact.created_at)) ||
      typeof artifact.expired !== "boolean" ||
      !Number.isSafeInteger(artifact.size_in_bytes) ||
      artifact.size_in_bytes < 0
    )
      throw new Error("Invalid build artifact");
  }
  builds.sort(
    (left, right) =>
      Date.parse(right.created_at) - Date.parse(left.created_at) || right.id - left.id,
  );
  const runs = new Map();
  const obsolete = [];
  let replacement;
  for (const artifact of builds) {
    const { id, head_branch } = artifact.workflow_run;
    if (head_branch !== "main") continue;
    if (!replacement && (artifact.expired || artifact.size_in_bytes === 0)) continue;
    if (!runs.has(id)) runs.set(id, await request(`/actions/runs/${id}`));
    const run = runs.get(id);
    if (typeof run?.head_branch !== "string" || typeof run.path !== "string")
      throw new Error("Invalid workflow run metadata");
    if (run.head_branch !== "main" || run.path !== ".github/workflows/package-linux.yml") continue;
    if (replacement) {
      if (artifact.id !== replacement.id) obsolete.push(`/actions/artifacts/${artifact.id}`);
    } else if (run.status === "completed" && run.conclusion === "success") {
      replacement = artifact;
    }
  }
  return obsolete;
}

export async function cleanupGithubBuilds(request, { artifactsOnly = false, releaseId } = {}) {
  if (releaseId !== undefined) positiveId(releaseId);
  const releases = artifactsOnly ? [] : await releasePlan(request, releaseId);
  const artifacts = await artifactPlan(request);
  for (const endpoint of [...releases, ...artifacts]) await request(endpoint, "DELETE");
  return { releaseAssets: releases.length, artifacts: artifacts.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.env.GITHUB_REPOSITORY !== repository)
    throw new Error("Cleanup is restricted to the Nyastra repository");
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const result = await cleanupGithubBuilds(githubRequest(process.env.GITHUB_TOKEN), {
    artifactsOnly: process.env.GITHUB_EVENT_NAME === "workflow_run",
    releaseId: event.release?.id,
  });
  console.log(
    `Removed ${result.releaseAssets} old release assets and ${result.artifacts} old build artifacts`,
  );
}
