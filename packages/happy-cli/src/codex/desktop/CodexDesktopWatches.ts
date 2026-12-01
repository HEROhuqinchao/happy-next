import { lstatSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CODEX_DESKTOP_TRIGGER_FILE, type CodexDesktopWatch } from 'happy-wire';
import { logger } from '@/ui/logger';

const ruleSchema = z.object({
    threadId: z.string(),
    directory: z.string(),
    text: z.string(),
    seen: z.string().nullable(),
    pending: z.boolean(),
    error: z.string().nullable(),
});

type Rule = z.infer<typeof ruleSchema>;
type Dispatch = (
    rule: { threadId: string; directory: string; text: string },
    claim: () => void,
) => Promise<'sent' | 'wait'>;

function fingerprint(directory: string): string | null {
    try {
        const entry = lstatSync(join(directory, CODEX_DESKTOP_TRIGGER_FILE), { bigint: true });
        return entry.isFile() ? `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}` : null;
    } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
        throw error;
    }
}

export class CodexDesktopWatches {
    private readonly rules = new Map<string, Rule>();
    private readonly watchers = new Map<string, FSWatcher>();
    private readonly checking = new Set<string>();
    private readonly queued = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly reconcile: ReturnType<typeof setInterval>;
    private stopped = false;

    constructor(private readonly file: string, private readonly dispatch: Dispatch) {
        try {
            const saved = z.array(ruleSchema).parse(JSON.parse(readFileSync(file, 'utf8')));
            for (const rule of saved) this.rules.set(rule.threadId, rule);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.debug('[Codex Desktop] Unable to load directory watches', error);
            }
        }
        this.reconcile = setInterval(() => {
            for (const rule of this.rules.values()) this.schedule(rule.threadId);
        }, 4000);
        this.reconcile.unref();
        for (const rule of this.rules.values()) {
            this.observe(rule);
            this.schedule(rule.threadId);
        }
    }

    get(threadId: string): CodexDesktopWatch | null {
        const rule = this.rules.get(threadId);
        return rule ? {
            path: join(rule.directory, CODEX_DESKTOP_TRIGGER_FILE),
            pending: rule.pending,
            error: rule.error,
        } : null;
    }

    set(threadId: string, directory: string, text: string): void {
        if (this.checking.has(threadId)) throw new Error('Directory trigger is running. Try again shortly.');
        const rule: Rule = { threadId, directory, text, seen: fingerprint(directory), pending: false, error: null };
        const previous = this.rules.get(threadId);
        this.rules.set(threadId, rule);
        try {
            this.save();
        } catch (error) {
            if (previous) this.rules.set(threadId, previous);
            else this.rules.delete(threadId);
            throw error;
        }
        this.unobserve(threadId);
        this.observe(rule);
    }

    remove(threadId: string): void {
        if (this.checking.has(threadId)) throw new Error('Directory trigger is running. Try again shortly.');
        const previous = this.rules.get(threadId);
        if (!previous) return;
        this.rules.delete(threadId);
        try {
            this.save();
        } catch (error) {
            this.rules.set(threadId, previous);
            throw error;
        }
        this.unobserve(threadId);
    }

    stop(): void {
        this.stopped = true;
        clearInterval(this.reconcile);
        for (const threadId of this.rules.keys()) this.unobserve(threadId);
    }

    private observe(rule: Rule): void {
        if (this.watchers.has(rule.threadId)) return;
        try {
            const watcher = watch(rule.directory, { persistent: false }, (_event, name) => {
                if (name === null || name === CODEX_DESKTOP_TRIGGER_FILE) this.schedule(rule.threadId);
            });
            watcher.once('error', () => this.unobserve(rule.threadId));
            this.watchers.set(rule.threadId, watcher);
        } catch {
            // The periodic rescan also recovers directories replaced while the daemon was offline.
        }
    }

    private unobserve(threadId: string): void {
        this.watchers.get(threadId)?.close();
        this.watchers.delete(threadId);
        clearTimeout(this.queued.get(threadId));
        this.queued.delete(threadId);
    }

    private schedule(threadId: string): void {
        if (this.stopped || this.queued.has(threadId)) return;
        const timer = setTimeout(() => {
            this.queued.delete(threadId);
            void this.check(threadId);
        }, 300);
        timer.unref();
        this.queued.set(threadId, timer);
    }

    private async check(threadId: string): Promise<void> {
        if (this.stopped || this.checking.has(threadId)) return;
        const rule = this.rules.get(threadId);
        if (!rule) return;
        this.checking.add(threadId);
        let claimed = false;
        try {
            this.observe(rule);
            const version = fingerprint(rule.directory);
            if (version !== rule.seen) {
                rule.seen = version;
                if (version) rule.pending = true;
                rule.error = null;
                this.save();
            }
            if (!rule.pending) return;
            // Persist the attempt before sending. A lost response needs inspection of the native
            // thread before retrying, so a daemon restart cannot send the same turn twice.
            await this.dispatch(rule, () => {
                if (this.stopped) throw new Error('Happy daemon is stopping.');
                rule.pending = false;
                rule.error = 'Checking whether Codex accepted the directory trigger.';
                try {
                    this.save();
                    claimed = true;
                } catch (error) {
                    rule.pending = true;
                    throw error;
                }
            });
            if (claimed) {
                rule.error = null;
                this.save();
            }
        } catch (error) {
            rule.error = error instanceof Error ? error.message : 'Directory trigger failed.';
            try {
                this.save();
            } catch (saveError) {
                logger.debug('[Codex Desktop] Unable to save directory watch status', saveError);
            }
        } finally {
            this.checking.delete(threadId);
        }
    }

    private save(): void {
        const temp = `${this.file}.${process.pid}.tmp`;
        try {
            writeFileSync(temp, JSON.stringify([...this.rules.values()]), { mode: 0o600, flag: 'wx' });
            renameSync(temp, this.file);
        } finally {
            rmSync(temp, { force: true });
        }
    }
}
