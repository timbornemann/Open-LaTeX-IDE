import { describe, expect, it } from 'vitest';
import { listOutline } from './listOutline';

describe('list-based outline fallback', () => {
  it('uses one-argument item wrappers and nested list text as navigable hierarchy', () => {
    const source = String.raw`\newcommand{\topic}[1]{%
  \Needspace{5\baselineskip}%
  \item \textbf{#1}%
}
\begin{document}
\begin{enumerate}
  \topic{First topic}
  \begin{enumerate}
    \item First detail
    \item[Named] Further text
    \begin{itemize}
      \item \emph{Nested detail}
    \end{itemize}
  \end{enumerate}
  \topic{Second topic}
\end{enumerate}
\end{document}`;
    expect(listOutline(source, 'main.tex')).toEqual({ nodes: [
      { name: 'First topic', path: 'main.tex', line: 7, column: 3, children: [
        { name: 'First detail', path: 'main.tex', line: 9, column: 5, children: [] },
        { name: 'Named', path: 'main.tex', line: 10, column: 5, children: [
          { name: 'Nested detail', path: 'main.tex', line: 12, column: 7, children: [] },
        ] },
      ] },
      { name: 'Second topic', path: 'main.tex', line: 15, column: 3, children: [] },
    ], truncated: false });
  });

  it('ignores commented and verbatim items and definitions without a real item', () => {
    const source = String.raw`\newcommand{\notatopic}[1]{%
% \item #1
\textbf{#1}}
\begin{itemize}
  % \item Commented
  \notatopic{Not a heading}
  \item Real \% value % \item hidden
  \verb|\item inline fake|
  \begin{verbatim}
    \item hidden in verbatim
  \end{verbatim}
  \begin{lstlisting}
    \item hidden in listing
  \end{lstlisting}
  \item Last
\end{itemize}`;
    expect(listOutline(source, 'main.tex')).toEqual({ nodes: [
      { name: 'Real % value', path: 'main.tex', line: 7, column: 3, children: [] },
      { name: 'Last', path: 'main.tex', line: 15, column: 3, children: [] },
    ], truncated: false });
  });

  it('continues after malformed or unsupported definitions and omits empty item placeholders', () => {
    const source = String.raw`\newcommand{\broken}[1
\begin{itemize}
  \item
  \begin{enumerate}
    \item Useful
  \end{enumerate}
  \unknown{ignored}
  \item[  ]
  \item Final
\end{itemize}`;
    expect(listOutline(source, 'main.tex').nodes.map((node) => node.name)).toEqual(['Useful', 'Final']);
  });

  it('keeps real items after a malformed argument count and ignores verbatim inside an item', () => {
    const source = String.raw`\newcommand{\broken}[1
\begin{itemize}
  \item[Label]{First}
  \item Example \verb|\item fake| text
  \item Final
\end{itemize}`;
    expect(listOutline(source, 'main.tex').nodes.map((node) => node.name)).toEqual(['Label', 'Example \\item fake text', 'Final']);
  });

  it('stops recognizing a wrapper after a non-item redefinition', () => {
    const source = String.raw`\newcommand{\topic}[1]{\item #1}
\renewcommand{\topic}[1]{\textbf{#1}}
\begin{itemize}
\topic{Not an item}
\item Actual
\end{itemize}`;
    expect(listOutline(source, 'main.tex').nodes.map((node) => node.name)).toEqual(['Actual']);
  });

  it('bounds pathological input, keeps later headings after ordinary noise, and reports truncation', () => {
    const large = `\\begin{enumerate}\n${Array.from({ length: 700 }, (_, i) => `\\item Detail ${i}\n`).join('')}\\item Later heading\n\\end{enumerate}`;
    const result = listOutline(large, 'main.tex');
    expect(result.nodes).toHaveLength(701);
    expect(result.nodes.at(-1)?.name).toBe('Later heading');
    expect(result.truncated).toBe(false);
    const bounded = listOutline(`\\begin{itemize}\n${'\\item a\n'.repeat(2200)}`, 'main.tex');
    expect(bounded.nodes).toHaveLength(2000);
    expect(bounded.truncated).toBe(true);
  });

  it('scans many non-closing verbatim markers on one line without losing the following list', () => {
    const source = `\\begin{verbatim}\n${'x\\end{verbatim}'.repeat(40_000)}\n\\end{verbatim}\n\\begin{itemize}\n\\item After\n\\end{itemize}`;
    const result = listOutline(source, 'main.tex');
    expect(result.nodes.map((node) => node.name)).toEqual(['After']);
    expect(result.truncated).toBe(false);
  });
});
