export type HtmlAsset = { mimeType: string; dataBase64: string };

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const fontTypes = new Set(['font/woff', 'font/woff2', 'application/font-woff']);
const svgTags = new Set(['svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'title', 'desc', 'clippath']);
const svgAttributes = new Set(['id', 'class', 'viewbox', 'xmlns', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'transform', 'fill', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'font-size', 'font-family', 'text-anchor', 'preserveaspectratio', 'clip-path', 'aria-label', 'role']);

function fromBase64(value: string): string { return new TextDecoder().decode(Uint8Array.from(atob(value), (character) => character.charCodeAt(0))); }
function toBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function sanitizeSvgAsset(value: string): string | null {
  const document = new DOMParser().parseFromString(value, 'image/svg+xml');
  if (document.querySelector('parsererror') || document.documentElement.localName.toLowerCase() !== 'svg') return null;
  for (const element of [...document.querySelectorAll('*')]) {
    const tag = element.localName.toLowerCase();
    if (element.namespaceURI !== 'http://www.w3.org/2000/svg' || !svgTags.has(tag)) { element.remove(); continue; }
    for (const attribute of [...element.attributes]) {
      const name = attribute.localName.toLowerCase();
      const content = attribute.value.trim();
      const fragment = (name === 'href' && tag === 'use' && /^#[A-Za-z0-9_-]+$/.test(content));
      if (!fragment && (!svgAttributes.has(name) || /url\s*\(/i.test(content) && !/^url\(#[A-Za-z0-9_-]+\)$/.test(content))) element.removeAttributeNode(attribute);
    }
  }
  for (const attribute of [...document.documentElement.attributes]) {
    const name = attribute.localName.toLowerCase();
    if (!svgAttributes.has(name)) document.documentElement.removeAttributeNode(attribute);
  }
  return new XMLSerializer().serializeToString(document.documentElement);
}

function localPath(reference: string, from: string): string | null {
  const value = reference.trim().replaceAll('\\', '/');
  if (!value || value.startsWith('/') || value.startsWith('//') || value.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(value)) return null;
  const parts = from.split('/').slice(0, -1).filter(Boolean);
  for (const raw of value.split(/[?#]/, 1)[0].split('/')) {
    let part: string;
    try { part = decodeURIComponent(raw); } catch { return null; }
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) return null; parts.pop(); continue; }
    if (part.includes('/') || part.includes('\\') || part.includes(':') || part.includes('\0')) return null;
    parts.push(part);
  }
  return parts.join('/');
}

function assetUrl(reference: string, from: string, assets: Record<string, HtmlAsset>, visited: ReadonlySet<string> = new Set()): string | null {
  const path = localPath(reference, from);
  if (!path || visited.has(path) || visited.size >= 8) return null;
  const asset = assets[path];
  if (!asset || asset.dataBase64.length > 16 * 1024 * 1024) return null;
  if (imageTypes.has(asset.mimeType) || fontTypes.has(asset.mimeType)) return `data:${asset.mimeType};base64,${asset.dataBase64}`;
  if (asset.mimeType === 'image/svg+xml') {
    const safe = sanitizeSvgAsset(fromBase64(asset.dataBase64));
    return safe ? `data:image/svg+xml;base64,${toBase64(safe)}` : null;
  }
  if (asset.mimeType === 'text/css') {
    const next = new Set(visited); next.add(path);
    return `data:text/css;base64,${toBase64(rewriteCss(fromBase64(asset.dataBase64), path, assets, next))}`;
  }
  return null;
}

function rewriteCss(css: string, from: string, assets: Record<string, HtmlAsset>, visited: ReadonlySet<string>): string {
  return css.replace(/@import\s+(?:url\([^)]*\)|'[^']*'|"[^"]*"|[^;]*);?/gi, '').replace(/url\(\s*(['"]?)([^)'"#]+)\1\s*\)/gi, (_whole, _quote, reference: string) => {
    const safe = assetUrl(reference, from, assets, visited);
    return safe ? `url("${safe}")` : 'url("")';
  });
}

export function sanitizeHtmlPage(pagePath: string, html: string, assets: Record<string, HtmlAsset>): string {
  if (html.length > 16 * 1024 * 1024) throw new Error('HTML preview page exceeds size limit');
  const document = new DOMParser().parseFromString(html, 'text/html');
  document.querySelectorAll('script, iframe, object, embed, base, form, input, button, textarea, select, video, audio, source, track, meta[http-equiv], foreignObject, animate, animateMotion, animateTransform, set, image').forEach((element) => element.remove());
  for (const element of [...document.querySelectorAll('*')]) {
    const tag = element.tagName.toLowerCase();
    const inSvg = element.namespaceURI === 'http://www.w3.org/2000/svg';
    if (inSvg && !svgTags.has(tag)) { element.remove(); continue; }
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim();
      if (name.startsWith('on') || ['srcset', 'action', 'formaction', 'data', 'poster'].includes(name)) { element.removeAttribute(attribute.name); continue; }
      if (inSvg) {
        if ((name === 'href' || name === 'xlink:href') && tag === 'use' && /^#[A-Za-z0-9_-]+$/.test(value)) continue;
        if (!svgAttributes.has(name) || /url\s*\(/i.test(value) && !/^url\(#[A-Za-z0-9_-]+\)$/.test(value)) element.removeAttribute(attribute.name);
        continue;
      }
      if (name === 'href') {
        if ((tag === 'a' || tag === 'area') && /^#[A-Za-z0-9_-]+$/.test(value)) continue;
        if (tag === 'link' && element.getAttribute('rel')?.toLowerCase() === 'stylesheet') {
          const url = assetUrl(value, pagePath, assets);
          if (url?.startsWith('data:text/css;')) { element.setAttribute(attribute.name, url); continue; }
        }
        element.removeAttribute(attribute.name);
      } else if (name === 'src') {
        if (tag === 'img') {
          const url = assetUrl(value, pagePath, assets);
          if (url && url.startsWith('data:image/')) { element.setAttribute(attribute.name, url); continue; }
        }
        element.removeAttribute(attribute.name);
      } else if (name === 'style') {
        element.setAttribute(attribute.name, rewriteCss(value, pagePath, assets, new Set()));
      } else if (name === 'srcdoc' || name === 'target') element.removeAttribute(attribute.name);
    }
  }
  for (const style of document.querySelectorAll('style')) style.textContent = rewriteCss(style.textContent ?? '', pagePath, assets, new Set());
  const csp = document.createElement('meta');
  csp.httpEquiv = 'Content-Security-Policy';
  csp.content = "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; form-action 'none'; base-uri 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'";
  document.head.prepend(csp);
  return `<!doctype html>${document.documentElement.outerHTML}`;
}

export function searchHtmlPages(pages: Record<string, string>, query: string): { path: string; excerpt: string; index: number }[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle || needle.length > 256) return [];
  const matches: { path: string; excerpt: string; index: number }[] = [];
  for (const path of Object.keys(pages).sort().slice(0, 2000)) {
    const html = pages[path];
    if (html.length > 16 * 1024 * 1024) continue;
    const document = new DOMParser().parseFromString(html, 'text/html');
    document.querySelectorAll('script, style, noscript, template, svg').forEach((element) => element.remove());
    const text = (document.body.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 2 * 1024 * 1024);
    const lower = text.toLocaleLowerCase();
    let from = 0;
    while (matches.length < 200) {
      const index = lower.indexOf(needle, from);
      if (index < 0) break;
      matches.push({ path, excerpt: text.slice(Math.max(0, index - 35), Math.min(text.length, index + needle.length + 55)), index });
      from = index + needle.length;
    }
    if (matches.length >= 200) break;
  }
  return matches;
}
