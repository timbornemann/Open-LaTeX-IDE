# ADR 0007: Central design system and validated themes

- **Status:** Accepted
- **Date:** 2026-09-28

## Context

The IDE should feel modern and minimal while staying easy to adjust centrally. The app needs light, dark, and system appearance, user themes, German and English UI, and accessible controls throughout complex split views.

## Decision

Use one token source, a shared primitive component library, and composed shell/workflow components. Begin with a neutral light/dark palette and graphite accent; allow a user-selected accent. Themes are versioned JSON files with complete light and dark UI/syntax token sets. Validate structure and contrast before activation; reject malformed files and fall back to built-in themes after load failure. Do not allow arbitrary CSS theme execution. Use the component states, layout, typography, keyboard, and reduced-motion rules in [the design system](../design-system.md).

Every feature view reuses the shared Button, Input, Dialog, Tabs, TreeRow, Splitter, status, and review components. UI strings are localization keys with complete German and English translations.

## Consequences

The initial UI stage must build tokens and primitives before feature screens. A component catalog and visual review across themes are part of the acceptance gate. Design changes may affect many views, which is desirable when done through central tokens but requires regression review.

## Alternatives considered

- **Per-feature styling:** faster at first but causes inconsistent states and expensive theme changes.
- **Unrestricted custom CSS:** powerful but undermines validation, safety, and stable component behavior.
