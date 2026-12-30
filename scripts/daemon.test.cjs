const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile, readFile, readdir } = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { once } = require("node:events");
const { createServer, createConnection } = require("node:net");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { Control, Offline, protocol } = require("../out/control");
const { WindowsSecrets, History } = require("../out/windows");
const { EnvironmentStore } = require("../out/config/environment-store");

test("usage errors write only stderr and exit with code 2", async () => {
  const missingProfile = ["start", "switch", "preview", "all", "reset", "authorize", "update", "delete", "add", "remove", "install"].map(action => [action, "--workspace", __filename]);
  for (const args of [[], ["--help"], ["--unknown"], ["start"], ...missingProfile, ...[
    ["create"], ["create","--account","bad!","--type","sandbox"], ["create","--account","123","--type","test"],
    ["update","--profile","p"], ["update","--profile","p","--client-id","Bearer private-sample"],
    ["delete","--profile","p"], ["backup-reset"], ["tools","--yes"], ["candidates","--profile","p"],
    ["redirect-uri","--client","all"], ["clean"], ["clean","--client","constructor"],
    ["install","--profile","p","--client","invalid"], ["add","--profile","p","--apps","bad"],
    ["remove","--profile","p"], ["start","--profile","a","--profile","b"]
  ].map(args => [...args,"--workspace",__filename])]) {
    await assert.rejects(promisify(execFile)(process.execPath, ["out/cli.js", ...args]), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, "");
      assert.doesNotMatch(error.stderr, /private-sample/);
      assert.match(error.stderr, /netsuite-mcp status/);
      return true;
    });
  }
});

test("Windows daemon, independent clients and protected storage", {
  skip: process.platform !== "win32", timeout: 90000
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "netsuite daemon-"));
  const previous = process.env.LOCALAPPDATA;
  const oldCline = process.env.CLINE_MCP_SETTINGS_PATH;
  process.env.CLINE_MCP_SETTINGS_PATH = join(root, "cline.json");
  process.env.LOCALAPPDATA = root;
  const entry = join(root, "fake.cjs");
  const client = new Control(root, entry);
  const other = new Control(root.toUpperCase(), entry);
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,
    ["out/cli.js", ...args, "--workspace", root])).stdout);
  t.after(async () => {
    await client.request("stop").catch(() => {});
    process.env.LOCALAPPDATA = previous;
    if (oldCline === undefined) delete process.env.CLINE_MCP_SETTINGS_PATH;
    else process.env.CLINE_MCP_SETTINGS_PATH = oldCline;
    await delay(600);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const history = new History(join(root,"history"));
  await history.addSuiteApps(["com.acme.tools"]);
  await writeFile(join(root,"history","app-com.acme.fake.123.456.11111111-1111-1111-1111-111111111111.tmp"),"");
  assert.deepEqual(await history.getKnownSuiteApps(), ["com.acme.tools"]);
  assert.equal((await cli("status")).state, "offline");
  const store = new EnvironmentStore(root);
  const blocked = createServer();
  blocked.listen(0, "127.0.0.1");
  await once(blocked, "listening");
  t.after(() => blocked.close());
  const port = blocked.address().port;
  await store.setListenerPort(port);
  await store.addSuiteApps(["com.acme.tools"]);
  const ids = [];
  for (const accountId of ["1234567-sb1", "1234567-sb2", "1234567-sb3"]) {
    const { profile } = await store.createEnvironment({ accountId, clientId: "demo-client", environmentType: "sandbox" });
    await store.markVerified(profile.id);
    ids.push(profile.id);
  }
  const [a,b,c] = ids;
  const dir = join(root, "NetSuiteMcp", client.location.key);
  const binding = id => JSON.stringify([store.getWorkspaceId(), "1234567-sb" + (ids.indexOf(id)+1), "demo-client"]);
  const secrets = new WindowsSecrets(join(dir,"secrets"), binding);
  const sample = "private-sample".repeat(2048);
  await secrets.set(a, sample);
  assert.equal((await secrets.get(a)) === sample, true);
  const folder = join(dir,"secrets");
  assert.equal((await readFile(join(folder,(await readdir(folder))[0]),"utf8")).includes("private-sample"), false);
  await secrets.delete(a);
  assert.equal(await secrets.get(a), undefined);
  for (const id of [b,c]) {
    await secrets.set(id, JSON.stringify({ accessToken: "private-sample", refreshToken: "private-refresh", expiresAt: Date.now()+3600000 }));
  }
  await writeFile(join(dir,"active.json"), JSON.stringify({ activeProfileId: b }));
  await writeFile(entry, `
    require("node:https").request = () => { throw Error("No external network in tests"); };
    const localFetch = global.fetch;
    global.fetch = async (url, options) => {
      if (String(url).endsWith("/token")) {
        require("node:fs").appendFileSync(__dirname+"/calls","exchange\\n");
        return Response.json({access_token:"private-sample", refresh_token:"private-refresh", expires_in:3600});
      }
      if (String(url).includes("sb3")) return new Response("bad", {status:503});
      const rpc = JSON.parse(options.body);
      require("node:fs").appendFileSync(__dirname+"/calls",rpc.method+"\\n");
      return Response.json({jsonrpc:"2.0",id:rpc.id,result:{tools:[{name:"demo"}]}});
    };
    require("node:child_process").spawn = new Proxy(require("node:child_process").spawn, {
      apply(fn,self,args) {
        if (/rundll32/i.test(args[0])) {
          const query = new URL(args[1][1]).searchParams;
          const callback = new URL(query.get("redirect_uri"));
          if (callback.hostname !== "127.0.0.1" || query.get("code_challenge_method") !== "S256") throw Error("Bad callback");
          callback.searchParams.set("state",query.get("state"));
          callback.searchParams.set("code","fake-code");
          const child = new (require("node:events").EventEmitter)();
          setImmediate(() => {
            child.emit("spawn");
            if (!require("node:fs").existsSync(__dirname+"/hold")) void localFetch(callback, {headers:{origin:"null"}});
          });
          return child;
        }
        return Reflect.apply(fn,self,args);
      }
    });
    require(${JSON.stringify(resolve("out/daemon.js"))}).daemon(process.argv[2]);
  `);
  await Promise.all([client.ensure(), other.ensure()]);
  const initial = await client.status();
  assert.equal(initial.pid, (await other.status()).pid);
  assert.equal(initial.state, "disconnected");
  const pipe = "\\\\.\\pipe\\" + client.location.name;
  for (let i=0; i<15; i++) {
    const brief = createConnection(pipe);
    await once(brief,"connect");
    brief.destroy();
    assert.equal((await other.status()).pid,initial.pid);
  }
  const malformed = createConnection(pipe);
  malformed.write("bad-json\n");
  const [invalid] = await once(malformed,"data");
  assert.deepEqual(JSON.parse(invalid), {protocol,key:client.location.key,code:"control-invalid",error:"控制请求失败"});
  malformed.destroy();
  for (const [version,key] of [[protocol+1,client.location.key],[protocol,"wrong"]]) {
    const socket = createConnection("\\\\.\\pipe\\" + client.location.name);
    socket.write(JSON.stringify({protocol:version,key,action:"stop",args:[]})+"\n");
    const [reply] = await once(socket,"data");
    assert.equal(JSON.parse(reply).code,"control-invalid");
    socket.destroy();
  }
  await assert.rejects(client.request("start",a), { code:"listener-port-occupied" });
  assert.equal((await store.reload()).listener.port,port);
  blocked.close();
  await once(blocked,"close");
  const created = await cli("create","--account","1234567_SB4","--type","sandbox","--client-id","public-example");
  assert.equal(created.redirectUri,(await cli("redirect-uri")).redirectUri);
  assert.match(created.redirectUri,/\/oauth\/callback$/);
  const edit = ["update","--profile",created.id,"--client-id","replacement"];
  assert.equal((await cli(...edit)).willInvalidateCredentials,true);
  assert.equal((await store.reload()).environments["1234567-sb4"].profiles[0].clientId,"public-example");
  assert.equal((await cli(...edit,"--yes")).credentialsInvalidated,true);
  await cli("delete","--profile",created.id,"--yes");
  assert.equal((await store.reload()).environments["1234567-sb4"],undefined);
  async function cancelBrowserWait(action, staleId) {
    await writeFile(join(root,"hold"), "");
    const cancelled = assert.rejects(client.request(action,a), { code:"authorization-cancelled" });
    let pending;
    for (let i = 0; i < 200; i++) {
      pending = await other.status();
      if (pending.state === "authorizing") break;
      await delay(50);
    }
    assert.ok(pending.authorizationId);
    await assert.rejects(other.request("authorize",a), { code:"connection-busy" });
    await other.request("cancelAuthorization", staleId);
    assert.equal((await other.status()).authorizationId, pending.authorizationId);
    await other.request("cancelAuthorization", pending.authorizationId);
    await cancelled;
    await rm(join(root,"hold"));
    return pending.authorizationId;
  }
  const staleId = await cancelBrowserWait("start", "stale");
  assert.equal((await other.status()).state, "disconnected");
  assert.equal((await other.status()).listening, false);
  await Promise.all([client.request("start",a),other.request("start",a)]);
  const beforeCancel = await secrets.get(a);
  await cancelBrowserWait("authorize", staleId);
  assert.equal((await other.status()).state, "connected");
  assert.equal((await secrets.get(a)) === beforeCancel, true);
  const status = await cli("status");
  assert.equal(status.active,a);
  const calls = (await readFile(join(root,"calls"),"utf8")).trim().split("\n");
  assert.equal(calls.filter(m => m === "exchange").length, 1);
  assert.equal(calls.filter(m => m === "initialize").length, 2);
  assert.equal(calls.filter(m => m === "tools/list").length, 2);
  const headers = { "content-type": "application/json" };
  const rpc = (method, id) => fetch(status.url, { method: "POST", headers,
    body: JSON.stringify({jsonrpc:"2.0", method, id, params:{}}) });
  const init = await rpc("initialize", 1);
  assert.equal(init.status, 200);
  headers["mcp-session-id"] = init.headers.get("mcp-session-id");
  assert.ok(headers["mcp-session-id"]);
  assert.ok((await rpc("notifications/initialized")).ok);
  const list = await rpc("tools/list", 2);
  assert.equal((await list.json()).result.tools[0].name, "demo");
  const logs = await readFile(join(store.paths.logsDirectory, "netsuite-mcp.log"), "utf8");
  assert.doesNotMatch(logs + JSON.stringify(status), /private-sample|private-refresh|fake-code|code_challenge=/);
  await assert.rejects(client.request("start",b), /switch/);
  await assert.rejects(client.request("switch",c));
  assert.equal((await client.status()).active,a);
  assert.equal((await fetch(status.url, { headers:{ origin:"https://bad.invalid" }})).status,403);
  assert.deepEqual((await cli("add","--profile",a,"--apps","com.example.extra")).added,["com.example.extra"]);
  assert.ok((await cli("tools")).suiteApps.includes("com.example.extra"));
  assert.ok((await cli("candidates")).candidates.some(item => item.id === "com.example.extra"));
  assert.deepEqual((await cli("remove","--profile",a,"--apps","com.example.extra")).removed,["com.example.extra"]);
  await cli("install","--profile",a,"--client","copilot");
  const config = join(root, ".vscode", "mcp.json");
  assert.ok((await readFile(config,"utf8")).includes(status.url));
  const original = await readFile(config,"utf8");
  assert.doesNotMatch(original,/private-sample|private-refresh|fake-code/);
  await cli("clean","--client","copilot");
  assert.ok(!(await readFile(config,"utf8")).includes(status.url));
  await cli("install","--profile",a,"--client","copilot");
  await writeFile(config,original.replace(status.url,"https://external.invalid/mcp"));
  await assert.rejects(client.request("install",a,["vscode"]), {code:"mcp-name-conflict",message:/其他工具/});
  await writeFile(config,original);
  await other.request("switch",b);
  assert.ok((await readFile(config,"utf8")).includes((await client.status()).url));
  assert.equal((await fetch(status.url)).status,503);
  await assert.rejects(client.request("switchToAllTools",a));
  await writeFile(config, "{invalid");
  await other.request("switch",a);
  assert.match((await other.status()).warning, /配置刷新失败/);
  await writeFile(config,original);
  await assert.rejects(client.request("switch",c));
  await cli("disconnect");
  assert.equal((await other.status()).warning, undefined);
  assert.equal((await other.status()).state,"disconnected");
  await assert.rejects(client.request("start",c));
  assert.equal((await other.status()).state,"error");
  await client.request("disconnect");
  assert.equal((await other.status()).state,"disconnected");
  assert.equal((await other.status()).listening,false);
  assert.equal(JSON.parse(await readFile(join(dir,"active.json"))).disconnected,true);
  const state = await store.reload();
  const second = state.environments["1234567-sb2"];
  delete state.environments["1234567-sb2"];
  second.accountId = "1234567_SB2";
  second.profiles[0].clientId = " demo-client ";
  state.environments[second.accountId] = second;
  await store.save();
  await cli("start","--profile",b);
  assert.equal((await readFile(join(root,"calls"),"utf8")).split("exchange").length - 1, 1);
  const authorized = await cli("authorize","--profile",b);
  assert.equal(authorized.active,b);
  assert.doesNotMatch(JSON.stringify(authorized),/private-sample|private-refresh|fake-code/);
  await store.setListenerPort(port === 65535 ? port-1 : port+1);
  await delay(900);
  assert.equal((await other.status()).listening,false);
  let offline = false;
  const watch = other.subscribe((snapshot, error) => { if (!snapshot && error) offline = true; });
  await delay(100);
  process.kill(initial.pid);
  for (let i=0; i<30 && !offline; i++) await delay(100);
  watch.dispose();
  assert.equal(offline,true);
  await assert.rejects(client.status(),Offline);
  await client.ensure();
  assert.equal((await client.status()).state,"disconnected");
  await writeFile(store.paths.environmentFile,"{broken");
  await delay(600);
  await assert.rejects(client.status(), {code:"invalid-environment-json",message:/有效 JSON/});
  assert.ok((await cli("backup-reset","--yes")).backupPath);
  assert.equal((await other.status()).state,"disconnected");
  const beforeStop = (await client.status()).pid;
  await cli("stop");
  await client.ensure();
  assert.notEqual((await client.status()).pid,beforeStop);
  await cli("stop");
  await delay(700);
  await assert.rejects(client.status(),Offline);
});
