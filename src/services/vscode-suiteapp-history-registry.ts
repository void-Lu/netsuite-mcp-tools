import * as vscode from "vscode";
import { SuiteAppHistoryRegistry, normalizeKnownSuiteApps, parseKnownSuiteApps } from "./suiteapp-history-registry";

const CONFIGURATION_SECTION = "netsuiteMcp";
const CONFIGURATION_KEY = "knownSuiteApps";

export class VsCodeSuiteAppHistoryRegistry implements SuiteAppHistoryRegistry {
  public async getKnownSuiteApps(): Promise<readonly string[]> {
    return parseKnownSuiteApps(this.globalValue());
  }

  public async addSuiteApps(ids: readonly string[]): Promise<void> {
    const incoming = normalizeKnownSuiteApps(ids);
    if (incoming.length === 0) return;
    const raw = this.globalValue();
    const next = normalizeKnownSuiteApps([...parseKnownSuiteApps(raw), ...incoming]);
    if (next.join(",") !== raw) {
      await vscode.workspace.getConfiguration(CONFIGURATION_SECTION).update(CONFIGURATION_KEY, next.join(","), vscode.ConfigurationTarget.Global);
    }
  }

  private globalValue(): string {
    return vscode.workspace.getConfiguration(CONFIGURATION_SECTION).inspect<string>(CONFIGURATION_KEY)?.globalValue ?? "";
  }
}
