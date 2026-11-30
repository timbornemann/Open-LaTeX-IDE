export type SourceLocation = { path: string; line: number; column: number; title?: string };
export type PdfPoint = { page: number; x: number; y: number };
export type PdfJump = PdfPoint & { workspaceId?: string; artifactId?: string; candidates?: PdfPoint[]; title?: string; isCurrent?: () => boolean };
export type OutlineScope = { workspaceId: string; session: number; mainPath?: string | null; artifactId?: string };

type Dependencies = {
  scope: () => OutlineScope | null;
  openSource: (path: string, isCurrent: () => boolean) => Promise<string | null>;
  showSource: (location: SourceLocation, groupId: string, requestId: number) => void;
  sourceIsActive: (path: string, groupId: string) => boolean;
  forward: (scope: OutlineScope, location: SourceLocation) => Promise<PdfPoint[]>;
  showPdf: (points: PdfPoint[], scope: OutlineScope, sourceGroup: string, location: SourceLocation, isCurrent: () => boolean) => void;
  unavailable: (error?: unknown) => void;
  sourceError: (error: unknown) => void;
};

/** Coordinate source and optional PDF navigation without letting older clicks win. */
export class OutlineNavigation {
  private sequence = 0;
  constructor(private readonly deps: Dependencies) {}

  cancel() { return ++this.sequence; }
  isCurrent(request: number) { return this.sequence === request; }

  async navigate(location: SourceLocation): Promise<void> {
    const request = ++this.sequence;
    const scope = this.deps.scope();
    if (!scope) return;
    const current = () => {
      const next = this.deps.scope();
      return this.sequence === request && next?.workspaceId === scope.workspaceId && next.session === scope.session && next.mainPath === scope.mainPath;
    };
    let group: string | null;
    try {
      group = await this.deps.openSource(location.path, current);
    } catch (error) {
      if (current()) this.deps.sourceError(error);
      return;
    }
    if (!group || !current()) return;
    this.deps.showSource(location, group, request);
    if (!scope.artifactId) return;
    const pdfCurrent = () => current() && this.deps.scope()?.artifactId === scope.artifactId && this.deps.sourceIsActive(location.path, group);
    if (!pdfCurrent()) return;
    try {
      const points = await this.deps.forward(scope, location);
      if (!pdfCurrent()) return;
      if (points.length) this.deps.showPdf(points, scope, group, location, pdfCurrent);
      else this.deps.unavailable();
    } catch (error) {
      if (pdfCurrent()) this.deps.unavailable(error);
    }
  }
}
