export interface ParsedSemver {
  numbers: [number, number, number]
  prerelease: string[]
}

export function parseVersion(value: string): ParsedSemver | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u.exec(value)
  if (!match) return null
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split(".") ?? [],
  }
}

export function compareVersions(leftValue: string, rightValue: string): number {
  const left = parseVersion(leftValue)
  const right = parseVersion(rightValue)
  if (!left || !right) return leftValue.localeCompare(rightValue)
  for (let index = 0; index < 3; index += 1) {
    if (left.numbers[index] !== right.numbers[index]) {
      return left.numbers[index] - right.numbers[index]
    }
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0
  if (!left.prerelease.length) return 1
  if (!right.prerelease.length) return -1
  const len = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < len; index += 1) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNum = /^\d+$/u.test(a)
    const bNum = /^\d+$/u.test(b)
    if (aNum && bNum) return Number(a) - Number(b)
    if (aNum !== bNum) return aNum ? -1 : 1
    return a.localeCompare(b)
  }
  return 0
}
