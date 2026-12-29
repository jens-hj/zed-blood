// What the user sets under `lsp.blood`.
export const DEFAULTS = Object.freeze({ lint: true, format: true, inlay_hints: Object.freeze({ types: true, arguments: true }) })

/** The settings in force: the defaults, changed by each source in turn. Whatever does not fit is left out. */
export function settingsFrom(...sources) {
  const merge = (now, source) =>
    Object.fromEntries(Object.entries(now).map(([key, value]) => {
      const wanted = source?.[key]
      if (typeof value === 'object') return [key, merge(value, wanted)]
      return [key, typeof wanted === typeof value ? wanted : value]
    }))
  return sources.reduce(merge, DEFAULTS)
}

/** Settings may stand below the server's name. */
export const own = options => options?.blood ?? options

/**
 * The two sources in `initializationOptions`: the user's `initialization_options`, and the `settings` at the start,
 * which later ones replace. The extension sends both; anything else counts as the former.
 */
export function sourcesOf(options) {
  return typeof options === 'object' && options && 'settings' in options ? [own(options.blood), own(options.settings)] : [own(options), undefined]
}
