import { snippet } from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { isFigureImageName } from "./figureImages";

export type FigureDrop = {
  accepts: (data: DataTransfer) => boolean;
  resolve: (data: DataTransfer, isCurrent: () => boolean) => Promise<string | null>;
  report: (error: unknown) => void;
};

const dropTargetClass = "cm-figure-drop-target";
const dropTargetTheme = EditorView.theme({
  "&.cm-figure-drop-target": { boxShadow: "inset 0 0 0 1px var(--accent)" },
});

function isGraphicType(type: string) {
  return type.startsWith("image/") || type === "application/pdf";
}

function hasGraphicFiles(data: DataTransfer) {
  return Array.from(data.files ?? []).some((file) => isFigureImageName(file.name) || isGraphicType(file.type)) ||
    Array.from(data.items ?? []).some((item) => item.kind === "file" && isGraphicType(item.type));
}

function figureLabel(path: string, source: string) {
  const name = path.split("/").at(-1)?.replace(/\.[^.]+$/, "") ?? "";
  const slug = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const base = "fig:" + (slug || "image");
  const labels = new Set(Array.from(source.matchAll(/\\label\s*\{\s*([^{}\s]+)\s*\}/g), (match) => match[1]));
  let label = base;
  for (let suffix = 2; labels.has(label); suffix++) label = base + "-" + suffix;
  return label;
}

function insertFigure(view: EditorView, position: number, path: string) {
  const segments = path.split("/");
  if (/[\\{}%#$&^~:"\u0000-\u001f\u007f]/.test(path) ||
      segments.some((segment) => !segment) ||
      [".", ".."].includes(segments[segments.length - 1])) {
    throw { code: "FIGURE_PATH_UNSUPPORTED" };
  }

  const line = view.state.doc.lineAt(position);
  const indent = /^[ \t]*/.exec(line.text)?.[0] ?? "";
  const blank = line.text === indent;
  const before = !blank && position <= line.from + indent.length;
  // Keep floats on their own lines without breaking existing commands.
  const from = blank || before ? line.from : line.to;
  const to = before ? line.from + indent.length : line.to;
  const template = [
    (blank || before ? indent : "\n") + "\\begin{figure}[htbp]",
    "\t\\centering",
    "\t\\includegraphics[width=${1:0.8\\linewidth}]{" + path + "}",
    "\t\\caption{${2}}",
    "\t\\label{${3:" + figureLabel(path, view.state.doc.toString()) + "}}",
    "\\end{figure}${0}" + (before ? "\n" : ""),
  ].join("\n");

  // A snippet normally replaces the selection at its insertion point. Give it
  // only the intended drop range and keep the original selection in undo history.
  const state = view.state.update({ selection: { anchor: from } }).state;
  snippet(template)({
    state,
    dispatch: (transaction) => view.dispatch({
      changes: transaction.changes,
      selection: transaction.selection,
      effects: transaction.effects,
      scrollIntoView: transaction.scrollIntoView,
      userEvent: "input.drop",
      annotations: isolateHistory.of("full"),
    }),
  }, null, from, to);
}

export function editorFigureDrop(getOptions: () => FigureDrop | undefined): Extension {
  return [
    dropTargetTheme,
    ViewPlugin.fromClass(class {
      private pending: { position: number } | null = null;

      constructor(private readonly view: EditorView) {}

      update(update: ViewUpdate) {
        if (this.pending && update.docChanged) {
          this.pending.position = update.changes.mapPos(this.pending.position, 1);
        }
      }

      destroy() {
        this.pending = null;
        this.setTarget(false);
      }

      setTarget(active: boolean) {
        this.view.dom.classList.toggle(dropTargetClass, active);
      }

      optionsFor(data: DataTransfer | null) {
        const options = getOptions();
        return options && data && (data.types.includes("Files") || options.accepts(data))
          ? options
          : undefined;
      }

      async drop(options: FigureDrop, data: DataTransfer, position: number) {
        const request = { position };
        this.pending = request;
        const isCurrent = () => this.pending === request;
        try {
          const path = await options.resolve(data, isCurrent);
          if (path && isCurrent()) insertFigure(this.view, request.position, path);
        } catch (error) {
          if (isCurrent()) options.report(error);
        } finally {
          if (isCurrent()) this.pending = null;
        }
      }
    }, {
      eventHandlers: {
        dragover(event) {
          const data = event.dataTransfer;
          if (!data) return false;
          const accepts = !!this.optionsFor(data);
          this.setTarget(accepts);
          if (!accepts && !hasGraphicFiles(data)) return false;
          data.dropEffect = accepts ? "copy" : "none";
          event.stopPropagation();
          return true;
        },
        drop(event, view) {
          this.setTarget(false);
          const data = event.dataTransfer;
          if (!data) return false;
          const options = this.optionsFor(data);
          // Keep the default text-file drop from reading graphics as source.
          if (!options && !hasGraphicFiles(data)) return false;
          event.stopPropagation();
          if (options && !view.state.readOnly) {
            const position = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
            view.focus();
            void this.drop(options, data, position);
          }
          return true;
        },
      },
      eventObservers: {
        dragleave(event, view) {
          const related = event.relatedTarget;
          if (!(related instanceof Node) || !view.contentDOM.contains(related)) this.setTarget(false);
        },
        dragend() {
          this.setTarget(false);
        },
      },
    }),
  ];
}
