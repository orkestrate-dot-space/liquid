// The bwrap sandbox shared by trials and product sandboxes. One builder, so the base is the same:
// the system and the liquid package read-only, the masked paths replaced by empty read-only tmpfs
// mounts, and only the paths named in rw or ro bound in. Product callers pass their own root via ro.
import { resolve } from 'node:path'

/** The liquid workspace (every package and its node_modules): bound read-only into each sandbox. */
export const LIQUID_ROOT = resolve(import.meta.dir, '..', '..', '..')

/** Where a sandbox's bun is bound (a trial runs the liquid CLI with it). */
export const SANDBOX_BUN = '/opt/bun'

export interface SandboxSpec {
  bun: string                          // the real bun binary, bound at SANDBOX_BUN
  masks: string[]                      // paths replaced by an empty read-only tmpfs (the live dir, trials/, ...)
  rw: string[]                         // paths bound read-write at the same path
  ro?: [string, string][]              // [host path, path inside] bound read-only
  roAfter?: [string, string][]         // [host path, path inside] bound read-only after the masks, so it stays visible under one
  net: boolean                         // share the host's network namespace (127.0.0.1 reachable) instead of none
  home: string                         // HOME inside
  env: 'clear' | 'inherit'             // clear: only what is set here; inherit: the parent's environment
  setenv?: Record<string, string>      // set inside after HOME and PATH (with env 'clear', the only other variables)
  rwFiles?: [string, string][]         // [host file, path inside] bound read-write, after rw (so they land inside an rw dir)
  path: string                         // PATH inside
  chdir: string                        // working directory inside
}

/** bwrap arguments up to (not including) the command to run. Ends with --chdir. */
export function bwrapArgs(s: SandboxSpec): string[] {
  const args = [
    'bwrap',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/bin',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', s.bun, SANDBOX_BUN,
    '--ro-bind', LIQUID_ROOT, LIQUID_ROOT,
  ]
  for (const [src, dst] of s.ro ?? []) args.push('--ro-bind', src, dst)
  for (const m of s.masks) args.push('--perms', '0555', '--tmpfs', m)
  for (const [src, dst] of s.roAfter ?? []) args.push('--ro-bind', src, dst)
  for (const p of s.rw) args.push('--bind', p, p)
  for (const [src, dst] of s.rwFiles ?? []) args.push('--bind', src, dst)
  args.push('--unshare-all', ...(s.net ? ['--share-net'] : []), '--die-with-parent')
  if (s.env === 'clear') args.push('--clearenv')
  args.push('--setenv', 'HOME', s.home, '--setenv', 'PATH', s.path)
  for (const [k, v] of Object.entries(s.setenv ?? {})) args.push('--setenv', k, v)
  args.push('--chdir', s.chdir)
  return args
}
