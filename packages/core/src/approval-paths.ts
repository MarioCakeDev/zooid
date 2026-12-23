import { posix as posixPath } from 'node:path'

/** Normalise a POSIX path lexically (no filesystem access, no symlink follow). */
export function normalizePolicyPath(raw: string): string {
  if (raw.length === 0) return raw
  let value = raw
  // Treat a leading `//` like `/` for policy comparisons (POSIX leaves it
  // implementation-defined, and we never want it to dodge a protected prefix).
  while (value.startsWith('//')) value = value.slice(1)
  const normalized = posixPath.normalize(value)
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.replace(/\/+$/, '')
    : normalized
}

export function isProtectedWritePath(raw: string): boolean {
  if (!raw) return false
  const p = normalizePolicyPath(raw)
  if (!p.startsWith('/')) return false
  const prefixes = ['/etc', '/boot', '/sys', '/proc/sys']
  for (const prefix of prefixes) {
    if (p === prefix || p.startsWith(`${prefix}/`)) return true
  }
  if (p.endsWith('/authorized_keys') || p === '/root/.ssh/authorized_keys') return true
  if (p.endsWith('/sudoers') || p.includes('/sudoers.d/')) return true
  return false
}

const BLOCK_DEVICE_PREFIXES = [
  '/dev/sd',
  '/dev/vd',
  '/dev/xvd',
  '/dev/nvme',
  '/dev/mmcblk',
  '/dev/hd',
  '/dev/disk/',
  '/dev/mapper/',
  '/dev/md',
  '/dev/dm-',
  '/dev/loop',
  '/dev/zvol/',
  '/dev/ram',
]

export function isBlockDevicePath(raw: string): boolean {
  if (!raw) return false
  const p = normalizePolicyPath(raw)
  if (!p.startsWith('/dev/')) return false
  if (
    p === '/dev/null' ||
    p === '/dev/zero' ||
    p === '/dev/full' ||
    p === '/dev/random' ||
    p === '/dev/urandom' ||
    p.startsWith('/dev/fd/') ||
    p.startsWith('/dev/std')
  ) {
    return false
  }
  return BLOCK_DEVICE_PREFIXES.some((prefix) => p.startsWith(prefix))
}

/**
 * `rm -rf /` and its direct aliases (`rm -r /*`, `rm --recursive --force /`).
 * Only the root target is hard-denied; other rm targets are L2 prompts.
 */
export function isRootPath(raw: string): boolean {
  if (!raw) return false
  const trimmed = raw.trim()
  if (trimmed === '/') return true
  if (trimmed === '/*' || trimmed.startsWith('/*/')) return true
  if (trimmed === '//' || trimmed === '/.' || trimmed === '/./') return true
  return false
}

export function isHighRiskWritePath(raw: string): boolean {
  if (!raw) return false
  return isProtectedWritePath(raw) || isBlockDevicePath(raw)
}
