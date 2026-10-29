export type PreparedUpdate = {
  installed: boolean;
  readyToInstall?: boolean;
  token?: string;
};

export async function installWithFinalFlush(
  version: string,
  operations: {
    prepare: (version: string) => Promise<PreparedUpdate>;
    flush: () => Promise<boolean>;
    complete: (
      token: string,
      action: "install" | "cancel",
    ) => Promise<{ installed: boolean }>;
  },
): Promise<{ installed: boolean; blockedByUnsaved: boolean }> {
  let token: string | undefined;
  try {
    const prepared = await operations.prepare(version);
    token = prepared.token;
    if (!prepared.readyToInstall || !token)
      return { installed: prepared.installed, blockedByUnsaved: false };
    if (!(await operations.flush())) {
      await operations.complete(token, "cancel");
      token = undefined;
      return { installed: false, blockedByUnsaved: true };
    }
    const result = await operations.complete(token, "install");
    token = undefined;
    return { installed: result.installed, blockedByUnsaved: false };
  } catch (error) {
    if (token) await operations.complete(token, "cancel").catch(() => {});
    throw error;
  }
}
