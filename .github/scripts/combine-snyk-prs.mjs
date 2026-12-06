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
// BUMP_VERSION=patch also bumps the patch version of every package.json whose
// dependencies change (PPTB-Tools publishes each tool by its version).
const BUMP_VERSION = process.env.BUMP_VERSION === "patch";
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
    // SemVer: compare dot-separated identifiers; numeric ones numerically and
    // below alphanumeric ones; a shorter list of equal identifiers is lower.
    const pa = a.pre.slice(1).split(".");
    const pb = b.pre.slice(1).split(".");
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if (pa[i] === undefined) return -1;
        if (pb[i] === undefined) return 1;
        const na = /^\d+$/.test(pa[i]);
        const nb = /^\d+$/.test(pb[i]);
        if (na && nb && Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) - Number(pb[i]);
        if (na !== nb) return na ? -1 : 1;
        if (!na && pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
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
        // Only version bumps are carried over, so anything else in the manifest
        // (scripts, removed packages, other fields) keeps the PR open.
        const rest = structuredClone(b);
        for (const ch of changes.filter((c) => c.file === f.filename)) rest[ch.field][ch.name] = ch.from;
        if (JSON.stringify(rest) !== JSON.stringify(a)) return { reason: `it changes more than dependency versions in ${f.filename}` };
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
    return run("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], opts);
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

// The combined branch is rebuilt from the latest default branch on every run,
// replaying the Snyk PRs it already holds (listed in its body) plus new ones.
// That keeps it in sync with the default branch without merging lockfiles.
const combinedPr = pulls.find((p) => p.head?.repo?.full_name === REPO && p.head.ref === BRANCH && p.base.ref === BASE);
const rowsOf = (body) => {
    const i = body.indexOf(ROWS_START);
    const j = body.indexOf(ROWS_END);
    return i >= 0 && j > i ? body.slice(i + ROWS_START.length, j) : "";
};
const openNumbers = new Set(snykPrs.map((p) => p.number));
const earlierNumbers = combinedPr ? [...new Set([...rowsOf(combinedPr.body || "").matchAll(/^\| #(\d+) \|/gm)].map((m) => Number(m[1])))] : [];
const earlierPrs = earlierNumbers.filter((n) => !openNumbers.has(n)).map((n) => ({ ...ghJson("api", `repos/${REPO}/pulls/${n}`), earlier: true }));
const allPrs = [...earlierPrs, ...snykPrs].sort((a, b) => a.number - b.number);

git("fetch", "--depth=1", "origin", `+refs/heads/${BASE}:refs/remotes/origin/${BASE}`);
git("checkout", "-B", BRANCH, `origin/${BASE}`);

const leftOpen = []; // { pr, reason }
const candidates = []; // { pr, changes }
for (const pr of allPrs) {
    const res = readSnykChanges(pr);
    if (res.reason) leftOpen.push({ pr, reason: res.reason });
    else candidates.push({ pr, changes: res.changes });
}

// Check every change against the default branch before touching anything.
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
    const keys = [...new Set(c.changes.map((ch) => JSON.stringify(lockDirFor(ch.file))))].sort();
    const key = keys.join("|");
    if (!groups.has(key)) groups.set(key, { locks: keys.map((k) => JSON.parse(k)), items: [] });
    groups.get(key).items.push(c);
}

const included = []; // { pr, rows: [{ file, name, from, to, status }] }
const bumps = []; // { file, from, to }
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
                rows.push({ file: ch.file, name: ch.name, from: ch.from, to: ch.to, status: `already ${curRaw}` });
            }
        }
        groupRows.push({ pr: c.pr, rows });
    }
    const groupBumps = [];
    for (const file of touched) {
        const pkg = pkgCache.get(file);
        const v = BUMP_VERSION && typeof pkg.version === "string" ? parseVersion(pkg.version) : null;
        if (v && !v.prefix && !v.pre) {
            const next = `${v.nums[0]}.${v.nums[1]}.${v.nums[2] + 1}`;
            groupBumps.push({ file, from: pkg.version, to: next });
            pkg.version = next;
        }
        const original = readFileSync(file, "utf8");
        const indent = original.match(/^[ \t]+(?=")/m)?.[0] || "  ";
        if (!DRY_RUN) writeFileSync(file, JSON.stringify(pkgCache.get(file), null, indent) + (original.endsWith("\n") ? "\n" : ""));
    }
    try {
        if (!DRY_RUN && touched.size) for (const lock of locks) regenerateLockfile(lock);
        included.push(...groupRows);
        bumps.push(...groupBumps);
    } catch (e) {
        const msg = String(e.stderr || e.message).trim().split("\n").slice(-6).join("\n");
        log(`Lockfile update failed in ${locks.map((l) => l.dir).join(", ")}:\n${msg}`);
        for (const l of locks) git("checkout", "--", l.dir);
        for (const file of touched) pkgCache.delete(file);
        for (const { pr } of groupRows) leftOpen.push({ pr, reason: `the lockfile in ${locks.map((l) => l.dir).join(", ")} couldn't be regenerated:\n\n\`\`\`\n${msg}\n\`\`\`` });
    }
}

const newlyIncluded = included.filter((i) => !i.pr.earlier);
const dropped = leftOpen.filter((l) => l.pr.earlier);
const stillOpen = leftOpen.filter((l) => !l.pr.earlier);
log(`Combining: ${included.map((i) => "#" + i.pr.number).join(", ") || "none"}`);
log(`Leaving open: ${stillOpen.map((l) => `#${l.pr.number} (${l.reason.split("\n")[0]})`).join("; ") || "none"}`);
if (dropped.length) log(`Dropped from the combined PR: ${dropped.map((l) => `#${l.pr.number} (${l.reason.split("\n")[0]})`).join("; ")}`);
if (DRY_RUN) {
    for (const i of included) for (const r of i.rows) log(`  #${i.pr.number} ${r.file} ${r.name} ${r.from} -> ${r.to} (${r.status})`);
    process.exit(0);
}

let prNumber = combinedPr?.number;
if (newlyIncluded.length || dropped.length) {
    if (git("status", "--porcelain").trim()) {
        git("add", "-A");
        git("commit", "-m", `chore(deps): combine Snyk upgrades (${included.map((i) => "#" + i.pr.number).join(", ")})`);
    }
    const hasChanges = git("rev-parse", "HEAD").trim() !== git("rev-parse", `origin/${BASE}`).trim();
    if (process.env.LOCAL_ONLY === "1") process.exit(0);

    const rowsMd = included
        .flatMap((i) => i.rows.map((r) => `| #${i.pr.number} | \`${r.name}\` | ${r.from} → ${r.to} | \`${r.file}\` | ${r.status} |`))
        .join("\n");
    const bumpsMd = bumps.length ? ["", "**Version bumps:**", ...bumps.map((b) => `- \`${b.file}\`: ${b.from} → ${b.to}`)] : [];
    const droppedMd = dropped.length
        ? ["", "**No longer included:**", ...dropped.map((l) => `- #${l.pr.number}: ${l.reason.split("\n")[0]}`)]
        : [];
    const body = [
        "Snyk's upgrade PRs, combined into one so they can be reviewed and merged together.",
        "",
        `Each package is set to the newest version any Snyk PR asked for, on top of the latest \`${BASE}\`, and the lockfile is regenerated. The original Snyk PRs are closed with a link here. This PR is never merged automatically.`,
        "",
        "| Snyk PR | Package | Version | File | Result |",
        "| --- | --- | --- | --- | --- |",
        ROWS_START,
        rowsMd,
        ROWS_END,
        ...bumpsMd,
        ...droppedMd,
        "",
        "_Opened by the Combine Snyk PRs workflow._",
    ].join("\n");

    if (hasChanges) {
        git("push", "--force", "origin", `HEAD:refs/heads/${BRANCH}`);
        if (combinedPr) {
            gh("api", "-X", "PATCH", `repos/${REPO}/pulls/${prNumber}`, "-f", `body=${body}`);
        } else {
            prNumber = ghJson("api", "-X", "POST", `repos/${REPO}/pulls`, "-f", `title=${TITLE}`, "-f", `head=${BRANCH}`, "-f", `base=${BASE}`, "-f", `body=${body}`).number;
        }
    } else if (combinedPr) {
        gh("api", "-X", "POST", `repos/${REPO}/issues/${prNumber}/comments`, "-f", `body=Every upgrade here is already on \`${BASE}\`. Closing this PR.`);
        gh("api", "-X", "PATCH", `repos/${REPO}/pulls/${prNumber}`, "-f", "state=closed");
        prNumber = undefined;
    }

    for (const i of newlyIncluded) {
        const note = prNumber
            ? `Combined into #${prNumber} with the other Snyk upgrades. Closing this PR; review and merge #${prNumber} instead.`
            : `Every upgrade in this PR is already on \`${BASE}\`. Closing it.`;
        gh("api", "-X", "POST", `repos/${REPO}/issues/${i.pr.number}/comments`, "-f", `body=${note}`);
        gh("api", "-X", "PATCH", `repos/${REPO}/pulls/${i.pr.number}`, "-f", "state=closed");
    }
}

for (const l of stillOpen) {
    if (alreadyCommented(l.pr.number)) continue;
    gh("api", "-X", "POST", `repos/${REPO}/issues/${l.pr.number}/comments`, "-f", `body=${SKIP_MARK}\nLeft out of the combined Snyk PR because ${l.reason}\n\nThis PR stays open for a manual look.`);
}

summary.push(`Combined PR: ${prNumber ? `#${prNumber}` : "none"}`);
summary.push(`Newly combined and closed: ${newlyIncluded.map((i) => "#" + i.pr.number).join(", ") || "none"}`);
summary.push(`Left open: ${stillOpen.map((l) => `#${l.pr.number}`).join(", ") || "none"}`);
if (dropped.length) summary.push(`Dropped from the combined PR: ${dropped.map((l) => `#${l.pr.number}`).join(", ")}`);
log(summary.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n\n") + "\n");
