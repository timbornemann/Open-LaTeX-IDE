import { describe, expect, it } from 'vitest';
import { sanitizeHtmlPage, searchHtmlPages } from './htmlPreview';

const encoded = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

describe('generated HTML preview', () => {
  it('keeps local CSS, fonts, raster images and inline SVG math without network navigation', () => {
    const assets = {
      'pages/theme.css': { mimeType: 'text/css', dataBase64: encoded('@import url(https://bad.invalid/x.css); .math{font-family:local; background:url(../figures/chart.png)} @font-face{font-family:local;src:url(../fonts/math.woff2)}') },
      'figures/chart.png': { mimeType: 'image/png', dataBase64: encoded('png') },
      'fonts/math.woff2': { mimeType: 'font/woff2', dataBase64: encoded('font') },
    };
    const html = '<html><head><link rel="stylesheet" href="theme.css"></head><body><img src="../figures/chart.png"><svg viewBox="0 0 10 10"><defs><path id="glyph" d="M0 0L10 10"/></defs><use href="#glyph"/><use href="https://bad.invalid/glyph"/><a href="https://bad.invalid"><path d="M1 1"/></a><foreignObject><iframe src="https://bad.invalid"></iframe></foreignObject></svg><a href="#equation">eq</a><a href="chapter2.html">next</a><script>alert(1)</script></body></html>';
    const output = sanitizeHtmlPage('pages/chapter1.html', html, assets);
    const document = new DOMParser().parseFromString(output, 'text/html');
    expect(document.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(document.querySelector('link')?.getAttribute('href')).toMatch(/^data:text\/css;base64,/);
    expect(document.querySelector('svg use[href="#glyph"]')).not.toBeNull();
    expect(document.querySelectorAll('svg use')).toHaveLength(2);
    expect(document.querySelectorAll('svg use[href^="https"]')).toHaveLength(0);
    expect(document.querySelectorAll('script, iframe, foreignObject, svg a')).toHaveLength(0);
    expect(document.querySelector('a[href="#equation"]')).not.toBeNull();
    expect(document.querySelectorAll('a[href="chapter2.html"]')).toHaveLength(0);
    expect(output).toContain("default-src 'none'");
    const style = atob(document.querySelector('link')!.getAttribute('href')!.split(',')[1]);
    expect(style).not.toContain('https://bad.invalid');
    expect(style).toContain('data:image/png;base64,');
    expect(style).toContain('data:font/woff2;base64,');
  });

  it('rejects CSS cycles, traversal, active content and remote resources on secondary pages', () => {
    const assets = {
      'pages/a.css': { mimeType: 'text/css', dataBase64: encoded('body{background:url(b.css)}') },
      'pages/b.css': { mimeType: 'text/css', dataBase64: encoded('body{background:url(a.css)}') },
    };
    const html = '<html><head><link rel="stylesheet" href="a.css"><meta http-equiv="refresh" content="0;url=https://bad.invalid"></head><body><img src="../../secret.png" onerror="alert(1)"><img src="https://bad.invalid/x.png"><svg onload="alert(1)"><image href="https://bad.invalid/x.png"/><use xlink:href="https://bad.invalid/x"/></svg><style>@import "https://bad.invalid/x.css"; .x{background:url(../../secret.png)}</style></body></html>';
    const output = sanitizeHtmlPage('pages/secondary.html', html, assets);
    const document = new DOMParser().parseFromString(output, 'text/html');
    expect(document.querySelectorAll('[onerror], [onload], meta[http-equiv="refresh"], svg image')).toHaveLength(0);
    expect([...document.querySelectorAll('img')].every((image) => !image.hasAttribute('src'))).toBe(true);
    expect(document.querySelector('style')?.textContent).not.toContain('https://bad.invalid');
    expect(document.querySelector('style')?.textContent).not.toContain('secret.png');
    expect(output.length).toBeLessThan(10000);
  });

  it('renders generated SVG math images after removing active and external content', () => {
    const assets = { 'math/equation.svg': { mimeType: 'image/svg+xml', dataBase64: encoded('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><defs><path id="glyph" d="M0 0L10 10"/></defs><use href="#glyph"/><script>alert(1)</script><image href="https://bad.invalid/pixel"/><a href="https://bad.invalid/"><path d="M1 1"/></a><path fill="url(https://bad.invalid/x)" d="M2 2"/></svg>') } };
    const output = sanitizeHtmlPage('chapter.html', '<html><body><img src="math/equation.svg"><style>.math{background:url(math/equation.svg)}</style></body></html>', assets);
    const document = new DOMParser().parseFromString(output, 'text/html');
    const image = document.querySelector('img')!.getAttribute('src')!;
    expect(image).toMatch(/^data:image\/svg\+xml;base64,/);
    const svg = atob(image.split(',')[1]);
    expect(svg).toContain('href="#glyph"');
    expect(svg).not.toContain('https://bad.invalid');
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('<image');
    expect(svg).not.toContain('<a ');
    expect(document.querySelector('style')?.textContent).toContain('data:image/svg+xml;base64,');
  });

  it('searches visible text across pages without script or style matches', () => {
    const pages = { 'b.html': '<html><body>Another equation here<script>needle</script></body></html>', 'a.html': '<html><body>Needle and a second needle<style>.needle{}</style></body></html>' };
    const results = searchHtmlPages(pages, 'needle');
    expect(results).toHaveLength(2);
    expect(results.map((item) => item.path)).toEqual(['a.html', 'a.html']);
    expect(results[0].excerpt).toContain('Needle');
  });
});
