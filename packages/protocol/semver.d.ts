export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

export function parseVersion(value: string): ParsedSemver | null
export function compareVersions(leftValue: string, rightValue: string): number
export function compareVersionsLoose(leftValue: string, rightValue: string): number
export function satisfies(version: string, range: string): boolean
