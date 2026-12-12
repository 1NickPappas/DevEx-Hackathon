/**
 * Build the deployed demo: the preprod values, baked in.
 *
 * This exists for one reason. Vite exposes only `VITE_`-prefixed variables, and
 * this repository has exactly one `.env`, where every other component reads that
 * port as `DEMETER_BLOCKFROST_URL`/`DEMETER_BLOCKFROST_KEY` (see `.env.example`).
 * So the preprod build cannot read the shared file the way its neighbours do.
 * Rather than ask a human to export two variables by hand, and trust them not to
 * build the devnet bundle instead, this maps the one pair to the other and builds.
 *
 * The key ends up inside the bundle, publicly. That is deliberate and argued in
 * `DEMO_PREPROD.md`: the port is rate-limited, it gets rotated after judging, and
 * the only way to keep it private is a proxy - a backend - which is the one thing
 * this demo is built not to have.
 *
 * Usage: `just -f ui/Justfile build-preprod` (or `node scripts/build-preprod.mjs`).
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI = resolve(HERE, "..");
const ROOT = resolve(UI, "..");

/**
 * A minimal `.env` read, deliberately lenient.
 *
 * Not `process.loadEnvFile`: that stops at the first line it dislikes, and this
 * file is shared with components that parse it with dotenv, whose rules are
 * looser (the mnemonic line is a bare sentence with spaces in it). A build must
 * not break on the way one line of somebody else's file is written.
 */
function readEnv(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const out = {};
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    let value = match[2].trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted && value.length >= 2) value = value.slice(1, -1);
    out[match[1]] = value;
  }
  return out;
}

const fromUi = readEnv(join(UI, ".env"));
const fromRoot = readEnv(join(ROOT, ".env"));

/**
 * Where the chain values come from: the environment first (CI has no `.env`),
 * then `ui/.env`, then the repository `.env`. The key is never printed.
 */
const url =
  process.env.VITE_BLOCKFROST_URL ||
  fromUi.VITE_BLOCKFROST_URL ||
  fromRoot.VITE_BLOCKFROST_URL ||
  fromRoot.DEMETER_BLOCKFROST_URL;
const key =
  process.env.VITE_BLOCKFROST_KEY ||
  fromUi.VITE_BLOCKFROST_KEY ||
  fromRoot.VITE_BLOCKFROST_KEY ||
  fromRoot.DEMETER_BLOCKFROST_KEY;

/**
 * `--base <path>` is passed straight to `vite build`: the demo is a GitHub Pages
 * project page, served under `/<repo>/`, and the bundle's asset URLs have to
 * carry that prefix.
 */
const baseArg = process.argv.indexOf("--base");
const base = baseArg === -1 ? undefined : process.argv[baseArg + 1];
if (baseArg !== -1 && (base === undefined || base.startsWith("--"))) {
  console.error("--base needs a path, e.g. --base /DevEx-Hackathon/");
  process.exit(2);
}

if (url === undefined || url === "" || key === undefined || key === "") {
  console.error(
    [
      "Cannot build the preprod demo: no Blockfrost port and key were found.",
      "",
      "Looked for these, in this order:",
      "  ui/.env   VITE_BLOCKFROST_URL,    VITE_BLOCKFROST_KEY",
      "  .env      VITE_BLOCKFROST_URL,    VITE_BLOCKFROST_KEY",
      "  .env      DEMETER_BLOCKFROST_URL, DEMETER_BLOCKFROST_KEY",
      "",
      `Read ${join(ROOT, ".env")}: ${url ? "URL found" : "no URL"}, ${key ? "key found" : "no key"}.`,
    ].join("\n"),
  );
  process.exit(1);
}

/**
 * The one mistake worth refusing outright: a deployed bundle pointed at a chain
 * on this machine. It reads perfectly and shows a judge nothing, which is worse
 * than a build error, because it looks like an empty product rather than a slip.
 */
if (/localhost|127\.0\.0\.1|0\.0\.0\.0/.test(url)) {
  console.error(
    `Cannot build the preprod demo: VITE_BLOCKFROST_URL points at ${url}, which is on this machine.\n` +
      "A bundle deployed for judging must read preprod.",
  );
  process.exit(1);
}

/**
 * The demo's operator keys, when the deployment recorded them.
 *
 * They are what lets the in-bounds rebalance be *submitted* from the browser
 * instead of only evaluated. The plural key is the boot's own record of the whole
 * committee (a 3-of-5 flagship needs three of them, so one phrase is not enough);
 * a single phrase is accepted as a fallback and simply cannot clear any floor,
 * which the page then says.
 */
const operatorMnemonics =
  fromUi.VITE_DEMO_OPERATOR_MNEMONICS ||
  fromRoot.VITE_DEMO_OPERATOR_MNEMONICS ||
  fromRoot.DEMO_OPERATOR_MNEMONICS ||
  fromRoot.TREASURY_DEMO_OPERATOR_MNEMONICS ||
  fromRoot.TREASURY_DEMO_OPERATOR_MNEMONIC ||
  "";

console.log(
  `Building the demo against ${url} (${key === undefined || key === "" ? "no key supplied" : "a key was supplied"}), ` +
    `base ${base ?? "/"} - no signing keys are baked in: the page signs with the visitor's wallet`,
);

const result = spawnSync("npm", ["run", "build", "--", ...(base === undefined ? [] : ["--base", base])], {
  cwd: UI,
  stdio: "inherit",
  env: {
    ...process.env,
    VITE_BLOCKFROST_URL: url,
    VITE_BLOCKFROST_KEY: key,
    ...(operatorMnemonics === "" ? {} : { VITE_DEMO_OPERATOR_MNEMONICS: operatorMnemonics }),
  },
});

process.exit(result.status ?? 1);
