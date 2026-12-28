import { RIPARIAN_CLOUD } from "@t3tools/shared/riparianCloud";

declare const __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: string;
declare const __T3CODE_BUILD_CLERK_JWT_TEMPLATE__: string;
declare const __T3CODE_BUILD_RELAY_URL__: string;

export const CLERK_PUBLISHABLE_KEY =
  typeof __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__ === "undefined"
    ? ""
    : __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__;
export const CLERK_RELAY_JWT_TEMPLATE =
  typeof __T3CODE_BUILD_CLERK_JWT_TEMPLATE__ === "undefined"
    ? "t3-relay"
    : __T3CODE_BUILD_CLERK_JWT_TEMPLATE__;
export const RELAY_URL =
  typeof __T3CODE_BUILD_RELAY_URL__ === "undefined"
    ? RIPARIAN_CLOUD.stage.relayUrl
    : __T3CODE_BUILD_RELAY_URL__;
