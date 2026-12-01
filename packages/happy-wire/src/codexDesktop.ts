import { z } from 'zod';

export const CODEX_DESKTOP_RPC = 'codex-desktop';
export const CODEX_DESKTOP_TRIGGER_FILE = 'request.ready';

const id = z.string().min(1).max(128);
const cursor = z.string().min(1).max(2048).optional();
const text = z.string().trim().min(1).max(32_000);

export const CodexDesktopRequestSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('projects'), cursor }),
    z.object({ kind: z.literal('threads'), projectId: id, path: z.string().min(1).max(4096), cursor }),
    z.object({ kind: z.literal('read'), threadId: id }),
    z.object({ kind: z.literal('start'), projectId: id, path: z.string().min(1).max(4096), text }),
    z.object({ kind: z.literal('send'), threadId: id, text, expectedTurnId: id.optional() }),
    z.object({ kind: z.literal('interrupt'), threadId: id, turnId: id }),
    z.object({ kind: z.literal('approval'), threadId: id, approvalId: id, decision: z.enum(['accept', 'decline']) }),
    z.object({ kind: z.literal('watch'), threadId: id, text: text.nullable() }),
]);

export type CodexDesktopRequest = z.infer<typeof CodexDesktopRequestSchema>;

export interface CodexDesktopProject {
    id: string;
    name: string;
    roots: string[];
}

export interface CodexDesktopThread {
    id: string;
    name: string;
    cwd: string;
    status: string;
}

export interface CodexDesktopMessage {
    id: string;
    role: 'user' | 'assistant';
    text: string;
}

export interface CodexDesktopWatch {
    path: string;
    pending: boolean;
    error: string | null;
}

export interface CodexDesktopApproval {
    id: string;
    details: string;
    canAccept: boolean;
}

export type CodexDesktopResponse =
    | { kind: 'projects'; projects: CodexDesktopProject[]; nextCursor: string | null; shared: boolean }
    | { kind: 'threads'; threads: CodexDesktopThread[]; nextCursor: string | null }
    | {
        kind: 'read';
        thread: CodexDesktopThread;
        messages: CodexDesktopMessage[];
        writable: boolean;
        activeTurnId: string | null;
        watch: CodexDesktopWatch | null;
        approvals: CodexDesktopApproval[];
    }
    | { kind: 'start'; threadId: string; error?: string }
    | { kind: 'send' | 'interrupt' | 'approval' | 'watch' }
    | { kind: 'error'; message: string };
