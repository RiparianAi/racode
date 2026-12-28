import { createElement } from "react";
import { rebrandCustomerText, wrapStringTranslator } from "@t3tools/shared/riparianBrand";
import * as UpstreamGT from "gt-react-native";

export * from "gt-react-native";

export function T(props: Parameters<typeof UpstreamGT.T>[0]) {
  const locale = UpstreamGT.useLocale();
  const defaultLocale = UpstreamGT.useDefaultLocale();
  const children = props.children;
  if (locale !== defaultLocale || typeof children !== "string") {
    return createElement(UpstreamGT.T, props);
  }
  return createElement(UpstreamGT.T, props, rebrandCustomerText(children));
}
Object.assign(T, { _gtt: (UpstreamGT.T as unknown as { readonly _gtt?: unknown })._gtt });

export function useGT(): ReturnType<typeof UpstreamGT.useGT> {
  return wrapStringTranslator(UpstreamGT.useGT());
}

export function useMessages(): ReturnType<typeof UpstreamGT.useMessages> {
  return wrapStringTranslator(UpstreamGT.useMessages());
}

export const getGT: typeof UpstreamGT.getGT = (async (
  ...args: Parameters<typeof UpstreamGT.getGT>
) => wrapStringTranslator(await UpstreamGT.getGT(...args))) as typeof UpstreamGT.getGT;

export const getMessages: typeof UpstreamGT.getMessages = (async (
  ...args: Parameters<typeof UpstreamGT.getMessages>
) => wrapStringTranslator(await UpstreamGT.getMessages(...args))) as typeof UpstreamGT.getMessages;

export const mSource: typeof UpstreamGT.mSource = wrapStringTranslator(UpstreamGT.mSource);
