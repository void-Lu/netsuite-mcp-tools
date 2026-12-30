import { afterEach, expect, it, vi } from "vitest";
import { Control, Offline, Status } from "../control";
import { EnvironmentStore } from "../config/environment-store";
import { activate, deactivate } from "../extension";
import type { registerCommands } from "../ui/commands";

const ui = vi.hoisted(() => ({
  bar: { show: vi.fn(), text: "" },
  warn: vi.fn(),
  register: vi.fn<typeof registerCommands>()
}));
vi.mock("../ui/commands", () => ({ registerCommands: ui.register }));
vi.mock("vscode", () => ({
  env: {}, StatusBarAlignment: { Left: 0 },
  window: { createStatusBarItem: () => ui.bar, showWarningMessage: ui.warn },
  workspace: {
    isTrusted: true, workspaceFolders: [{ uri: { scheme: "file", fsPath: process.cwd() } }],
    getConfiguration: () => ({ inspect: () => undefined })
  }
}));

afterEach(() => {
  deactivate();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function setup() {
  const ensure = vi.spyOn(Control.prototype, "ensure").mockResolvedValue();
  const status: Status = { pid: 3, state: "connected", active: "a", profiles: [], listening: true };
  vi.spyOn(Control.prototype, "status").mockResolvedValue(status);
  const request = vi.spyOn(Control.prototype, "request").mockResolvedValue(undefined);
  const subscribe = vi.spyOn(Control.prototype, "subscribe").mockReturnValue({ dispose: vi.fn() });
  await activate({ subscriptions: [], workspaceState: { get: vi.fn() } } as never);
  const [, manager, , , , , recover] = ui.register.mock.calls[0];
  return { ensure, status, request, manager, recover, change: subscribe.mock.calls[0][0] };
}

it.skipIf(process.platform !== "win32")("binds the cancel menu to the displayed authorization", async () => {
  const { status, change, request } = await setup();
  change({ ...status, state: "authorizing", authorizationId: "first" });
  const menu = await ui.register.mock.calls[0][5]();
  if (menu.kind !== "authorizing") throw new Error("Missing authorization menu");
  change({ ...status, state: "authorizing", authorizationId: "next" });
  await menu.cancel();
  expect(request).toHaveBeenCalledWith("cancelAuthorization", "first");
});

it.skipIf(process.platform !== "win32")("explains how to upgrade a daemon without cancellation support", async () => {
  const { status, change, request } = await setup();
  change({ ...status, state: "authorizing" });
  const menu = await ui.register.mock.calls[0][5]();
  if (menu.kind !== "authorizing") throw new Error("Missing authorization menu");
  await expect(menu.cancel()).rejects.toThrow("升级并重启");
  expect(request).not.toHaveBeenCalledWith("cancelAuthorization", undefined);
});

it.skipIf(process.platform !== "win32")("disconnect stays offline, retry attaches and switching uses fresh state", async () => {
  const { ensure, request, manager, recover } = await setup();
  request.mockRejectedValueOnce(new Offline());
  await manager.disconnect();
  expect(ensure).not.toHaveBeenCalled();
  await manager.connectOrSwitch("b");
  expect(request).toHaveBeenLastCalledWith("switch", "b");
  ensure.mockClear();
  await recover!();
  expect(ensure).toHaveBeenCalledOnce();
});

it.skipIf(process.platform !== "win32")("coalesces imports, suppresses repeated warnings and discards late offline renders", async () => {
  const { status, change, request } = await setup();
  let release!: () => void;
  vi.spyOn(EnvironmentStore.prototype, "reload").mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ environments: {} } as never);
  }));
  change(undefined, new Offline());
  request.mockRejectedValueOnce(new Error("unavailable"));
  const fresh: Status = { ...status, state: "authorizing" };
  change(fresh);
  change(fresh);
  await vi.waitFor(() => expect(ui.warn).toHaveBeenCalledOnce());
  change(fresh);
  release();
  await new Promise(resolve => setImmediate(resolve));
  expect(request).toHaveBeenCalledOnce();
  expect(ui.warn).toHaveBeenCalledOnce();
  expect(ui.bar.text).toContain("授权中");
});
