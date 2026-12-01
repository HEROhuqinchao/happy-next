import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
    CodexDesktopRequestSchema,
    type CodexDesktopApproval,
    type CodexDesktopMessage,
    type CodexDesktopProject,
    type CodexDesktopResponse,
    type CodexDesktopThread,
} from 'happy-wire';
import { CodexControlSocketClient, codexControlSocketPath } from '@/codex/appserver/CodexControlSocketClient';
import { CodexJsonRpcPeer } from '@/codex/appserver/CodexJsonRpcPeer';
import { resolveCodexRuntime } from '@/codex/codexRuntime';
import { codexPackage } from '@/codex/package';
import { getCodexHomeDir } from '@/codex/utils/codexHome';
import { AsyncLock } from '@/utils/lock';
import { CodexDesktopWatches } from './CodexDesktopWatches';

type Peer = Pick<CodexJsonRpcPeer, 'request' | 'notify'>;
type NativePage<T> = { data: T[]; nextCursor?: string | null };
type NativeProject = { id: string; name: string; roots: { path: string }[] };
type NativeItem = {
    id: string;
    type: string;
    text?: string;
    content?: { type: string; text?: string }[];
    changes?: { path: string }[];
};
type NativeTurn = { id: string; status: string; items: NativeItem[] };
type NativeThread = {
    id: string;
    name?: string | null;
    preview?: string;
    cwd: string;
    status: { type: string };
    turns: NativeTurn[];
};
type NativeApproval = {
    threadId: string;
    turnId: string;
    requestId: string | number;
    itemId?: string;
    command?: string;
    cwd?: string;
    grantRoot?: string;
    reason?: string;
    availableDecisions?: unknown[];
};

const TIMEOUT_MS = 12_000;
const MAX_MESSAGE_CHARS = 8_000;
const sharedRequired = 'Codex Desktop must be connected to the same local App Server daemon.';
const notLoaded = 'Open this chat in Codex Desktop on the shared daemon before sending.';

function messageInput(text: string) {
    return [{ type: 'text', text, text_elements: [] }];
}

async function initialize(peer: Peer): Promise<void> {
    await peer.request('initialize', {
        clientInfo: { name: 'happy-next-codex-desktop', version: '1.0.0' },
        capabilities: { experimentalApi: true },
    }, TIMEOUT_MS);
    peer.notify('initialized');
}

function displayThread(thread: NativeThread): CodexDesktopThread {
    return {
        id: thread.id,
        name: thread.name || thread.preview || thread.cwd,
        cwd: thread.cwd,
        status: thread.status.type,
    };
}

function isLoaded(thread: NativeThread): boolean {
    return ['idle', 'active'].includes(thread.status.type);
}

function activeTurn(thread: NativeThread): string | null {
    if (thread.status.type !== 'active') return null;
    for (let i = thread.turns.length - 1; i >= 0; i--) {
        if (thread.turns[i].status === 'inProgress') return thread.turns[i].id;
    }
    return null;
}

export class CodexDesktopBridge {
    private client: CodexControlSocketClient | null = null;
    private connecting: Promise<CodexControlSocketClient | null> | null = null;
    private stopped = false;
    private readonly subscribed = new Map<string, Promise<void>>();
    private readonly deltas = new Map<string, Map<string, string>>();
    private readonly approvals = new Map<string, NativeApproval>();
    private readonly writes = new AsyncLock();
    private readonly watches: CodexDesktopWatches;

    constructor(happyHome: string, private readonly codexHome = getCodexHomeDir()) {
        this.watches = new CodexDesktopWatches(join(happyHome, 'codex-desktop-watches.json'), (rule, claim) =>
            this.writes.inLock(async () => {
                const peer = await this.sharedPeer();
                if (!peer) return 'wait';
                const { thread } = await this.readThread(peer, rule.threadId);
                if (thread.status.type !== 'idle') return 'wait';
                if (await realpath(thread.cwd) !== rule.directory) {
                    throw new Error('Codex working directory changed. Recreate the watch for this chat.');
                }
                claim();
                await this.startTurn(peer, rule.threadId, rule.text);
                return 'sent';
            }));
    }

    async handle(value: unknown): Promise<CodexDesktopResponse> {
        const parsed = CodexDesktopRequestSchema.safeParse(value);
        if (!parsed.success) return { kind: 'error', message: 'Invalid Codex Desktop request.' };
        const request = parsed.data;
        try {
            switch (request.kind) {
                case 'projects': return await this.withReader(async (peer, shared) => {
                    const page = await peer.request<NativePage<NativeProject>>('project/list', {
                        cursor: request.cursor, limit: 64,
                    }, TIMEOUT_MS);
                    const projects: CodexDesktopProject[] = page.data
                        .filter(project => project.roots.length)
                        .map(project => ({ id: project.id, name: project.name, roots: project.roots.map(root => root.path) }));
                    return { kind: 'projects', projects, nextCursor: page.nextCursor ?? null, shared };
                });
                case 'threads': return await this.withReader(async peer => {
                    await this.projectDirectory(peer, request.projectId, request.path);
                    const page = await peer.request<NativePage<NativeThread>>('thread/list', {
                        cwd: request.path, cursor: request.cursor, limit: 48,
                        sourceKinds: ['cli', 'vscode', 'appServer', 'unknown'],
                    }, TIMEOUT_MS);
                    return { kind: 'threads', threads: page.data.map(displayThread), nextCursor: page.nextCursor ?? null };
                });
                case 'read': return await this.withReader(async (peer, shared) => {
                    let { thread } = await this.readThread(peer, request.threadId);
                    const writable = shared && isLoaded(thread);
                    if (writable && activeTurn(thread) && !this.subscribed.has(thread.id)) {
                        await this.follow(peer, thread.id);
                        ({ thread } = await this.readThread(peer, request.threadId));
                    }
                    return {
                        kind: 'read', thread: displayThread(thread),
                        messages: this.messages(thread), writable: writable && isLoaded(thread),
                        activeTurnId: activeTurn(thread), watch: this.watches.get(thread.id),
                        approvals: writable ? this.pendingApprovals(thread) : [],
                    };
                });
                case 'start': return await this.writes.inLock(async () => {
                    const peer = await this.requireShared();
                    const project = await this.projectDirectory(peer, request.projectId, request.path);
                    const { thread } = await peer.request<{ thread: NativeThread }>('thread/start', {
                        cwd: request.path,
                        projectId: project.id,
                        runtimeWorkspaceRoots: project.roots.map(root => root.path),
                    }, TIMEOUT_MS);
                    try {
                        await this.startTurn(peer, thread.id, request.text);
                        return { kind: 'start', threadId: thread.id };
                    } catch (error) {
                        // Creating the thread succeeded. Preserve the original ID even if sending did not.
                        return { kind: 'start', threadId: thread.id, error: this.errorMessage(error) };
                    }
                });
                case 'send': return await this.writes.inLock(async () => {
                    const peer = await this.requireShared();
                    const thread = await this.requireLoaded(peer, request.threadId);
                    if (request.expectedTurnId) {
                        if (activeTurn(thread) !== request.expectedTurnId) {
                            throw new Error('The active Codex turn changed. Review the chat before sending again.');
                        }
                        await peer.request('turn/steer', {
                            threadId: thread.id, expectedTurnId: request.expectedTurnId, input: messageInput(request.text),
                        }, TIMEOUT_MS);
                    } else {
                        if (thread.status.type !== 'idle') throw new Error('Codex is running. Refresh before sending.');
                        await this.startTurn(peer, thread.id, request.text);
                    }
                    return { kind: 'send' };
                });
                case 'interrupt': return await this.writes.inLock(async () => {
                    const peer = await this.requireShared();
                    const thread = await this.requireLoaded(peer, request.threadId);
                    if (activeTurn(thread) !== request.turnId) throw new Error('The active Codex turn changed.');
                    await peer.request('turn/interrupt', { threadId: thread.id, turnId: request.turnId }, TIMEOUT_MS);
                    return { kind: 'interrupt' };
                });
                case 'approval': return await this.writes.inLock(async () => {
                    const peer = await this.requireShared();
                    const thread = await this.requireLoaded(peer, request.threadId);
                    const approval = this.approvals.get(request.approvalId);
                    const pending = this.pendingApprovals(thread).find(item => item.id === request.approvalId);
                    if (!pending || !approval) throw new Error('This Codex approval is no longer pending.');
                    if (request.decision === 'accept' && !pending.canAccept) {
                        throw new Error('Review the approval details in Codex Desktop.');
                    }
                    peer.respond(approval.requestId, { decision: request.decision });
                    this.approvals.delete(request.approvalId);
                    return { kind: 'approval' };
                });
                case 'watch': return await this.writes.inLock(async () => {
                    if (request.text === null) {
                        this.watches.remove(request.threadId);
                    } else {
                        const peer = await this.requireShared();
                        const thread = await this.requireLoaded(peer, request.threadId);
                        const directory = await realpath(thread.cwd);
                        if (directory === '/' || !(await stat(directory)).isDirectory()) {
                            throw new Error('Select a Codex chat with a valid project directory.');
                        }
                        this.watches.set(thread.id, directory, request.text);
                    }
                    return { kind: 'watch' };
                });
            }
        } catch (error) {
            return { kind: 'error', message: this.errorMessage(error) };
        }
    }

    stop(): void {
        this.stopped = true;
        this.watches.stop();
        void this.client?.close();
    }

    private errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : 'Codex Desktop request failed.';
    }

    private async withReader<T>(run: (peer: Peer, shared: boolean) => Promise<T>): Promise<T> {
        const shared = await this.sharedPeer();
        if (shared) return run(shared, true);
        // This isolated process is only used for catalog/history calls. Writes must go to the
        // daemon that already owns the native thread or the state in Desktop can diverge.
        const peer = new CodexJsonRpcPeer();
        const { command, args } = resolveCodexRuntime(codexPackage(), ['app-server']);
        try {
            await peer.spawn(command, args, { cwd: homedir() });
            await initialize(peer);
            return await run(peer, false);
        } finally {
            await peer.close();
        }
    }

    private async sharedPeer(): Promise<CodexControlSocketClient | null> {
        if (this.stopped) return null;
        if (this.client?.connected) return this.client;
        if (!this.connecting) {
            this.connecting = this.connectShared().finally(() => { this.connecting = null; });
        }
        return this.connecting;
    }

    private async connectShared(): Promise<CodexControlSocketClient | null> {
        const path = codexControlSocketPath(this.codexHome);
        if (!path) return null;
        let peer: CodexControlSocketClient | null = null;
        try {
            peer = await CodexControlSocketClient.connect(path, { timeoutMs: 2500 });
            await initialize(peer);
            if (this.stopped) {
                await peer.close();
                return null;
            }
            this.subscribed.clear();
            this.deltas.clear();
            this.approvals.clear();
            peer.onNotification((method, params) => this.onNotification(method, params));
            peer.onServerRequest((method, params, requestId) => this.onServerRequest(method, params, requestId));
            return this.client = peer;
        } catch {
            await peer?.close();
            return null;
        }
    }

    private async requireShared(): Promise<CodexControlSocketClient> {
        const peer = await this.sharedPeer();
        if (!peer) throw new Error(sharedRequired);
        return peer;
    }

    private async projectDirectory(peer: Peer, projectId: string, path: string): Promise<NativeProject> {
        if (!isAbsolute(path)) throw new Error('Select an absolute directory on the Mac.');
        const { project } = await peer.request<{ project: NativeProject }>('project/read', { projectId }, TIMEOUT_MS);
        const directory = await realpath(path);
        if (!(await stat(directory)).isDirectory()) throw new Error('Select a directory on the Mac.');
        for (const root of project.roots) {
            const rootPath = await realpath(root.path).catch(() => null);
            if (!rootPath) continue;
            const subpath = relative(rootPath, directory);
            if (!isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith(`..${sep}`)) return project;
        }
        throw new Error('The directory is outside the selected Codex project.');
    }

    private async readThread(peer: Peer, threadId: string): Promise<{ thread: NativeThread }> {
        try {
            return await peer.request('thread/read', { threadId, includeTurns: true }, TIMEOUT_MS);
        } catch (error) {
            if (!this.errorMessage(error).includes('ephemeral threads do not support includeTurns')) throw error;
            return peer.request('thread/read', { threadId, includeTurns: false }, TIMEOUT_MS);
        }
    }

    private async requireLoaded(peer: Peer, threadId: string): Promise<NativeThread> {
        const { thread } = await this.readThread(peer, threadId);
        if (!isLoaded(thread)) throw new Error(notLoaded);
        return thread;
    }

    private startTurn(peer: Peer, threadId: string, text: string): Promise<unknown> {
        return peer.request('turn/start', { threadId, input: messageInput(text) }, TIMEOUT_MS);
    }

    private async follow(peer: Peer, threadId: string): Promise<void> {
        let subscription = this.subscribed.get(threadId);
        if (!subscription) {
            subscription = peer.request('thread/resume', { threadId, excludeTurns: true }, TIMEOUT_MS)
                .then(() => undefined)
                .catch(error => {
                    this.subscribed.delete(threadId);
                    throw error;
                });
            this.subscribed.set(threadId, subscription);
        }
        await subscription;
    }

    private onNotification(method: string, params: unknown): void {
        if (!params || typeof params !== 'object') return;
        const event = params as {
            threadId?: string; itemId?: string; delta?: string; item?: { id?: string };
            requestId?: string | number; turn?: { id?: string };
        };
        if (typeof event.threadId !== 'string') return;
        if (method === 'turn/completed' || method === 'thread/closed') {
            this.deltas.delete(event.threadId);
            if (method === 'thread/closed') this.subscribed.delete(event.threadId);
            for (const [id, approval] of this.approvals) {
                if (approval.threadId === event.threadId && (!event.turn?.id || approval.turnId === event.turn.id)) {
                    this.approvals.delete(id);
                }
            }
        } else if (method === 'serverRequest/resolved') {
            for (const [id, approval] of this.approvals) {
                if (approval.threadId === event.threadId && approval.requestId === event.requestId) this.approvals.delete(id);
            }
        } else if (method === 'item/completed' && event.item?.id) {
            this.deltas.get(event.threadId)?.delete(event.item.id);
        } else if (method === 'item/agentMessage/delta' && event.itemId && typeof event.delta === 'string') {
            if (!this.deltas.has(event.threadId)) this.deltas.set(event.threadId, new Map());
            const thread = this.deltas.get(event.threadId)!;
            thread.set(event.itemId, ((thread.get(event.itemId) ?? '') + event.delta).slice(-MAX_MESSAGE_CHARS));
        }
    }

    private onServerRequest(method: string, params: unknown, requestId: string | number): boolean {
        if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) return false;
        if (!params || typeof params !== 'object') return false;
        const approval = params as Omit<NativeApproval, 'requestId'>;
        if (typeof approval.threadId !== 'string' || typeof approval.turnId !== 'string') return false;
        // Only these standard decisions are available in Happy. Rich network and policy
        // amendments are left to the native Codex approval UI.
        this.approvals.set(randomUUID(), { ...approval, requestId });
        return true;
    }

    private pendingApprovals(thread: NativeThread): CodexDesktopApproval[] {
        const turn = thread.turns.find(item => item.id === activeTurn(thread));
        if (!turn) return [];
        return [...this.approvals].flatMap(([id, approval]) => {
            if (approval.threadId !== thread.id || approval.turnId !== turn.id) return [];
            const changes = turn.items.find(item => item.id === approval.itemId)?.changes?.map(change => change.path);
            const target = approval.command || changes?.join('\n') || approval.grantRoot;
            return [{
                id,
                details: [approval.reason, target, approval.cwd].filter(Boolean).join('\n'),
                canAccept: Boolean(target) && (!approval.availableDecisions || approval.availableDecisions.includes('accept')),
            }];
        });
    }

    private messages(thread: NativeThread): CodexDesktopMessage[] {
        const live = new Map(this.deltas.get(thread.id));
        const messages: CodexDesktopMessage[] = [];
        for (const turn of thread.turns.slice(-24)) {
            for (const item of turn.items) {
                if (item.type === 'userMessage') {
                    const text = item.content?.filter(part => part.type === 'text').map(part => part.text).join('\n');
                    if (text) messages.push({ id: item.id, role: 'user', text: text.slice(-MAX_MESSAGE_CHARS) });
                } else if (item.type === 'agentMessage') {
                    const delta = live.get(item.id) ?? '';
                    const text = (item.text?.length ?? 0) >= delta.length ? item.text : delta;
                    if (text) messages.push({ id: item.id, role: 'assistant', text: text.slice(-MAX_MESSAGE_CHARS) });
                    live.delete(item.id);
                }
            }
        }
        for (const [id, text] of live) messages.push({ id, role: 'assistant', text });
        return messages.slice(-50);
    }
}
