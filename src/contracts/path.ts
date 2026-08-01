const DRIVE_PREFIX = /^[a-zA-Z]:/;
const PROTECTED_PREFIXES = [".cerebro-sync/", ".obsidian/plugins/cerebro-sync/"];

export function normalizeVaultPath(path: string): string {
  if (typeof path !== "string" || path.length === 0) {
    throw new Error("Vault path must be non-empty.");
  }

  const normalized = path.replaceAll("\\", "/");
  if (normalized.startsWith("/") || DRIVE_PREFIX.test(normalized)) {
    throw new Error("Vault path must be relative.");
  }

  const segments = normalized.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new Error("Vault path contains unsafe segments.");
  }

  return segments.join("/");
}

export function isProtectedPath(path: string): boolean {
  const folded = normalizeVaultPath(path).toLocaleLowerCase("en-US");
  return PROTECTED_PREFIXES.some((prefix) => folded === prefix.slice(0, -1) || folded.startsWith(prefix));
}

export function canonicalVaultPathKey(path: string): string {
  return normalizeVaultPath(path).normalize("NFC").toLocaleLowerCase("en-US");
}
