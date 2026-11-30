import { execFile as execFileCallback } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

/**
 * Seals unsigned macOS `.app` bundles with an ad-hoc signature so `electron-builder`
 * resource copies (`extraResources` / icon) never leave a broken `code has no resources` seal.
 */
export default async function afterPack(context, options = {}) {
  const hostPlatform = options.hostPlatform ?? process.platform;
  const env = options.env ?? process.env;
  const execCodesign =
    options.execCodesign ??
    (async (appPath) => {
      await execFile("codesign", ["--force", "--deep", "--sign", "-", appPath]);
    });

  if (context?.electronPlatformName !== "darwin" || hostPlatform !== "darwin") {
    return { signedAdhoc: false };
  }
  if (env.CSC_LINK || env.CSC_NAME) {
    return { signedAdhoc: false };
  }

  const productFilename = context.packager?.appInfo?.productFilename || "Kiln";
  const appPath = path.join(context.appOutDir, `${productFilename}.app`);
  await execCodesign(appPath);
  return { signedAdhoc: true, appPath };
}
