// Read-only inspection of runner port reservations; no system settings are changed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireExecutionLease } from "../src/runtime/execution_lease.ts";

const ranges = execFileSync("netsh", ["interface", "ipv4", "show", "excludedportrange", "protocol=tcp"], {encoding:"utf8"}).split(/\r?\n/).flatMap(line => {
  const match = /^\s*(\d+)\s+(\d+)\s*\*?\s*$/.exec(line);
  return match ? [[Number(match[1]),Number(match[2])]] : [];
});
const dir = await mkdtemp(join(tmpdir(),"lease-diagnostic-"));
try {
  const control = createServer();
  await new Promise<void>((resolve,reject)=>control.once("error",reject).listen(0,"127.0.0.1",resolve));
  const address=control.address(); if (!address || typeof address === "string") throw Error("no control port");
  for(const kind of ["excluded","occupied"]){
    let found=false;
    for(let i=0;i<250000;i++){
      const key=i.toString(16).padStart(64,"0");
      const port=49152+(createHash("sha256").update("acp-mcp-execution-lease\0"+key).digest().readUInt32BE(0)%16384);
      if(kind === "excluded" ? !ranges.some(([a,b])=>a<=port && port<=b) : address.port!==port) continue;
      found=true; const server=createServer();
      let bind="ok";try {await new Promise<void>((resolve,reject)=>server.once("error",reject).listen(port,"127.0.0.1",resolve));await new Promise<void>(r=>server.close(()=>r()));} catch(error) {bind=(error as NodeJS.ErrnoException).code ?? "unknown";}
      let lease="ok"; try{await (await acquireExecutionLease(key,"execution",dir)).close();}catch(error){lease=(error as {code:string}).code;}
      console.log(JSON.stringify({kind,port,bind,lease}));break;
    }
    if(!found)console.log(JSON.stringify({kind,matched:false}));
  }
  await new Promise<void>(r=>control.close(()=>r()));
} finally {await rm(dir,{recursive:true,force:true});}
