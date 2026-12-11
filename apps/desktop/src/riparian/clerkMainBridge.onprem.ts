/** On-Prem builds carry no Clerk code; the desktop never creates a Clerk bridge there. */
export function createDesktopClerkBridge(_input: {
  readonly tokenDirectory: string;
  readonly scheme: string;
  readonly host: string;
}): { readonly cleanup: () => void } {
  throw new Error("RA Code On-Prem has no Clerk bridge.");
}
