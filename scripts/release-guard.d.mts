export type ReleaseGuardDecision = 'proceed' | 'delete-draft' | 'fail-published' | 'fail-error'
export function decideExistingRelease(status: number, draft: boolean | undefined): ReleaseGuardDecision
export function parseStatus(output: string): number | undefined
export function parseHttpCode(output: string): number | undefined
export function parseProbeStatus(stdout: string, stderr: string): number | undefined
export function isMain(scriptPath: string | undefined, moduleUrl: string): boolean
