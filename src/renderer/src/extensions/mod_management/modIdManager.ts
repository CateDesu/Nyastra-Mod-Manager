export function deriveModInstallName(archiveName: string, _info?: unknown): string {
  const safe = archiveName.replace(/[\\/\0]/g, (value) => `_${value.charCodeAt(0)}_`);
  const trimmed = safe.trim();
  if (trimmed === "") return "_mod";
  if (trimmed === "." || trimmed === "..") return safe.replace(/\./g, "_");
  return safe;
}

export default deriveModInstallName;
