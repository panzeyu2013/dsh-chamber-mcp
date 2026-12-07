/**
 * Pure structural checks for .github/workflows/release.yml (see the .mjs
 * module for the contract), duplicated here only for TypeScript resolution;
 * scripts/ is never packed or emitted.
 */
export function checkReleaseWorkflow(yamlText: string): string[]
