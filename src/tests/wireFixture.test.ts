import { describe, expect, it } from 'vitest';
import contract from '../../docs/wire-fixtures/native-contract.json';
import { normalizeBuildDiagnostics, normalizeLspDiagnostics } from '../diagnostics';

describe('shared native wire fixture', () => {
  it('uses the same build and LSP diagnostic shapes as the Rust serializer', () => {
    const build = normalizeBuildDiagnostics(contract.buildFinished.diagnostics);
    expect(build.rejected).toBe(0);
    expect(build.diagnostics[0]).toMatchObject({ uri: 'main.tex', range: { startLine: 4, startColumn: 0 } });
    const language = normalizeLspDiagnostics(contract.diagnosticsChanged.server, contract.diagnosticsChanged.uri, contract.diagnosticsChanged.diagnostics);
    expect(language.rejected).toBe(0);
    expect(language.diagnostics[0]).toMatchObject({ uri: 'main.tex', source: 'ltex', severity: 'warning' });
  });

  it('includes the persisted settings and normalized definition fields used by the UI', () => {
    expect(contract.userSettings).toMatchObject({ editorFontSize: 14, editorLineWrapping: true, density: 'comfortable', settingsRevision: '', personalDictionary: {}, workspaceSessions: {} });
    expect(contract.lspResponse.result).toMatchObject({ path: 'chapters/introduction.tex', range: { start: { line: 2, character: 0 } } });
  });
});
