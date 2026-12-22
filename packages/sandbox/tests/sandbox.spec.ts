// bwrapArgs builds the sandbox command line: base binds, then masks, roAfter, rw and rwFiles in that order,
// plus network, environment and working directory flags.
import { describe, expect, test } from 'bun:test'
import { LIQUID_ROOT, SANDBOX_BUN, bwrapArgs, type SandboxSpec } from '../src/index.ts'

const base = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  bun: '/usr/local/bin/bun',
  masks: [],
  rw: [],
  net: false,
  home: '/home/sandbox',
  env: 'clear',
  path: '/opt/bun:/usr/bin:/bin',
  chdir: '/work',
  ...over,
})

const indexOf = (args: string[], ...seq: string[]) => {
  for (let i = 0; i <= args.length - seq.length; i++) {
    if (seq.every((v, j) => args[i + j] === v)) return i
  }
  return -1
}

describe('bwrapArgs', () => {
  test('starts with the base mounts and binds bun and LIQUID_ROOT read-only', () => {
    const args = bwrapArgs(base())
    expect(args[0]).toBe('bwrap')
    expect(indexOf(args, '--ro-bind', '/usr', '/usr')).toBeGreaterThan(0)
    expect(indexOf(args, '--ro-bind', '/etc', '/etc')).toBeGreaterThan(0)
    expect(indexOf(args, '--proc', '/proc')).toBeGreaterThan(0)
    expect(indexOf(args, '--dev', '/dev')).toBeGreaterThan(0)
    expect(indexOf(args, '--tmpfs', '/tmp')).toBeGreaterThan(0)
    expect(indexOf(args, '--ro-bind', '/usr/local/bin/bun', SANDBOX_BUN)).toBeGreaterThan(0)
    expect(indexOf(args, '--ro-bind', LIQUID_ROOT, LIQUID_ROOT)).toBeGreaterThan(0)
  })

  test('keeps the order: ro, masks, roAfter, rw, rwFiles', () => {
    const args = bwrapArgs(base({
      ro: [['/host/ro', '/inside/ro']],
      masks: ['/live'],
      roAfter: [['/host/after', '/live/after']],
      rw: ['/work'],
      rwFiles: [['/host/file', '/work/file']],
    }))
    const ro = indexOf(args, '--ro-bind', '/host/ro', '/inside/ro')
    const mask = indexOf(args, '--perms', '0555', '--tmpfs', '/live')
    const after = indexOf(args, '--ro-bind', '/host/after', '/live/after')
    const rw = indexOf(args, '--bind', '/work', '/work')
    const rwFile = indexOf(args, '--bind', '/host/file', '/work/file')
    for (const i of [ro, mask, after, rw, rwFile]) expect(i).toBeGreaterThanOrEqual(0)
    expect(ro).toBeLessThan(mask)
    expect(mask).toBeLessThan(after)
    expect(after).toBeLessThan(rw)
    expect(rw).toBeLessThan(rwFile)
  })

  test('masks each path with an empty read-only tmpfs', () => {
    const args = bwrapArgs(base({ masks: ['/a', '/b'] }))
    expect(indexOf(args, '--perms', '0555', '--tmpfs', '/a')).toBeGreaterThanOrEqual(0)
    expect(indexOf(args, '--perms', '0555', '--tmpfs', '/b')).toBeGreaterThanOrEqual(0)
  })

  test('unshares everything and shares network only when net is true', () => {
    const isolated = bwrapArgs(base({ net: false }))
    expect(indexOf(isolated, '--unshare-all')).toBeGreaterThan(0)
    expect(indexOf(isolated, '--share-net')).toBe(-1)
    expect(indexOf(isolated, '--die-with-parent')).toBeGreaterThan(0)

    const shared = bwrapArgs(base({ net: true }))
    expect(indexOf(shared, '--unshare-all', '--share-net', '--die-with-parent')).toBeGreaterThan(0)
  })

  test('clears the environment only for env: clear, sets HOME and PATH, then extra variables', () => {
    const cleared = bwrapArgs(base({ env: 'clear', setenv: { FOO: 'bar' } }))
    const clear = indexOf(cleared, '--clearenv')
    expect(clear).toBeGreaterThan(0)
    const home = indexOf(cleared, '--setenv', 'HOME', '/home/sandbox')
    const path = indexOf(cleared, '--setenv', 'PATH', '/opt/bun:/usr/bin:/bin')
    const foo = indexOf(cleared, '--setenv', 'FOO', 'bar')
    expect(home).toBeGreaterThan(clear)
    expect(path).toBeGreaterThan(home)
    expect(foo).toBeGreaterThan(path)

    const inherited = bwrapArgs(base({ env: 'inherit' }))
    expect(indexOf(inherited, '--clearenv')).toBe(-1)
  })

  test('ends with --chdir', () => {
    const args = bwrapArgs(base({ chdir: '/work/dir' }))
    expect(args.slice(-2)).toEqual(['--chdir', '/work/dir'])
  })
})
