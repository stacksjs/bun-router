/**
 * Query Parameter Preservation
 *
 * Automatically preserves specified query parameters across navigation.
 * This is useful for maintaining state like siteId, theme, locale, etc.
 */

export interface QueryPreservationConfig {
  /**
   * Whether query preservation is enabled
   * Default: true when preserve array is non-empty
   */
  enabled?: boolean

  /**
   * Query parameters to preserve across navigation
   * Example: ['siteId', 'theme', 'locale']
   */
  preserve?: string[]

  /**
   * Query parameters to never preserve (takes precedence over preserve)
   * Example: ['_t', 'utm_source']
   */
  exclude?: string[]

  /**
   * URL patterns where preservation should apply
   * Default: all internal links (same origin)
   * Example: ['/dashboard/*', '/admin/*']
   */
  routes?: string[]

  /**
   * Optional CSP nonce attribute added to the generated `<script>` tag
   */
  nonce?: string
}

/**
 * Default configuration
 */
export const defaultQueryPreservationConfig: QueryPreservationConfig = {
  enabled: true,
  preserve: [],
  exclude: ['_t', '_cache', 'callback'],
  routes: [],
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function matchesRoutes(pathname: string, routes: string[]): boolean {
  if (!routes.length)
    return true
  return routes.some((pattern) => {
    if (pattern.endsWith('*')) {
      return pathname.startsWith(pattern.slice(0, -1))
    }
    return pathname === pattern || pathname.startsWith(`${pattern}/`)
  })
}

/**
 * Generate the client-side script for query preservation.
 * This script intercepts same-origin link clicks and preserves specified query params.
 */
export function generateQueryPreservationScript(config: QueryPreservationConfig): string {
  if (config.enabled === false) {
    return ''
  }

  const preserve = config.preserve ?? []
  const exclude = config.exclude ?? defaultQueryPreservationConfig.exclude ?? []
  const routes = config.routes ?? []

  if (!preserve.length) {
    return ''
  }

  const nonceAttr = config.nonce ? ` nonce="${escapeHtmlAttr(config.nonce)}"` : ''

  return `<script data-query-preservation${nonceAttr}>
(function(){
  var preserve = ${safeInlineJson(preserve)};
  var exclude = ${safeInlineJson(exclude)};
  var routes = ${safeInlineJson(routes)};

  function shouldPreserve(href) {
    try {
      var url = new URL(href, window.location.href);
      if (url.origin !== window.location.origin) return false;
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
      if (routes.length) {
        var path = url.pathname;
        return routes.some(function(pattern) {
          if (pattern.endsWith('*')) {
            return path.startsWith(pattern.slice(0, -1));
          }
          return path === pattern || path.startsWith(pattern + '/');
        });
      }
      return true;
    }
    catch (e) { return false; }
  }

  function getPreservedParams() {
    var current = new URLSearchParams(window.location.search);
    var preserved = Object.create(null);
    preserve.forEach(function(key) {
      if (current.has(key) && exclude.indexOf(key) === -1) {
        preserved[key] = current.getAll(key);
      }
    });
    return preserved;
  }

  function enhanceUrl(href) {
    try {
      var url = new URL(href, window.location.href);
      if (!shouldPreserve(url.toString())) return url.toString();
      var preserved = getPreservedParams();
      Object.keys(preserved).forEach(function(key) {
        if (!url.searchParams.has(key)) {
          preserved[key].forEach(function(val) {
            url.searchParams.append(key, val);
          });
        }
      });
      return url.toString();
    }
    catch (e) { return href; }
  }

  document.addEventListener('click', function(e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var target = e.target;
    if (!(target instanceof Element)) return;
    var link = target.closest('a[href]');
    if (!link) return;
    if (link.hasAttribute('download')) return;
    var linkTarget = link.getAttribute('target');
    if (linkTarget && linkTarget.toLowerCase() !== '_self') return;

    var href = link.getAttribute('href');
    if (!href || href.startsWith('#') || /^(?:javascript|mailto|tel|data):/i.test(href)) return;

    if (!shouldPreserve(href)) return;

    var original = new URL(href, window.location.href).toString();
    var enhanced = enhanceUrl(href);
    if (enhanced !== original) {
      e.preventDefault();
      window.location.href = enhanced;
    }
  });

  window.__preserveQuery = {
    enhance: enhanceUrl,
    getPreserved: getPreservedParams,
    navigate: function(href) {
      try {
        var parsed = new URL(enhanceUrl(href), window.location.href);
        if (parsed.origin !== window.location.origin) return;
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
        window.location.href = parsed.toString();
      }
      catch (e) { /* ignore invalid URL */ }
    }
  };
})();
</script>`
}

/**
 * Inject the query preservation script into HTML content.
 * Inserts before the last case-insensitive `</head>` or `</body>` tag safely (no `$` breakout, idempotent).
 */
export function injectQueryPreservationScript(
  html: string,
  config: QueryPreservationConfig,
): string {
  if (config.enabled === false || !config.preserve?.length) {
    return html
  }

  // Idempotent: avoid double-injecting
  if (html.includes('data-query-preservation')) {
    return html
  }

  const script = generateQueryPreservationScript(config)
  if (!script) {
    return html
  }

  const lower = html.toLowerCase()
  const headCloseIdx = lower.lastIndexOf('</head>')
  if (headCloseIdx !== -1) {
    return `${html.slice(0, headCloseIdx)}${script}\n${html.slice(headCloseIdx)}`
  }

  const bodyCloseIdx = lower.lastIndexOf('</body>')
  if (bodyCloseIdx !== -1) {
    return `${html.slice(0, bodyCloseIdx)}${script}\n${html.slice(bodyCloseIdx)}`
  }

  return `${html}${script}`
}

/**
 * Build a URL with preserved query parameters (server-side utility for generating links).
 * Resolves relative paths against the full `currentUrl`, preserves `#hash` and multi-value params,
 * and leaves cross-origin URLs untouched.
 */
export function buildUrlWithPreservedParams(
  path: string,
  currentUrl: string | URL,
  config: QueryPreservationConfig,
  additionalParams?: Record<string, string>,
): string {
  const current = typeof currentUrl === 'string' ? new URL(currentUrl) : currentUrl
  const target = new URL(path, current)

  // Never leak preserved params to cross-origin URLs or strip external origins
  if (target.origin !== current.origin) {
    return target.toString()
  }

  const exclude = config.exclude ?? defaultQueryPreservationConfig.exclude ?? []
  const routes = config.routes ?? []

  if (config.enabled !== false && config.preserve && matchesRoutes(target.pathname, routes)) {
    for (const key of config.preserve) {
      if (current.searchParams.has(key) && !exclude.includes(key)) {
        if (!target.searchParams.has(key)) {
          for (const val of current.searchParams.getAll(key)) {
            target.searchParams.append(key, val)
          }
        }
      }
    }
  }

  if (additionalParams) {
    for (const [key, value] of Object.entries(additionalParams)) {
      target.searchParams.set(key, value)
    }
  }

  return `${target.pathname}${target.search}${target.hash}`
}
