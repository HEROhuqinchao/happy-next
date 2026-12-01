import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { CodexDesktopBridge } from './CodexDesktopBridge';

async function eventually(check: () => Promise<void>, timeout = 1000): Promise<void> {
    const end = Date.now() + timeout;
    for (;;) {
        try {
            await check();
            return;
        } catch (error) {
            if (Date.now() >= end) throw error;
            await sleep(40);
        }
    }
}

describe.skipIf(process.platform === 'win32')('Codex Desktop shared runtime', () => {
    let root: string;
    let directory: string;
    let listener: Server;
    let sockets: WebSocketServer;
    let bridge: CodexDesktopBridge;
    let status: 'idle' | 'active' | 'notLoaded';
    let turnId: string;
    let calls: { method: string; params?: unknown }[];
    let approvals: unknown[];
    const threadId = 'native-thread';

    beforeEach(async () => {
        root = mkdtempSync('/tmp/happy-codex-');
        directory = join(root, 'project');
        mkdirSync(directory);
        const socketDir = join(root, 'app-server-control');
        mkdirSync(socketDir);
        status = 'active';
        turnId = 'original-turn';
        calls = [];
        approvals = [];

        listener = createServer();
        sockets = new WebSocketServer({ server: listener });
        sockets.on('connection', socket => {
            socket.on('message', data => {
                const { method, params, id, result } = JSON.parse(data.toString());
                if (!method) {
                    approvals.push({ id, result });
                    return;
                }
                calls.push({ method, params });
                if (id === undefined) return;
                if (method === 'thread/read') {
                    const turns = status === 'active' ? [{ id: turnId, status: 'inProgress', items: [] }] : [];
                    socket.send(JSON.stringify({ id, result: { thread: { id: threadId, cwd: directory, name: 'Original', status: { type: status }, turns } } }));
                    return;
                }
                socket.send(JSON.stringify({ id, result: {} }));
            });
        });
        await new Promise<void>(resolve => listener.listen(join(socketDir, 'app-server-control.sock'), resolve));
        bridge = new CodexDesktopBridge(root, root);
    });

    afterEach(async () => {
        bridge?.stop();
        for (const socket of sockets?.clients ?? []) socket.terminate();
        await new Promise<void>(resolve => listener?.close(() => resolve()) ?? resolve());
        rmSync(root, { recursive: true, force: true });
    });

    it('follows and steers the original turn, and refuses an expired turn ID', async () => {
        expect(await bridge.handle({ kind: 'read', threadId })).toMatchObject({ writable: true, activeTurnId: turnId });
        for (const socket of sockets.clients) {
            socket.send(JSON.stringify({
                method: 'item/agentMessage/delta', params: { threadId, itemId: 'message', delta: 'live text' },
            }));
        }
        await eventually(async () => {
            expect(await bridge.handle({ kind: 'read', threadId })).toMatchObject({
                messages: [{ role: 'assistant', text: 'live text' }],
            });
        });
        expect(await bridge.handle({ kind: 'send', threadId, text: 'More', expectedTurnId: turnId })).toEqual({ kind: 'send' });
        expect(calls.find(call => call.method === 'turn/steer')?.params).toMatchObject({ threadId, expectedTurnId: turnId });

        turnId = 'new-turn';
        expect(await bridge.handle({ kind: 'send', threadId, text: 'More', expectedTurnId: 'original-turn' })).toMatchObject({ kind: 'error' });
        expect(calls.filter(call => call.method === 'turn/steer')).toHaveLength(1);
        expect(calls.some(call => call.method === 'turn/start' || call.method === 'thread/fork')).toBe(false);
    });

    it('keeps threads from another runtime read-only', async () => {
        status = 'notLoaded';
        expect(await bridge.handle({ kind: 'read', threadId })).toMatchObject({ writable: false });
        expect(await bridge.handle({ kind: 'send', threadId, text: 'Hello there' })).toMatchObject({ kind: 'error' });
        expect(calls.some(call => call.method === 'thread/resume' || call.method === 'turn/start')).toBe(false);
    });

    it('returns an explicit approval to the same native request', async () => {
        await bridge.handle({ kind: 'read', threadId });
        for (const socket of sockets.clients) {
            socket.send(JSON.stringify({
                id: 321,
                method: 'item/commandExecution/requestApproval',
                params: { threadId, turnId, command: 'pwd', cwd: directory },
            }));
        }
        let approvalId = '';
        await eventually(async () => {
            const chat = await bridge.handle({ kind: 'read', threadId });
            expect(chat).toMatchObject({ kind: 'read', approvals: [{ canAccept: true }] });
            if (chat.kind === 'read') approvalId = chat.approvals[0].id;
        });
        expect(await bridge.handle({ kind: 'approval', threadId, approvalId, decision: 'accept' })).toEqual({ kind: 'approval' });
        await eventually(async () => {
            expect(approvals).toEqual([{ id: 321, result: { decision: 'accept' } }]);
        });
        expect(await bridge.handle({ kind: 'approval', threadId, approvalId, decision: 'accept' })).toMatchObject({ kind: 'error' });
    });

    it('queues a directory change while the thread is active and sends it only once when idle', async () => {
        // Use the path exposed by the native runtime, including macOS /tmp canonicalization.
        expect(await bridge.handle({ kind: 'watch', threadId, text: 'Directory changed' })).toEqual({ kind: 'watch' });
        writeFileSync(join(directory, 'request.ready'), 'this stays local');
        await eventually(async () => {
            expect(await bridge.handle({ kind: 'read', threadId })).toMatchObject({ watch: { pending: true } });
        }, 5000);
        expect(calls.filter(call => call.method === 'turn/start')).toHaveLength(0);

        status = 'idle';
        await eventually(async () => {
            expect(await bridge.handle({ kind: 'read', threadId })).toMatchObject({ watch: { pending: false, error: null } });
        }, 5500);
        const turns = calls.filter(call => call.method === 'turn/start');
        expect(turns).toHaveLength(1);
        expect(turns[0].params).toMatchObject({ threadId, input: [{ text: 'Directory changed' }] });
        expect(await bridge.handle({ kind: 'watch', threadId, text: null })).toEqual({ kind: 'watch' });
    }, 12_000);
});
