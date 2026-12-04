import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputBox } from "vscode";
import { EnvironmentStore } from "../config/environment-store";
import { OAuthClient } from "../net/oauth-client";
import { HealthCheckService } from "../services/health-check";
import { PortManager } from "../services/port-manager";
import { ProfileManager } from "../services/profile-manager";
import { RedactedLogger } from "../services/redacted-logger";
import { McpProxy } from "../transport/mcp-proxy";
import { runCreateEnvironmentWizard } from "../ui/environment-flows";

const vscodeWindow = vi.hoisted(() => ({
  createInputBox: vi.fn(),
  showInformationMessage: vi.fn(),
  showInputBox: vi.fn(),
  showQuickPick: vi.fn()
}));

vi.mock("vscode", () => ({ ThemeIcon: class {}, window: vscodeWindow }));

const roots: string[] = [];

beforeEach(() => { vi.resetAllMocks(); });
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("environment creation wizard", () => {
  it("keeps invalid Client ID input open and saves a valid ID on Enter even when hide fires immediately", async () => {
    const { store, manager } = await workspace();
    const { input, accept } = clientIdInput();
    vscodeWindow.showInputBox.mockResolvedValueOnce("1234567_SB1");
    vscodeWindow.showQuickPick
      .mockResolvedValueOnce({ label: "沙盒（sandbox）", value: "sandbox" })
      .mockResolvedValueOnce(undefined);
    const refreshStatus = vi.fn(async () => {});

    const wizard = runCreateEnvironmentWizard(manager, refreshStatus);
    await vi.waitFor(() => expect(input.show).toHaveBeenCalledOnce());

    // Accept directly so the test exercises validation even without a change event.
    input.value = "Bearer invalid";
    accept();
    expect(input.validationMessage).toBeTruthy();
    expect(input.hide).not.toHaveBeenCalled();
    expect(refreshStatus).not.toHaveBeenCalled();

    input.value = "  test-client-id  ";
    accept();
    await wizard;

    expect((await store.reload()).environments["1234567-sb1"]).toMatchObject({
      environmentType: "sandbox",
      profiles: [{ clientId: "test-client-id", status: "registered" }]
    });
    expect(refreshStatus).toHaveBeenCalledOnce();
    expect(input.hide).toHaveBeenCalledOnce();
    expect(input.dispose).toHaveBeenCalledOnce();
  });

  it("offers only sandbox without waiting for the existing-production notice to close", async () => {
    const { store, manager } = await workspace();
    await store.createEnvironment({ accountId: "1234567", environmentType: "production" });
    vscodeWindow.showInputBox.mockResolvedValueOnce("7654321");
    vscodeWindow.showInformationMessage.mockReturnValueOnce(new Promise<undefined>(() => {}));
    vscodeWindow.showQuickPick.mockResolvedValueOnce(undefined);

    const wizard = runCreateEnvironmentWizard(manager, vi.fn());
    await vi.waitFor(() => expect(vscodeWindow.showQuickPick).toHaveBeenCalledWith(
      [expect.objectContaining({ value: "sandbox" })],
      expect.objectContaining({ placeHolder: expect.stringContaining("仅可新增 sandbox") })
    ));
    await wizard;

    expect(vscodeWindow.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("1234567"));
  });
});

function clientIdInput() {
  const events = new EventEmitter();
  const initial: Pick<InputBox, "value" | "validationMessage"> = { value: "", validationMessage: undefined };
  const input = {
    ...initial,
    onDidAccept: (listener: () => void) => events.on("accept", listener),
    onDidHide: (listener: () => void) => events.on("hide", listener),
    onDidChangeValue: vi.fn(),
    onDidTriggerButton: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(() => { events.emit("hide"); }),
    dispose: vi.fn()
  };
  vscodeWindow.createInputBox.mockReturnValue(input);
  return { input, accept: () => events.emit("accept") };
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "netsuite-environment-flows-"));
  roots.push(root);
  const store = new EnvironmentStore(root);
  const oauth = new OAuthClient();
  const ports = new PortManager(store, undefined, () => 54021, async () => true);
  const proxy = new McpProxy(oauth, async () => undefined, new RedactedLogger(root));
  return { store, manager: new ProfileManager(store, oauth, new HealthCheckService(oauth), ports, proxy) };
}
