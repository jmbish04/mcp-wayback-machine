// commit-all.mjs — stage all changes and commit, with an origin guard.
// Verifies `origin` points to jmbish04/mcp-wayback-machine and blocks the
// upstream fork Mearman/mcp-wayback-machine. Fails safely with no message or
// no changes. Use via: pnpm run commit -- "<type>: <message>"
import { execFileSync } from "node:child_process";

const ALLOWED_REPO = "jmbish04/mcp-wayback-machine";
const BLOCKED_REPO = "Mearman/mcp-wayback-machine";

function runGit(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

// Strip bare "--" tokens that pnpm/npm forward into argv.
const message = process.argv.slice(2).filter((a) => a !== "--").join(" ").trim();
if (!message) {
  console.error('Error: Provide a commit message. Example: pnpm run commit -- "fix: update docs"');
  process.exit(1);
}

let originUrl = "";
try {
  originUrl = runGit(["remote", "get-url", "origin"]);
} catch {
  console.error("Error: Could not read git remote 'origin'.");
  process.exit(1);
}

const normalizedOrigin = originUrl.toLowerCase();
if (normalizedOrigin.includes(BLOCKED_REPO.toLowerCase())) {
  console.error(`Error: Blocked! 'origin' points to upstream '${BLOCKED_REPO}' (${originUrl}).`);
  process.exit(1);
}
if (!normalizedOrigin.includes(ALLOWED_REPO.toLowerCase())) {
  console.error(`Error: Blocked! 'origin' (${originUrl}) does not match '${ALLOWED_REPO}'.`);
  process.exit(1);
}

runGit(["add", "-A"]);

let hasStagedChanges = false;
try {
  execFileSync("git", ["diff", "--cached", "--quiet"]);
} catch {
  hasStagedChanges = true;
}

if (!hasStagedChanges) {
  console.log("No changes staged to commit.");
  process.exit(0);
}

execFileSync("git", ["commit", "-m", message], { stdio: "inherit" });
