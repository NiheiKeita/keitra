interface SecretPattern {
  name: string;
  /** If present, group 1 is kept and only the rest of the match is redacted (e.g. "password: ***"). */
  pattern: RegExp;
  keepPrefixGroup?: boolean;
}

const SECRET_PATTERNS: SecretPattern[] = [
  { name: "anthropic_api_key", pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "openai_api_key", pattern: /sk-(?:proj-)?[A-Za-z0-9]{20,}/g },
  { name: "github_token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: "aws_access_key_id", pattern: /AKIA[0-9A-Z]{16}/g },
  { name: "bearer_token", pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/gi },
  {
    name: "generic_kv_secret",
    pattern: /((?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*['"]?)[A-Za-z0-9\-_.]{8,}(['"]?)/gi,
    keepPrefixGroup: true,
  },
];

const REDACTED = "[REDACTED]";

/**
 * Redacts common secret shapes (API keys, bearer tokens, key=value secrets)
 * from text before it is written to a log file. This is a best-effort
 * denylist, not a guarantee — never log raw ACP transcripts if you can't
 * tolerate any leakage risk.
 */
export function maskSecrets(text: string): string {
  let result = text;
  for (const { pattern, keepPrefixGroup } of SECRET_PATTERNS) {
    result = result.replace(pattern, (match, ...groups) => {
      if (keepPrefixGroup) {
        const prefix = groups[0] as string;
        const suffix = (groups[1] as string) ?? "";
        return `${prefix}${REDACTED}${suffix}`;
      }
      return REDACTED;
    });
  }
  return result;
}
