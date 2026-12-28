export interface SecretFinding {
  location: string;
  kind: string;
  label: string;
  sha256: string;
}

export function maskLocalUrls(text: string): string;
export function scanTextForSecrets(text: string, place: string | null, allowHashes?: Set<string>): SecretFinding[];
