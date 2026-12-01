import { CODEX_DESKTOP_RPC, type CodexDesktopRequest, type CodexDesktopResponse } from 'happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import { codexDesktopText } from '@/text/codexDesktop';

export class CodexDesktopUnavailableError extends Error {
    constructor() {
        super(codexDesktopText('updateDaemon'));
    }
}

export async function callCodexDesktop(
    machineId: string,
    request: CodexDesktopRequest,
): Promise<Exclude<CodexDesktopResponse, { kind: 'error' }>> {
    const result = await apiSocket.machineRPC<CodexDesktopResponse, CodexDesktopRequest>(
        machineId, CODEX_DESKTOP_RPC, request,
    ).catch((error: unknown) => {
        if (error instanceof Error && error.message === 'RPC method not available') {
            throw new CodexDesktopUnavailableError();
        }
        throw error;
    });
    if (!result || !('kind' in result)) throw new CodexDesktopUnavailableError();
    if (result.kind === 'error') throw new Error(result.message);
    return result;
}
