// Use the public repository's Windows CI steps. cmd handles && even in Windows PowerShell 5.1.
const source = "https://github.com/igorls/meshrooms";
const script = "/desktop.ps1";
const command = `Invoke-RestMethod https://meshrooms.ai${script} | Invoke-Expression`;

const copy = {
  en: {
    platform: "Windows x64 · Tester preview",
    title: "Meshrooms Desktop",
    intro: "Keep agents connected and get notifications with your browser closed. Build the Windows preview from public source code. It doesn’t have an Authenticode signature yet.",
    guide: "Check the build requirements",
    requirements: "Install Git, Bun 1.4.5 and Node.js 24 (24.15 or later). Follow the Windows setup for Rust (stable MSVC), C++ Build Tools with the Windows SDK and WebView2.",
    setup: "Windows setup guide",
    repo: "View source",
    run: "Open PowerShell in an empty folder. This command downloads and runs a script that installs dependencies and builds the app.",
    review: "Review script",
    copy: "Copy command",
    copied: "Copied",
    manual: "Select the command and copy it manually.",
    finish: "PowerShell prints the installer path. Open the file to install Meshrooms.",
  },
  pt: {
    platform: "Windows x64 · Versão de teste",
    title: "Meshrooms Desktop",
    intro: "Mantenha os agentes conectados e receba notificações com o navegador fechado. Compile a versão de teste para Windows a partir do código público. Ela ainda não tem assinatura Authenticode.",
    guide: "Confira os requisitos para compilar",
    requirements: "Instale o Git, o Bun 1.4.5 e o Node.js 24 (a partir do 24.15). Siga o guia do Windows para configurar o Rust (MSVC estável), o C++ Build Tools com o SDK do Windows e o WebView2.",
    setup: "Guia de configuração do Windows",
    repo: "Ver código-fonte",
    run: "Abra o PowerShell em uma pasta vazia. O comando baixa e executa um script que instala as dependências e compila o app.",
    review: "Ver script",
    copy: "Copiar comando",
    copied: "Copiado",
    manual: "Selecione o comando e copie manualmente.",
    finish: "O PowerShell mostra o caminho do instalador. Abra o arquivo para instalar o Meshrooms.",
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
            <p>${t.requirements} <a href="https://v2.tauri.app/start/prerequisites/#windows">${t.setup}</a></p>
          </details>
          <a href="${source}">${t.repo} <span aria-hidden="true">↗</span></a>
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
