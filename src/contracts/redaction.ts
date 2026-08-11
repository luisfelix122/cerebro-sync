export const REDACTION_MARKER = "[REDACTED]";
const SENSITIVE_PATTERNS = [
  /\bauthorization\s*:\s*[^\s,;]+(?:\s+(?!authorization\b)[^\s,;]+)?/gi,
  /\btoken\s*:\s*[^\s,;]+/gi,
  /\b(?:access[_-]?token|device[_-]?code|authorization[_-]?code|user[_-]?code)\s*(?:=|:)\s*["']?[^\s,;&"'}]+["']?/gi,
  /["'](?:access[_-]?token|device[_-]?code|authorization[_-]?code|user[_-]?code)["']\s*:\s*["'][^"']*["']/gi,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/gi,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/gi,
  /\btoken=[^\s&]+/gi,
];

export function redactSensitiveText(value: string): string {
  return SENSITIVE_PATTERNS.reduce((redacted, pattern) => redacted.replace(pattern, REDACTION_MARKER), value);
}