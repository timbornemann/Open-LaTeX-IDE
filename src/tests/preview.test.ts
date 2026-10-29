import { describe, expect, it } from 'vitest';
import { isolatedHtml } from '../Preview';
import type { Artifact } from '../bridge';

const encode = (value: string) => btoa(String.fromCharCode(...new TextEncoder().encode(value)));
const artifact = (html: string, assets?: Artifact['assets']): Artifact => ({ artifactId: 'a1', target: 'html', mimeType: 'text/html', dataBase64: encode(html), buildId: 'b1', workspaceRevision: 1, stale: false, assets });

describe('isolated HTML preview', () => {
  it('preserves UTF-8 text and replaces local assets', () => {
    const output = isolatedHtml(artifact('<html><head></head><body>Größe &amp; Überprüfung<img src="figures/plot.png"></body></html>', { 'figures/plot.png': { mimeType: 'image/png', dataBase64: 'aGVsbG8=' } }));
    expect(output).toContain('Größe &amp; Überprüfung');
    expect(output).toContain('data:image/png;base64,aGVsbG8=');
  });

  it('removes scripts, event handlers, and remote links', () => {
    const output = isolatedHtml(artifact('<body><script>alert(1)</script><img src="https://example.test/x.png" onerror="alert(2)"><a href="https://example.test">go</a></body>'));
    expect(output).not.toContain('<script');
    expect(output).not.toContain('onerror');
    expect(output).not.toContain('https://example.test');
    expect(output).toContain("default-src 'none'");
  });

  it('resolves stylesheet assets relative to their folder and bounds CSS cycles', () => {
    const output = isolatedHtml(artifact('<link rel="stylesheet" href="css/main.css">', {
      'css/main.css': { mimeType: 'text/css', dataBase64: encode('body { background:url(../figures/plot.png) } .x { background:url(main.css) }') },
      'figures/plot.png': { mimeType: 'image/png', dataBase64: 'aGVsbG8=' },
    }));
    const cssUrl = output.match(/href="data:text\/css;base64,([^"]+)"/)?.[1];
    expect(cssUrl).toBeTruthy();
    const css = new TextDecoder().decode(Uint8Array.from(atob(cssUrl!), (character) => character.charCodeAt(0)));
    expect(css).toContain('data:image/png;base64,aGVsbG8=');
    expect(css).toContain('url("")');
  });

  it('keeps secondary HTML navigation in the page selector and sanitizes each page', () => {
    const output = isolatedHtml(artifact('<a href="chapters/part.html">Part</a>', {
      'chapters/part.html': { mimeType: 'text/html', dataBase64: encode('<script>alert(1)</script><a href="https://remote.test">Remote</a><img src="figures/chart.png"><p>Überblick</p>') },
      'chapters/figures/chart.png': { mimeType: 'image/png', dataBase64: 'aGVsbG8=' },
    }));
    expect(output).not.toContain('data:text/html');
    expect(output).not.toContain('href="chapters/part.html"');

    const selected = isolatedHtml(artifact('<p>Index</p>', {
      'chapters/part.html': { mimeType: 'text/html', dataBase64: encode('<script>alert(1)</script><a href="https://remote.test">Remote</a><img src="figures/chart.png"><p>Überblick</p>') },
      'chapters/figures/chart.png': { mimeType: 'image/png', dataBase64: 'aGVsbG8=' },
    }), 'chapters/part.html');
    expect(selected).toContain('Überblick');
    expect(selected).toContain('data:image/png;base64,aGVsbG8=');
    expect(selected).not.toContain('<script');
    expect(selected).not.toContain('https://remote.test');
  });

  it('strips SVG navigation, xlink targets, and network CSS URLs', () => {
    const output = isolatedHtml(artifact('<svg><a xlink:href="https://remote.test/leak"><text>go</text></a></svg><a href="data:image/svg+xml;base64,PHN2Zz4=">open</a><img src="vector.svg"><style>@import "https://remote.test/a.css"; p{background:url(https://remote.test/a.png)}</style><p style="background:url(https://remote.test/b.png)">safe</p>', {
      'vector.svg': { mimeType: 'image/svg+xml', dataBase64: 'PHN2Zz4=' },
    }));
    expect(output).toContain('<svg');
    expect(output).not.toContain('<svg><a');
    expect(output).not.toContain('xlink:href');
    expect(output).not.toContain('data:image/svg+xml');
    expect(output).not.toContain('https://remote.test');
    expect(output).toContain('<p');
  });
});
