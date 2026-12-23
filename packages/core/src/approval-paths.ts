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

const PROTECTED_WRITE_PREFIXES = [
  '/etc',
  '/boot',
  '/sys',
  '/proc/sys',
  // System executable/library directories: a write here can be turned into
  // an L0 auto-allowed binary execution later, so they are always L2.
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/usr/lib',
  '/usr/lib32',
  '/usr/lib64',
  '/usr/libx32',
  '/usr/local/lib',
]

export function isProtectedWritePath(raw: string): boolean {
  if (!raw) return false
  const p = normalizePolicyPath(raw)
  if (!p.startsWith('/')) return false
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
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
  if (!trimmed.startsWith('/')) return false
  const normalized = normalizePolicyPath(trimmed)
  // `///`, `/././`, `/tmp/..` and `/./*` all collapse to `/` or `/*`.
  return normalized === '/' || normalized === '/*'
}

/** True when a remote path is absolute and has no `..` traversal segment. */
export function isSafeRemotePath(raw: string): boolean {
  if (!raw || raw.includes('\0')) return false
  if (!raw.startsWith('/')) return false
  return !raw.split('/').includes('..')
}

export function isHighRiskWritePath(raw: string): boolean {
  if (!raw) return false
  return isProtectedWritePath(raw) || isBlockDevicePath(raw)
}
