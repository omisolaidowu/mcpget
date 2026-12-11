import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

const directory = join(process.argv[2], "node_modules", "fixture-npm");
await mkdir(directory, { recursive: true });
await writeFile(
  join(directory, "package.json"),
  JSON.stringify({
    name: "fixture-npm",
    version: "1.0.0",
    bin: { "fixture-npm": "server.js" },
  }),
);
await writeFile(
  join(directory, "server.js"),
  `let buffer = "";
process.stdin.on("data", chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\\n")) >= 0) {
    const request = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (request.method === "server/discover")
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,error:{code:-32601,message:"Method not found"}}) + "\\n");
    else if (request.method === "initialize")
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,result:{protocolVersion:"2025-11-25",capabilities:{},serverInfo:{name:"fixture",version:"1.0.0"}}}) + "\\n");
  }
});`,
);
