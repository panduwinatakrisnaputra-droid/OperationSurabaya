export const VANGUARD_BASE = import.meta.env.BASE_URL.replace(/\/$/, '');

export function apiUrl(path: string): string {
  return `${VANGUARD_BASE}${path}`;
}
