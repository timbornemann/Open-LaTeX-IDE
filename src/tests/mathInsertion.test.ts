import { expect, it } from 'vitest';
import { wrapMathInsertion } from '../mathInsertion';

it('keeps the selected math delimiter when replacing a formula', () => {
  expect(wrapMathInsertion('x^2', '$y$', 'Text ')).toBe('$x^2$');
  expect(wrapMathInsertion('x^2', '$$y$$', 'Text ')).toBe('$$x^2$$');
  expect(wrapMathInsertion('x^2', '\\(y\\)', 'Text ')).toBe('\\(x^2\\)');
  expect(wrapMathInsertion('x^2', '\\[y\\]', 'Text ')).toBe('\\[x^2\\]');
});

it('wraps new formulae in prose and inserts bare formulae inside math', () => {
  expect(wrapMathInsertion('x^2', '', 'The result is ')).toBe('$x^2$');
  expect(wrapMathInsertion('x^2', '', 'The result is $y+')).toBe('x^2');
  expect(wrapMathInsertion('x^2', '', '\\begin{equation}\n')).toBe('x^2');
});
