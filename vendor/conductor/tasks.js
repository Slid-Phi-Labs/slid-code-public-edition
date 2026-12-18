// tasks.ts — the task lifecycle. A task is one unit of agent work:
// one human intent -> one workspace branch -> one review -> one decision.
//
// Status flow: open -> in_review -> merged | rejected
// A push to the task branch moves open -> in_review and runs the review pass.
import { runReview } from "./review.js";
class MemoryTaskBackend {
    tasks = new Map();
    async get(id) { return this.tasks.get(id) ?? null; }
    async put(task) { this.tasks.set(task.id, task); }
    async list() { return [...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt); }
}
class KvTaskBackend {
    kv;
    constructor(kv) {
        this.kv = kv;
    }
    key(id) { return `task:${id}`; }
    async get(id) {
        return (await this.kv.get(this.key(id), "json"));
    }
    async put(task) {
        await this.kv.put(this.key(idOf(task)), JSON.stringify(task));
        // maintain a simple index
        const idx = (await this.kv.get("task:index", "json")) ?? [];
        if (!idx.includes(task.id)) {
            idx.unshift(task.id);
            await this.kv.put("task:index", JSON.stringify(idx.slice(0, 500)));
        }
    }
    async list() {
        const idx = (await this.kv.get("task:index", "json")) ?? [];
        const out = [];
        for (const id of idx) {
            const t = await this.get(id);
            if (t)
                out.push(t);
        }
        return out.sort((a, b) => b.createdAt - a.createdAt);
    }
}
function idOf(t) { return t.id; }
export function makeTaskBackend(kv) {
    return kv ? new KvTaskBackend(kv) : new MemoryTaskBackend();
}
let seq = 0;
export function newTaskId() {
    seq += 1;
    return `t-${Date.now().toString(36)}-${seq.toString(36)}`;
}
export class TaskService {
    store;
    backend;
    constructor(store, backend) {
        this.store = store;
        this.backend = backend;
    }
    async createIntent(repo, intent) {
        const r = await this.store.getRepo(repo);
        if (!r)
            throw Object.assign(new Error(`unknown repo: ${repo}`), { status: 404 });
        const id = newTaskId();
        const ws = await this.store.forkForTask(repo, id);
        // Hand the agent the project's own instructions, if present.
        const instructions = await this.store.readFile(repo, r.defaultBranch, "AGENTS.md").catch(() => null);
        const task = {
            id, repo, branch: ws.branch, intent,
            status: "open",
            createdAt: Date.now(), updatedAt: Date.now(),
            workspace: { remote: ws.remote, token: ws.token },
            review: null, diff: null,
        };
        void instructions; // passed to agents via the workspace in production
        await this.backend.put(task);
        return task;
    }
    async list() { return this.backend.list(); }
    async get(id) { return this.backend.get(id); }
    /** Called when an agent pushes to the task branch (or the demo simulates it). */
    async onPush(taskId) {
        const task = await this.backend.get(taskId);
        if (!task)
            throw Object.assign(new Error(`unknown task: ${taskId}`), { status: 404 });
        const r = await this.store.getRepo(task.repo);
        const diff = await this.store.diff(task.repo, r?.defaultBranch ?? "main", task.branch);
        const review = await runReview(task, diff);
        task.diff = diff;
        task.review = review;
        task.status = "in_review";
        task.updatedAt = Date.now();
        await this.backend.put(task);
        return task;
    }
    async approve(id) {
        const task = await this.backend.get(id);
        if (!task)
            throw Object.assign(new Error(`unknown task: ${id}`), { status: 404 });
        if (task.status === "merged")
            return task;
        // Fail-closed: only a reviewed task may merge. Open (never pushed),
        // rejected, or otherwise unreviewed tasks cannot be approved.
        if (task.status !== "in_review") {
            throw Object.assign(new Error("task " + id + " is not ready to merge (status: " + task.status + "; must be in_review)"), { status: 409 });
        }
        if (!task.review || !task.diff) {
            throw Object.assign(new Error("task " + id + " has not been reviewed yet - push first, then approve"), { status: 409 });
        }
        const blocked = task.review.findings.filter((f) => f.severity === "block");
        if (blocked.length > 0) {
            throw Object.assign(new Error("task " + id + " has " + blocked.length + " blocking review finding(s) - resolve them or reject the task: " + blocked[0].message), { status: 409 });
        }
        if (task.diff.length === 0) {
            throw Object.assign(new Error("task " + id + " has an empty diff - nothing to merge"), { status: 409 });
        }
        const r = await this.store.getRepo(task.repo);
        const { commit } = await this.store.mergeBranch(task.repo, task.branch, r?.defaultBranch ?? "main");
        task.status = "merged";
        task.mergeCommit = commit;
        task.updatedAt = Date.now();
        await this.backend.put(task);
        return task;
    }
    async reject(id) {
        const task = await this.backend.get(id);
        if (!task)
            throw Object.assign(new Error(`unknown task: ${id}`), { status: 404 });
        task.status = "rejected";
        task.updatedAt = Date.now();
        await this.backend.put(task);
        return task;
    }
    /** Demo-only: simulate an agent pushing files to the task branch. */
    async demoPush(id, files, message) {
        const task = await this.backend.get(id);
        if (!task)
            throw Object.assign(new Error(`unknown task: ${id}`), { status: 404 });
        await this.store.writeFiles(task.repo, task.branch, files, message);
        return this.onPush(id);
    }
}
