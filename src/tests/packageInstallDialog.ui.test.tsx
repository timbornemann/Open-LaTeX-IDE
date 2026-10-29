import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PackageInstallDialog } from "../PackageInstallDialog";
import type { PackageProposal } from "../model";

const proposal: PackageProposal = {
  workspaceId: "one",
  initialMissingFile: "babel-german.sty",
  mainDocument: "main.tex",
  workspaceRevision: 7,
  packages: ["babel-german", "csquotes"],
  missingFiles: ["babel-german.sty", "csquotes.sty"],
  unresolvedFiles: [],
  dynamicReferencesSkipped: false,
  token: "batch",
  manualInstruction: "Manual fallback only.",
  target: "pdf",
  canInstall: true,
};

describe("package batch dialog", () => {
  it("reviews exact package IDs once in English and German without premature manual guidance", () => {
    const onInstall = vi.fn();
    const props = {
      preparation: null,
      proposal,
      installation: null,
      onDismiss: vi.fn(),
      onInstall,
      onCancelInstall: vi.fn(),
    };
    const view = render(<PackageInstallDialog language="en" {...props} />);
    expect(within(screen.getByRole("list")).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "babel-german",
      "csquotes",
    ]);
    expect(screen.queryByText("Manual fallback only.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Install all" }));
    expect(onInstall).toHaveBeenCalledTimes(1);
    view.rerender(<PackageInstallDialog language="de" {...props} />);
    expect(screen.getByRole("button", { name: "Alle installieren" })).toBeInTheDocument();
  });

  it("shows preparation, progress and cancellation with shared dialog controls", () => {
    const onCancelInstall = vi.fn();
    const props = {
      language: "en" as const,
      proposal: null,
      onDismiss: vi.fn(),
      onInstall: vi.fn(),
      onCancelInstall,
    };
    const view = render(
      <PackageInstallDialog
        {...props}
        preparation={{ workspaceId: "one", initialMissingFile: "babel-german.sty" }}
        installation={null}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Finding the packages");
    view.rerender(
      <PackageInstallDialog
        {...props}
        preparation={null}
        installation={{
          workspaceId: "one",
          token: "batch",
          packages: proposal.packages,
          packageIndex: 2,
          packageCount: 2,
          log: "Installing csquotes",
          truncated: false,
          canceling: false,
        }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Package 2/2: csquotes");
    expect(screen.getByRole("log")).toHaveTextContent("Installing csquotes");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelInstall).toHaveBeenCalledTimes(1);
  });

  it("shows unresolved/manual guidance and removes install action when unavailable", () => {
    render(
      <PackageInstallDialog
        language="en"
        preparation={null}
        proposal={{ ...proposal, canInstall: false, unresolvedFiles: ["unknown.sty"], dynamicReferencesSkipped: true }}
        installation={null}
        onDismiss={vi.fn()}
        onInstall={vi.fn()}
        onCancelInstall={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Install all" })).not.toBeInTheDocument();
    expect(screen.getByText(/unknown\.sty/)).toBeInTheDocument();
    expect(screen.getByText(/dynamic LaTeX references/)).toBeInTheDocument();
    expect(screen.getByText("Manual fallback only.")).toBeInTheDocument();
  });

  it("keeps manual recovery guidance visible after a failed install", () => {
    render(
      <PackageInstallDialog
        language="en"
        preparation={null}
        proposal={{ ...proposal, priorInstallError: "failed" }}
        installation={null}
        onDismiss={vi.fn()}
        onInstall={vi.fn()}
        onCancelInstall={vi.fn()}
      />,
    );
    expect(screen.getByText(/Package installation failed/)).toBeInTheDocument();
    expect(screen.getByText("Manual fallback only.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Install all" })).toBeInTheDocument();
  });
});
