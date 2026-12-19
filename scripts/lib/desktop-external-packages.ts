import type { RiparianEdition } from "@t3tools/shared/riparianEdition";

/** Keep bundler externals aligned with the staged production dependency list. */
const DESKTOP_RUNTIME_EXTERNAL_PREFIXES = [
  "@napi-rs/keyring",
  "@crowecawcaw/xa11y",
  "@clerk/electron-passkeys",
  "electron-webauthn",
  "ffi-rs",
  "koffi",
  "@koromix/",
  "@yuuang/",
  // Playwright reads its runtime bundle/driver from disk; inlining cannot replace those files.
  "playwright-core",
] as const;

/** Cloud-only runtime packages an On-Prem build never bundles or stages. */
const CLOUD_ONLY_DESKTOP_PACKAGE_PREFIXES = ["@clerk/"] as const;

export const isCloudOnlyDesktopPackage = (id: string) =>
  CLOUD_ONLY_DESKTOP_PACKAGE_PREFIXES.some((prefix) => id.startsWith(prefix));

export function isDesktopRuntimeExternalDependency(
  id: string,
  edition: RiparianEdition = "cloud",
): boolean {
  if (edition === "onprem" && isCloudOnlyDesktopPackage(id)) return false;
  return DESKTOP_RUNTIME_EXTERNAL_PREFIXES.some((prefix) => id.startsWith(prefix));
}

export function selectDesktopRuntimeExternalDependencies(
  dependencies: Readonly<Record<string, string>>,
  edition: RiparianEdition = "cloud",
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(dependencies).filter(([name]) =>
      isDesktopRuntimeExternalDependency(name, edition),
    ),
  );
}
