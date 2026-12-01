import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { CodexDesktopProject } from 'happy-wire';
import { Typography } from '@/constants/Typography';
import { callCodexDesktop, CodexDesktopUnavailableError } from '@/sync/codexDesktop';
import { codexDesktopProjectCount, codexDesktopText } from '@/text/codexDesktop';
import { formatPathRelativeToHome } from '@/utils/sessionUtils';

type ProjectsState =
    | { status: 'loading' | 'offline' | 'unavailable' | 'error' }
    | { status: 'loaded'; projects: CodexDesktopProject[]; hasMore: boolean };

const styles = StyleSheet.create(theme => ({
    panel: {
        backgroundColor: theme.colors.surface,
        borderColor: theme.colors.divider,
        borderWidth: 1,
        borderRadius: 18,
        paddingHorizontal: 12,
        paddingVertical: 6,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        minHeight: 38,
    },
    title: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        color: theme.colors.text,
        flexShrink: 1,
    },
    link: {
        ...Typography.default('semiBold'),
        color: theme.colors.textLink,
        fontSize: 13,
    },
    action: {
        justifyContent: 'center',
        minHeight: 44,
        paddingLeft: 10,
    },
    path: {
        ...Typography.default(),
        color: theme.colors.textSecondary,
        fontSize: 12,
    },
    notice: {
        ...Typography.default(),
        color: theme.colors.textSecondary,
        fontSize: 13,
        paddingBottom: 8,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        borderTopColor: theme.colors.divider,
        borderTopWidth: StyleSheet.hairlineWidth,
    },
    directory: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        gap: 8,
        alignItems: 'center',
        paddingVertical: 8,
        minHeight: 48,
    },
}));

export function CodexProjectPicker({
    machineId, online, selectedPath, homeDir, onSelect, onOpenProjects, onOpenChats, onSwitchMachine,
}: {
    machineId: string;
    online: boolean;
    selectedPath: string;
    homeDir?: string;
    onSelect: (path: string) => void;
    onOpenProjects: () => void;
    onOpenChats: (project: CodexDesktopProject, path: string) => void;
    onSwitchMachine: () => void;
}) {
    const { theme } = useUnistyles();
    const [state, setState] = useState<ProjectsState>({ status: online ? 'loading' : 'offline' });
    const [retry, setRetry] = useState(0);

    useEffect(() => {
        if (!online) {
            setState({ status: 'offline' });
            return;
        }
        let current = true;
        setState({ status: 'loading' });
        void callCodexDesktop(machineId, { kind: 'projects' }).then(result => {
            if (!current) return;
            if (result.kind === 'projects') {
                setState({ status: 'loaded', projects: result.projects, hasMore: result.nextCursor !== null });
            } else {
                setState({ status: 'error' });
            }
        }).catch((error: unknown) => {
            if (current) setState({ status: error instanceof CodexDesktopUnavailableError ? 'unavailable' : 'error' });
        });
        return () => { current = false; };
    }, [machineId, online, retry]);

    const rows = state.status === 'loaded'
        ? state.projects.flatMap(project => project.roots.map(path => ({ project, path })))
        : [];
    const selected = rows.find(row => row.path === selectedPath);
    const visible = (selected ? [selected, ...rows.filter(row => row !== selected)] : rows).slice(0, 3);
    const title = state.status === 'loaded' && state.projects.length > 0 && !state.hasMore
        ? codexDesktopProjectCount(state.projects.length) : codexDesktopText('projects');
    const switchMachine = state.status === 'offline' || state.status === 'unavailable';
    const actionLabel = switchMachine ? codexDesktopText('switchMachine')
        : state.status === 'error' ? codexDesktopText('refresh')
        : rows.length ? codexDesktopText('allProjects') : null;
    const notice = state.status === 'offline' ? codexDesktopText('projectOffline')
        : state.status === 'unavailable' ? codexDesktopText('projectUnavailable')
        : state.status === 'error' ? codexDesktopText('projectLoadError')
        : state.status === 'loaded' && rows.length === 0 ? codexDesktopText('noProjects') : null;

    return (
        <View style={styles.panel}>
            <View style={styles.header}>
                <Text accessibilityRole="header" style={styles.title}>{title}</Text>
                {state.status === 'loading' && <ActivityIndicator size="small" color={theme.colors.textSecondary} />}
                {actionLabel && (
                    <Pressable accessibilityRole="button" style={styles.action} onPress={switchMachine ? onSwitchMachine
                        : state.status === 'error' ? () => setRetry(value => value + 1) : onOpenProjects}>
                        <Text style={styles.link}>{actionLabel}</Text>
                    </Pressable>
                )}
            </View>
            {notice && <Text style={styles.notice}>{notice}</Text>}
            {visible.map(({ project, path }) => (
                <View key={JSON.stringify([project.id, path])} style={styles.row}>
                    <Pressable accessibilityRole="button" accessibilityLabel={`${project.name}, ${path}`}
                        accessibilityState={{ selected: path === selectedPath }}
                        style={styles.directory} onPress={() => onSelect(path)}>
                        <Ionicons name={path === selectedPath ? 'checkmark-circle' : 'folder-outline'}
                            size={18} color={path === selectedPath ? theme.colors.textLink : theme.colors.textSecondary} />
                        <View style={{ flex: 1, minWidth: 0 }}>
                            <Text style={styles.title} numberOfLines={1}>{project.name}</Text>
                            <Text style={styles.path} numberOfLines={1} ellipsizeMode="middle">
                                {formatPathRelativeToHome(path, homeDir)}
                            </Text>
                        </View>
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel={`${codexDesktopText('projectHistory')} · ${project.name}`}
                        style={styles.action} onPress={() => onOpenChats(project, path)}>
                        <Text style={styles.link}>{codexDesktopText('projectHistory')}</Text>
                    </Pressable>
                </View>
            ))}
        </View>
    );
}
