import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { readdir, rm } from "node:fs/promises";
import { atomicWriteFile, readTextIfExists } from "./util/files";
import type { TokenSecretStore } from "./net/oauth-client";
import { normalizeAllocatedPorts } from "./services/allocated-port-registry";
import { normalizeKnownSuiteApps } from "./services/suiteapp-history-registry";

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function shell(script: string) {
  const exe = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  return spawn(exe, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$ErrorActionPreference='Stop';" + script, "utf16le").toString("base64")],
  { windowsHide: true, cwd: process.env.SystemRoot });
}

// Node's net.Server cannot specify a Windows DACL or reject network logons.
// Keep a server instance open across accepts so a competing startup cannot win a gap.
const bridge = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.IO.Pipes;
using System.Text;
using System.Threading;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Collections.Concurrent;
public class Control {
  static ConcurrentDictionary<int,NamedPipeServerStream> clients = new ConcurrentDictionary<int,NamedPipeServerStream>();
  [StructLayout(LayoutKind.Sequential)]
  struct Security { public int length; public IntPtr descriptor; public int inherit; }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern SafePipeHandle CreateNamedPipe(string name,int mode,int flags,int count,int output,int input,int timeout,ref Security security);
  static NamedPipeServerStream Open(string name, bool first) {
    var acl = new PipeSecurity();
    acl.SetAccessRuleProtection(true,false);
    acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid,null),PipeAccessRights.FullControl,AccessControlType.Deny));
    acl.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,PipeAccessRights.FullControl,AccessControlType.Allow));
    var pin=GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(),GCHandleType.Pinned);
    try {
      var sa=new Security { length=Marshal.SizeOf(typeof(Security)), descriptor=pin.AddrOfPinnedObject() };
      var handle=CreateNamedPipe(@"\\.\pipe\"+name,first ? 0x80003 : 3,8,255,4096,4096,0,ref sa);
      if(handle.IsInvalid) throw new IOException("Pipe unavailable");
      return new NamedPipeServerStream(PipeDirection.InOut,false,false,handle);
    } finally { pin.Free(); }
  }
  static void Receive(int id, NamedPipeServerStream pipe) {
    try {
      var data = new byte[65536];
      int n=0;
      while(n<data.Length) {
        int b=pipe.ReadByte();
        if(b<0) break;
        if(b==10) {
          clients[id]=pipe;
          Console.WriteLine(id+" "+Convert.ToBase64String(data,0,n));
          return;
        }
        data[n++]=(byte)b;
      }
    } catch(IOException) {}
    pipe.Dispose();
  }
  static void Send(string line) {
    int split=line.IndexOf(' ');
    NamedPipeServerStream pipe;
    if(!clients.TryRemove(Int32.Parse(line.Substring(0,split)),out pipe)) return;
    using(pipe) {
      try {
        byte[] data=Convert.FromBase64String(line.Substring(split+1));
        pipe.Write(data,0,data.Length);
        pipe.Flush();
      } catch(IOException) {}
    }
  }
  public static void Run(string name) {
    var next=Open(name,true);
    Console.WriteLine("ready");
    new Thread(delegate() {
      string line;
      while((line=Console.ReadLine())!=null) ThreadPool.QueueUserWorkItem(SendObject,line);
      Environment.Exit(0);
    }).Start();
    int counter=0;
    for(;;) {
      var pipe=next;
      bool connected=false;
      try { pipe.WaitForConnection(); connected=true; }
      catch(IOException) { /* Client closed before ConnectNamedPipe. */ }
      // Keep ownership even while all instances are in use.
      for(;;) {
        try { next=Open(name,false); break; }
        catch(IOException) { Thread.Sleep(20); }
      }
      if(!connected) { pipe.Dispose(); continue; }
      int id=++counter;
      ThreadPool.QueueUserWorkItem(delegate { Receive(id,pipe); });
    }
  }
  static void SendObject(object line) { Send((string)line); }
}
'@
`;

export function serve(name: string, header: { protocol: number; key: string }, handle: (request: unknown) => Promise<unknown>, ready: () => void): void {
  if (!/^netsuite-[a-f0-9]{64}$/.test(name)) throw new Error("Invalid pipe");
  const child = shell(bridge + "[Control]::Run('" + name + "')");
  child.stderr.resume();
  child.on("exit", () => process.exit(1));
  child.stdin.on("error", () => process.exit(1));
  createInterface({ input: child.stdout }).on("line", async line => {
    if (line === "ready") return ready();
    const [id, data] = line.split(" ");
    let result: unknown;
    try {
      result = await handle(JSON.parse(Buffer.from(data, "base64").toString()));
    } catch {
      result = { ...header, code: "control-invalid", error: "控制请求失败" };
    }
    child.stdin.write(id + " " + Buffer.from(JSON.stringify(result) + "\n").toString("base64") + "\n");
  });
}

function protect(value: string, decrypt: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = shell(`Add-Type -AssemblyName System.Security
      $data=[Convert]::FromBase64String([Console]::ReadLine())
      [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${decrypt ? "Unprotect" : "Protect"}($data,$null,'CurrentUser'))`);
    const timeout = setTimeout(() => child.kill(), 15000);
    let result = "";
    child.stderr.resume();
    child.stdout.on("data", chunk => result += chunk);
    const fail = () => reject(new Error("Windows DPAPI 操作失败"));
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", code => {
      clearTimeout(timeout);
      if (code !== 0 || !result.trim()) return fail();
      resolve(decrypt ? Buffer.from(result.trim(), "base64").toString() : result.trim());
    });
    child.stdin.end((decrypt ? value : Buffer.from(value).toString("base64")) + "\n");
  });
}

export class WindowsSecrets implements TokenSecretStore {
  constructor(private directory: string, private binding: (id: string) => string) {}
  private file(id: string) {
    return join(this.directory, digest(id) + "-" + digest(this.binding(id)));
  }
  async get(id: string) {
    const data = await readTextIfExists(this.file(id));
    return data === undefined ? undefined : protect(data, true);
  }
  async set(id: string, value: string) {
    await atomicWriteFile(this.file(id), await protect(value, false));
  }
  async delete(id: string) {
    for (const name of await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })) {
      if (name.startsWith(digest(id) + "-")) await rm(join(this.directory, name), { force: true });
    }
  }
}

// Append-only per-value files avoid lost updates from different workspaces.
export class History {
  constructor(private directory: string) {}
  private async entries() {
    return readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
  }
  async getAllocatedPorts() {
    return normalizeAllocatedPorts((await this.entries()).map(Number));
  }
  async mergeAllocatedPorts(ports: readonly number[]) {
    const known = await this.getAllocatedPorts();
    for (const port of normalizeAllocatedPorts(ports)) if (!known.includes(port)) await this.addAllocatedPort(port);
  }
  async addAllocatedPort(port: number) {
    await atomicWriteFile(join(this.directory, String(port)), "");
  }
  async getKnownSuiteApps() {
    return normalizeKnownSuiteApps((await this.entries()).filter(name => name.startsWith("app-") && !/\.\d+\.\d+\.[a-f0-9-]{36}\.tmp$/i.test(name)).map(name => name.slice(4)));
  }
  async addSuiteApps(ids: readonly string[]) {
    for (const id of normalizeKnownSuiteApps(ids)) await atomicWriteFile(join(this.directory, "app-" + id), "");
  }
}
