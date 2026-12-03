import { DEFAULT_SUITEAPP_ID, normalizeSuiteAppId } from "../net/endpoints";

export interface SuiteAppHistoryRegistry {
  getKnownSuiteApps(): Promise<readonly string[]>;
  addSuiteApps(ids: readonly string[]): Promise<void>;
}

export const noOpSuiteAppHistoryRegistry: SuiteAppHistoryRegistry = {
  getKnownSuiteApps: async () => [],
  addSuiteApps: async () => undefined
};

export function normalizeKnownSuiteApps(ids: readonly string[]): string[] {
  const normalized = new Set<string>();
  for (const id of ids) {
    try {
      const value = normalizeSuiteAppId(id);
      if (value !== DEFAULT_SUITEAPP_ID) normalized.add(value);
    } catch {
      // Ignore malformed values in the user-editable machine setting.
    }
  }
  return [...normalized];
}

export function parseKnownSuiteApps(value: string): string[] {
  return normalizeKnownSuiteApps(value.split(/[,，]/));
}
