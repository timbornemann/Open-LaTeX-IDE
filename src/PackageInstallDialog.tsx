import { t, type Language } from "./i18n";
import type {
  PackageInstallation,
  PackagePreparation,
  PackageProposal,
} from "./model";
import { Button, Dialog, Notice } from "./ui";

export function PackageInstallDialog({
  language,
  preparation,
  proposal,
  installation,
  onDismiss,
  onInstall,
  onCancelInstall,
}: {
  language: Language;
  preparation: PackagePreparation | null;
  proposal: PackageProposal | null;
  installation: PackageInstallation | null;
  onDismiss: () => void;
  onInstall: () => void;
  onCancelInstall: () => void;
}) {
  if (!preparation && !proposal && !installation) return null;
  const packages = installation?.packages ?? proposal?.packages ?? [];
  return (
    <Dialog
      title={t(
        language,
        installation
          ? "packageInstalling"
          : preparation
            ? "packagePreparing"
            : "packagePolicy",
      )}
      dismissible={!installation}
      onClose={onDismiss}
      actions={
        installation ? (
          <Button disabled={installation.canceling} onClick={onCancelInstall}>
            {t(
              language,
              installation.canceling ? "packageInstallCanceling" : "cancel",
            )}
          </Button>
        ) : preparation ? (
          <Button onClick={onDismiss}>{t(language, "cancel")}</Button>
        ) : (
          <>
            <Button onClick={onDismiss}>{t(language, "cancel")}</Button>
            {proposal?.canInstall && (
              <Button kind="primary" onClick={onInstall}>
                {t(language, "packageInstallAll")}
              </Button>
            )}
          </>
        )
      }
    >
      {preparation && (
        <p role="status">{t(language, "packagePreparingDetail")}</p>
      )}
      {(installation || proposal) && packages.length > 0 && (
        <>
          <p>{t(language, "packageList")}</p>
          <ul className="package-list">
            {packages.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
        </>
      )}
      {installation ? (
        <>
          <p role="status" aria-live="polite">
            {t(language, "packageInstallProgress")} {installation.packageIndex}/
            {installation.packageCount}
            {installation.packageIndex > 0 &&
              `: ${installation.packages[installation.packageIndex - 1] ?? ""}`}
          </p>
          <pre className="package-install-log" role="log">
            {installation.log || t(language, "loading")}
          </pre>
          {installation.truncated && (
            <Notice kind="warning">
              {t(language, "packageInstallLogTruncated")}
            </Notice>
          )}
        </>
      ) : proposal ? (
        <>
          {proposal.priorInstallError && (
            <Notice kind="warning">
              {t(language, proposal.priorInstallError === "canceled"
                ? "packageInstallCanceled" : "packageInstallFailed")}
            </Notice>
          )}
          {proposal.unresolvedFiles.length > 0 && (
            <Notice kind="warning">
              {t(language, "packageUnresolved")}: {proposal.unresolvedFiles.join(", ")}
            </Notice>
          )}
          {proposal.dynamicReferencesSkipped && (
            <Notice kind="warning">
              {t(language, "packageDynamicReferences")}
            </Notice>
          )}
          {(!proposal.canInstall ||
            proposal.unresolvedFiles.length > 0 ||
            proposal.priorInstallError === "failed") &&
            proposal.manualInstruction && (
              <Notice kind="warning">{proposal.manualInstruction}</Notice>
            )}
          {proposal.installLog && (
            <pre className="package-install-log" role="log">
              {proposal.installLog}
            </pre>
          )}
          {proposal.installTruncated && (
            <Notice kind="warning">
              {t(language, "packageInstallLogTruncated")}
            </Notice>
          )}
        </>
      ) : null}
    </Dialog>
  );
}
