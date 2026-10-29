// @vitest-environment node
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { chooseOutlinePdfPoint } from '../outlinePdfMatch';
import type { PdfPoint } from '../outlineNavigation';

const texBin = process.env.OPEN_LATEX_TEST_MIKTEX_BIN;
const run = promisify(execFile);

describe.skipIf(!texBin)('real SyncTeX outline candidates', () => {
  it('finds the wrapper heading after a page break using the real PDF text layer', async () => {
    const tempRoot = await realpath(tmpdir());
    const directory = await realpath(await mkdtemp(join(tempRoot, 'oli-outline-synctex-')));
    const withinTemp = relative(tempRoot, directory);
    if (!withinTemp || withinTemp.startsWith('..') || isAbsolute(withinTemp) || !basename(directory).startsWith('oli-outline-synctex-'))
      throw new Error('Invalid synthetic fixture directory');
    let task: { destroy: () => Promise<void> } | undefined;
    try {
      const source = join(directory, 'main.tex');
      const pdf = join(directory, 'main.pdf');
      await writeFile(source, String.raw`\documentclass{article}
\usepackage{needspace}
\newcommand{\topic}[1]{\Needspace{8\baselineskip}\item\textbf{#1}}
\begin{document}
\begin{enumerate}
\item Opening text.
\vspace*{.90\textheight}
\topic{Second topic}
Some body.
\end{enumerate}
\end{document}`);
      await run(join(texBin!, 'pdflatex.exe'), ['--disable-installer', '-synctex=1', '-interaction=nonstopmode', '-halt-on-error', `-output-directory=${directory}`, source], { timeout: 30_000 });
      const { stdout } = await run(join(texBin!, 'synctex.exe'), ['view', '-i', `8:1:${source}`, '-o', pdf], { timeout: 15_000 });
      const candidates: PdfPoint[] = [];
      let point: PdfPoint | undefined;
      for (const line of stdout.split(/\r?\n/)) {
        const [key, value] = line.split(':', 2);
        if (key === 'Page') { if (point) candidates.push(point); point = { page: Number(value), x: 0, y: 0 }; }
        else if (point && (key === 'x' || key === 'y')) point[key] = Number(value);
      }
      if (point) candidates.push(point);
      expect(candidates.some((item) => item.page === 1)).toBe(true);
      expect(candidates.some((item) => item.page === 2)).toBe(true);
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      const loading = pdfjs.getDocument({ data: new Uint8Array(await readFile(pdf)), useSystemFonts: true });
      task = loading;
      const document = await loading.promise;
      expect((await chooseOutlinePdfPoint(document, candidates, 'Second topic', () => true))?.page).toBe(2);
    } finally {
      await task?.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  }, 40_000);
});
