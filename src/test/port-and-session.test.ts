import { createServer, Server } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnvironmentStore } from "../config/environment-store";
import { McpConfigWriter } from "../config/mcp-config-writer";
import { buildNetSuiteEndpoints } from "../net/endpoints";
import { NetSuiteMcpError } from "../domain/types";
import { OAuthClient, parsePersistedToken, serializePersistedToken, TokenSecretStore } from "../net/oauth-client";
import { HealthCheckService } from "../services/health-check";
import { PortManager } from "../services/port-manager";
import { ProfileManager } from "../services/profile-manager";
import { RedactedLogger } from "../services/redacted-logger";
import { AllocatedPortRegistry, parseAllocatedPorts } from "../services/allocated-port-registry";
import { McpProxy } from "../transport/mcp-proxy";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("workspace port and OAuth-session isolation", () => {
  it("checks Custom Tools targets before saving and invalidates proxy routes", async () => {
    const store = new EnvironmentStore(await workspace("custom-tools"));
    const created = await verifiedProfile(store);
    await store.addSuiteApps(["com.acme.tools"]);
    const proxy = fakeProxy();
    const healthCheck = {
      verifyTargets: vi.fn(async (_profile, _endpoints, targets: readonly { id: string }[]) => targets.map((target) => ({ targetId: target.id, ok: true, toolCount: 2, toolNames: ["one", "two"] })))
    } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, fakeOAuth(), healthCheck, fakePortManager(), proxy as unknown as McpProxy);

    const result = await manager.switchToAllTools(created.profile.id);

    expect(result.config).toEqual({ toolsMode: "all", suiteApps: ["com.netsuite.mcpstandardtools", "com.acme.tools"] });
    expect(healthCheck.verifyTargets).toHaveBeenCalledWith(expect.objectContaining({ id: created.profile.id }), expect.anything(), [
      expect.objectContaining({ kind: "all", id: "all" })
    ]);
    expect(proxy.invalidateToolsConfig).toHaveBeenCalledWith(created.profile.id);
  });

  it("leaves environment.json unchanged when adding SuiteApps fails its health check", async () => {
    const store = new EnvironmentStore(await workspace("custom-tools-failure"));
    const created = await verifiedProfile(store);
    const original = await readFile(store.paths.environmentFile, "utf8");
    const healthCheck = { verifyTargets: vi.fn(async () => { throw new Error("unavailable"); }) } as unknown as HealthCheckService;
    const history = { getKnownSuiteApps: vi.fn(async () => []), addSuiteApps: vi.fn(async () => undefined) };
    const manager = new ProfileManager(store, fakeOAuth(), healthCheck, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, history);

    await expect(manager.addSuiteApps(created.profile.id, "com.acme.tools")).rejects.toThrow("unavailable");
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(original);
    expect(history.addSuiteApps).not.toHaveBeenCalled();
  });

  it("checks only newly added SuiteApps, reports duplicates, and removes without probing", async () => {
    const store = new EnvironmentStore(await workspace("custom-tools-more"));
    const created = await verifiedProfile(store);
    const proxy = fakeProxy();
    const verifyTargets = vi.fn(async () => [
        { targetId: "com.acme.tools", ok: true, toolCount: 2, toolNames: ["same", "same"] }
      ]);
    const healthCheck = { verifyTargets } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, fakeOAuth(), healthCheck, fakePortManager(), proxy as unknown as McpProxy);

    const added = await manager.addSuiteApps(created.profile.id, "com.acme.tools");
    expect(added.added).toEqual(["com.acme.tools"]);
    expect(added.duplicateToolNames).toEqual(["same"]);
    expect(healthCheck.verifyTargets).toHaveBeenCalledWith(expect.anything(), expect.anything(), [
      expect.objectContaining({ id: "com.acme.tools" })
    ]);

    verifyTargets.mockClear();
    const removed = await manager.removeSuiteApps(created.profile.id, ["com.netsuite.mcpstandardtools", "com.acme.tools"]);
    expect(removed.config.suiteApps).toEqual([]);
    expect(verifyTargets).not.toHaveBeenCalled();
    expect(proxy.invalidateToolsConfig).toHaveBeenCalledWith(created.profile.id);
  });

  it("merges candidate history in order and never writes machine history into environment.json", async () => {
    const store = new EnvironmentStore(await workspace("suiteapp-history-isolation"));
    const created = await verifiedProfile(store);
    await store.addSuiteApps(["com.project.used"]);
    const historyWrites: string[][] = [];
    const history = {
      getKnownSuiteApps: vi.fn(async () => ["com.machine.other", "com.project.used"]),
      addSuiteApps: vi.fn(async (ids: readonly string[]) => { historyWrites.push([...ids]); })
    };
    const healthCheck = { verifyTargets: vi.fn(async () => [{ targetId: "com.new.tools", ok: true, toolCount: 1, toolNames: ["new"] }]) } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, fakeOAuth(), healthCheck, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, history);

    const reload = vi.spyOn(store, "reload");
    const candidates = await manager.listSuiteAppCandidates();
    expect(reload).toHaveBeenCalledOnce();
    expect(candidates.toolsMode).toBe("suiteapps");
    expect(candidates.candidates.map(({ id }) => id)).toEqual(["com.netsuite.mcpstandardtools", "com.project.used", "com.machine.other"]);
    expect(candidates.candidates[0]).toMatchObject({ id: "com.netsuite.mcpstandardtools", isDefault: true, inSuiteApps: true, sources: ["preset"] });
    expect(candidates.candidates[2]).toMatchObject({ isDefault: false, sources: ["machine"] });
    await store.setToolsModeAll();
    const allCandidates = await manager.listSuiteAppCandidates();
    expect(allCandidates.toolsMode).toBe("all");
    expect(allCandidates.candidates[0]).toMatchObject({ id: "com.netsuite.mcpstandardtools", isDefault: true, sources: ["preset"] });
    expect(await store.getKnownSuiteApps()).toEqual(["com.project.used"]);

    await manager.addSuiteApps(created.profile.id, ["com.new.tools"]);
    expect(historyWrites).toEqual([["com.new.tools"]]);
    expect(await store.getKnownSuiteApps()).toEqual(["com.project.used", "com.new.tools"]);
  });

  it("previews all tools without persisting or invalidating routes", async () => {
    const store = new EnvironmentStore(await workspace("all-preview"));
    const created = await verifiedProfile(store);
    const before = await readFile(store.paths.environmentFile, "utf8");
    const proxy = fakeProxy();
    const healthCheck = {
      listTargetTools: vi.fn(async () => [
        { name: "ns_record", category: "standard" as const },
        { name: "custom_tool", description: "first description", category: "custom" as const },
        { name: "custom_tool", category: "custom" as const }
      ])
    } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, fakeOAuth(), healthCheck, fakePortManager(), proxy as unknown as McpProxy);

    await expect(manager.previewAllTools(created.profile.id)).resolves.toEqual({
      currentToolsMode: "suiteapps",
      customTools: [{ name: "custom_tool", description: "first description", category: "custom" }],
      standardTools: [{ name: "ns_record", category: "standard" }],
      accountId: "1234567-sb1",
      totalCount: 2
    });
    expect(healthCheck.listTargetTools).toHaveBeenCalledOnce();
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(before);
    expect(proxy.invalidateToolsConfig).not.toHaveBeenCalled();
  });

  it("keeps environment changes when best-effort machine history writes fail", async () => {
    const store = new EnvironmentStore(await workspace("suiteapp-history-best-effort"));
    const created = await verifiedProfile(store);
    await store.addSuiteApps(["com.old.tools"]);
    const history = { getKnownSuiteApps: vi.fn(async () => []), addSuiteApps: vi.fn(async () => { throw new Error("settings unavailable"); }) };
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, history);

    await expect(manager.removeSuiteApps(created.profile.id, ["com.old.tools"])).resolves.toMatchObject({ removed: ["com.old.tools"] });
    expect(await store.getKnownSuiteApps()).toEqual(["com.old.tools"]);
    expect(history.addSuiteApps).toHaveBeenCalledWith(["com.old.tools"]);
  });

  it("resets all tools mode to the standard SuiteApp after a successful probe", async () => {
    const store = new EnvironmentStore(await workspace("custom-tools-reset"));
    const created = await verifiedProfile(store);
    await store.addSuiteApps(["com.old.tools"]);
    await store.setToolsModeAll();
    const healthCheck = {
      verifyTargets: vi.fn(async () => [{ targetId: "com.netsuite.mcpstandardtools", ok: true, toolCount: 3 }])
    } as unknown as HealthCheckService;
    const proxy = fakeProxy();
    const history = { getKnownSuiteApps: vi.fn(async () => []), addSuiteApps: vi.fn(async () => undefined) };
    const manager = new ProfileManager(store, fakeOAuth(), healthCheck, fakePortManager(), proxy as unknown as McpProxy, undefined, history);

    const result = await manager.resetToolsConfig(created.profile.id);
    expect(result.config).toEqual({ toolsMode: "suiteapps", suiteApps: ["com.netsuite.mcpstandardtools"] });
    expect(history.addSuiteApps).toHaveBeenCalledWith(["com.old.tools"]);
    expect(healthCheck.verifyTargets).toHaveBeenCalledOnce();
    expect(proxy.invalidateToolsConfig).toHaveBeenCalledWith(created.profile.id);
  });

  it("does not save the default SuiteApp in machine history when resetting", async () => {
    const store = new EnvironmentStore(await workspace("custom-tools-reset-default-only"));
    const created = await verifiedProfile(store);
    await store.setToolsModeAll();
    const history = { getKnownSuiteApps: vi.fn(async () => []), addSuiteApps: vi.fn(async () => undefined) };
    const healthCheck = { verifyTargets: vi.fn(async () => [{ targetId: "all", ok: true, toolCount: 1 }]) } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, fakeOAuth(), healthCheck, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, history);
    await manager.resetToolsConfig(created.profile.id);
    expect(history.addSuiteApps).not.toHaveBeenCalled();
  });

  it("allocates different ports to concurrently listening workspaces", async () => {
    const first = new PortManager(new EnvironmentStore(await workspace("one")));
    const second = new PortManager(new EnvironmentStore(await workspace("two")));
    const firstPort = await first.getOrAllocate();
    await listen(firstPort);
    const secondPort = await second.getOrAllocate();
    await listen(secondPort);
    expect(secondPort).not.toBe(firstPort);
  });

  it("selects an initial high port outside both shared and user allocation indexes", async () => {
    const store = new EnvironmentStore(await workspace("excluded"));
    await store.addAllocatedPort(49153);
    const registry = fakeRegistry([49152]);
    const candidates = [49152, 49153, 49154];
    const manager = new PortManager(store, registry, () => candidates.shift() ?? 49154, async (port) => port === 49154);

    await expect(manager.getOrAllocate()).resolves.toBe(49154);
    expect((await store.getState()).listener.port).toBe(49154);
    expect(registry.mergeAllocatedPorts).toHaveBeenCalledWith(expect.arrayContaining([49152, 49153]));
  });

  it("propagates successful ports from the user index into environment.json without reserving an untested current listener", async () => {
    const store = new EnvironmentStore(await workspace("sync"));
    await store.setListenerPort(53123);
    const registry = fakeRegistry([49152, 53123]);
    const manager = new PortManager(store, registry);

    await manager.synchronizeAllocatedPorts();

    expect((await store.getState()).allocatedPorts).toEqual([49152]);
    expect(registry.mergeAllocatedPorts).toHaveBeenCalledWith([49152]);
  });

  it("auto-allocates a new port when the persisted listener port is occupied", async () => {
    const store = new EnvironmentStore(await workspace("fixed"));
    await store.setListenerPort(53123);
    const manager = new PortManager(store, fakeRegistry(), () => 49152, async (port) => port !== 53123);

    const port = await manager.getOrAllocate();
    expect(port).toBe(49152);
    expect((await store.getState()).listener.port).toBe(49152);
  });

  it("excludes the occupied listener port when auto-allocating a replacement", async () => {
    const store = new EnvironmentStore(await workspace("exclude-old"));
    await store.setListenerPort(53123);
    const candidates = [53123, 49154];
    const manager = new PortManager(store, fakeRegistry(), () => candidates.shift() ?? 49154, async (port) => port !== 53123);

    const port = await manager.getOrAllocate();
    expect(port).toBe(49154);
    expect((await store.getState()).listener.port).toBe(49154);
  });

  it("normalizes the comma-separated user allocation index without accepting invalid ports", () => {
    expect(parseAllocatedPorts(" 49153,49152,49153,invalid,0,65536 ")).toEqual([49152, 49153]);
  });

  it("starts the proxy when a verified profile already has an active session", async () => {
    const store = new EnvironmentStore(await workspace("session"));
    const profile = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(profile.profile.id, "client-id");
    await store.markVerified(profile.profile.id);

    const proxy = fakeProxy();
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);
    await manager.initialize();
    expect(proxy.start).toHaveBeenCalledWith(53123);
  });

  it("retries with a new port when the proxy loses the availability-check race", async () => {
    const store = new EnvironmentStore(await workspace("listen-race"));
    const profile = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(profile.profile.id, "read-client");
    await store.markVerified(profile.profile.id);
    await store.setListenerPort(53123);
    const proxy = fakeProxy();
    proxy.start.mockRejectedValueOnce(Object.assign(new Error("address in use"), { code: "EADDRINUSE" }));
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    await manager.initialize();
    expect(proxy.start).toHaveBeenCalledTimes(2);
  });

  it("refreshes MCP configs when the listener port changes", async () => {
    const store = new EnvironmentStore(await workspace("port-change"));
    const created = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(created.profile.id, "client-id");
    await store.markVerified(created.profile.id);
    await store.setListenerPort(53123);
    const swappedPortManager = {
      getOrAllocate: vi.fn(async () => 54000),
      synchronizeAllocatedPorts: vi.fn(async () => undefined),
      recordSuccessfulConnection: vi.fn(async () => undefined)
    } as unknown as PortManager;
    const configWriter = { refreshExisting: vi.fn(async () => undefined) } as unknown as McpConfigWriter;
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, swappedPortManager, fakeProxy() as unknown as McpProxy, configWriter);

    await manager.initialize();

    expect(configWriter.refreshExisting).toHaveBeenCalledWith(
      expect.any(String),
      `http://127.0.0.1:54000/${created.profile.id}/mcp`,
      [created.profile.id]
    );
  });

  it("does not refresh MCP configs when the listener port stays the same", async () => {
    const store = new EnvironmentStore(await workspace("port-same"));
    const created = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(created.profile.id, "client-id");
    await store.markVerified(created.profile.id);
    await store.setListenerPort(53123);
    const configWriter = { refreshExisting: vi.fn(async () => undefined) } as unknown as McpConfigWriter;
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy, configWriter);

    await manager.initialize();

    expect(configWriter.refreshExisting).not.toHaveBeenCalled();
  });

  it("verifies a draft profile whose Public Client ID was filled in environment.json", async () => {
    const root = await workspace("manual-json");
    const initialStore = new EnvironmentStore(root);
    await initialStore.ensureConfigurationTemplate();
    const state = await initialStore.getState();
    const environment = state.environments.YOUR_NETSUITE_ACCOUNT_ID;
    const profile = environment.profiles[0];
    environment.accountId = "1234567-sb1";
    environment.environmentType = "sandbox";
    profile.clientId = "client-from-json";
    delete state.environments.YOUR_NETSUITE_ACCOUNT_ID;
    state.environments[environment.accountId] = environment;
    await writeFile(initialStore.paths.environmentFile, `${JSON.stringify(state, null, 2)}\n`);

    const store = new EnvironmentStore(root);
    const healthCheck = { verify: vi.fn(async () => undefined) } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, fakeOAuth(), healthCheck, fakePortManager(), fakeProxy() as unknown as McpProxy);
    const verified = await manager.verify(profile.id);

    expect(healthCheck.verify).toHaveBeenCalledTimes(1);
    expect(verified.profile.status).toBe("verified");
    expect((await store.findProfile(profile.id))?.profile.status).toBe("verified");
  });

  it("uses the persistent loopback callback URL before opening browser authorization", async () => {
    const store = new EnvironmentStore(await workspace("callback"));
    const created = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(created.profile.id, "public-client");
    const oauth = fakeOAuth();
    const proxy = fakeProxy();
    const configWriter = { refreshExisting: vi.fn(async () => undefined) } as unknown as McpConfigWriter;
    const manager = new ProfileManager(store, oauth, { verify: vi.fn(async () => undefined) } as unknown as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy, configWriter);

    await manager.authorizeAndVerify(created.profile.id, vi.fn(async () => true));

    expect(proxy.start).toHaveBeenCalledWith(53123);
    expect(oauth.authorize).toHaveBeenCalledWith(expect.objectContaining({ id: created.profile.id }), expect.objectContaining({ accountId: "1234567-sb1" }), "http://127.0.0.1:53123/oauth/callback", expect.any(Function));
    expect(configWriter.refreshExisting).toHaveBeenCalledWith(
      expect.any(String),
      `http://127.0.0.1:53123/${created.profile.id}/mcp`,
      [created.profile.id]
    );
  });

  it("returns a persisted Redirect URI without starting the proxy", async () => {
    const store = new EnvironmentStore(await workspace("redirect-uri"));
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);
    await expect(manager.getRedirectUri()).resolves.toBe("http://127.0.0.1:53123/oauth/callback");
    expect(proxy.start).not.toHaveBeenCalled();
  });

  it("invalidates a restored session and proxy route after an external account edit", async () => {
    const store = new EnvironmentStore(await workspace("external-env-edit"));
    const created = await verifiedProfile(store);
    const oauth = fakeOAuth();
    (oauth.restorePersistedSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);
    await manager.initialize();
    const state = await store.reload();
    const env = state.environments["1234567-sb1"];
    delete state.environments["1234567-sb1"];
    state.environments["1234567-sb2"] = { ...env, accountId: "1234567-sb2" };
    await writeFile(store.paths.environmentFile, JSON.stringify(state));

    const synced = await manager.syncWithDiskState();
    expect(synced.invalidatedProfiles).toContain(created.profile.id);
    expect(oauth.invalidate).toHaveBeenCalledWith(created.profile.id);
    (oauth.hasActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(false);
    expect(await manager.resolveProxyRoute(created.profile.id)).toBeUndefined();
    expect(proxy.invalidateToolsConfig).toHaveBeenCalledWith(created.profile.id);
  });

  it.each(["external account edit", "external deletion"])("blocks proxy routing after a direct %s", async (change) => {
    const store = new EnvironmentStore(await workspace(`route-${change.replace(/ /g, "-")}`));
    const created = await verifiedProfile(store);
    const oauth = fakeOAuth();
    (oauth.restorePersistedSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);
    await manager.initialize();
    const state = await store.reload();
    const environment = state.environments["1234567-sb1"];
    delete state.environments["1234567-sb1"];
    if (change === "external account edit") {
      state.environments["1234567-sb2"] = { ...environment, accountId: "1234567-sb2" };
    }
    await writeFile(store.paths.environmentFile, JSON.stringify(state));

    await expect(manager.resolveProxyRoute(created.profile.id)).resolves.toBeUndefined();

    expect(oauth.invalidate).toHaveBeenCalledWith(created.profile.id);
    expect(proxy.invalidateToolsConfig).toHaveBeenCalledWith(created.profile.id);
  });

  it("delegates hasActiveSession to the OAuth client", async () => {
    const store = new EnvironmentStore(await workspace("has-session"));
    const profile = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(profile.profile.id, "read-client");
    const oauth = fakeOAuth();
    (oauth.hasActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(false);
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy);

    expect(manager.hasActiveSession(profile.profile.id)).toBe(false);
    expect(oauth.hasActiveSession).toHaveBeenCalledWith(profile.profile.id);
  });

  it("disconnects the active session while preserving stored credentials and verified status", async () => {
    const store = new EnvironmentStore(await workspace("disconnect"));
    const created = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(created.profile.id, "client-id");
    await store.markVerified(created.profile.id);
    const oauth = fakeOAuth();
    const proxy = fakeProxy();
    let saved: { activeProfileId?: string; disconnected?: boolean } = {};
    const activeProfileStore = {
      get: vi.fn(async () => ({ ...saved })),
      update: vi.fn(async (state: typeof saved) => { saved = { ...state }; })
    };
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy, undefined, undefined, undefined, activeProfileStore);
    await manager.initialize();

    await manager.disconnect();

    expect(oauth.deleteStoredToken).not.toHaveBeenCalled();
    expect(oauth.clear).toHaveBeenCalledOnce();
    expect(proxy.stop).toHaveBeenCalledTimes(1);
    expect(saved).toEqual({ disconnected: true });
    const profile = (await store.findProfile(created.profile.id))?.profile;
    expect(profile?.status).toBe("verified");
    expect(profile?.verifiedAt).toBeTruthy();
  });

  it("does not listen when a verified profile has no recoverable session", async () => {
    const store = new EnvironmentStore(await workspace("no-session"));
    const created = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(created.profile.id, "client-id");
    await store.markVerified(created.profile.id);
    const proxy = fakeProxy();
    const oauth = fakeOAuth(false);
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    await manager.initialize();

    expect(oauth.restorePersistedSession).toHaveBeenCalledTimes(1);
    expect(proxy.start).not.toHaveBeenCalled();
    expect((await store.findProfile(created.profile.id))?.profile.status).toBe("verified");
  });

  it("does not restore a non-verified profile", async () => {
    const store = new EnvironmentStore(await workspace("registered-only"));
    const created = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(created.profile.id, "client-id");
    const proxy = fakeProxy();
    const oauth = fakeOAuth(false);
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    await manager.initialize();

    expect(oauth.restorePersistedSession).not.toHaveBeenCalled();
    expect(proxy.start).not.toHaveBeenCalled();
  });

  it("restores only the workspace's saved active profile", async () => {
    const store = new EnvironmentStore(await workspace("active-profile-restore"));
    const first = await verifiedProfile(store);
    const second = await store.createDraftProfile("1234567-sb2", "sandbox");
    await store.registerProfile(second.profile.id, "client-id");
    await store.markVerified(second.profile.id);
    const activeProfileStore = {
      get: vi.fn(async () => ({ activeProfileId: first.profile.id })),
      update: vi.fn(async () => undefined)
    };
    const oauth = fakeOAuth();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, undefined, activeProfileStore);

    await manager.initialize();

    expect(oauth.restorePersistedSession).toHaveBeenCalledOnce();
    expect(oauth.restorePersistedSession).toHaveBeenCalledWith(expect.objectContaining({ id: first.profile.id }), expect.anything());
    expect(manager.getActiveProfileId()).toBe(first.profile.id);
    expect(manager.isConnected(first.profile.id)).toBe(true);
    expect(manager.isConnected(second.profile.id)).toBe(false);
  });

  it("returns the current active connection without another health check", async () => {
    const store = new EnvironmentStore(await workspace("already-active"));
    const profile = await verifiedProfile(store);
    const secrets = memorySecrets({ [profile.profile.id]: serializePersistedToken({ accessToken: "saved", expiresAt: Date.now() + 600_000, refreshToken: "refresh" }) });
    const oauth = new OAuthClient(vi.fn<typeof fetch>(), secrets);
    const health = { verify: vi.fn() } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, oauth, health, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, undefined, memoryActiveProfileState({ activeProfileId: profile.profile.id }));
    await manager.initialize();

    await manager.connectOrSwitch(profile.profile.id, vi.fn(async () => true));

    expect(health.verify).not.toHaveBeenCalled();
    expect(manager.isConnected(profile.profile.id)).toBe(true);
  });

  it("preserves the saved active pointer after a temporary session restore failure", async () => {
    const store = new EnvironmentStore(await workspace("restore-temporary-failure"));
    const profile = await verifiedProfile(store);
    const saved = memoryActiveProfileState({ activeProfileId: profile.profile.id });
    const oauth = fakeOAuth();
    vi.spyOn(oauth, "restorePersistedSession").mockResolvedValue(false);
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy, undefined, undefined, undefined, saved);

    await manager.initialize();

    expect(saved.read()).toEqual({ activeProfileId: profile.profile.id });
    expect(saved.update).not.toHaveBeenCalled();
    expect(proxy.start).not.toHaveBeenCalled();
  });

  it("clears a missing or non-verified saved profile without setting the manual disconnect flag", async () => {
    const store = new EnvironmentStore(await workspace("clear-stale-active-pointer"));
    const draft = await store.createDraftProfile("1234567-sb1", "sandbox");
    const saved = memoryActiveProfileState({ activeProfileId: draft.profile.id });
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, undefined, saved);

    await manager.initialize();

    expect(saved.read()).toEqual({ disconnected: false });
  });

  it("switches to a previously authorized profile without opening the browser", async () => {
    const store = new EnvironmentStore(await workspace("silent-profile-switch"));
    const first = await verifiedProfile(store);
    const second = await store.createDraftProfile("1234567-sb2", "sandbox");
    await store.registerProfile(second.profile.id, "client-id");
    await store.markVerified(second.profile.id);
    let saved = { activeProfileId: first.profile.id } as { activeProfileId?: string; disconnected?: boolean };
    const activeProfileStore = {
      get: vi.fn(async () => ({ ...saved })),
      update: vi.fn(async (state: typeof saved) => { saved = { ...state }; })
    };
    const oauth = fakeOAuth();
    const health = { verify: vi.fn(async () => ({ accountId: "1234567-sb2", profileId: second.profile.id, initialized: true, listedTools: true })) } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, oauth, health, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, undefined, activeProfileStore);
    await manager.initialize();
    const openBrowser = vi.fn(async () => true);

    await manager.connectOrSwitch(second.profile.id, openBrowser);

    expect(openBrowser).not.toHaveBeenCalled();
    expect(oauth.authorize).not.toHaveBeenCalled();
    expect(manager.getActiveProfileId()).toBe(second.profile.id);
    expect(manager.isConnected(first.profile.id)).toBe(false);
    expect(manager.isConnected(second.profile.id)).toBe(true);
    expect(saved).toEqual({ activeProfileId: second.profile.id, disconnected: false });
    await expect(manager.resolveProxyRoute(first.profile.id)).resolves.toBeUndefined();
    await expect(manager.resolveProxyRoute(second.profile.id)).resolves.toMatchObject({ profile: { id: second.profile.id } });
  });

  it("silently refreshes an expired target once and keeps the old credential stored", async () => {
    const store = new EnvironmentStore(await workspace("expired-silent-switch"));
    const first = await verifiedProfile(store);
    const second = await store.createDraftProfile("1234567-sb2", "sandbox");
    await store.registerProfile(second.profile.id, "client-id");
    await store.markVerified(second.profile.id);
    const secrets = memorySecrets({
      [first.profile.id]: serializePersistedToken({ accessToken: "a", expiresAt: Date.now() + 600_000, refreshToken: "a-refresh" }),
      [second.profile.id]: serializePersistedToken({ accessToken: "b-old", expiresAt: 0, refreshToken: "b-refresh" })
    });
    const saved = memoryActiveProfileState({ activeProfileId: first.profile.id });
    const fetchImplementation = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ access_token: "b-new", refresh_token: "b-refresh-new", expires_in: 3600 }), { status: 200 }));
    const oauth = new OAuthClient(fetchImplementation, secrets);
    const health = { verify: vi.fn(async (profile) => ({ accountId: "1234567-sb2", profileId: profile.id, initialized: true, listedTools: true })) } as unknown as HealthCheckService;
    const configWriter = { refreshExisting: vi.fn(async () => { throw new Error("tracked config"); }) } as unknown as McpConfigWriter;
    const manager = new ProfileManager(store, oauth, health, fakePortManager(), fakeProxy() as unknown as McpProxy, configWriter, undefined, undefined, saved);
    await manager.initialize();
    const openBrowser = vi.fn(async () => true);

    await manager.connectOrSwitch(second.profile.id, openBrowser);

    expect(fetchImplementation).toHaveBeenCalledOnce();
    expect(openBrowser).not.toHaveBeenCalled();
    expect(manager.isConnected(second.profile.id)).toBe(true);
    expect(manager.isConnected(first.profile.id)).toBe(false);
    expect(parsePersistedToken(secrets.data.get(first.profile.id) ?? "")?.accessToken).toBe("a");
    expect(parsePersistedToken(secrets.data.get(second.profile.id) ?? "")?.accessToken).toBe("b-new");
    expect(configWriter.refreshExisting).toHaveBeenCalledWith(
      expect.any(String),
      `http://127.0.0.1:53123/${second.profile.id}/mcp`,
      [first.profile.id, second.profile.id]
    );
    expect(manager.getActiveProfileId()).toBe(second.profile.id);
  });

  it("refreshes once and retries only an MCP-stage 401", async () => {
    const store = new EnvironmentStore(await workspace("mcp-401-switch"));
    const first = await verifiedProfile(store);
    const second = await store.createDraftProfile("1234567-sb2", "sandbox");
    await store.registerProfile(second.profile.id, "client-id");
    await store.markVerified(second.profile.id);
    const secrets = memorySecrets({
      [first.profile.id]: serializePersistedToken({ accessToken: "a", expiresAt: Date.now() + 600_000, refreshToken: "a-refresh" }),
      [second.profile.id]: serializePersistedToken({ accessToken: "b", expiresAt: Date.now() + 600_000, refreshToken: "b-refresh" })
    });
    const fetchImplementation = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ access_token: "b-refreshed", refresh_token: "b-refresh-2", expires_in: 3600 }), { status: 200 }));
    const oauth = new OAuthClient(fetchImplementation, secrets);
    const refresh = vi.spyOn(oauth, "refreshSession");
    const health = { verify: vi.fn()
      .mockRejectedValueOnce(new NetSuiteMcpError("mcp-health-rejected", "unauthorized", undefined, 401))
      .mockResolvedValueOnce({ accountId: "1234567-sb2", profileId: second.profile.id, initialized: true, listedTools: true }) } as unknown as HealthCheckService;
    const saved = memoryActiveProfileState({ activeProfileId: first.profile.id });
    const manager = new ProfileManager(store, oauth, health, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, undefined, saved);
    await manager.initialize();
    const openBrowser = vi.fn(async () => true);

    await manager.connectOrSwitch(second.profile.id, openBrowser);

    expect(health.verify).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledOnce();
    expect(fetchImplementation).toHaveBeenCalledOnce();
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it("does not retry a token-stage 401 as an MCP-stage 401", async () => {
    const store = new EnvironmentStore(await workspace("token-401-switch"));
    const first = await verifiedProfile(store);
    const second = await store.createDraftProfile("1234567-sb2", "sandbox");
    await store.registerProfile(second.profile.id, "client-id");
    await store.markVerified(second.profile.id);
    const secrets = memorySecrets({
      [first.profile.id]: serializePersistedToken({ accessToken: "a", expiresAt: Date.now() + 600_000, refreshToken: "a-refresh" }),
      [second.profile.id]: serializePersistedToken({ accessToken: "b", expiresAt: Date.now() + 600_000, refreshToken: "b-refresh" })
    });
    const oauth = new OAuthClient(vi.fn<typeof fetch>(), secrets);
    const refresh = vi.spyOn(oauth, "refreshSession");
    const health = { verify: vi.fn(async () => { throw new NetSuiteMcpError("token-request-rejected", "token rejected", undefined, 401); }) } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, oauth, health, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, undefined, memoryActiveProfileState({ activeProfileId: first.profile.id }));
    await manager.initialize();
    const openBrowser = vi.fn(async () => true);

    await expect(manager.connectOrSwitch(second.profile.id, openBrowser)).rejects.toMatchObject({ code: "token-request-rejected" });
    expect(refresh).not.toHaveBeenCalled();
    expect(openBrowser).not.toHaveBeenCalled();
    expect(manager.isConnected(first.profile.id)).toBe(true);
  });

  it.each(["refresh failure", "retry failure"] as const)("falls back to browser after %s without losing connection A", async (failurePoint) => {
    const store = new EnvironmentStore(await workspace("switch-fallback"));
    const first = await verifiedProfile(store);
    const second = await store.createDraftProfile("1234567-sb2", "sandbox");
    await store.registerProfile(second.profile.id, "client-id");
    await store.markVerified(second.profile.id);
    const secrets = memorySecrets({
      [first.profile.id]: serializePersistedToken({ accessToken: "a", expiresAt: Date.now() + 600_000, refreshToken: "a-refresh" }),
      [second.profile.id]: serializePersistedToken({ accessToken: "b", expiresAt: Date.now() + 600_000, refreshToken: "b-refresh" })
    });
    const fetchImplementation = vi.fn<typeof fetch>(async () => failurePoint === "refresh failure"
      ? new Response("unauthorized", { status: 401 })
      : new Response(JSON.stringify({ access_token: "b-refreshed", refresh_token: "b-refresh-2", expires_in: 3600 }), { status: 200 }));
    const oauth = new OAuthClient(fetchImplementation, secrets);
    const health = { verify: vi.fn()
      .mockRejectedValueOnce(new NetSuiteMcpError("mcp-health-rejected", "unauthorized", undefined, 401))
      .mockImplementation(async () => { throw new NetSuiteMcpError("mcp-health-rejected", "unauthorized", undefined, 401); }) } as unknown as HealthCheckService;
    const saved = memoryActiveProfileState({ activeProfileId: first.profile.id });
    const manager = new ProfileManager(store, oauth, health, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, undefined, saved);
    await manager.initialize();
    const openBrowser = vi.fn(async () => false);

    await expect(manager.connectOrSwitch(second.profile.id, openBrowser)).rejects.toMatchObject({ code: "authorization-browser-not-opened" });

    expect(openBrowser).toHaveBeenCalledOnce();
    expect(health.verify).toHaveBeenCalledTimes(failurePoint === "retry failure" ? 2 : 1);
    expect(manager.getActiveProfileId()).toBe(first.profile.id);
    expect(manager.isConnected(first.profile.id)).toBe(true);
    await expect(manager.resolveProxyRoute(first.profile.id)).resolves.toMatchObject({ profile: { id: first.profile.id } });
    expect(parsePersistedToken(secrets.data.get(first.profile.id) ?? "")?.accessToken).toBe("a");
  });

  it("rolls back changed SecretStorage and cache values after failed authorization verification", async () => {
    const store = new EnvironmentStore(await workspace("authorization-rollback"));
    const profile = await verifiedProfile(store);
    const oldToken = serializePersistedToken({ accessToken: "old-access", expiresAt: Date.now() + 600_000, refreshToken: "old-refresh" });
    const secrets = memorySecrets({ [profile.profile.id]: oldToken });
    const oauth = new OAuthClient(vi.fn<typeof fetch>(), secrets);
    await oauth.restorePersistedSession(profile.profile, buildNetSuiteEndpoints("1234567-sb1"));
    const failure = new Error("health failed");

    await expect(oauth.preserveSessionOnFailure(profile.profile.id, async () => {
      await secrets.set(profile.profile.id, serializePersistedToken({ accessToken: "new-access", expiresAt: Date.now() + 600_000, refreshToken: "new-refresh" }));
      throw failure;
    })).rejects.toBe(failure);

    expect(secrets.data.get(profile.profile.id)).toBe(oldToken);
    await expect(oauth.getAccessToken(profile.profile, buildNetSuiteEndpoints("1234567-sb1"))).resolves.toBe("old-access");
    const write = vi.spyOn(secrets, "set");
    const remove = vi.spyOn(secrets, "delete");
    await expect(oauth.preserveSessionOnFailure(profile.profile.id, async () => { throw failure; })).rejects.toBe(failure);
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("restores the original credentials when authorizeAndVerify fails its MCP health check", async () => {
    const store = new EnvironmentStore(await workspace("authorize-and-verify-rollback"));
    const profile = await verifiedProfile(store);
    const original = serializePersistedToken({ accessToken: "old-access", expiresAt: Date.now() + 600_000, refreshToken: "old-refresh" });
    const secrets = memorySecrets({ [profile.profile.id]: original });
    const fetchImplementation = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 3600
    }), { status: 200 }));
    const oauth = new OAuthClient(fetchImplementation, secrets);
    const saved = memoryActiveProfileState({ activeProfileId: profile.profile.id });
    const health = { verify: vi.fn(async () => { throw new Error("health failed"); }) } as unknown as HealthCheckService;
    const manager = new ProfileManager(store, oauth, health, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, undefined, saved);
    await manager.initialize();
    const openBrowser = vi.fn(async (authorizationUrl: string) => {
      const state = new URL(authorizationUrl).searchParams.get("state");
      expect(state).toBeTruthy();
      await oauth.completeAuthorizationCallback(new URL(`http://127.0.0.1:53123/oauth/callback?state=${encodeURIComponent(state ?? "")}&code=test-code`));
      return true;
    });

    await expect(manager.authorizeAndVerify(profile.profile.id, openBrowser)).rejects.toThrow("health failed");

    expect(openBrowser).toHaveBeenCalledOnce();
    expect(fetchImplementation).toHaveBeenCalledOnce();
    expect(secrets.data.get(profile.profile.id)).toBe(original);
    await expect(oauth.getAccessToken(profile.profile, buildNetSuiteEndpoints("1234567-sb1"))).resolves.toBe("old-access");
    expect(manager.getActiveProfileId()).toBe(profile.profile.id);
    await expect(manager.resolveProxyRoute(profile.profile.id)).resolves.toMatchObject({ profile: { id: profile.profile.id } });
  });

  it("does not auto-connect after disconnect, then reconnects silently from the retained credential", async () => {
    const store = new EnvironmentStore(await workspace("disconnect-restart"));
    const profile = await verifiedProfile(store);
    const secrets = memorySecrets({ [profile.profile.id]: serializePersistedToken({ accessToken: "saved", expiresAt: Date.now() + 600_000, refreshToken: "refresh" }) });
    const saved = memoryActiveProfileState();
    const fetchImplementation = vi.fn<typeof fetch>();
    const oauth = new OAuthClient(fetchImplementation, secrets);
    const health = { verify: vi.fn(async () => ({ accountId: "1234567-sb1", profileId: profile.profile.id, initialized: true, listedTools: true })) } as unknown as HealthCheckService;
    const firstProxy = fakeProxy();
    const firstManager = new ProfileManager(store, oauth, health, fakePortManager(), firstProxy as unknown as McpProxy, undefined, undefined, undefined, saved);
    await firstManager.initialize();
    await firstManager.disconnect();

    const restartedProxy = fakeProxy();
    const restarted = new ProfileManager(store, oauth, health, fakePortManager(), restartedProxy as unknown as McpProxy, undefined, undefined, undefined, saved);
    await restarted.initialize();
    expect(restartedProxy.start).not.toHaveBeenCalled();
    expect(oauth.hasActiveSession(profile.profile.id)).toBe(false);
    const openBrowser = vi.fn(async () => true);

    await restarted.connectOrSwitch(profile.profile.id, openBrowser);

    expect(openBrowser).not.toHaveBeenCalled();
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(restarted.isConnected(profile.profile.id)).toBe(true);
    expect(secrets.data.has(profile.profile.id)).toBe(true);
  });

  it("resumes an unexpired verified session without a token request", async () => {
    const store = new EnvironmentStore(await workspace("resume"));
    const created = await verifiedProfile(store);
    const access = "kept-access-not-in-files";
    const refresh = "kept-refresh-not-in-files";
    const secrets = memorySecrets({
      [created.profile.id]: serializePersistedToken({
        accessToken: access,
        expiresAt: Date.now() + 10 * 60 * 1000,
        refreshToken: refresh
      })
    });
    const fetchImplementation = vi.fn<typeof fetch>();
    const proxy = fakeProxy();
    const manager = new ProfileManager(
      store,
      new OAuthClient(fetchImplementation, secrets),
      {} as HealthCheckService,
      fakePortManager(),
      proxy as unknown as McpProxy
    );

    await manager.initialize();

    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(proxy.start).toHaveBeenCalledWith(53123);
    const persisted = await readFile(store.paths.environmentFile, "utf8");
    expect(persisted).not.toContain(access);
    expect(persisted).not.toContain(refresh);
    expect((await store.findProfile(created.profile.id))?.profile.status).toBe("verified");
  });

  it("resumes only the newest verified profile and leaves other credentials untouched", async () => {
    const store = new EnvironmentStore(await workspace("mixed-resume"));
    const expired = await verifiedProfile(store);
    const current = await verifiedProfile(store);
    const secrets = memorySecrets({
      [expired.profile.id]: serializePersistedToken({ accessToken: "old-access", expiresAt: 0, refreshToken: "old-refresh" }),
      [current.profile.id]: serializePersistedToken({
        accessToken: "current-access",
        expiresAt: Date.now() + 10 * 60 * 1000,
        refreshToken: "current-refresh"
      })
    });
    const fetchImplementation = vi.fn<typeof fetch>(async () => {
      throw new Error("network down");
    });
    const proxy = fakeProxy();
    const manager = new ProfileManager(
      store,
      new OAuthClient(fetchImplementation, secrets),
      {} as HealthCheckService,
      fakePortManager(),
      proxy as unknown as McpProxy
    );

    await manager.initialize();

    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(secrets.data.has(expired.profile.id)).toBe(true);
    expect(secrets.data.has(current.profile.id)).toBe(true);
    expect(proxy.start).toHaveBeenCalledTimes(1);
    expect(manager.getActiveProfileId()).toBe(current.profile.id);
    expect((await store.findProfile(expired.profile.id))?.profile.status).toBe("verified");
  });

  it("does not write token material to the log or environment file when persistence fails", async () => {
    const store = new EnvironmentStore(await workspace("secret-log"));
    const created = await verifiedProfile(store);
    const access = "logged-access-must-not-appear";
    const refresh = "logged-refresh-must-not-appear";
    const rotatedAccess = "rotated-access-must-not-appear";
    const rotatedRefresh = "rotated-refresh-must-not-appear";
    const secrets: TokenSecretStore = {
      get: async (id) => id === created.profile.id
        ? serializePersistedToken({ accessToken: access, expiresAt: 0, refreshToken: refresh })
        : undefined,
      set: async () => { throw new Error(`failed to store ${access} ${refresh} ${rotatedAccess}`); },
      delete: async () => undefined
    };
    const fetchImplementation = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      access_token: rotatedAccess,
      refresh_token: rotatedRefresh,
      expires_in: 3600
    }), { status: 200 }));
    const proxy = fakeProxy();
    const manager = new ProfileManager(
      store,
      new OAuthClient(fetchImplementation, secrets, new RedactedLogger(store.paths.logsDirectory)),
      {} as HealthCheckService,
      fakePortManager(),
      proxy as unknown as McpProxy
    );

    await manager.initialize();

    expect(proxy.start).toHaveBeenCalledTimes(1);
    const log = await readFile(join(store.paths.logsDirectory, "netsuite-mcp.log"), "utf8");
    const persisted = await readFile(store.paths.environmentFile, "utf8");
    for (const secret of [access, refresh, rotatedAccess, rotatedRefresh]) {
      expect(log).not.toContain(secret);
      expect(persisted).not.toContain(secret);
    }
    expect(log).toContain("token_persist_failed");
  });

  it("disconnects without deleting secrets even when secret deletion would fail", async () => {
    const store = new EnvironmentStore(await workspace("disconnect-locked"));
    const created = await verifiedProfile(store);
    const oauth = fakeOAuth();
    (oauth.deleteStoredToken as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("secret-locked"));
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    await manager.disconnect();

    expect(oauth.deleteStoredToken).not.toHaveBeenCalled();
    expect(oauth.clear).toHaveBeenCalledOnce();
    expect(proxy.stop).toHaveBeenCalledOnce();
    expect((await store.findProfile(created.profile.id))?.profile.status).toBe("verified");
  });

  it("does not remove a profile when secret deletion fails", async () => {
    const store = new EnvironmentStore(await workspace("remove-locked"));
    const created = await verifiedProfile(store);
    const oauth = fakeOAuth();
    (oauth.deleteStoredToken as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("secret-locked"));
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy);

    await expect(manager.remove(created.profile.id)).rejects.toThrow("secret-locked");

    expect(await store.findProfile(created.profile.id)).toBeDefined();
    expect(oauth.invalidate).not.toHaveBeenCalled();
  });

  it("keeps profile metadata unchanged when credential deletion fails before an account edit", async () => {
    const store = new EnvironmentStore(await workspace("update-secret-locked"));
    const created = await verifiedProfile(store);
    const original = await readFile(store.paths.environmentFile, "utf8");
    const oauth = fakeOAuth();
    (oauth.deleteStoredToken as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("secret-locked"));
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy);

    await expect(manager.updateEnvironment(created.profile.id, { accountId: "1234567-sb2" })).rejects.toThrow("secret-locked");
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(original);
  });

  it("preserves the active verified profile when only environment type changes", async () => {
    const store = new EnvironmentStore(await workspace("update-env-type"));
    const created = await verifiedProfile(store);
    const oauth = fakeOAuth();
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    const updated = await manager.updateEnvironment(created.profile.id, { environmentType: "production" });
    expect(updated.profile.status).toBe("verified");
    expect(updated.credentialsInvalidated).toBe(false);
    expect(oauth.deleteStoredToken).not.toHaveBeenCalled();
    expect(proxy.stop).not.toHaveBeenCalled();
  });

  it("clears credentials and session routing before a successful account/client edit", async () => {
    const store = new EnvironmentStore(await workspace("update-account-client"));
    const created = await verifiedProfile(store);
    const secrets = memorySecrets({ [created.profile.id]: serializePersistedToken({ accessToken: "old-access", expiresAt: 1, refreshToken: "old-refresh" }) });
    const oauth = new OAuthClient(vi.fn<typeof fetch>(), secrets);
    const deleteSecret = vi.spyOn(secrets, "delete");
    const invalidate = vi.spyOn(oauth, "invalidate");
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    const updated = await manager.updateEnvironment(created.profile.id, { accountId: "1234567-sb2", clientId: "replacement-client" });

    expect(secrets.data.has(created.profile.id)).toBe(false);
    expect(deleteSecret.mock.invocationCallOrder[0]).toBeLessThan(invalidate.mock.invocationCallOrder[0]);
    expect(proxy.invalidateToolsConfig).toHaveBeenCalledWith(created.profile.id);
    expect(proxy.stop).toHaveBeenCalledOnce();
    expect(updated).toMatchObject({ environment: { accountId: "1234567-sb2" }, profile: { id: created.profile.id, status: "registered", clientId: "replacement-client" }, credentialsInvalidated: true });
    expect(updated.profile.verifiedAt).toBeUndefined();
    expect(await store.findProfile(created.profile.id)).toMatchObject({ environment: { accountId: "1234567-sb2" } });
  });

  it("keeps the proxy running while another browser authorization is pending after deletion", async () => {
    const store = new EnvironmentStore(await workspace("delete-pending"));
    const created = await verifiedProfile(store);
    const oauth = fakeOAuth(false);
    (oauth.hasPendingAuthorizations as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    await manager.deleteEnvironment(created.profile.id);

    expect(await store.findProfile(created.profile.id)).toBeUndefined();
    expect(proxy.stop).not.toHaveBeenCalled();
  });

  it("stops the proxy after deleting the last environment when no authorization is pending", async () => {
    const store = new EnvironmentStore(await workspace("delete-last-profile"));
    const created = await verifiedProfile(store);
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    await manager.deleteEnvironment(created.profile.id);

    expect(await store.findProfile(created.profile.id)).toBeUndefined();
    expect(proxy.stop).toHaveBeenCalledOnce();
  });

  it("keeps environment changes successful when audit log writes fail", async () => {
    const store = new EnvironmentStore(await workspace("audit-write-failure"));
    const logger = { info: vi.fn(async () => { throw new Error("log directory unavailable"); }) } as unknown as RedactedLogger;
    const manager = new ProfileManager(store, fakeOAuth(), {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, logger);

    const created = await manager.createEnvironment({ accountId: "1234567_SB1", environmentType: "sandbox", clientId: "client-id" });
    await expect(manager.updateEnvironment(created.profile.id, { clientId: "updated-client" })).resolves.toMatchObject({ profile: { status: "registered" } });
    await expect(manager.deleteEnvironment(created.profile.id)).resolves.toBeDefined();
    expect(logger.info).toHaveBeenCalledTimes(3);
  });

  it("redacts identifiers from create, update, delete, and reset audit events", async () => {
    const store = new EnvironmentStore(await workspace("audit-events"));
    const secrets = memorySecrets();
    const logger = new RedactedLogger(store.paths.logsDirectory);
    const manager = new ProfileManager(store, new OAuthClient(vi.fn<typeof fetch>(), secrets), {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, logger);
    const originalClientId = "client-id-private-value";
    const created = await manager.createEnvironment({ accountId: "1234567_SB1", environmentType: "sandbox", clientId: originalClientId });
    secrets.data.set(created.profile.id, serializePersistedToken({ accessToken: "access-token-private-value", expiresAt: 1, refreshToken: "refresh-token-private-value" }));
    await manager.updateEnvironment(created.profile.id, { clientId: "updated-client-id" });
    await manager.deleteEnvironment(created.profile.id);
    await writeFile(store.paths.environmentFile, "{ broken json");
    await manager.backupAndResetCorruptedEnvironment();

    const log = await readFile(join(store.paths.logsDirectory, "netsuite-mcp.log"), "utf8");
    expect(log).toContain("environment_created");
    expect(log).toContain("environment_updated");
    expect(log).toContain("environment_deleted");
    expect(log).toContain("environment_reset_from_backup");
    for (const sensitive of [created.profile.id, originalClientId, "updated-client-id", "access-token-private-value", "refresh-token-private-value", "session-id-private-value"]) {
      expect(log).not.toContain(sensitive);
    }
  });

  it("logs external session invalidation without raw identifiers or credentials", async () => {
    const store = new EnvironmentStore(await workspace("audit-external-sync"));
    const created = await verifiedProfile(store);
    const oauth = fakeOAuth();
    (oauth.restorePersistedSession as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    const logger = new RedactedLogger(store.paths.logsDirectory);
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), fakeProxy() as unknown as McpProxy, undefined, undefined, logger);
    await manager.initialize();
    const activeProfile = (await store.findProfile(created.profile.id))?.profile;
    const state = await store.reload();
    const environment = state.environments["1234567-sb1"];
    delete state.environments["1234567-sb1"];
    state.environments["1234567-sb2"] = { ...environment, accountId: "1234567-sb2" };
    await writeFile(store.paths.environmentFile, JSON.stringify(state));

    await manager.syncWithDiskState();

    const log = await readFile(join(store.paths.logsDirectory, "netsuite-mcp.log"), "utf8");
    expect(log).toContain("environment_session_invalidated");
    for (const sensitive of [created.profile.id, activeProfile?.clientId ?? "", "access-token-private-value", "session-id-private-value"]) {
      if (sensitive) expect(log).not.toContain(sensitive);
    }
  });

  it("removes the stored token before removing the profile", async () => {
    const store = new EnvironmentStore(await workspace("remove-secret"));
    const created = await verifiedProfile(store);
    const secrets = memorySecrets({
      [created.profile.id]: serializePersistedToken({ accessToken: "remove-access", expiresAt: 1, refreshToken: "remove-refresh" })
    });
    const manager = new ProfileManager(
      store,
      new OAuthClient(vi.fn<typeof fetch>(), secrets),
      {} as HealthCheckService,
      fakePortManager(),
      fakeProxy() as unknown as McpProxy
    );

    await manager.remove(created.profile.id);

    expect(secrets.data.has(created.profile.id)).toBe(false);
    expect(await store.findProfile(created.profile.id)).toBeUndefined();
  });

  it("disconnects without changing secrets or persistent profile statuses", async () => {
    const store = new EnvironmentStore(await workspace("registered-secret"));
    const registered = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(registered.profile.id, "client-id");
    const other = await verifiedProfile(store);
    const secrets = memorySecrets({
      [registered.profile.id]: serializePersistedToken({ accessToken: "reg-access", expiresAt: 1, refreshToken: "reg-refresh" }),
      [other.profile.id]: serializePersistedToken({ accessToken: "other-access", expiresAt: 1, refreshToken: "other-refresh" })
    });
    const manager = new ProfileManager(
      store,
      new OAuthClient(vi.fn<typeof fetch>(), secrets),
      {} as HealthCheckService,
      fakePortManager(),
      fakeProxy() as unknown as McpProxy
    );

    await manager.disconnect();

    expect(secrets.data.has(registered.profile.id)).toBe(true);
    expect(secrets.data.has(other.profile.id)).toBe(true);
    expect((await store.findProfile(registered.profile.id))?.profile.status).toBe("registered");
    expect((await store.findProfile(other.profile.id))?.profile.status).toBe("verified");
  });

  it("removes one profile secret without clearing another", async () => {
    const store = new EnvironmentStore(await workspace("remove-one"));
    const created = await verifiedProfile(store);
    const other = await verifiedProfile(store);
    const secrets = memorySecrets({
      [created.profile.id]: serializePersistedToken({ accessToken: "remove-access", expiresAt: 1, refreshToken: "remove-refresh" }),
      [other.profile.id]: serializePersistedToken({ accessToken: "keep-access", expiresAt: 1, refreshToken: "keep-refresh" })
    });
    const manager = new ProfileManager(
      store,
      new OAuthClient(vi.fn<typeof fetch>(), secrets),
      {} as HealthCheckService,
      fakePortManager(),
      fakeProxy() as unknown as McpProxy
    );

    await manager.remove(created.profile.id);

    expect(secrets.data.has(created.profile.id)).toBe(false);
    expect(parsePersistedToken(secrets.data.get(other.profile.id) ?? "")?.refreshToken).toBe("keep-refresh");
    expect((await store.findProfile(other.profile.id))?.profile.status).toBe("verified");
  });

  it("clears the active session while preserving its SecretStorage value on disconnect", async () => {
    const store = new EnvironmentStore(await workspace("disconnect-session"));
    const created = await verifiedProfile(store);
    const secrets = memorySecrets({
      [created.profile.id]: serializePersistedToken({
        accessToken: "still-usable",
        expiresAt: Date.now() + 10 * 60 * 1000,
        refreshToken: "still-refresh"
      })
    });
    secrets.delete = async () => { throw new Error("secret-locked"); };
    const oauth = new OAuthClient(vi.fn<typeof fetch>(), secrets);
    await oauth.restorePersistedSession(created.profile, buildNetSuiteEndpoints("1234567-sb1"));
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);

    await manager.disconnect();

    expect(oauth.hasActiveSession(created.profile.id)).toBe(false);
    expect(parsePersistedToken(secrets.data.get(created.profile.id) ?? "")?.accessToken).toBe("still-usable");
    expect((await store.findProfile(created.profile.id))?.profile.status).toBe("verified");
    expect(proxy.stop).toHaveBeenCalledOnce();
  });

  it("does not persist a token exchange that finishes after stop", async () => {
    const store = new EnvironmentStore(await workspace("stop-exchange"));
    const created = await verifiedProfile(store);
    const profile = (await store.findProfile(created.profile.id))?.profile;
    if (!profile) {
      throw new Error("verified profile missing");
    }
    let releaseExchange: (value: Response) => void = () => undefined;
    const fetchImplementation = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => { releaseExchange = resolve; }));
    const secrets = memorySecrets({
      [created.profile.id]: serializePersistedToken({
        accessToken: "kept-access",
        expiresAt: Date.now() + 10 * 60 * 1000,
        refreshToken: "kept-refresh"
      })
    });
    const oauth = new OAuthClient(fetchImplementation, secrets);
    const proxy = fakeProxy();
    const manager = new ProfileManager(store, oauth, {} as HealthCheckService, fakePortManager(), proxy as unknown as McpProxy);
    const request = oauth.beginAuthorization(profile, buildNetSuiteEndpoints("1234567-sb1"), "http://127.0.0.1:53123/oauth/callback");
    const callback = new URL(`http://127.0.0.1:53123/oauth/callback?state=${new URL(request.authorizationUrl).searchParams.get("state")}&code=late-code`);
    const completing = oauth.completeAuthorizationCallback(callback);
    await vi.waitFor(() => expect(fetchImplementation).toHaveBeenCalledTimes(1));

    await manager.stop();
    releaseExchange(new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }), { status: 200 }));
    await expect(completing).resolves.toMatchObject({ statusCode: 400 });
    await expect(request.completion).rejects.toMatchObject({ code: "authorization-cancelled" });
    expect(parsePersistedToken(secrets.data.get(created.profile.id) ?? "")?.accessToken).toBe("kept-access");
    expect(oauth.hasActiveSession(created.profile.id)).toBe(false);
  });
});

async function workspace(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `netsuite-mcp-${label}-`));
  roots.push(root);
  return root;
}

async function listen(port: number): Promise<void> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, resolve);
  });
}

function fakePortManager(): PortManager {
  return {
    getOrAllocate: vi.fn(async () => 53123),
    synchronizeAllocatedPorts: vi.fn(async () => undefined),
    recordSuccessfulConnection: vi.fn(async () => undefined)
  } as unknown as PortManager;
}

function fakeRegistry(ports: readonly number[] = []): AllocatedPortRegistry & {
  mergeAllocatedPorts: ReturnType<typeof vi.fn>;
} {
  return {
    getAllocatedPorts: vi.fn(async () => ports),
    addAllocatedPort: vi.fn(async () => undefined),
    mergeAllocatedPorts: vi.fn(async () => undefined)
  };
}

function fakeOAuth(session = true): OAuthClient {
  return {
    authorize: vi.fn(async () => ({ accessToken: "not-logged", httpStatus: 200 })),
    preserveSessionOnFailure: vi.fn(async (_profileId: string, operation: () => Promise<unknown>) => operation()),
    invalidate: vi.fn(),
    clear: vi.fn(),
    deleteStoredToken: vi.fn(async () => undefined),
    restorePersistedSession: vi.fn(async () => session),
    hasPendingAuthorizations: vi.fn(() => false),
    hasActiveSession: vi.fn(() => session)
  } as unknown as OAuthClient;
}

async function verifiedProfile(store: EnvironmentStore): Promise<Awaited<ReturnType<EnvironmentStore["createDraftProfile"]>>> {
  const created = await store.createDraftProfile("1234567-sb1", "sandbox");
  await store.registerProfile(created.profile.id, "client-id");
  await store.markVerified(created.profile.id);
  return created;
}

function memorySecrets(initial: Record<string, string> = {}): TokenSecretStore & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: async (id) => data.get(id),
    set: async (id, value) => { data.set(id, value); },
    delete: async (id) => { data.delete(id); }
  };
}

function memoryActiveProfileState(initial: { activeProfileId?: string; disconnected?: boolean } = {}) {
  let state = { ...initial };
  return {
    get: vi.fn(async () => ({ ...state })),
    update: vi.fn(async (next: typeof state) => { state = { ...next }; }),
    read: () => ({ ...state })
  };
}

function fakeProxy(): {
  isListening: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  getUrl: ReturnType<typeof vi.fn>;
  getAuthorizationCallbackUrl: ReturnType<typeof vi.fn>;
  invalidateToolsConfig: ReturnType<typeof vi.fn>;
} {
  let listening = false;
  let port: number | undefined;
  return {
    isListening: vi.fn(() => listening),
    start: vi.fn(async (nextPort: number) => { port = nextPort; listening = true; return nextPort; }),
    stop: vi.fn(async () => { listening = false; }),
    getUrl: vi.fn((profileId: string) => port ? `http://127.0.0.1:${port}/${profileId}/mcp` : undefined),
    getAuthorizationCallbackUrl: vi.fn(() => "http://127.0.0.1:53123/oauth/callback"),
    invalidateToolsConfig: vi.fn()
  };
}
