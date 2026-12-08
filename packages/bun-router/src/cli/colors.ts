import process from 'node:process'

/**
 * Simple color utility for CLI output without external dependencies.
 * Respects `NO_COLOR`, `FORCE_COLOR`, and `process.stdout.isTTY`.
 */

const colors = {
  reset: '\x1B[0m',
  bold: '\x1B[1m',
  dim: '\x1B[2m',
  red: '\x1B[31m',
  green: '\x1B[32m',
  yellow: '\x1B[33m',
  blue: '\x1B[34m',
  cyan: '\x1B[36m',
  white: '\x1B[37m',
  gray: '\x1B[90m',
}

export function supportsColor(): boolean {
  const env = process.env
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') {
    return false
  }
  if (env.FORCE_COLOR !== undefined) {
    return env.FORCE_COLOR !== '0' && env.FORCE_COLOR.toLowerCase() !== 'false'
  }
  return Boolean(process.stdout?.isTTY)
}

function wrap(code: string, text: string): string {
  return supportsColor() ? `${code}${text}${colors.reset}` : text
}

export const chalk = {
  red: (text: string): string => wrap(colors.red, text),
  green: (text: string): string => wrap(colors.green, text),
  yellow: (text: string): string => wrap(colors.yellow, text),
  blue: (text: string): string => wrap(colors.blue, text),
  cyan: (text: string): string => wrap(colors.cyan, text),
  white: (text: string): string => wrap(colors.white, text),
  gray: (text: string): string => wrap(colors.gray, text),
  bold: (text: string): string => wrap(colors.bold, text),
  dim: (text: string): string => wrap(colors.dim, text),
  hex: (color: string) => (text: string): string => {
    if (!supportsColor())
      return text
    const clean = color.replace(/^#/, '')
    const full = clean.length === 3
      ? clean.split('').map(c => c + c).join('')
      : clean
    if (!/^[0-9a-f]{6}$/i.test(full))
      return text
    const r = Number.parseInt(full.slice(0, 2), 16)
    const g = Number.parseInt(full.slice(2, 4), 16)
    const b = Number.parseInt(full.slice(4, 6), 16)
    return `\x1B[38;2;${r};${g};${b}m${text}${colors.reset}`
  },
}
