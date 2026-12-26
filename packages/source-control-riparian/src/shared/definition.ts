import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  projectChangeRequestHost,
} from "@t3tools/source-control-core/shared/definition";

import { icon } from "./icon.ts";

export const RIPARIAN_KIND = SourceControlProviderKind.make("riparian");

/**
 * Riparian Cloud's git hosts. Repositories are served at `/<tenant>/<name>.git` on the API origin.
 * An On-Prem server's hostname is recognized by the server driver from the `ra` CLI's logins.
 */
export const RIPARIAN_CLOUD_HOSTS: ReadonlySet<string> = new Set([
  "app.riparian.ai",
  "app.riparianai.dev",
]);

export const definition = defineSourceControl({
  kind: RIPARIAN_KIND,
  label: "RiparianAi",
  pickerLabel: "RiparianAi",
  icon,
  searchKeywords: ["riparian", "riparianai", "ra"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "repo",
  publicHost: null,
  publishDescription: "Your RiparianAi workspace",
  publishHost: (signedInHost) => signedInHost ?? "RiparianAi",
  // The account is the verified tenant slug, which owns every repository; null until it is known.
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  defaultCloneTransport: "https",
  supportsRepositoryListing: true,
  changeRequestUrl: () => null,
  parseChangeRequestUrl: () => null,
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set(),
  checkoutCommand: () => null,
  authorProfileUrl: () => null,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: () => false,
  checkoutChangeRequestHost: () => null,
  recognizeRemote: ({ remoteUrl, host, hostname }) =>
    RIPARIAN_CLOUD_HOSTS.has(hostname)
      ? {
          kind: RIPARIAN_KIND,
          name: "RiparianAi",
          baseUrl: /^https?:/iu.test(remoteUrl) ? new URL(remoteUrl).origin : `https://${host}`,
        }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(
      projectChangeRequestHost(identity, RIPARIAN_KIND),
      identity,
      link,
    ),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, RIPARIAN_KIND), identity, link),
});
