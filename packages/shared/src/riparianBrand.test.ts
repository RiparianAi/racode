import { describe, expect, it } from "vite-plus/test";

import { rebrandCustomerText, rebrandTranslationCatalog } from "./riparianBrand.ts";

describe("riparianBrand", () => {
  it("rebrands customer-facing T3 product names to RA while preserving environment variables", () => {
    expect(rebrandCustomerText("Start T3 Code on your computer.")).toBe(
      "Start RA Code on your computer.",
    );
    expect(rebrandCustomerText("Sign in to T3 Connect via T3 Account.")).toBe(
      "Sign in to RA Connect via RA Account.",
    );
    expect(rebrandCustomerText("Der T3-Connect-Tunnel wurde entfernt.")).toBe(
      "Der RA-Connect-Tunnel wurde entfernt.",
    );
    expect(rebrandCustomerText("T3 Tools’ liability is limited.")).toBe(
      "RiparianAi’ liability is limited.",
    );
    expect(rebrandCustomerText("Run `t3 connect` with T3CODE_RELAY_URL set.")).toBe(
      "Run `racode connect` with T3CODE_RELAY_URL set.",
    );
  });

  it("rebrands possessive, hyphenated and team/tool/home/server/desktop phrases", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["T3", "RA"],
      ["T3 system footprint", "RA Code system footprint"],
      ["Open T3 to refresh", "Open RA Code to refresh"],
      ["T3 Chat, T3CODE_HOME and t3://app", "T3 Chat, T3CODE_HOME and t3://app"],
      ["T3 Code's logs", "RA Code's logs"],
      ["Agenten läser T3 Codes loggar", "Agenten läser RA Codes loggar"],
      ["Aktualisiere den T3-Code-Server.", "Aktualisiere den RA-Code-Server."],
      ["Feedback for the T3 team", "Feedback for the Riparian team"],
      ["such as a T3 tool that failed.", "such as a Riparian tool that failed."],
      ["Leave empty to use the T3 home folder.", "Leave empty to use the RA Code home folder."],
      ["Restart the T3 server on", "Restart the RA Code server on"],
      ["not a child of the T3 Server.", "not a child of the RA Code Server."],
      ["Use T3 desktop for automatic", "Use RA Code desktop for automatic"],
      ["Feedback für das T3-Team", "Feedback für das Riparian-Team"],
      ["ein fehlgeschlagenes T3-Tool.", "ein fehlgeschlagenes Riparian-Tool."],
      ["im T3-Home-Ordner des T3-Servers", "im RA-Code-Home-Ordner des RA-Code-Servers"],
      ["Återkoppling till T3-teamet", "Återkoppling till Riparian-teamet"],
      ["ett T3-verktyg som misslyckas", "ett Riparian-verktyg som misslyckas"],
      ["den här T3-hemkatalogen", "den här RA Code-hemkatalogen"],
      ["i T3-hemmappen", "i RA Code-hemmappen"],
      [
        "Starta om T3-servern, T3-serverns rotprocess",
        "Starta om RA Code-servern, RA Code-serverns rotprocess",
      ],
      ["Använd T3-skrivbordsappen", "Använd RA Code-skrivbordsappen"],
      ["Comentarios para el equipo de T3", "Comentarios para el equipo de Riparian"],
      ["una herramienta de T3 que falla.", "una herramienta de Riparian que falla."],
      ["la carpeta de inicio de T3.", "la carpeta de inicio de RA Code."],
      ["el directorio T3 de este servidor", "el directorio de RA Code de este servidor"],
      ["Reinicia el servidor T3 en", "Reinicia el servidor de RA Code en"],
      ["Retour pour l'équipe T3", "Retour pour l'équipe Riparian"],
      ["comme un outil T3 qui échoue.", "comme un outil Riparian qui échoue."],
      ["du répertoire T3 de ce serveur", "du répertoire RA Code de ce serveur"],
      ["Ce home T3 n’est pas disponible", "Ce home RA Code n’est pas disponible"],
      ["Feedback para a equipe do T3", "Feedback para a equipe da Riparian"],
      ["uma ferramenta do T3 que falhou.", "uma ferramenta da Riparian que falhou."],
      ["da pasta T3 deste servidor", "da pasta do RA Code deste servidor"],
      ["Opinia dla zespołu T3", "Opinia dla zespołu Riparian"],
      ["wysłać ten raport zespołowi T3?", "wysłać ten raport zespołowi Riparian?"],
      ["na przykład narzędzie T3", "na przykład narzędzie Riparian"],
      [
        "katalogu domowego T3, katalogiem domowym T3",
        "katalogu domowego RA Code, katalogiem domowym RA Code",
      ],
      ["Обратная связь для команды T3", "Обратная связь для команды Riparian"],
      ["отправляют его команде T3.", "отправляют его команде Riparian."],
      ["о сбое инструмента T3.", "о сбое инструмента Riparian."],
      ["в домашней папке T3", "в домашней папке RA Code"],
      [
        "T3 チームへのフィードバック、T3 ツール、T3 ホーム",
        "Riparian チームへのフィードバック、Riparian ツール、RA Code ホーム",
      ],
      [
        "T3 팀에 보내는 피드백, T3 도구, T3 홈",
        "Riparian 팀에 보내는 피드백, Riparian 도구, RA Code 홈",
      ],
      [
        "给 T3 团队的反馈，T3 工具，T3 主目录",
        "给 Riparian 团队的反馈，Riparian 工具，RA Code 主目录",
      ],
    ];
    for (const [input, expected] of cases) {
      expect(rebrandCustomerText(input)).toBe(expected);
    }
  });

  it("preserves T3 Chat, T3CODE_* variables and t3.json in CLI instructions", () => {
    const preserved = "Link T3 Chat, run `t3 serve` with T3CODE_HOME and edit t3.json.";
    expect(rebrandCustomerText(preserved)).toBe(
      "Link T3 Chat, run `racode serve` with T3CODE_HOME and edit t3.json.",
    );
  });

  it("rebrands nested translation catalog entries without mutating unrelated branches", () => {
    const untouched = ["Hello", ["name"]];
    const catalog = {
      a: "Update T3 Code to continue.",
      b: ["Connected through ", ["product"], " in T3 Code"],
      c: untouched,
    };
    const result = rebrandTranslationCatalog(catalog);
    expect(result.a).toBe("Update RA Code to continue.");
    expect(result.b).toEqual(["Connected through ", ["product"], " in RA Code"]);
    expect(result.c).toBe(untouched);
  });
});
