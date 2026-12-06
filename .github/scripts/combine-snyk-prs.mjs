#!/usr/bin/env node
// Combines open Snyk upgrade PRs into one PR against the repo's default branch,
// then closes the Snyk PRs it combined.
//
// How it works: for each Snyk PR it reads the version changes Snyk made to
// package.json, applies the newest version of each package to the default
// branch, and regenerates the lockfile with the repo's package manager. That
// avoids the lockfile merge conflicts you get from merging Snyk branches.
//
// PRs that change anything other than package manifests, whose packages are
// not in the default branch's package.json, or whose lockfile can't be
// regenerated are left open with one comment explaining why.
//
// Env: GH_TOKEN, GITHUB_REPOSITORY, BASE_BRANCH (default branch). DRY_RUN=1
// only prints what would happen; LOCAL_ONLY=1 commits locally without pushing.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";

const REPO = process.env.GITHUB_REPOSITORY;
const BASE = process.env.BASE_BRANCH;
const DRY_RUN = process.env.DRY_RUN === "1";
const BRANCH = "snyk/combined-upgrades";
const TITLE = "[Snyk] Combined dependency upgrades";
const ROWS_START = "<!-- snyk-combined:rows:start -->";
const ROWS_END = "<!-- snyk-combined:rows:end -->";
const SKIP_MARK = "<!-- combine-snyk-prs:left-open -->";
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions"];
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];

if (!REPO || !BASE) throw new Error("GITHUB_REPOSITORY and BASE_BRANCH are required");

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...opts });
const gh = (...args) => run("gh", args);
const ghJson = (...args) => JSON.parse(gh(...args));
const git = (...args) => run("git", args);
const log = (...a) => console.log(...a);
const summary = [];

function listPulls() {
    const all = [];
    for (let page = 1; ; page++) {
        const batch = ghJson("api", `repos/${REPO}/pulls?state=open&per_page=100&page=${page}`);
        all.push(...batch);
        if (batch.length < 100) return all;
    }
}

function rawFile(file, ref) {
    try {
        return gh("api", "-H", "Accept: application/vnd.github.raw", `repos/${REPO}/contents/${encodeURI(file)}?ref=${ref}`);
    } catch {
        return null;
    }
}

// --- versions ---------------------------------------------------------------
function parseVersion(v) {
    if (typeof v !== "string") return null;
    const m = v.trim().match(/^([\^~]|>=|=)?\s*v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/);
    if (!m) return null;
    return { prefix: m[1] || "", nums: [Number(m[2]), Number(m[3]), Number(m[4])], pre: m[5] || "", bare: `${m[2]}.${m[3]}.${m[4]}${m[5] || ""}` };
}
function compare(a, b) {
    for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] - b.nums[i];
    if (a.pre === b.pre) return 0;
    if (!a.pre) return 1;
    if (!b.pre) return -1;
    return a.pre < b.pre ? -1 : 1;
}

// --- read what each Snyk PR changes -----------------------------------------
function readSnykChanges(pr) {
    const files = ghJson("api", `repos/${REPO}/pulls/${pr.number}/files?per_page=100`);
    const other = files.filter((f) => path.basename(f.filename) !== "package.json" && !LOCKFILES.includes(path.basename(f.filename)));
    if (other.length) return { reason: `it changes files other than package manifests (${other.map((f) => f.filename).join(", ")})` };
    // Compare against where the Snyk branch started, not the base branch's tip,
    // so later commits on the base branch don't show up as Snyk changes.
    const mergeBase = ghJson("api", `repos/${REPO}/compare/${pr.base.sha}...${pr.head.sha}`).merge_base_commit.sha;
    const changes = [];
    for (const f of files.filter((f) => path.basename(f.filename) === "package.json")) {
        const before = rawFile(f.filename, mergeBase);
        const after = rawFile(f.filename, pr.head.sha);
        if (!before || !after) return { reason: `couldn't read ${f.filename} from the PR` };
        const a = JSON.parse(before);
        const b = JSON.parse(after);
        for (const field of DEP_FIELDS) {
            for (const [name, to] of Object.entries(b[field] || {})) {
                const from = (a[field] || {})[name];
                if (JSON.stringify(from) === JSON.stringify(to)) continue;
                if (typeof to !== "string" || typeof from !== "string") return { reason: `it adds or restructures ${name} in ${f.filename}, which needs a manual look` };
                changes.push({ file: f.filename, field, name, from, to });
            }
        }
    }
    if (!changes.length) return { reason: "no package.json version change was found in it" };
    return { changes };
}

function lockDirFor(file) {
    let dir = path.dirname(file);
    for (;;) {
        for (const lock of LOCKFILES) if (existsSync(path.join(dir, lock))) return { dir, lock };
        if (dir === "." || dir === "") return { dir: path.dirname(file), lock: null };
        dir = path.dirname(dir);
    }
}

function regenerateLockfile({ dir, lock }) {
    if (!lock) return;
    const opts = { cwd: dir };
    if (lock === "pnpm-lock.yaml") return run("pnpm", ["install", "--lockfile-only", "--ignore-scripts"], opts);
    if (lock === "yarn.lock") return run("yarn", ["install", "--ignore-scripts"], opts);
    const npmArgs = ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"];
    try {
        return run("npm", npmArgs, opts);
    } catch (e) {
        if (!String(e.stderr || "").includes("ERESOLVE")) throw e;
        return run("npm", [...npmArgs, "--legacy-peer-deps"], opts);
    }
}

function alreadyCommented(number) {
    const comments = ghJson("api", `repos/${REPO}/issues/${number}/comments?per_page=100`);
    return comments.some((c) => (c.body || "").includes(SKIP_MARK));
}

// --- main -------------------------------------------------------------------
const pulls = listPulls();
const snykPrs = pulls
    .filter((p) => p.head?.repo?.full_name === REPO && p.head.ref.startsWith("snyk-") && p.title.startsWith("[Snyk]"))
    .sort((a, b) => a.number - b.number);
log(`Open Snyk PRs: ${snykPrs.map((p) => "#" + p.number).join(", ") || "none"}`);
if (!snykPrs.length) process.exit(0);

const combinedPr = pulls.find((p) => p.head?.repo?.full_name === REPO && p.head.ref === BRANCH && p.base.ref === BASE);
const fetchBranch = (b) => git("fetch", "--depth=1", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`);
fetchBranch(BASE);
if (combinedPr) {
    fetchBranch(BRANCH);
    git("checkout", "-B", BRANCH, `origin/${BRANCH}`);
} else {
    git("checkout", "-B", BRANCH, `origin/${BASE}`);
}

const leftOpen = []; // { pr, reason }
const candidates = []; // { pr, changes }
for (const pr of snykPrs) {
    const res = readSnykChanges(pr);
    if (res.reason) leftOpen.push({ pr, reason: res.reason });
    else candidates.push({ pr, changes: res.changes });
}

// Check every change against the branch before touching anything.
const pkgCache = new Map();
const loadPkg = (file) => {
    if (!pkgCache.has(file)) pkgCache.set(file, existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
    return pkgCache.get(file);
};
const applicable = [];
for (const c of candidates) {
    let reason = null;
    for (const ch of c.changes) {
        const pkg = loadPkg(ch.file);
        const cur = pkg?.[ch.field]?.[ch.name];
        if (pkg === null) reason = `${ch.file} doesn't exist on ${BASE}`;
        else if (typeof cur !== "string") reason = `${ch.name} isn't in ${ch.field} of ${ch.file} on ${BASE}`;
        else if (!parseVersion(cur) || !parseVersion(ch.to)) reason = `can't compare ${ch.name} versions "${cur}" and "${ch.to}"`;
        if (reason) break;
    }
    if (reason) leftOpen.push({ pr: c.pr, reason });
    else applicable.push(c);
}

// Group by lockfile so one failing install only holds back its own PRs.
const groups = new Map();
for (const c of applicable) {
    const keys = [...new Set(c.changes.map((ch) => JSON.stringify(lockDirFor(ch.file))))];
    const key = keys.length === 1 ? keys[0] : keys.sort().join("|");
    if (!groups.has(key)) groups.set(key, { locks: keys.map((k) => JSON.parse(k)), items: [] });
    groups.get(key).items.push(c);
}

const included = []; // { pr, rows: [{ file, name, from, to, status }] }
for (const { locks, items } of groups.values()) {
    const touched = new Set();
    const groupRows = [];
    for (const c of items) {
        const rows = [];
        for (const ch of c.changes) {
            const pkg = loadPkg(ch.file);
            const curRaw = pkg[ch.field][ch.name];
            const cur = parseVersion(curRaw);
            const to = parseVersion(ch.to);
            if (compare(to, cur) > 0) {
                pkg[ch.field][ch.name] = cur.prefix + to.bare;
                touched.add(ch.file);
                rows.push({ file: ch.file, name: ch.name, from: curRaw, to: cur.prefix + to.bare, status: "upgraded" });
            } else {
                rows.push({ file: ch.file, name: ch.name, from: ch.from, to: ch.to, status: `already ${pkg[ch.field][ch.name]}` });
            }
        }
        groupRows.push({ pr: c.pr, rows });
    }
    // The newest version of a package wins, so rows that ended up superseded by
    // another PR in this run still count as included.
    for (const file of touched) {
        const original = readFileSync(file, "utf8");
        const indent = original.match(/^[ \t]+(?=")/m)?.[0] || "  ";
        if (!DRY_RUN) writeFileSync(file, JSON.stringify(pkgCache.get(file), null, indent) + (original.endsWith("\n") ? "\n" : ""));
    }
    try {
        if (!DRY_RUN && touched.size) for (const lock of locks) regenerateLockfile(lock);
        included.push(...groupRows);
    } catch (e) {
        const msg = String(e.stderr || e.message).trim().split("\n").slice(-6).join("\n");
        log(`Lockfile update failed in ${locks.map((l) => l.dir).join(", ")}:\n${msg}`);
        for (const l of locks) git("checkout", "--", l.dir);
        for (const file of touched) pkgCache.delete(file);
        for (const { pr } of groupRows) leftOpen.push({ pr, reason: `the lockfile in ${locks.map((l) => l.dir).join(", ")} couldn't be regenerated:\n\n\`\`\`\n${msg}\n\`\`\`` });
    }
}

log(`Combining: ${included.map((i) => "#" + i.pr.number).join(", ") || "none"}`);
log(`Leaving open: ${leftOpen.map((l) => `#${l.pr.number} (${l.reason.split("\n")[0]})`).join("; ") || "none"}`);
if (DRY_RUN) {
    for (const i of included) for (const r of i.rows) log(`  #${i.pr.number} ${r.file} ${r.name} ${r.from} -> ${r.to} (${r.status})`);
    process.exit(0);
}

let prNumber = combinedPr?.number;
if (included.length) {
    const changed = git("status", "--porcelain").trim();
    if (changed) {
        git("add", "-A");
        git("commit", "-m", `chore(deps): combine Snyk upgrades (${included.map((i) => "#" + i.pr.number).join(", ")})`);
        if (process.env.LOCAL_ONLY === "1") process.exit(0);
        git("push", ...(combinedPr ? [] : ["--force"]), "origin", `HEAD:refs/heads/${BRANCH}`);
    }
    const rowsMd = included
        .flatMap((i) => i.rows.map((r) => `| #${i.pr.number} | \`${r.name}\` | ${r.from} → ${r.to} | \`${r.file}\` | ${r.status} |`))
        .join("\n");
    if (combinedPr) {
        const body = combinedPr.body || "";
        const newBody = body.includes(ROWS_END) ? body.replace(ROWS_END, `${rowsMd}\n${ROWS_END}`) : `${body}\n\n${rowsMd}`;
        if (changed || newBody !== body) gh("api", "-X", "PATCH", `repos/${REPO}/pulls/${prNumber}`, "-f", `body=${newBody}`);
    } else if (changed) {
        const body = [
            "Snyk's upgrade PRs, combined into one so they can be reviewed and merged together.",
            "",
            "Each package is set to the newest version any Snyk PR asked for, and the lockfile is regenerated. The original Snyk PRs are closed with a link here. This PR is never merged automatically.",
            "",
            "| Snyk PR | Package | Version | File | Result |",
            "| --- | --- | --- | --- | --- |",
            ROWS_START,
            rowsMd,
            ROWS_END,
            "",
            "_Opened by the Combine Snyk PRs workflow._",
        ].join("\n");
        const created = ghJson("api", "-X", "POST", `repos/${REPO}/pulls`, "-f", `title=${TITLE}`, "-f", `head=${BRANCH}`, "-f", `base=${BASE}`, "-f", `body=${body}`);
        prNumber = created.number;
    }
    for (const i of included) {
        const note = prNumber
            ? `Combined into #${prNumber} with the other Snyk upgrades. Closing this PR; review and merge #${prNumber} instead.`
            : `Every upgrade in this PR is already on \`${BASE}\`. Closing it.`;
        gh("api", "-X", "POST", `repos/${REPO}/issues/${i.pr.number}/comments`, "-f", `body=${note}`);
        gh("api", "-X", "PATCH", `repos/${REPO}/pulls/${i.pr.number}`, "-f", "state=closed");
    }
}

for (const l of leftOpen) {
    if (alreadyCommented(l.pr.number)) continue;
    gh("api", "-X", "POST", `repos/${REPO}/issues/${l.pr.number}/comments`, "-f", `body=${SKIP_MARK}\nLeft out of the combined Snyk PR because ${l.reason}\n\nThis PR stays open for a manual look.`);
}

summary.push(`Combined PR: ${prNumber ? `#${prNumber}` : "none"}`);
summary.push(`Combined and closed: ${included.map((i) => "#" + i.pr.number).join(", ") || "none"}`);
summary.push(`Left open: ${leftOpen.map((l) => `#${l.pr.number}`).join(", ") || "none"}`);
log(summary.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n\n") + "\n");
