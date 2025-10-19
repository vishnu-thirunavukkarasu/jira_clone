const express = require("express");
const cors = require("cors");
const bodyParser = require("body-parser");
const fs = require("fs-extra");
const path = require("path");

const ROOT = "Z:\\testing"; // 👈 your mapped drive
const nowIso = () => new Date().toISOString();

const dotenv = require("dotenv");
dotenv.config();
const bcrypt = require("bcryptjs");

// --- uploads (attachments) ---
const multer = require("multer");
const upload = multer({ dest: path.join(ROOT, "_tmp") });

// helpers
const p = (...xs) => path.join(ROOT, ...xs);
const readJson = async (...xs) => fs.readJson(p(...xs));
const writeAtomic = async (fullPath, data) => {
    const tmp = fullPath + ".tmp";
    await fs.outputJson(tmp, data, { spaces: 2 });
    await fs.move(tmp, fullPath, { overwrite: true });
};

const USERS_PATH = p("users.json");
const PROJECTS_PATH = p("projects.json");

async function readUsers() {
    try { return await fs.readJson(USERS_PATH); }
    catch { return []; }
}
async function writeUsers(users) { await writeAtomic(USERS_PATH, users); }

async function readProjects() {
    try { return await fs.readJson(PROJECTS_PATH); }
    catch { return []; }
}
async function writeProjects(projects) { await writeAtomic(PROJECTS_PATH, projects); }

// ---- issues helpers ----
function issuesFileForProject(key) {
    return p("issues", key.toUpperCase(), "index.json");
}
async function readIssuesByProjectKey(key) {
    const file = issuesFileForProject(key);
    try { return await fs.readJson(file); } catch { return []; }
}
async function writeIssuesByProjectKey(key, arr) {
    const file = issuesFileForProject(key);
    await fs.ensureDir(path.dirname(file));
    await writeAtomic(file, arr);
}

// ---- attachments helpers ----
function attDir(issueId) { return p("attachments", issueId); }
function attManifest(issueId) { return path.join(attDir(issueId), "_manifest.json"); }
async function readManifest(issueId) {
    try { return await fs.readJson(attManifest(issueId)); } catch { return []; }
}
async function writeManifest(issueId, list) {
    await fs.ensureDir(attDir(issueId));
    await writeAtomic(attManifest(issueId), list);
}

// ---- app ----
const app = express();
app.use(cors());
app.use(bodyParser.json());

// --- USERS & PROJECTS ---
app.get("/users", async (_req, res) => {
    try { res.json(await readJson("users.json")); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/projects", async (_req, res) => {
    try { res.json(await readJson("projects.json")); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// GET single project
app.get("/projects/:key", async (req, res) => {
    try {
        const key = String(req.params.key).toUpperCase();
        const projects = await readProjects();
        const pjt = projects.find(p => p.key.toUpperCase() === key);
        if (!pjt) return res.status(404).json({ error: "Project not found" });
        res.json(pjt);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH project (name, columns)
app.patch("/projects/:key", async (req, res) => {
    try {
        const key = String(req.params.key).toUpperCase();
        const { name, columns } = req.body || {};
        const projects = await readProjects();
        const i = projects.findIndex(p => p.key.toUpperCase() === key);
        if (i === -1) return res.status(404).json({ error: "Project not found" });

        if (typeof name === "string") projects[i].name = name;
        if (Array.isArray(columns)) projects[i].columns = columns;

        await writeProjects(projects);
        res.json(projects[i]);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /projects/:key (also removes issues index file)
app.delete("/projects/:key", async (req, res) => {
    try {
        const key = String(req.params.key || "").toUpperCase();
        let projects = await readProjects();
        const before = projects.length;
        projects = projects.filter(p => p.key.toUpperCase() !== key);
        if (projects.length === before) {
            return res.status(404).json({ error: "Project not found" });
        }
        await writeProjects(projects);

        const issuesPath = issuesFileForProject(key);
        if (await fs.pathExists(issuesPath)) await fs.remove(issuesPath);

        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- ISSUES LIST (per project, legacy) ---
app.get("/projects/:key/issues", async (req, res) => {
    try {
        const key = req.params.key.toUpperCase();
        const idxPath = p("issues", key, "index.json");
        if (!(await fs.pathExists(idxPath))) return res.json([]); // empty list if missing
        res.json(await fs.readJson(idxPath));
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// --- ISSUES LIST (new) ---
app.get("/issues", async (req, res) => {
    try {
        const { projectKey } = req.query;
        if (!projectKey) return res.status(400).json({ error: "projectKey is required" });
        const list = await readIssuesByProjectKey(String(projectKey));
        res.json(list);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET single issue (needs projectKey to locate)
app.get("/issues/:id", async (req, res) => {
    try {
        const { id } = req.params;
        const { projectKey } = req.query;
        if (!projectKey) return res.status(400).json({ error: "projectKey required" });
        const key = String(projectKey).toUpperCase();

        const index = await readIssuesByProjectKey(key);
        const it = index.find(x => x.id === id);
        if (!it) return res.status(404).json({ error: "Issue not found" });

        const fullPath = p("issues", key, "issues", `${it.key}.json`);
        if (await fs.pathExists(fullPath)) {
            return res.json(await fs.readJson(fullPath));
        }
        // fallback to list item if full not found
        res.json({ ...it, projectId: `proj-${key.toLowerCase()}`, version: 1, createdAt: it.updatedAt });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// --- CREATE/UPDATE ISSUE ---
// Supports two modes:
// 1) Legacy: send full issue with .key (e.g., CORE-0001) -> writes as-is
// 2) New:    send { projectKey, title, statusColumnId, ... } -> generates id/key and writes
app.post("/issues", async (req, res) => {
    try {
        const body = req.body || {};

        // -------- New simple creation mode --------
        if (!body.key) {
            const { projectKey, title, statusColumnId, assigneeId, priority, labels, description } = body;
            if (!projectKey || !title || !statusColumnId) {
                return res.status(400).json({ error: "projectKey, title and statusColumnId are required" });
            }

            const key = String(projectKey).toUpperCase();
            const issues = await readIssuesByProjectKey(key);

            const nextNum =
                (issues.length
                    ? Math.max(
                        ...issues.map((i) => {
                            const m = /-(\d+)$/.exec(i.key || "");
                            return m ? parseInt(m[1], 10) : 0;
                        })
                    )
                    : 0) + 1;

            const issueKey = `${key}-${String(nextNum).padStart(4, "0")}`;
            const id = `issue-${key.toLowerCase()}-${nextNum}`;
            const now = nowIso();

            const newIssue = {
                id,
                projectId: `proj-${key.toLowerCase()}`,
                key: issueKey,
                title: String(title),
                statusColumnId,
                assigneeId: assigneeId || null,
                reporterId: null,
                priority: priority || "medium",
                labels: Array.isArray(labels) ? labels : [],
                description: description || "",
                version: 1,
                createdAt: now,
                updatedAt: now,
            };

            // write index.json (list)
            issues.push(newIssue);
            await writeIssuesByProjectKey(key, issues);

            // write full issue file (optional, but keeps parity with your old structure)
            const fullIssueDir = p("issues", key, "issues");
            const fullIssuePath = p("issues", key, "issues", `${issueKey}.json`);
            await fs.ensureDir(fullIssueDir);
            await writeAtomic(fullIssuePath, newIssue);

            return res.status(201).json(newIssue);
        }

        // -------- Legacy mode: full issue with .key provided --------
        const issue = body; // must include key like CORE-0001
        const projKey = issue.key.split("-")[0].toUpperCase();
        const issueDir = p("issues", projKey, "issues");
        const issuePath = p("issues", projKey, "issues", `${issue.key}.json`);
        await fs.ensureDir(issueDir);

        // optimistic concurrency
        if (await fs.pathExists(issuePath)) {
            const serverIssue = await fs.readJson(issuePath);
            if (issue.version !== serverIssue.version) {
                return res.status(409).json({
                    error: "Version conflict",
                    serverVersion: serverIssue.version,
                    serverUpdatedAt: serverIssue.updatedAt,
                });
            }
            issue.version = serverIssue.version + 1;
        } else {
            issue.version = issue.version || 1;
        }

        issue.updatedAt = nowIso();

        // 1) write full issue
        await writeAtomic(issuePath, issue);

        // 2) update per-project index
        const idxPath = p("issues", projKey, "index.json");
        await fs.ensureFile(idxPath);
        let index = [];
        try { index = await fs.readJson(idxPath); } catch { }
        const minimal = {
            id: issue.id,
            key: issue.key,
            title: issue.title,
            statusColumnId: issue.statusColumnId,
            assigneeId: issue.assigneeId,
            priority: issue.priority,
            labels: issue.labels || [],
            updatedAt: issue.updatedAt,
        };
        const i = index.findIndex((x) => x.key === issue.key);
        if (i >= 0) index[i] = minimal;
        else index.push(minimal);
        await writeAtomic(idxPath, index);

        res.status(201).json(issue);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- PATCH /issues/:id (title/status/description simple updates) ---
app.patch("/issues/:id", async (req, res) => {
    try {
        const { id } = req.params;
        const { projectKey, title, statusColumnId, description } = req.body || {};
        if (!projectKey) return res.status(400).json({ error: "projectKey is required" });

        const key = String(projectKey).toUpperCase();
        const issues = await readIssuesByProjectKey(key);
        const idx = issues.findIndex((i) => i.id === id);
        if (idx === -1) return res.status(404).json({ error: "Issue not found" });

        if (typeof title === "string") issues[idx].title = title;
        if (typeof statusColumnId === "string") issues[idx].statusColumnId = statusColumnId;
        if (typeof description === "string") issues[idx].description = description;
        issues[idx].updatedAt = nowIso();

        await writeIssuesByProjectKey(key, issues);

        // update full issue file as well (if it exists)
        const fullIssuePath = p("issues", key, "issues", `${issues[idx].key}.json`);
        if (await fs.pathExists(fullIssuePath)) {
            const full = await fs.readJson(fullIssuePath);
            if (typeof title === "string") full.title = title;
            if (typeof statusColumnId === "string") full.statusColumnId = statusColumnId;
            if (typeof description === "string") full.description = description;
            full.updatedAt = issues[idx].updatedAt;
            await writeAtomic(fullIssuePath, full);
        }

        res.json(issues[idx]);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- COMMENTS ---
app.get("/issues/:id/comments", async (req, res) => {
    try {
        const cPath = p("comments", `${req.params.id}.json`);
        let comments = [];
        try { comments = await fs.readJson(cPath); } catch { }
        res.json(comments);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/issues/:id/comments", async (req, res) => {
    try {
        const issueId = req.params.id;
        const cPath = p("comments", `${issueId}.json`);
        let comments = [];
        try { comments = await fs.readJson(cPath); } catch { }
        const comment = {
            id: `c-${Date.now()}`,
            issueId,
            authorId: req.body.authorId,
            authorName: req.body.authorName || "", // 👈 store display name
            body: req.body.body,
            createdAt: nowIso(),
            edited: false,
        };
        comments.push(comment);
        await writeAtomic(cPath, comments);
        res.status(201).json(comment);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// --- ATTACHMENTS ---
app.get("/issues/:id/attachments", async (req, res) => {
    try { res.json(await readManifest(req.params.id)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

// upload (multipart/form-data "file")
app.post("/issues/:id/attachments", upload.single("file"), async (req, res) => {
    try {
        const issueId = req.params.id;
        if (!req.file) return res.status(400).json({ error: "file is required" });

        const list = await readManifest(issueId);
        const recId = `a-${Date.now()}`;
        const safeName = req.file.originalname.replace(/[<>:"/\\|?*]+/g, "_");
        const finalPath = path.join(attDir(issueId), safeName);
        await fs.ensureDir(attDir(issueId));
        // move to final (handle collision)
        try {
            await fs.move(req.file.path, finalPath, { overwrite: false });
        } catch {
            const parsed = path.parse(safeName);
            const alt = path.join(attDir(issueId), `${parsed.name} (2)${parsed.ext}`);
            await fs.move(req.file.path, alt, { overwrite: true });
        }
        const stat = await fs.stat(path.join(attDir(issueId), safeName)).catch(async () => {
            const parsed = path.parse(safeName);
            return fs.stat(path.join(attDir(issueId), `${parsed.name} (2)${parsed.ext}`));
        });

        const rec = { id: recId, filename: safeName, size: stat.size, mime: req.file.mimetype, uploadedAt: nowIso() };
        list.push(rec);
        await writeManifest(issueId, list);
        res.status(201).json(rec);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// simple download
app.get("/download/:issueId/:attId", async (req, res) => {
    try {
        const { issueId, attId } = req.params;
        const list = await readManifest(issueId);
        const a = list.find(x => x.id === attId);
        if (!a) return res.status(404).end();
        res.download(path.join(attDir(issueId), a.filename));
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /auth/signup
app.post("/auth/signup", async (req, res) => {
    try {
        const { displayName, email, password, role, adminCode } = req.body || {};

        if (!displayName || !email || !password || !role) {
            return res.status(400).json({ error: "Missing required fields" });
        }
        if (!["admin", "member", "viewer"].includes(role)) {
            return res.status(400).json({ error: "Invalid role" });
        }
        if (role === "admin" && adminCode !== process.env.ADMIN_PASS) {
            return res.status(403).json({ error: "Invalid admin secret" });
        }

        const users = await readUsers();
        if (users.some((u) => u.email.toLowerCase() === email.toLowerCase())) {
            return res.status(409).json({ error: "Email already registered" });
        }

        const id = `user-${Date.now()}`;
        const passwordHash = await bcrypt.hash(password, 10);
        const newUser = {
            id,
            displayName,
            email,
            role,
            passwordHash,
            createdAt: nowIso(),
        };

        users.push(newUser);
        await writeUsers(users);

        const { passwordHash: _, ...safeUser } = newUser;
        res.status(201).json(safeUser);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// POST /auth/login
app.post("/auth/login", async (req, res) => {
    try {
        const { email, password } = req.body || {};
        if (!email || !password) {
            return res.status(400).json({ error: "Email and password required" });
        }

        const users = await readUsers();
        const user = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
        if (!user) return res.status(401).json({ error: "Invalid credentials" });

        const ok = await bcrypt.compare(password, user.passwordHash);
        if (!ok) return res.status(401).json({ error: "Invalid credentials" });

        const { passwordHash: _, ...safeUser } = user;
        res.json(safeUser);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// POST /projects
app.post("/projects", async (req, res) => {
    try {
        const { name, key, leadUserId, columns } = req.body || {};
        if (!name || !key || !leadUserId || !Array.isArray(columns)) {
            return res.status(400).json({ error: "Missing required fields" });
        }

        const projects = await readProjects();
        const exists = projects.some(
            (p) => p.key.toUpperCase() === String(key).toUpperCase()
        );
        if (exists) return res.status(409).json({ error: "Project key already exists" });

        const id = `proj-${key.toLowerCase()}`;
        const proj = {
            id,
            key: String(key).toUpperCase(),
            name: String(name),
            leadUserId,
            columns,
            createdAt: nowIso(),
            archived: false,
            version: 1,
        };

        projects.push(proj);
        await writeProjects(projects);

        res.status(201).json(proj);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

const PORT = 3000;
app.listen(PORT, () => console.log(`API on http://localhost:${PORT}`));
