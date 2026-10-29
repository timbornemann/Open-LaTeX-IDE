import { Component, type ErrorInfo, type ReactNode } from "react";
import { t, type Language } from "./i18n";

type State = { error: Error | null };

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Open-LaTeX-IDE render failure", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const preferredLanguage = document.documentElement.lang || navigator.language;
    const language: Language = preferredLanguage.toLowerCase().startsWith("de")
      ? "de"
      : "en";
    return (
      <main className="fatal-error" role="alert">
        <h1>{t(language, "appName")}</h1>
        <p>{t(language, "renderFailure")}</p>
        <button className="button button-primary" onClick={() => location.reload()}>
          {t(language, "reload")}
        </button>
      </main>
    );
  }
}
