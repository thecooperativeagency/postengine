/**
 * Create or reissue a bot API token.
 *
 * The plaintext is written only to the file given by --out, mode 0600.
 * It is never printed.
 *
 * Usage:
 *   npx tsx script/issue-bot-token.ts --name posty --scopes queue:read,posts:review,posts:publish,cadence:write --out /secure/posty.token
 *   npx tsx script/issue-bot-token.ts --name daisy --scopes queue:read,drafts:write --out /secure/daisy.token
 *
 * Default scopes, when you want them: posty = queue:read, posts:review, posts:publish, cadence:write.
 * daisy = queue:read, drafts:write.
 */
import fs from "fs";
import path from "path";
import { storage } from "../server/storage.ts";
import { generateBotToken, hashBotToken, parseBotName, parseScopeList } from "../server/bot-tokens.ts";

function usage(): never {
  process.stderr.write(
    "usage: issue-bot-token.ts --name <name> --scopes <scope,scope> --out <file>\n",
  );
  process.exit(1);
}

function parseArgs(argv: string[]) {
  let name = "";
  let scopes = "";
  let out = "";
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--name") name = argv[++i] ?? "";
    else if (arg === "--scopes") scopes = argv[++i] ?? "";
    else if (arg === "--out" || arg === "--file") out = argv[++i] ?? "";
    else if (arg === "--help" || arg === "-h") usage();
    else if (arg.startsWith("-")) {
      process.stderr.write(`unknown argument: ${arg}\n`);
      usage();
    } else positional.push(arg);
  }
  return {
    name: name || positional[0] || "",
    scopes: scopes || positional[1] || "",
    out: out || positional[2] || "",
  };
}

const args = parseArgs(process.argv.slice(2));
const name = parseBotName(args.name);
const scopes = parseScopeList(args.scopes);
if (!name || !scopes || !args.out) usage();

const outPath = path.resolve(args.out);
if (!fs.existsSync(path.dirname(outPath))) {
  process.stderr.write("output directory does not exist\n");
  process.exit(1);
}

const token = generateBotToken();
const tokenHash = hashBotToken(token);
const existing = storage.getBotTokenByName(name);
if (existing) storage.reissueBotToken(existing.id, tokenHash);
else storage.createBotToken({ name, scopes: JSON.stringify(scopes), tokenHash });

const fd = fs.openSync(outPath, "w", 0o600);
try {
  fs.writeSync(fd, `${token}\n`);
} finally {
  fs.closeSync(fd);
}
fs.chmodSync(outPath, 0o600);

process.stdout.write(`wrote bot token for ${name} to ${outPath}\n`);
