# ADR 0001: Desktop stack and first platform

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

The product needs a responsive desktop editor with native file/process integration, a modern reusable UI, and a path to macOS and Linux after a Windows-first release. Windows 10/11 x64 and existing MiKTeX/TeX Live installations are the first supported environment. The repository has no existing app stack to preserve.

## Decision

Use Tauri 2 with a React/TypeScript frontend and a Rust backend. Build the Windows x64 application against the system WebView2 runtime. The frontend owns presentation and editor interaction; Rust owns disk access, TeX processes, watchers, local integrations, and updates. Keep OS-specific details behind backend adapters so future platforms do not change the project file format or UI domain contract.

## Consequences

The team must maintain TypeScript and Rust and a typed IPC boundary. WebView2 availability and behavior become Windows release checks. A webview UI makes shared components and themes practical, but performance must be measured rather than assumed from framework choice. The first release does not wait for macOS/Linux packaging.

## Alternatives considered

- **Electron:** mature desktop ecosystem but a bundled browser runtime conflicts with the preferred small baseline.
- **Native .NET UI:** strong Windows integration but a less direct path to the selected cross-platform UI architecture.

See [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) and [Tauri architecture](https://v2.tauri.app/concept/architecture/).
