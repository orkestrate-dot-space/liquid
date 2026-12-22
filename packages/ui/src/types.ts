// Contracts of @liquid/ui: the shell and its panels.
import type { Disposer } from 'liquid'

/**
 * A UI panel contributed by a component. `module` is the source of an ES module whose default export
 * is `function mount(el: HTMLElement, api: PanelApi): void | (() => void)` (the returned function
 * unmounts). Panels use only the shell's style kit (CSS variables and classes documented in
 * @liquid/ui) so agent-written panels look consistent.
 */
export interface PanelSpec {
  id: string
  title: string
  order?: number                  // lower first; default 100
  module: string
}
/** Provided as ctx.liquidUi by @liquid/ui. */
export interface LiquidUi {
  panel(spec: PanelSpec): Disposer        // add or replace by id; the open page swaps it live
}
/**
 * What a panel's mount() gets in the browser:
 *   api.get(path, query?) / api.post(path, body) -> JSON   (token handled)
 *   api.on(topic, cb) -> unsubscribe                        (events from liquidHttp.publish)
 */
