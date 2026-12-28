import { DEFAULT_RIPARIAN_CLOUD } from "./riparianCloud.ts";

export const APP_BRAND_NAME = "RA Code";
export const CONNECT_BRAND_NAME = "RA Connect";
// Riparian has no linked Chat subscription service.
export const CHAT_SUBSCRIPTIONS_ENABLED = false;

export const RIPARIAN_PRIVACY_POLICY_URL = "https://riparian.ai/privacy";
export const RIPARIAN_TERMS_URL = "https://riparian.ai/terms";
export const RIPARIAN_MOBILE_APP_URL = "https://riparian.ai";
export const RIPARIAN_SUPPORT_URL = "https://riparian.ai/#contact";
export const RIPARIAN_DEFAULT_INSTALL_BASE_URL = DEFAULT_RIPARIAN_CLOUD.installBaseUrl;
export const RIPARIAN_RELEASE_REPOSITORY = "RiparianAi/racode";
export const RIPARIAN_REPO_URL = `https://github.com/${RIPARIAN_RELEASE_REPOSITORY}`;
export const RIPARIAN_RELEASES_URL = `${RIPARIAN_REPO_URL}/releases`;

// Localized rules cover the inflected T3 product phrases in the committed web/desktop catalogs.
const BRAND_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bT3 Code(s)?\b/g, "RA Code$1"],
  [/\bT3-Code\b/g, "RA-Code"],
  [/\bT3 Connect\b/g, "RA Connect"],
  [/\bT3-Connect\b/g, "RA-Connect"],
  [/\bT3 ([Aa]ccount)\b/g, "RA $1"],
  [
    /\bT3 (?=process(?:es)?\b|system footprint\b|operations\b|threads?\b|relay\b|client\b|session\b|could not\b)/g,
    "RA Code ",
  ],
  [/\bT3(?=['’]s browser\b)/g, "RA Code"],
  [/\b(Open|Start|Restart) T3(?! (?:Code|Connect|Chat|Account)\b)\b/g, "$1 RA Code"],
  [/\bT3-Account\b/g, "RA-Account"],
  [/\bT3 App\b/g, "RA App"],
  [/\bT3 Tools(?:\s+Inc\.)?\b/g, "RiparianAi"],
  [/\bT3 team\b/g, "Riparian team"],
  [/\bT3 tool\b/g, "Riparian tool"],
  [/\bT3 home\b/g, "RA Code home"],
  [/\bT3 ([Ss])erver\b/g, "RA Code $1erver"],
  [/\bT3 ([Dd])esktop\b/g, "RA Code $1esktop"],
  [/\bT3-(Team|Tool)\b/g, "Riparian-$1"],
  [/\bT3-(Home|Server)/g, "RA-Code-$1"],
  [/\bT3-(teamet|verktyg)/g, "Riparian-$1"],
  [/\bT3-(hemkatalog|hemmappen|server|skrivbordsapp)/g, "RA Code-$1"],
  [/\b(equipo|herramienta) de T3\b/g, "$1 de Riparian"],
  [/\b(inicio|directorio|servidor) de T3\b/g, "$1 de RA Code"],
  [/\b(directorio|servidor) T3\b/g, "$1 de RA Code"],
  [/\bT3 para (escritorio|desktop)\b/g, "RA Code para $1"],
  [/(équipe|outil) T3\b/g, "$1 Riparian"],
  [/\b(répertoire|home|serveur) T3\b/g, "$1 RA Code"],
  [/\b(equipe|ferramenta) do T3\b/g, "$1 da Riparian"],
  [/\b(pasta) T3\b/g, "$1 do RA Code"],
  [/(zespołu|zespołowi|narzędzie) T3\b/g, "$1 Riparian"],
  [/(domowego|domowym|domowy|[Ss]erwer|serwera) T3\b/g, "$1 RA Code"],
  [/\bT3 na komputerze\b/g, "RA Code na komputerze"],
  [/(команды|команде|инструмента) T3\b/g, "$1 Riparian"],
  [/(папке|папку|папки|каталог|каталогом|[Сс]ервер|сервера|десктопный) T3\b/g, "$1 RA Code"],
  [/\bT3 (チーム|ツール|팀|도구|团队|工具)/g, "Riparian $1"],
  [/\bT3 (ホーム|サーバー|デスクトップ|홈|서버|데스크톱|主目录|服务器|桌面版)/g, "RA Code $1"],
];

export function rebrandCustomerText(text: string): string {
  if (text === "T3") return "RA";
  if (text === "t3") return "racode";
  if (!text.includes("T3") && !text.includes("`t3") && !text.includes("npx t3")) return text;
  let result = text
    .replaceAll("`npx t3@latest`", "`racode`")
    .replaceAll("`t3`", "`racode`")
    .replace(/`t3 (?=connect\b|serve\b|up\b|pair\b|update\b|service\b)/g, "`racode ");
  for (const [pattern, replacement] of BRAND_REPLACEMENTS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function rebrandTranslationCatalog<T>(value: T): T {
  if (typeof value === "string") {
    return rebrandCustomerText(value) as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = rebrandTranslationCatalog(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? mapped : value) as T;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const next = rebrandTranslationCatalog(entry);
      if (next !== entry) changed = true;
      out[key] = next;
    }
    return (changed ? out : value) as T;
  }
  return value;
}

const wrappedTranslators = new WeakMap<Function, Function>();

export function wrapStringTranslator<F extends Function>(fn: F): F {
  if (typeof fn !== "function") return fn;
  const existing = wrappedTranslators.get(fn);
  if (existing !== undefined) return existing as F;
  const wrapped = ((...args: ReadonlyArray<unknown>) => {
    const result: unknown = fn.apply(undefined, args);
    return typeof result === "string" ? rebrandCustomerText(result) : result;
  }) as unknown as F;
  wrappedTranslators.set(fn, wrapped);
  return wrapped;
}
