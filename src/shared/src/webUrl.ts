export function parseWebUrl(raw: unknown): URL | null {
  const url = typeof raw === "string" ? URL.parse(raw) : null;
  return url?.protocol === "http:" || url?.protocol === "https:" ? url : null;
}
