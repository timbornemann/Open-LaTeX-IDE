# Open-LaTeX-IDE

Open-LaTeX-IDE is a planned desktop workspace for writing, building, and previewing LaTeX projects with an existing TeX distribution. It is designed for students, researchers, and authors working with multi-file documents. The first public release targets Windows 10/11 x64; macOS and Linux remain future platform targets.

The project is currently **documentation only**. There is no runnable application or installer yet. The first release is intended to be a complete product, not a reduced beta.

## Planned workflow

- Open one project folder per window; navigate and manage sources, bibliography files, images, and other assets in a file tree.
- Edit multiple files in tabs and split editor groups while viewing a live PDF or HTML preview.
- Build through an existing MiKTeX or TeX Live installation, including TinyTeX, with configurable recipes and clear diagnostics.
- Navigate between LaTeX source and PDF with SyncTeX, use project-aware completion and references, and check spelling and grammar locally.
- Work with BibTeX/Biber, a local Zotero library, and guided index, glossary, and nomenclature setup.

## Documentation

- [Product specification](docs/product.md) — audience, workflows, release scope, and acceptance criteria.
- [Architecture](docs/architecture.md) — modules, data flow, interfaces, persistence, and failure behavior.
- [Design system](docs/design-system.md) — visual foundations, themes, components, interactions, and wireframes.
- [Implementation plan](docs/implementation-plan.md) — staged delivery and verification gates.
- [Architecture decision records](docs/adr/README.md) — decisions and their tradeoffs.
- [Agent instructions](AGENTS.md) — rules for future contributors and coding agents.

## Current development state

The next implementation phase will create the application shell and central design-system components described in the documentation. Until that phase begins, installation and development commands for the app do not exist.

## License

Open-LaTeX-IDE is licensed under **GNU GPL-3.0-or-later**. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Redistribution of bundled third-party components will be reviewed before release.
