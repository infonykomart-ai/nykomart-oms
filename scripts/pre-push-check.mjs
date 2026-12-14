// 2026-12-12 — push se pehle build check (.git/hooks/pre-push isi ko chalata hai).
//
// WHY: 9ee1358 push ho gaya tha aur Vercel par build fail hua tha. Ek div
// line gayab thi, JSX parse nahi hua, aur code live nahi gaya. CI me build
// pehle se hai (.github/workflows/ci.yml), lekin wo PUSH ke baad chalta hai.
// Ye script push se PEHLE wahi build chalata hai, taaki broken code push hi
// na ho.
//
// Kya chalta hai, isi order me:
//   1. Parse check — har .ts/.tsx file ko TypeScript parser se parse karo.
//      Ye sabse tez hai aur 9ee1358 wali galti (Expected '>' got 'ident')
//      yahi pakadti hai. Ye check hamesha chalta hai.
//   2. Type check — `tsc --noEmit`. Ye sirf tab chalta hai jab node_modules
//      me next/react/@types/node hon. Bina unke type-erroron ka shor aata
//      hai (46k lines) aur asal galti chhup jaati hai, isliye tab SKIP hai.
//   3. Build check — `next build`. Ye tab chalta hai jab next packages hon.
//      Env ki dummy values CI jaisi di jaati hain.
//
// Agar packages gayab hain to script parse check ke baad ruk jaata hai aur
// saaf kehta hai ki type/build check SKIP hua. SKIP ka matlab PASS nahi hai —
// isliye script "npm ci" chala kar dev environment theek karne ko kehta hai.
// Lekin is machine par `npm ci` xlsx@cdn.sheetjs.com par EALLOWREMOTE se
// fail hota hai (2026-12-12), isliye wahan parse check hi asal gate hai aur
// type/build ka asal check CI (.github/workflows/ci.yml) aur Vercel build hai.
//
// Exit code: 0 = sab checks pass (ya skip ke saath parse pass)
//            1 = koi check fail — push rukega
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createRequire } from "node:module";
import { homedir } from "node:os";

const ROOT = join(import.meta.dirname, "..");

// --- 1. Parse check -------------------------------------------------------
// TypeScript package yahan hamesha hota hai (devDependency). Agar wo bhi
// gayab hai to hook FAIL hona chahiye, pass nahi — bina parser ke hum kuch
// check hi nahi kar sakte.
//
// Fallback: is machine par `npm ci` xlsx@cdn.sheetjs.com par EALLOWREMOTE
// se fail hota hai aur node_modules khaali kar deta hai (2026-12-12). Tab
// npm cache me pehle se pada typescript package use karte hain — parser ke
// liye wahi kaafi hai. Ye sirf parse check ke liye hai; type/build ke liye
// poora install chahiye hota hai aur wo SKIP rahega.
//
// 2026-12-12b — cache ka path hardcode NAHI hai. Har machine par alag hoga
// (Windows: %LOCALAPPDATA%\npm-cache, Linux/Mac: ~/.npm). Isliye cache ki
// jagah khud npm se poochte hain (`npm config get cache`), aur uske baad
// kuch sadharan jagah bhi dekhte hain. Isse hook har machine par chalta hai.
function npmCacheDirs() {
  const dirs = [];
  if (process.env.npm_config_cache) dirs.push(process.env.npm_config_cache);
  try {
    const r = spawnSync("npm", ["config", "get", "cache"], {
      encoding: "utf8",
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const out = (r.stdout ?? "").trim();
    if (r.status === 0 && out) dirs.push(out);
  } catch { /* npm nahi mila — neeche wali jagah bhi dekhi jaayegi */ }
  const home = homedir();
  dirs.push(join(home, ".npm"));
  dirs.push(join(home, "AppData", "Local", "npm-cache"));
  return [...new Set(dirs)];
}

function findCachedTypescript() {
  for (const cacheDir of npmCacheDirs()) {
    const npxDir = join(cacheDir, "_npx");
    let entries;
    try {
      entries = readdirSync(npxDir);
    } catch {
      continue; // is machine par ye cache nahi hai
    }
    for (const name of entries) {
      const cand = join(npxDir, name, "node_modules", "typescript");
      if (existsSync(join(cand, "package.json"))) return cand;
    }
  }
  return null;
}

let ts;
try {
  const require = createRequire(join(ROOT, "package.json"));
  ts = require("typescript");
} catch {
  const found = findCachedTypescript();
  if (found) {
    const require = createRequire(join(found, "package.json"));
    ts = require(found);
    console.warn(`[pre-push] WARN: typescript package cache se liya gaya (${found}).`);
  } else {
    console.error("[pre-push] FAIL: typescript package nahi mila. Pehle `npm ci` chalao, phir push karo.");
    process.exit(1);
  }
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.name.startsWith(".") || name.name === "node_modules") continue;
    const full = join(dir, name.name);
    if (name.isDirectory()) out.push(...walk(full));
    else if (/\.tsx?$/.test(name.name) && !/\.d\.ts$/.test(name.name)) out.push(full);
  }
  return out;
}

const KIND = { ".ts": ts.ScriptKind.TS, ".tsx": ts.ScriptKind.TSX };
const files = walk(join(ROOT, "src")).sort();
let parseErrors = 0;
for (const file of files) {
  const text = readFileSync(file, "utf8");
  const kind = file.endsWith(".tsx") ? KIND[".tsx"] : KIND[".ts"];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  for (const diag of sf.parseDiagnostics ?? []) {
    parseErrors++;
    const pos = diag.start !== undefined ? sf.getLineAndCharacterOfPosition(diag.start) : null;
    const where = pos ? `${relative(ROOT, file)}:${pos.line + 1}:${pos.character + 1}` : relative(ROOT, file);
    console.error(`[pre-push] PARSE ERROR ${where}: ${ts.flattenDiagnosticMessageText(diag.messageText, " ")}`);
  }
}
if (parseErrors > 0) {
  console.error(`[pre-push] FAIL: ${parseErrors} parse error(s). Push ruk gaya hai.`);
  process.exit(1);
}
console.log(`[pre-push] parse check PASS (${files.length} files)`);

// --- 2/3. Type + build check — sirf jab packages hon ----------------------
// node_modules/.bin par bharosa nahi karte: kabhi npm ci .bin links banaya
// hi nahi (is machine par). Isliye binaries ko unke seedhe path se
// node se chalate hain — node_modules/typescript/bin/tsc.js aur
// node_modules/next/dist/bin/next. Windows ka .cmd shim zaroori nahi.
const hasNext = existsSync(join(ROOT, "node_modules", "next"));
const hasNodeTypes = existsSync(join(ROOT, "node_modules", "@types", "node"));
const hasReact = existsSync(join(ROOT, "node_modules", "react"));
// tsc.js hi asal entry hai (bin/tsc sirf ek shim hai), isliye use seedha
// node se chalana har platform par chalta hai.
const tscJs = join(ROOT, "node_modules", "typescript", "lib", "tsc.js");
const nextBin = join(ROOT, "node_modules", "next", "dist", "bin", "next");

if (!hasNext || !hasNodeTypes || !hasReact || !existsSync(tscJs) || !existsSync(nextBin)) {
  console.warn("[pre-push] WARN: type/build check SKIP hua — node_modules adhoore hain (next/react/@types/node gayab).");
  console.warn("[pre-push] SKIP ka matlab PASS nahi hai. `npm ci` chala kar environment theek karo, tab type/build check bhi chalega.");
  process.exit(0);
}

function run(label, command, args, env) {
  console.log(`[pre-push] ${label} shuru...`);
  const r = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=8192", ...env },
  });
  if (r.status !== 0) {
    console.error(`[pre-push] FAIL: ${label} fail hua (exit ${r.status}). Push ruk gaya hai.`);
    process.exit(1);
  }
  console.log(`[pre-push] ${label} PASS`);
}

run("type check", process.execPath, [tscJs, "--noEmit"], {});
run("build check", process.execPath, [nextBin, "build"], {
  NEXT_PUBLIC_SUPABASE_URL: "https://placeholder.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "placeholder",
  SUPABASE_SERVICE_ROLE_KEY: "placeholder",
});

console.log("[pre-push] PASS: parse + type + build sab theek. Push ho sakta hai.");
