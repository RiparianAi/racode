import type { SourceControlRepositorySummary } from "@t3tools/contracts/sourceControl";
import type { ReactNode } from "react";

/** Rows of the Add project repository step for a host that lists its repositories. */
const REPOSITORY_PICKER_ITEM_PREFIX = "repository-picker:";

function isRepositoryPickerItem(value: string | null): boolean {
  return value?.startsWith(REPOSITORY_PICKER_ITEM_PREFIX) ?? false;
}

/** The listed repositories whose name or description holds every word of the query. */
export function filterListedRepositories(
  repositories: ReadonlyArray<SourceControlRepositorySummary>,
  query: string,
): ReadonlyArray<SourceControlRepositorySummary> {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return repositories;
  return repositories.filter((repository) => {
    const text = `${repository.nameWithOwner} ${repository.description ?? ""}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** A listed repository's row, without the action the palette gives it. */
export function repositoryPickerItem(repository: SourceControlRepositorySummary, icon: ReactNode) {
  return {
    kind: "action" as const,
    value: `${REPOSITORY_PICKER_ITEM_PREFIX}${repository.nameWithOwner}`,
    searchTerms: [repository.nameWithOwner],
    title: repository.nameWithOwner,
    ...(repository.description ? { description: repository.description } : {}),
    icon,
    keepOpen: true,
  };
}

/**
 * Whether Enter in the repository step looks up what was typed. Not while an IME composition is
 * being confirmed, and not when a listed repository is highlighted: the palette runs that row.
 */
export function submitsRepositoryLookup(input: {
  readonly key: string;
  readonly isComposing: boolean;
  readonly keyCode: number;
  readonly highlightedItemValue: string | null;
}): boolean {
  return (
    input.key === "Enter" &&
    !input.isComposing &&
    input.keyCode !== 229 &&
    !isRepositoryPickerItem(input.highlightedItemValue)
  );
}
