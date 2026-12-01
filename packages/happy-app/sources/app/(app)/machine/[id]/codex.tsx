import { useCallback, useEffect, useRef, useState } from 'react';
import { TextInput } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import {
    CODEX_DESKTOP_TRIGGER_FILE,
    type CodexDesktopProject,
    type CodexDesktopRequest,
    type CodexDesktopResponse,
    type CodexDesktopThread,
} from 'happy-wire';
import { FolderPickerSheet } from '@/components/FolderPickerSheet';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { useSoftHeaderInset } from '@/components/navigation/softHeader';
import { Modal } from '@/modal';
import { callCodexDesktop } from '@/sync/codexDesktop';
import { t } from '@/text';
import { codexDesktopText } from '@/text/codexDesktop';

type SendRequest = (request: CodexDesktopRequest) => Promise<Exclude<CodexDesktopResponse, { kind: 'error' }>>;
type Chat = Extract<CodexDesktopResponse, { kind: 'read' }>;

function useAction() {
    const lock = useRef(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const run = useCallback(async (fn: () => Promise<void>) => {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        setError(null);
        try {
            await fn();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : t('common.error'));
        } finally {
            lock.current = false;
            setBusy(false);
        }
    }, []);
    return { busy, error, run, setError };
}

const styles = StyleSheet.create(theme => ({
    editor: {
        color: theme.colors.text,
        fontSize: 16,
        minHeight: 74,
        paddingHorizontal: 16,
        paddingVertical: 12,
        textAlignVertical: 'top',
    },
}));

function Composer({ text, onChangeText, disabled }: {
    text: string;
    onChangeText: (text: string) => void;
    disabled: boolean;
}) {
    const { theme } = useUnistyles();
    return (
        <TextInput
            style={styles.editor}
            placeholder={codexDesktopText('message')}
            placeholderTextColor={theme.colors.textSecondary}
            value={text}
            onChangeText={onChangeText}
            accessibilityLabel={codexDesktopText('message')}
            multiline
            editable={!disabled}
            maxLength={32_000}
        />
    );
}

function ErrorItem({ message }: { message: string | null }) {
    return message ? <Item title={t('common.error')} subtitle={message} subtitleLines={0} /> : null;
}

export default function CodexDesktopScreen() {
    const { id: machineId, from, projectId, projectName, projectPath } = useLocalSearchParams<{
        id: string; from?: string; projectId?: string; projectName?: string; projectPath?: string;
    }>();
    const router = useRouter();
    const inset = useSoftHeaderInset();
    const send = useCallback<SendRequest>(request => callCodexDesktop(machineId, request), [machineId]);
    const [selected, setSelected] = useState<{ project: CodexDesktopProject; path: string } | null>(() =>
        projectId && projectPath ? {
            project: { id: projectId, name: projectName || projectPath, roots: [projectPath] },
            path: projectPath,
        } : null);
    const [chat, setChat] = useState<{ id: string; error?: string; draft?: string } | null>(null);

    return (
        <ItemList containerStyle={{ paddingTop: inset }} keyboardShouldPersistTaps="handled">
            {chat ? (
                <DesktopChat key={chat.id} send={send} threadId={chat.id} initialError={chat.error}
                    initialDraft={chat.draft} onBack={() => setChat(null)} />
            ) : selected ? (
                <DirectoryChats
                    key={JSON.stringify([selected.project.id, selected.path])}
                    machineId={machineId}
                    send={send}
                    project={selected.project}
                    path={selected.path}
                    onPath={path => setSelected({ ...selected, path })}
                    onThread={(id, error, draft) => setChat({ id, error, draft })}
                    onBack={() => setSelected(null)}
                    onUseDirectory={from === 'new' ? () => router.dismissTo({
                        pathname: '/new', params: { machineId, path: selected.path },
                    }) : undefined}
                />
            ) : (
                <DesktopProjects send={send} onSelect={(project, path) => setSelected({ project, path })} />
            )}
        </ItemList>
    );
}

function DesktopProjects({ send, onSelect }: {
    send: SendRequest;
    onSelect: (project: CodexDesktopProject, path: string) => void;
}) {
    const { busy, error, run } = useAction();
    const [projects, setProjects] = useState<CodexDesktopProject[]>([]);
    const [cursor, setCursor] = useState<string | null>(null);
    const [shared, setShared] = useState<boolean | null>(null);
    const load = useCallback((after?: string) => run(async () => {
        const result = await send({ kind: 'projects', cursor: after });
        if (result.kind !== 'projects') return;
        setProjects(rows => after ? [...rows, ...result.projects] : result.projects);
        setCursor(result.nextCursor);
        setShared(result.shared);
    }), [run, send]);
    useEffect(() => { void load(); }, [load]);

    return (
        <ItemGroup title={codexDesktopText('projects')}>
            <Item title={codexDesktopText('refresh')} loading={busy} onPress={() => void load()} />
            <ErrorItem message={error} />
            {shared === false && <Item title={codexDesktopText('historyOnly')} subtitle={codexDesktopText('sharedSetup')} subtitleLines={0} />}
            {projects.flatMap(project => project.roots.map(path => (
                <Item key={JSON.stringify([project.id, path])} title={project.name} subtitle={path}
                    subtitleEllipsizeMode="middle" onPress={() => onSelect(project, path)} />
            )))}
            {!busy && !error && shared !== null && projects.length === 0 && <Item title={codexDesktopText('noProjects')} />}
            {cursor && <Item title={codexDesktopText('more')} disabled={busy} onPress={() => void load(cursor)} />}
        </ItemGroup>
    );
}

function DirectoryChats({ machineId, send, project, path, onPath, onThread, onBack, onUseDirectory }: {
    machineId: string;
    send: SendRequest;
    project: CodexDesktopProject;
    path: string;
    onPath: (path: string) => void;
    onThread: (id: string, error?: string, draft?: string) => void;
    onBack: () => void;
    onUseDirectory?: () => void;
}) {
    const { busy, error, run } = useAction();
    const folder = useRef<BottomSheetModal>(null);
    const [threads, setThreads] = useState<CodexDesktopThread[] | null>(null);
    const [cursor, setCursor] = useState<string | null>(null);
    const [draft, setDraft] = useState('');
    const load = useCallback((after?: string) => run(async () => {
        const result = await send({ kind: 'threads', projectId: project.id, path, cursor: after });
        if (result.kind !== 'threads') return;
        setThreads(rows => after ? [...(rows ?? []), ...result.threads] : result.threads);
        setCursor(result.nextCursor);
    }), [path, project.id, run, send]);
    useEffect(() => { void load(); }, [load]);

    return (
        <>
            <ItemGroup title={project.name}>
                <Item title={codexDesktopText('projects')} onPress={onBack} disabled={busy} />
                <Item title={codexDesktopText('browse')} subtitle={path} onPress={() => folder.current?.present()} disabled={busy} />
                {onUseDirectory && <Item title={codexDesktopText('useDirectory')} disabled={busy || !threads} onPress={onUseDirectory} />}
                <ErrorItem message={error} />
            </ItemGroup>
            <FolderPickerSheet ref={folder} machineId={machineId} homeDir={project.roots[0]} initialPath={path} onSelect={onPath} />
            <ItemGroup title={codexDesktopText('newChat')}>
                <Composer text={draft} onChangeText={setDraft} disabled={busy} />
                <Item title={codexDesktopText('newChat')} disabled={busy || !draft.trim()} onPress={() => void run(async () => {
                    const result = await send({ kind: 'start', projectId: project.id, path, text: draft });
                    if (result.kind === 'start') onThread(result.threadId, result.error, result.error ? draft : undefined);
                })} />
            </ItemGroup>
            <ItemGroup title={codexDesktopText('chats')}>
                <Item title={codexDesktopText('refresh')} loading={busy} onPress={() => void load()} />
                {threads?.map(thread => (
                    <Item key={thread.id} title={thread.name} subtitle={thread.cwd} onPress={() => onThread(thread.id)} />
                ))}
                {threads?.length === 0 && <Item title={codexDesktopText('noChats')} />}
                {cursor && <Item title={codexDesktopText('more')} disabled={busy} onPress={() => void load(cursor)} />}
            </ItemGroup>
        </>
    );
}

function DesktopChat({ send, threadId, initialError, initialDraft, onBack }: {
    send: SendRequest;
    threadId: string;
    initialError?: string;
    initialDraft?: string;
    onBack: () => void;
}) {
    const { busy, error, run, setError } = useAction();
    const [chat, setChat] = useState<Chat | null>(null);
    const [connectionError, setConnectionError] = useState<string | null>(null);
    const [draft, setDraft] = useState(initialDraft ?? '');
    useEffect(() => { if (initialError) setError(initialError); }, [initialError, setError]);
    useFocusEffect(useCallback(() => {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        const poll = async () => {
            let delay = 3000;
            try {
                const result = await send({ kind: 'read', threadId });
                if (stopped || result.kind !== 'read') return;
                setChat(result);
                setConnectionError(null);
                delay = !result.writable ? 10_000 : result.thread.status === 'active' ? 950 : 3000;
            } catch (cause) {
                if (!stopped) setConnectionError(cause instanceof Error ? cause.message : t('common.error'));
            } finally {
                if (!stopped) timer = setTimeout(poll, delay);
            }
        };
        void poll();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [send, threadId]));
    const writable = chat?.writable && connectionError === null;
    const active = chat?.thread.status === 'active';
    const turnId = chat?.activeTurnId;

    return (
        <>
            <ItemGroup title={chat?.thread.name ?? codexDesktopText('title')}>
                <Item title={codexDesktopText('chats')} onPress={onBack} disabled={busy} />
                <Item title={threadId} subtitle={chat?.thread.cwd} copy={threadId} />
                <ErrorItem message={connectionError ?? error} />
                {chat && !chat.writable && <Item title={codexDesktopText('historyOnly')} subtitle={codexDesktopText('openInDesktop')} subtitleLines={0} />}
                {active && <Item title={codexDesktopText('running')} />}
                {writable && turnId && <Item title={codexDesktopText('stop')} destructive disabled={busy}
                    onPress={() => void run(async () => { await send({ kind: 'interrupt', threadId, turnId }); })} />}
            </ItemGroup>
            <ItemGroup title={codexDesktopText('chats')}>
                {chat?.messages.map(message => (
                    <Item key={message.id} title={codexDesktopText(message.role === 'user' ? 'you' : 'codex')}
                        subtitle={message.text} subtitleLines={0} />
                ))}
            </ItemGroup>
            {writable && chat?.approvals.map(approval => (
                <ItemGroup key={approval.id} title={codexDesktopText('approval')}>
                    <Item title={codexDesktopText('approval')} subtitle={approval.details} subtitleLines={0} />
                    <Item title={codexDesktopText('approve')} disabled={busy || !approval.canAccept}
                        onPress={() => void run(async () => {
                            if (await Modal.confirm(codexDesktopText('approve'), approval.details)) {
                                await send({ kind: 'approval', threadId, approvalId: approval.id, decision: 'accept' });
                            }
                        })} />
                    <Item title={codexDesktopText('decline')} destructive disabled={busy}
                        onPress={() => void run(async () => {
                            await send({ kind: 'approval', threadId, approvalId: approval.id, decision: 'decline' });
                        })} />
                </ItemGroup>
            ))}
            {writable && (
                <ItemGroup title={codexDesktopText('message')}>
                    <Composer text={draft} onChangeText={setDraft} disabled={busy} />
                    <Item title={codexDesktopText(active ? 'steer' : 'send')}
                        disabled={busy || !draft.trim() || (active && !turnId)}
                        onPress={() => void run(async () => {
                            await send({ kind: 'send', threadId, text: draft, expectedTurnId: turnId ?? undefined });
                            setDraft('');
                        })} />
                    {!chat?.watch && (
                        <Item title={codexDesktopText('addWatch')} subtitle={CODEX_DESKTOP_TRIGGER_FILE} disabled={busy || !draft.trim()}
                            onPress={() => void run(async () => {
                                if (await Modal.confirm(codexDesktopText('addWatch'), codexDesktopText('watchPrompt'))) {
                                    await send({ kind: 'watch', threadId, text: draft });
                                    setDraft('');
                                }
                            })} />
                    )}
                </ItemGroup>
            )}
            {chat?.watch && (
                <ItemGroup>
                    <Item title={codexDesktopText('removeWatch')} subtitle={chat.watch.error ?? (chat.watch.pending
                        ? codexDesktopText('waitingWatch') : chat.watch.path)} subtitleLines={0}
                        disabled={busy} onPress={() => void run(async () => { await send({ kind: 'watch', threadId, text: null }); })} />
                </ItemGroup>
            )}
        </>
    );
}
