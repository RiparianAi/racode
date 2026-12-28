import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/**
 * Dev mode outputs ESM for HMR, which leaves `import.meta.env` in the bundle, and Hermes cannot
 * parse it. Release builds strip it on their own.
 */
export default function stripImportMetaEnv(context: { readonly mode: string }) {
  const env = loadRepoEnv();
  return {
    name: "t3-strip-import-meta-env",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: {
            ...options.transform?.define,
            ...(context.mode === "development" ? { "import.meta.env": "undefined" } : {}),
            __T3CODE_BUILD_HOSTED_APP_URL__: JSON.stringify(
              env.T3CODE_HOSTED_APP_URL ?? "t3nitro://",
            ),
            __T3CODE_BUILD_RELAY_URL__: JSON.stringify(env.T3CODE_RELAY_URL ?? ""),
            __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: JSON.stringify(
              env.T3CODE_CLERK_PUBLISHABLE_KEY ?? "",
            ),
            __T3CODE_BUILD_CLERK_JWT_TEMPLATE__: JSON.stringify(
              env.T3CODE_CLERK_JWT_TEMPLATE ?? "t3-relay",
            ),
          },
        },
      };
    },
  };
}
