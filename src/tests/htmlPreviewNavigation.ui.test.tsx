import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Artifact } from "../bridge";
import { Preview } from "../Preview";

function artifact(id: string, assets: Artifact["assets"] = {}): Artifact {
  return {
    artifactId: id,
    buildId: id,
    workspaceRevision: 1,
    target: "html",
    mimeType: "text/html",
    dataBase64: btoa('<p>Needle in the main page.</p><img src="diagram.png">'),
    stale: false,
    assets,
  };
}

function view(html: Artifact) {
  return <Preview
    target="html"
    artifact={html}
    language="en"
    workspaceId="workspace"
    onError={vi.fn()}
    onInverse={vi.fn()}
  />;
}

function embeddedPage() {
  return new DOMParser().parseFromString(screen.getByTitle("HTML").getAttribute("srcdoc")!, "text/html");
}

describe("HTML preview navigation", () => {
  it("uses the main page's asset paths when a rebuilt document no longer contains the selected chapter", () => {
    const image = { mimeType: "image/png", dataBase64: "AA==" };
    const chapter = "chapters/part.html";
    const { rerender } = render(view(artifact("first", {
      [chapter]: { mimeType: "text/html", dataBase64: btoa("<p>Chapter details</p>") },
      "diagram.png": image,
    })));
    fireEvent.change(screen.getByRole("combobox", { name: "Page" }), { target: { value: chapter } });
    expect(embeddedPage().body.textContent).toContain("Chapter details");

    rerender(view(artifact("second", { "diagram.png": image })));

    expect(screen.getByRole("combobox", { name: "Page" })).toHaveValue("");
    expect(embeddedPage().body.textContent).toContain("Needle in the main page.");
    expect(embeddedPage().querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
  });

  it("uses the first result on the first Enter and highlights the trimmed query", () => {
    const chapter = "z-chapter.html";
    render(view(artifact("first", {
      [chapter]: { mimeType: "text/html", dataBase64: btoa("<p>Needle in the chapter.</p>") },
    })));
    const find = screen.getByRole("textbox", { name: "Find" });
    fireEvent.change(find, { target: { value: "  needle  " } });
    fireEvent.keyDown(find, { key: "Enter" });

    expect(screen.getByRole("combobox", { name: "Page" })).toHaveValue("");
    expect(embeddedPage().querySelector("mark")?.textContent).toBe("Needle");

    fireEvent.keyDown(find, { key: "Enter" });
    expect(screen.getByRole("combobox", { name: "Page" })).toHaveValue(chapter);
    expect(embeddedPage().querySelector("mark")?.textContent).toBe("Needle");
  });

  it("finds matches on an index.html companion page as well as the main document", () => {
    render(view(artifact("first", {
      "index.html": { mimeType: "text/html", dataBase64: btoa("<p>Needle in the companion page.</p>") },
    })));
    const find = screen.getByRole("textbox", { name: "Find" });
    fireEvent.change(find, { target: { value: "needle" } });
    fireEvent.keyDown(find, { key: "Enter" });
    expect(embeddedPage().body.textContent).toContain("Needle in the main page.");

    fireEvent.keyDown(find, { key: "Enter" });
    expect(screen.getByRole("combobox", { name: "Page" })).toHaveValue("index.html");
    expect(embeddedPage().body.textContent).toContain("Needle in the companion page.");
  });
});
