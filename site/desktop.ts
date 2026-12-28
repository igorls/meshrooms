// Use the public repository's Windows CI steps. cmd handles && even in Windows PowerShell 5.1.
const source = "https://github.com/igorls/meshrooms";
const buildGuide = `${source}/blob/main/docs/desktop-shell.md#build`;
const script = "/desktop.ps1";
const command = `Invoke-RestMethod https://meshrooms.ai${script} | Invoke-Expression`;

const copy = {
  en: {
    platform: "Windows, macOS & Linux · Build from source",
    title: "Meshrooms Desktop",
    intro: "Meshrooms works in your browser by default with the @wormdb/meshrooms bridge. For the optional desktop tray app (background notifications and local agent management), build from public source on Windows, macOS, or Linux — prebuilt installers are not offered right now.",
    guide: "Check the build requirements",
    requirements: "Install Git, Bun 1.4.5, Node.js 24 (24.15 or later), and stable Rust. Follow the Tauri prerequisites for your OS (Windows: C++ Build Tools, Windows SDK, WebView2; macOS 13+ arm64: Xcode Command Line Tools; Linux: WebKitGTK 4.1 & AppIndicator dev packages).",
    setup: "Tauri prerequisites",
    allPlatforms: "Windows, macOS & Linux build guide",
    repo: "View source",
    run: "Windows x64 (PowerShell): open PowerShell in an empty folder. This command downloads and runs a script that installs dependencies and builds the installer.",
    review: "Review script",
    copy: "Copy command",
    copied: "Copied",
    manual: "Select the command and copy it manually.",
    finish: "PowerShell prints the installer path. Open the file to install Meshrooms. On macOS or Linux, follow the build guide on the left.",
  },
  pt: {
    platform: "Windows, macOS e Linux · Compilar do código-fonte",
    title: "Meshrooms Desktop",
    intro: "O Meshrooms funciona no navegador por padrão com o bridge @wormdb/meshrooms. Para o aplicativo desktop opcional (notificações em segundo plano e gestão local de agentes), compile a partir do código público no Windows, macOS ou Linux — instaladores prontos não são oferecidos no momento.",
    guide: "Confira os requisitos para compilar",
    requirements: "Instale o Git, o Bun 1.4.5, o Node.js 24 (a partir do 24.15) e o Rust estável. Siga os pré-requisitos do Tauri para seu sistema (Windows: C++ Build Tools, SDK do Windows e WebView2; macOS 13+ arm64: Xcode Command Line Tools; Linux: pacotes dev WebKitGTK 4.1 e AppIndicator).",
    setup: "Pré-requisitos do Tauri",
    allPlatforms: "Guia de compilação (Windows, macOS e Linux)",
    repo: "Ver código-fonte",
    run: "Windows x64 (PowerShell): abra o PowerShell em uma pasta vazia. O comando baixa e executa um script que instala as dependências e compila o instalador.",
    review: "Ver script",
    copy: "Copiar comando",
    copied: "Copiado",
    manual: "Selecione o comando e copie manualmente.",
    finish: "O PowerShell mostra o caminho do instalador. Abra o arquivo para instalar o Meshrooms. No macOS ou Linux, siga o guia de compilação ao lado.",
  },
};

export function desktop(lang: keyof typeof copy): string {
  const t = copy[lang];
  return `<section class="desktop" id="desktop" aria-labelledby="desktop-title">
      <div class="wrap desktop-grid">
        <div>
          <p class="desktop-platform">${t.platform}</p>
          <h2 id="desktop-title">${t.title}</h2>
          <p>${t.intro}</p>
          <details>
            <summary>${t.guide}</summary>
            <p>${t.requirements} <a href="https://v2.tauri.app/start/prerequisites/">${t.setup}</a></p>
          </details>
          <p><a href="${buildGuide}">${t.allPlatforms} <span aria-hidden="true">↗</span></a> · <a href="${source}">${t.repo} <span aria-hidden="true">↗</span></a></p>
        </div>
        <div>
          <p>${t.run} <a href="${script}" target="_blank" rel="noreferrer">${t.review} <span aria-hidden="true">↗</span></a></p>
          <div class="desktop-terminal">
            <div class="desktop-bar">
              <strong><span aria-hidden="true">&gt;_</span> PowerShell</strong>
              <button type="button" data-build-copy data-copied="${t.copied}" data-manual="${t.manual}" hidden>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h1"/></svg>
                <span aria-live="polite">${t.copy}</span>
              </button>
            </div>
            <code data-build-command>${command}</code>
            <div class="desktop-feedback" role="status"></div>
          </div>
          <p class="desktop-output">${t.finish}</p>
        </div>
      </div>
    </section>`;
}
