import { isAbsolute, resolve } from 'node:path'

/**
 * The file a component spec names: an absolute path, a path relative to fromDir, or a package specifier such as
 * '@liquid/http' or '@liquid/ui/panels/versions', resolved from fromDir (then from `fallback`, when given).
 */
export function resolveComponent(spec: string, fromDir: string = process.cwd(), fallback?: string): string {
  if (isAbsolute(spec)) return spec
  if (spec.startsWith('./') || spec.startsWith('../')) return resolve(fromDir, spec)
  try {
    return Bun.resolveSync(spec, fromDir)
  } catch (e) {
    if (fallback === undefined) throw e
    return Bun.resolveSync(spec, fallback)
  }
}
