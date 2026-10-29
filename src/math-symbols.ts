export type MathSymbol = { id: string; glyph: string; latex: string; keywords: string };

export const mathSymbols: MathSymbol[] = [
  { id: 'alpha', glyph: 'α', latex: '\\alpha', keywords: 'alpha greek' },
  { id: 'beta', glyph: 'β', latex: '\\beta', keywords: 'beta greek' },
  { id: 'gamma', glyph: 'γ', latex: '\\gamma', keywords: 'gamma greek' },
  { id: 'delta', glyph: 'δ', latex: '\\delta', keywords: 'delta greek' },
  { id: 'theta', glyph: 'θ', latex: '\\theta', keywords: 'theta greek' },
  { id: 'lambda', glyph: 'λ', latex: '\\lambda', keywords: 'lambda greek' },
  { id: 'pi', glyph: 'π', latex: '\\pi', keywords: 'pi greek circle' },
  { id: 'sigma', glyph: 'σ', latex: '\\sigma', keywords: 'sigma greek sum' },
  { id: 'omega', glyph: 'ω', latex: '\\omega', keywords: 'omega greek' },
  { id: 'sum', glyph: '∑', latex: '\\sum_{i=1}^{n}', keywords: 'sum summation sigma' },
  { id: 'product', glyph: '∏', latex: '\\prod_{i=1}^{n}', keywords: 'product multiply pi' },
  { id: 'integral', glyph: '∫', latex: '\\int_{a}^{b}', keywords: 'integral integration' },
  { id: 'fraction', glyph: 'a⁄b', latex: '\\frac{a}{b}', keywords: 'fraction divide' },
  { id: 'sqrt', glyph: '√', latex: '\\sqrt{x}', keywords: 'square root radical' },
  { id: 'infinity', glyph: '∞', latex: '\\infty', keywords: 'infinity infinite' },
  { id: 'partial', glyph: '∂', latex: '\\partial', keywords: 'partial derivative' },
  { id: 'nabla', glyph: '∇', latex: '\\nabla', keywords: 'nabla gradient' },
  { id: 'times', glyph: '×', latex: '\\times', keywords: 'times multiply' },
  { id: 'cdot', glyph: '·', latex: '\\cdot', keywords: 'dot multiply' },
  { id: 'pm', glyph: '±', latex: '\\pm', keywords: 'plus minus' },
  { id: 'neq', glyph: '≠', latex: '\\neq', keywords: 'not equal' },
  { id: 'leq', glyph: '≤', latex: '\\leq', keywords: 'less than equal' },
  { id: 'geq', glyph: '≥', latex: '\\geq', keywords: 'greater than equal' },
  { id: 'approx', glyph: '≈', latex: '\\approx', keywords: 'approximately equal' },
  { id: 'in', glyph: '∈', latex: '\\in', keywords: 'element of set' },
  { id: 'subseteq', glyph: '⊆', latex: '\\subseteq', keywords: 'subset set' },
  { id: 'rightarrow', glyph: '→', latex: '\\rightarrow', keywords: 'right arrow' },
  { id: 'Rightarrow', glyph: '⇒', latex: '\\Rightarrow', keywords: 'implies right arrow' },
  { id: 'leftrightarrow', glyph: '↔', latex: '\\leftrightarrow', keywords: 'equivalent arrow' },
  { id: 'forall', glyph: '∀', latex: '\\forall', keywords: 'for all quantifier' },
  { id: 'exists', glyph: '∃', latex: '\\exists', keywords: 'exists quantifier' },
];

export function searchMathSymbols(query: string): MathSymbol[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return mathSymbols;
  return mathSymbols.filter((symbol) => {
    const haystack = `${symbol.id} ${symbol.glyph} ${symbol.latex} ${symbol.keywords}`.toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
