import { expect, it } from 'vitest';
import { replaceSearchMatches } from '../searchReplace';

it('replaces with the same case-insensitive literal semantics as project search', () => {
  expect(replaceSearchMatches('Alpha alpha A.L.P.H.A', 'alpha', 'beta')).toBe('beta beta A.L.P.H.A');
  expect(replaceSearchMatches('a+b A+B aab', 'a+b', 'x')).toBe('x x aab');
  expect(replaceSearchMatches('Alpha alpha', 'alpha', 'beta', true)).toBe('Alpha beta');
});
