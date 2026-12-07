import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EnvironmentStore } from "../config/environment-store";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("EnvironmentStore", () => {
  it("creates normalized environments, preserves profile identity on edits, and enforces production uniqueness", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    const created = await store.createEnvironment({ accountId: "1234567_SB1", environmentType: "sandbox", clientId: "client-1" });
    expect(created.environment.accountId).toBe("1234567-sb1");
    expect(created.profile.status).toBe("registered");
    await expect(store.createEnvironment({ accountId: "1234567-sb1", environmentType: "sandbox" })).rejects.toMatchObject({ code: "duplicate-account-id" });
    await expect(store.createEnvironment({ accountId: "1234567", environmentType: "production" })).resolves.toBeTruthy();
    await expect(store.createEnvironment({ accountId: "7654321", environmentType: "production" })).rejects.toMatchObject({ code: "production-already-exists" });

    const verified = await store.markVerified(created.profile.id);
    const updated = await store.updateEnvironment(created.profile.id, { environmentType: "sandbox", clientId: "client-2" });
    expect(updated.profile).toMatchObject({ id: verified.id, createdAt: verified.createdAt, status: "registered" });
    expect(updated.profile.verifiedAt).toBeUndefined();
    expect(updated.credentialsInvalidated).toBe(true);
  });

  it.each([
    "YOUR_NETSUITE_ACCOUNT_ID", "YOUR_PRODUCTION_ACCOUNT_ID", "YOUR_NETSUITE_ACCOUNT_ID-sb1"
  ])("loads and replaces the historical placeholder %s", async (accountId) => {
    const store = new EnvironmentStore(await createWorkspace());
    await expect(store.createEnvironment({ accountId, environmentType: "sandbox" }))
      .rejects.toMatchObject({ code: "invalid-account-id" });
    await store.createDraftProfile(accountId, "sandbox");
    expect((await store.reload()).environments[accountId].accountId).toBe(accountId);
    await expect(store.ensureConfigurationTemplate()).resolves.toBe("completed");

    const created = await store.createEnvironment({ accountId: "1234567_SB1", environmentType: "sandbox" });

    expect(created.replacedPlaceholder).toBe(accountId);
    expect((await store.reload()).environments).toEqual({ "1234567-sb1": created.environment });
  });

  it.each(["YOUR_NETSUITE_ACCOUNT_ID-sb0", "YOUR_NETSUITE_ACCOUNT_ID-sb01"])(
    "rejects malformed sandbox suffixes on draft template IDs: %s",
    async (accountId) => {
      const store = new EnvironmentStore(await createWorkspace());

      await expect(store.createDraftProfile(accountId, "sandbox"))
        .rejects.toMatchObject({ code: "invalid-environment-schema" });
      expect((await store.reload()).environments).toEqual({});
    }
  );

  it("loads production and numbered sandbox Account IDs in their stored spelling", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    const ids = ["1234567", "1234567-sb1", "1234567_SB2"];
    const environments = Object.fromEntries(ids.map((accountId) => [accountId, {
      accountId,
      environmentType: accountId === "1234567" ? "production" : "sandbox",
      profiles: [{ id: accountId, status: "draft", clientId: "", createdAt: "2026-01-01T00:00:00.000Z" }]
    }]));
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(persistedEnvironmentState(environments)));

    expect((await store.load()).environments).toEqual(environments);
  });

  it.each(["1234567-sb", "1234567-sb0", "1234567-rp", "1234567-foo"])(
    "rejects malformed Account ID %s on create, update, load and completion",
    async (accountId) => {
      const store = new EnvironmentStore(await createWorkspace());
      const { profile } = await store.createEnvironment({ accountId: "1234567-sb1", environmentType: "sandbox" });
      const path = store.paths.environmentFile;
      const original = await readFile(path, "utf8");
      const formatError = { code: "invalid-account-id", message: expect.stringContaining("1234567-sb1") };

      await expect(store.createEnvironment({ accountId, environmentType: "sandbox" })).rejects.toMatchObject(formatError);
      await expect(store.updateEnvironment(profile.id, { accountId })).rejects.toMatchObject(formatError);
      expect(await readFile(path, "utf8")).toBe(original);

      const invalid = JSON.stringify(persistedEnvironmentState({
        [accountId]: { accountId, environmentType: "sandbox", profiles: [profile] }
      }));
      await writeFile(path, invalid);
      const schemaError = { code: "invalid-environment-schema", message: expect.stringContaining("1234567-sb1") };
      await expect(new EnvironmentStore(store.paths.workspaceRoot).load()).rejects.toMatchObject(schemaError);
      await expect(store.reload()).rejects.toMatchObject(schemaError);
      await expect(store.ensureConfigurationTemplate()).rejects.toMatchObject(schemaError);
      expect(await readFile(path, "utf8")).toBe(invalid);
    }
  );

  it.each([1, 2, 3])("checks Account IDs when loading schema v%i", async (schemaVersion) => {
    const store = new EnvironmentStore(await createWorkspace());
    const accountId = "1234567-sb";
    const profile = {
      id: "profile",
      status: "draft",
      createdAt: "2026-01-01T00:00:00.000Z",
      ...(schemaVersion < 3 ? { access: "read" } : {}),
      ...(schemaVersion === 1 ? { publicCertificatePath: "", privateKeyPath: "", expiresAt: "" } : {})
    };
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(persistedEnvironmentState({
      [accountId]: {
        accountId,
        environmentType: "sandbox",
        profiles: [profile]
      }
    }, { schemaVersion })));

    await expect(store.load()).rejects.toMatchObject({
      code: "invalid-environment-schema",
      message: expect.stringContaining("1234567-sb1")
    });
  });

  it("detects duplicates against legacy uppercase underscore keys", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(persistedEnvironmentState({
      "1234567_SB1": {
        accountId: "1234567_SB1",
        environmentType: "sandbox",
        profiles: [{ id: "legacy-profile", status: "draft", clientId: "", createdAt: "2026-01-01T00:00:00.000Z" }]
      }
    })));

    await expect(store.createEnvironment({ accountId: "1234567-sb1", environmentType: "sandbox" }))
      .rejects.toMatchObject({ code: "duplicate-account-id" });
  });

  it("updates both account keys and downgrades verified credentials", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    const created = await store.createEnvironment({ accountId: "1234567_SB1", environmentType: "sandbox", clientId: "client-old" });
    const verified = await store.markVerified(created.profile.id);

    const updated = await store.updateEnvironment(created.profile.id, { accountId: "7654321_SB2" });
    const state = await store.reload();

    expect(state.environments).not.toHaveProperty("1234567-sb1");
    expect(state.environments["7654321-sb2"].accountId).toBe("7654321-sb2");
    expect(updated.profile).toMatchObject({ id: verified.id, status: "registered", clientId: "client-old" });
    expect(updated.profile.verifiedAt).toBeUndefined();
    expect(updated.credentialsInvalidated).toBe(true);
  });

  it("preserves verified metadata when only the environment type changes", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    const created = await store.createEnvironment({ accountId: "1234567", environmentType: "production", clientId: "client-id" });
    const verified = await store.markVerified(created.profile.id);

    const updated = await store.updateEnvironment(created.profile.id, { environmentType: "sandbox" });
    const persisted = await store.reload();

    expect(updated.changed).toBe(true);
    expect(updated.changedFields).toEqual(["environmentType"]);
    expect(updated.profile).toMatchObject({ status: "verified", verifiedAt: verified.verifiedAt, id: verified.id });
    expect(updated.credentialsInvalidated).toBe(false);
    expect(persisted.environments["1234567"]).toMatchObject({
      environmentType: "sandbox",
      profiles: [{ id: verified.id, status: "verified", verifiedAt: verified.verifiedAt }]
    });
  });

  it("skips disk writes for an unchanged environment update", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    const created = await store.createEnvironment({ accountId: "1234567_SB1", environmentType: "sandbox", clientId: "client-id" });
    const originalTime = (await stat(store.paths.environmentFile)).mtimeMs;

    const result = await store.updateEnvironment(created.profile.id, { accountId: "1234567-sb1", environmentType: "sandbox", clientId: "client-id" });

    expect(result.changed).toBe(false);
    expect((await stat(store.paths.environmentFile)).mtimeMs).toBe(originalTime);
  });

  it("serializes concurrent mutations and backs up corrupt bytes before reset", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await Promise.all([
      store.createEnvironment({ accountId: "1234567_SB1", environmentType: "sandbox" }),
      store.addAllocatedPort(50001),
      store.addSuiteApps(["com.acme.tools"])
    ]);
    expect((await store.getState()).allocatedPorts).toContain(50001);
    expect((await store.getState()).SuiteApps).toContain("com.acme.tools");
    expect(Object.keys((await store.getState()).environments)).toContain("1234567-sb1");

    const corrupted = Buffer.from("{\r\n invalid json \x00", "utf8");
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, corrupted);
    const { backupPath } = await store.backupAndResetCorrupted();
    expect((await readFile(backupPath)).equals(corrupted)).toBe(true);
    expect((await store.reload()).environments).toEqual({});
  });

  it("keeps Public Client IDs for different account IDs in independent profiles", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const sandbox = await store.createDraftProfile("1234567-sb1", "sandbox");
    const production = await store.createDraftProfile("1234567", "production");
    await store.registerProfile(sandbox.profile.id, "sandbox-client");
    await store.registerProfile(production.profile.id, "production-client");

    const state = await store.getState();
    expect(state.environments["1234567-sb1"].profiles[0]).toMatchObject({ clientId: "sandbox-client" });
    expect(state.environments["1234567"].profiles[0]).toMatchObject({ clientId: "production-client" });
    expect(state.environments["1234567-sb1"].profiles[0].id).not.toBe(state.environments["1234567"].profiles[0].id);
    const gitIgnore = await readFile(join(root, ".gitignore"), "utf8");
    expect(gitIgnore).toContain("/.netsuite-mcp/logs/");
    expect(gitIgnore).toContain("/.vscode/mcp.json");
    expect(gitIgnore).toContain("/.mcp.json");
    expect(gitIgnore).not.toContain("/.netsuite-mcp/\n");
  });

  it("refuses to silently change an existing environment type", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    await store.createDraftProfile("1234567", "production");
    await expect(store.createDraftProfile("1234567", "sandbox")).rejects.toThrow("环境标签");
  });

  it("creates an editable client-only template without token, secret or certificate fields", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    expect(await store.ensureConfigurationTemplate()).toBe("initialized");
    expect(await store.ensureConfigurationTemplate()).toBe("unchanged");

    const profile = (await store.getState()).environments.YOUR_NETSUITE_ACCOUNT_ID.profiles[0];
    expect(profile).toMatchObject({ status: "draft", clientId: "" });
    expect(Object.keys(profile)).toEqual(["id", "status", "clientId", "createdAt"]);
    const persisted = await readFile(store.paths.environmentFile, "utf8");
    expect(JSON.parse(persisted)).toMatchObject({
      listener: { host: "127.0.0.1", port: 0 },
      allocatedPorts: [],
      toolsMode: "suiteapps",
      SuiteApps: ["com.netsuite.mcpstandardtools"],
      knownSuiteApps: []
    });
    expect(JSON.parse(persisted)).not.toHaveProperty("schemaVersion");
    expect(persisted).not.toMatch(/certificate|private.?key|access.?token|refresh.?token|client.?secret/i);
  });

  it("initializes a whitespace-only environment file as a complete editable template", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, " \r\n\t ");
    expect(await store.ensureConfigurationTemplate()).toBe("initialized");
    expect((await store.getState()).environments.YOUR_NETSUITE_ACCOUNT_ID.profiles).toHaveLength(1);
  });

  it("initializes a missing or blank file with the selected environment and no schemaVersion", async () => {
    const sandboxStore = new EnvironmentStore(await createWorkspace());
    const sandbox = await sandboxStore.addEnvironmentTemplate("sandbox");
    expect(sandbox).toMatchObject({ status: "initialized", accountId: "YOUR_NETSUITE_ACCOUNT_ID-sb1" });
    const sandboxState = JSON.parse(await readFile(sandboxStore.paths.environmentFile, "utf8"));
    expect(Object.keys(sandboxState.environments)).toEqual(["YOUR_NETSUITE_ACCOUNT_ID-sb1"]);
    expect(sandboxState.environments["YOUR_NETSUITE_ACCOUNT_ID-sb1"].profiles[0]).toMatchObject({ status: "draft", clientId: "" });
    expect(sandboxState).not.toHaveProperty("schemaVersion");

    const productionRoot = await createWorkspace();
    const productionStore = new EnvironmentStore(productionRoot);
    await mkdir(productionStore.paths.dataDirectory, { recursive: true });
    await writeFile(productionStore.paths.environmentFile, " \n\t");
    const production = await productionStore.addEnvironmentTemplate("production");
    expect(production).toMatchObject({ status: "initialized", accountId: "YOUR_NETSUITE_ACCOUNT_ID" });
    expect(JSON.parse(await readFile(productionStore.paths.environmentFile, "utf8")).environments.YOUR_NETSUITE_ACCOUNT_ID.environmentType).toBe("production");
  });

  it.each([
    [["1234567-sb1"], "1234567-sb2"],
    [["1234567-sb2"], "1234567-sb3"],
    [["1234567_SB2"], "1234567-sb3"],
    [["1234567-sb1", "1234567-sb3"], "1234567-sb4"]
  ])("adds sandbox after the highest existing number: %j → %s", async (keys, expected) => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const environments = Object.fromEntries(keys.map((accountId) => [accountId, {
      accountId,
      environmentType: "sandbox",
      profiles: [{ id: `profile-${accountId}`, status: "draft", createdAt: "2026-01-01T00:00:00.000Z" }]
    }]));
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(persistedEnvironmentState(environments)));

    expect(await store.addEnvironmentTemplate("sandbox")).toMatchObject({ status: "appended", accountId: expected });
    const state = JSON.parse(await readFile(store.paths.environmentFile, "utf8"));
    expect(state.environments[expected].environmentType).toBe("sandbox");
    expect(state).not.toHaveProperty("schemaVersion");
  });

  it("preserves existing state when appending and derives the sandbox prefix from production", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const existing = {
      accountId: "1234567",
      environmentType: "production",
      profiles: [{ id: "verified-profile", status: "verified", clientId: "keep-client", createdAt: "2026-01-01T00:00:00.000Z", verifiedAt: "2026-01-02T00:00:00.000Z" }]
    };
    const initial = persistedEnvironmentState({ "1234567": existing }, { listener: { host: "127.0.0.1", port: 53123 }, allocatedPorts: [54000] });
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(initial));

    expect(await store.addEnvironmentTemplate("sandbox")).toMatchObject({ status: "appended", accountId: "1234567-sb1" });
    const state = JSON.parse(await readFile(store.paths.environmentFile, "utf8"));
    expect(state.workspaceId).toBe(initial.workspaceId);
    expect(state.listener).toEqual(initial.listener);
    expect(state.allocatedPorts).toEqual(initial.allocatedPorts);
    expect(state.environments["1234567"]).toEqual(existing);
  });

  it("strips the sandbox suffix when the source account has a production label", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    await store.createEnvironment({ accountId: "1234567-sb1", environmentType: "production" });

    await expect(store.addEnvironmentTemplate("sandbox")).resolves.toMatchObject({ status: "appended", accountId: "1234567-sb2" });
  });

  it("uses the production fallback when the default template key is occupied", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await store.createDraftProfile("YOUR_NETSUITE_ACCOUNT_ID", "sandbox");

    expect(await store.addEnvironmentTemplate("production")).toMatchObject({ status: "appended", accountId: "YOUR_PRODUCTION_ACCOUNT_ID" });
  });

  it("derives production from an existing sandbox account and refuses when both placeholders are occupied", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await store.createDraftProfile("1234567-sb1", "sandbox");
    expect(await store.addEnvironmentTemplate("production")).toMatchObject({ status: "appended", accountId: "1234567" });

    const occupiedRoot = await createWorkspace();
    const occupiedStore = new EnvironmentStore(occupiedRoot);
    await occupiedStore.createDraftProfile("YOUR_NETSUITE_ACCOUNT_ID", "sandbox");
    await occupiedStore.createDraftProfile("YOUR_PRODUCTION_ACCOUNT_ID", "sandbox");
    const original = await readFile(occupiedStore.paths.environmentFile, "utf8");
    await expect(occupiedStore.addEnvironmentTemplate("production")).rejects.toMatchObject({ code: "environment-type-mismatch" });
    expect(await readFile(occupiedStore.paths.environmentFile, "utf8")).toBe(original);
  });

  it("skips production without writing when any production already exists", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await store.createDraftProfile("1234567", "production");
    const original = await readFile(store.paths.environmentFile, "utf8");
    const fixedTime = new Date("2026-01-01T00:00:00.000Z");
    await utimes(store.paths.environmentFile, fixedTime, fixedTime);
    const originalMtime = (await stat(store.paths.environmentFile)).mtimeMs;

    expect(await store.addEnvironmentTemplate("production")).toEqual({ status: "skipped" });
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(original);
    expect((await stat(store.paths.environmentFile)).mtimeMs).toBe(originalMtime);
  });

  it("reads the latest disk contents instead of overwriting manual edits from its cache", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.getState();
    const diskState = JSON.parse(await readFile(store.paths.environmentFile, "utf8"));
    diskState.environments["1234567-sb1"].profiles[0].clientId = "manual-edit";
    await writeFile(store.paths.environmentFile, JSON.stringify(diskState));

    await store.addEnvironmentTemplate("sandbox");
    const updated = JSON.parse(await readFile(store.paths.environmentFile, "utf8"));
    expect(updated.environments["1234567-sb1"].profiles[0].clientId).toBe("manual-edit");
    expect(updated.environments["1234567-sb2"]).toBeDefined();
  });

  it("safely completes a partial schema while retaining a manually entered Public Client ID", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify({
      environments: { "1234567-sb1": { profiles: [{ clientId: "existing-client-id" }] } }
    }));

    expect(await store.ensureConfigurationTemplate()).toBe("completed");
    const profile = (await store.getState()).environments["1234567-sb1"].profiles[0];
    expect(profile).toMatchObject({ clientId: "existing-client-id", status: "draft" });
    expect(profile.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(Date.parse(profile.createdAt)).toBeGreaterThan(0);
  });

  it("migrates the known v1 certificate metadata by preserving only Public Client ID", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const legacy = {
      schemaVersion: 1,
      workspaceId: "workspace-id",
      listener: { host: "127.0.0.1", port: 53123 },
      knownSuiteApps: ["com.team.tools"],
      environments: {
        "1234567-sb1": {
          accountId: "1234567-sb1",
          environmentType: "sandbox",
          profiles: [{
            id: "legacy-profile", access: "read", status: "verified", clientId: "legacy-client", certificateId: "legacy-cert",
            publicCertificatePath: "certificates/legacy.public.pem", privateKeyPath: "certificates/legacy.private.dpapi",
            expiresAt: "2027-07-28T00:00:00.000Z", createdAt: "2026-07-28T00:00:00.000Z"
          }]
        }
      }
    };
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(legacy));

    expect(await store.ensureConfigurationTemplate()).toBe("completed");
    const persisted = await readFile(store.paths.environmentFile, "utf8");
    expect(JSON.parse(persisted)).not.toHaveProperty("schemaVersion");
    expect(JSON.parse(persisted).allocatedPorts).toEqual([]);
    expect(JSON.parse(persisted).knownSuiteApps).toEqual(["com.team.tools"]);
    expect(JSON.parse(persisted).allocatedPorts).toEqual([]);
    expect(persisted).toContain("legacy-client");
    expect(persisted).not.toMatch(/certificate|privateKey|expiresAt|access/);
  });

  it("migrates v2 read/write profiles by selecting the verified one and removing access", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const v2 = {
      schemaVersion: 2,
      workspaceId: "workspace-id",
      listener: { host: "127.0.0.1", port: 53123 },
      allocatedPorts: [53123],
      environments: {
        "1234567-sb1": {
          accountId: "1234567-sb1",
          environmentType: "sandbox",
          profiles: [
            { id: "read-profile", access: "read", status: "verified", clientId: "read-client", createdAt: "2026-07-28T00:00:00.000Z", verifiedAt: "2026-07-28T12:00:00.000Z" },
            { id: "write-profile", access: "write", status: "draft", clientId: "write-client", createdAt: "2026-07-28T00:00:00.000Z" }
          ]
        }
      }
    };
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(v2));

    expect(await store.ensureConfigurationTemplate()).toBe("completed");
    const state = await store.getState();
    expect(state).not.toHaveProperty("schemaVersion");
    expect(state.knownSuiteApps).toEqual([]);
    const profiles = state.environments["1234567-sb1"].profiles;
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ id: "read-profile", status: "verified", clientId: "read-client" });
    expect(profiles[0]).not.toHaveProperty("access");
  });

  it("migrates v2 by preferring a profile with clientId when none is verified", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const v2 = {
      schemaVersion: 2,
      workspaceId: "workspace-id",
      listener: { host: "127.0.0.1", port: 53123 },
      allocatedPorts: [],
      environments: {
        "1234567-sb1": {
          accountId: "1234567-sb1",
          environmentType: "sandbox",
          profiles: [
            { id: "read-profile", access: "read", status: "draft", clientId: "", createdAt: "2026-07-28T00:00:00.000Z" },
            { id: "write-profile", access: "write", status: "draft", clientId: "write-client", createdAt: "2026-07-28T00:00:00.000Z" }
          ]
        }
      }
    };
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(v2));

    await store.ensureConfigurationTemplate();
    const profiles = (await store.getState()).environments["1234567-sb1"].profiles;
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ id: "write-profile", clientId: "write-client" });
  });

  it("loads a pre-allocation v2 environment and persists the shared port index on the next save", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify({
      schemaVersion: 3,
      workspaceId: "workspace-id",
      listener: { host: "127.0.0.1", port: 53123 },
      environments: {}
    }));

    expect((await store.getState()).allocatedPorts).toEqual([]);
    await store.setListenerPort(53123);
    const persisted = JSON.parse(await readFile(store.paths.environmentFile, "utf8"));
    expect(persisted.allocatedPorts).toEqual([]);
    expect(persisted).not.toHaveProperty("schemaVersion");
  });

  it("strips schemaVersion 3 on completion while preserving saved values", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const legacy = {
      ...persistedEnvironmentState({
        "1234567-sb1": {
          accountId: "1234567-sb1",
          environmentType: "sandbox",
          profiles: [{ id: "existing-profile", status: "registered", clientId: "keep-client", createdAt: "2026-01-01T00:00:00.000Z" }]
        }
      }, { listener: { host: "127.0.0.1", port: 53123 }, allocatedPorts: [54000] }),
      schemaVersion: 3
    };
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(legacy));

    expect((await store.getState()).environments["1234567-sb1"].profiles[0].clientId).toBe("keep-client");
    expect(await store.ensureConfigurationTemplate()).toBe("completed");
    const persisted = JSON.parse(await readFile(store.paths.environmentFile, "utf8"));
    expect(persisted).not.toHaveProperty("schemaVersion");
    expect(persisted.listener).toEqual(legacy.listener);
    expect(persisted.allocatedPorts).toEqual(legacy.allocatedPorts);
    expect(persisted.environments["1234567-sb1"].profiles[0].clientId).toBe("keep-client");
  });

  it.each([0, 4, "3", null])("rejects unsupported schemaVersion %j without changing the file", async (schemaVersion) => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const raw = JSON.stringify({ ...persistedEnvironmentState(), schemaVersion });
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, raw);

    await expect(store.getState()).rejects.toMatchObject({ code: "invalid-environment-schema" });
    await expect(store.ensureConfigurationTemplate()).rejects.toMatchObject({ code: "invalid-environment-schema" });
    await expect(store.addEnvironmentTemplate("sandbox")).rejects.toMatchObject({ code: "invalid-environment-schema" });
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(raw);
  });

  it("migrates the legacy data-directory ignore rule while retaining local Agent configuration ignores", async () => {
    const root = await createWorkspace();
    await writeFile(join(root, ".gitignore"), "/.netsuite-mcp/\n/.vscode/mcp.json\n/.mcp.json\nnode_modules/\n");
    const store = new EnvironmentStore(root);
    await store.createDraftProfile("1234567-sb1", "sandbox");

    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("/.vscode/mcp.json\n/.mcp.json\nnode_modules/\n/.netsuite-mcp/logs/\n");
  });

  it("does not append a logs rule when the entire data directory is ignored", async () => {
    const root = await createWorkspace();
    const original = "/.netsuite-mcp\n/.vscode/mcp.json\n/.mcp.json\nnode_modules/\n";
    await writeFile(join(root, ".gitignore"), original);
    const store = new EnvironmentStore(root);
    await store.createDraftProfile("1234567-sb1", "sandbox");

    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe(original);
  });

  it("rejects unknown sensitive fields without overwriting the original file", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const raw = JSON.stringify({ environments: { "1234567-sb1": { profiles: [{ clientId: "keep-client", accessToken: "must-not-persist" }] } } }, null, 2);
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, raw);
    await expect(store.ensureConfigurationTemplate()).rejects.toThrow("结构不受当前扩展支持");
    await expect(store.addEnvironmentTemplate("sandbox")).rejects.toMatchObject({ code: "invalid-environment-schema" });
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(raw);
  });

  it("rejects malformed JSON and type errors without overwriting the original file", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, "{ \"environments\": [");
    await expect(store.ensureConfigurationTemplate()).rejects.toThrow("不是有效 JSON");
    await writeFile(store.paths.environmentFile, JSON.stringify({ listener: { host: "127.0.0.1", port: "53123" } }));
    await expect(store.ensureConfigurationTemplate()).rejects.toThrow("结构不受当前扩展支持");
  });

  it("defaults legacy tools settings and safely adds, switches, removes, and resets SuiteApps", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(persistedEnvironmentState()));

    expect(await store.getToolsConfig()).toEqual({ toolsMode: "suiteapps", suiteApps: ["com.netsuite.mcpstandardtools"] });
    expect(await store.addSuiteApps(["com.acme.tools", "com.acme.tools"])).toMatchObject({
      config: { toolsMode: "suiteapps", suiteApps: ["com.netsuite.mcpstandardtools", "com.acme.tools"] },
      added: ["com.acme.tools"]
    });
    expect(await store.setToolsModeAll()).toEqual({ toolsMode: "all", suiteApps: ["com.netsuite.mcpstandardtools", "com.acme.tools"] });
    expect(await store.removeSuiteApps(["com.netsuite.mcpstandardtools", "com.acme.tools"])).toEqual({
      config: { toolsMode: "suiteapps", suiteApps: [] }, removed: ["com.netsuite.mcpstandardtools", "com.acme.tools"]
    });
    expect(await store.resetToolsConfig()).toEqual({ toolsMode: "suiteapps", suiteApps: ["com.netsuite.mcpstandardtools"] });
    expect(await store.getKnownSuiteApps()).toEqual(["com.acme.tools"]);
  });

  it.each([
    ["non-array", "com.acme.tools"],
    ["invalid ID", ["../escape"]],
    ["non-normalized ID", ["Com.Acme.Tools"]],
    ["duplicates", ["com.acme.tools", "com.acme.tools"]]
  ])("rejects %s knownSuiteApps without changing the file", async (_label, knownSuiteApps) => {
    const store = new EnvironmentStore(await createWorkspace());
    const original = JSON.stringify(persistedEnvironmentState({}, { toolsMode: "suiteapps", SuiteApps: ["com.netsuite.mcpstandardtools"], knownSuiteApps }));
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, original);
    await expect(store.ensureConfigurationTemplate()).rejects.toMatchObject({ code: "invalid-environment-schema" });
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(original);
  });

  it.each([1, 2])("rejects invalid knownSuiteApps in schema v%i without changing bytes", async (schemaVersion) => {
    const store = new EnvironmentStore(await createWorkspace());
    const legacy = {
      schemaVersion,
      workspaceId: "workspace-id",
      listener: { host: "127.0.0.1", port: 53123 },
      allocatedPorts: [],
      knownSuiteApps: ["Com.Acme.Tools"],
      environments: {
        "1234567-sb1": {
          accountId: "1234567-sb1",
          environmentType: "sandbox",
          profiles: schemaVersion === 1
            ? [{ id: "profile", access: "read", status: "registered", clientId: "keep", certificateId: "cert", publicCertificatePath: "cert.pub", privateKeyPath: "cert.key", expiresAt: "2027-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" }]
            : [{ id: "profile", access: "read", status: "registered", clientId: "keep", createdAt: "2026-01-01T00:00:00.000Z" }]
        }
      }
    };
    const original = JSON.stringify(legacy);
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, original);
    await expect(store.ensureConfigurationTemplate()).rejects.toMatchObject({ code: "invalid-environment-schema" });
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(original);
  });

  it.each(["remove", "reset"])("records pre-existing SuiteApps when tools are %s", async (action) => {
    const store = new EnvironmentStore(await createWorkspace());
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(persistedEnvironmentState({}, {
      toolsMode: "suiteapps",
      SuiteApps: ["com.netsuite.mcpstandardtools", "com.old.tools"]
    })));
    if (action === "remove") await store.removeSuiteApps(["com.old.tools"]);
    else await store.resetToolsConfig();
    expect(await store.getKnownSuiteApps()).toEqual(["com.old.tools"]);
  });

  it("completes a legacy current file with empty knownSuiteApps and preserves its clientId", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    const state = persistedEnvironmentState({ "1234567-sb1": {
      accountId: "1234567-sb1", environmentType: "sandbox",
      profiles: [{ id: "profile", status: "registered", clientId: "keep-client", createdAt: "2026-01-01T00:00:00.000Z" }]
    } });
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, JSON.stringify(state));
    expect(await store.ensureConfigurationTemplate()).toBe("completed");
    expect((await store.getState()).knownSuiteApps).toEqual([]);
    expect((await store.findProfile("profile"))?.profile.clientId).toBe("keep-client");
  });

  it("rejects an invalid persisted SuiteApp without changing its bytes", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    const original = JSON.stringify(persistedEnvironmentState({}, { toolsMode: "suiteapps", SuiteApps: ["../escape"] }));
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, original);
    await expect(store.ensureConfigurationTemplate()).rejects.toMatchObject({ code: "invalid-environment-schema" });
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(original);
  });

  it.each([
    ["bad toolsMode", { toolsMode: "custom", SuiteApps: ["com.acme.tools"] }],
    ["non-array SuiteApps", { toolsMode: "suiteapps", SuiteApps: "com.acme.tools" }],
    ["duplicate SuiteApps", { toolsMode: "suiteapps", SuiteApps: ["com.acme.tools", "com.acme.tools"] }]
  ])("rejects %s without changing the file", async (_label, tools) => {
    const store = new EnvironmentStore(await createWorkspace());
    const original = JSON.stringify(persistedEnvironmentState({}, tools));
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, original);
    await expect(store.ensureConfigurationTemplate()).rejects.toMatchObject({ code: "invalid-environment-schema" });
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(original);
  });

  it.each([1, 2])("rejects invalid SuiteApps on schema v%s without changing the file", async (schemaVersion) => {
    const store = new EnvironmentStore(await createWorkspace());
    const profileRecord = schemaVersion === 2
      ? { id: "id", access: "read", status: "draft", clientId: "client", createdAt: "2026-01-01T00:00:00.000Z" }
      : { id: "id", access: "read", status: "draft", clientId: "client", publicCertificatePath: "a", privateKeyPath: "b", expiresAt: "2027-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" };
    const original = JSON.stringify({
      schemaVersion,
      workspaceId: "workspace-id",
      listener: { host: "127.0.0.1", port: 0 },
      ...(schemaVersion === 2 ? { allocatedPorts: [] } : {}),
      toolsMode: "custom",
      SuiteApps: ["com.acme.tools"],
      environments: { "1234567-sb1": { accountId: "1234567-sb1", environmentType: "sandbox", profiles: [profileRecord] } }
    });
    await mkdir(store.paths.dataDirectory, { recursive: true });
    await writeFile(store.paths.environmentFile, original);
    await expect(store.ensureConfigurationTemplate()).rejects.toMatchObject({ code: "invalid-environment-schema" });
    expect(await readFile(store.paths.environmentFile, "utf8")).toBe(original);
  });

  it("preserves a manual clientId when adding SuiteApps from cached state", async () => {
    const store = new EnvironmentStore(await createWorkspace());
    const created = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.getState();
    const disk = JSON.parse(await readFile(store.paths.environmentFile, "utf8"));
    disk.environments["1234567-sb1"].profiles[0].clientId = "manual-client";
    await writeFile(store.paths.environmentFile, JSON.stringify(disk));
    await store.addSuiteApps(["com.acme.tools"]);
    expect((await store.findProfile(created.profile.id))?.profile.clientId).toBe("manual-client");
  });

  it("reverts a verified profile to registered on markRegistered", async () => {
    const root = await createWorkspace();
    const store = new EnvironmentStore(root);
    const created = await store.createDraftProfile("1234567-sb1", "sandbox");
    await store.registerProfile(created.profile.id, "client-id");
    await store.markVerified(created.profile.id);
    expect((await store.findProfile(created.profile.id))?.profile.status).toBe("verified");

    await store.markRegistered(created.profile.id);
    const profile = (await store.findProfile(created.profile.id))?.profile;
    expect(profile?.status).toBe("registered");
    expect(profile?.verifiedAt).toBeUndefined();
  });
});

async function createWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "netsuite-mcp-tools-"));
  temporaryRoots.push(root);
  return root;
}

function persistedEnvironmentState(environments: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: "workspace-id",
    listener: { host: "127.0.0.1", port: 0 },
    allocatedPorts: [],
    environments,
    ...overrides
  };
}
