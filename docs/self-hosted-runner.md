# Self-hosted CI runner

The public snapshot runs CI on GitHub-hosted machines, including for pull requests from forks.
The private development repository’s `Source checks` workflow (`.github/workflows/ci.yml`) targets a repository-scoped self-hosted Linux runner labeled:

```yaml
runs-on: [self-hosted, linux, meshrooms-ci]
```

This guide covers how to provision a compatible runner, which Ubuntu 24.04 packages it needs, and what isolation rules the workflow assumes.

## Isolation and trust model

CI executes repository test suites, compilers, and headless browsers, so the runner must be isolated from production infrastructure and private networks:

- **Dedicated unprivileged environment:** run the GitHub Actions runner agent inside a dedicated unprivileged Linux container or virtual machine (x86_64, Ubuntu 24.04 LTS; 8 vCPUs and 24 GiB RAM recommended for parallel source tests and Playwright workers).
- **Public egress only:** block outbound traffic to private and special ranges (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, link-local, and IPv6 ULA/link-local) at the host firewall or container network policy. The runner needs outbound HTTPS to GitHub, npm, bun.sh, and Playwright's CDN only.
- **No root, sudo, or container socket:** the runner account has no `sudo` rule, no Linux capabilities, and no access to a Docker or containerd socket. System libraries are installed once by the operator when building or updating the runner image, never via `apt-get` inside a workflow job.
- **Same-repository pull requests only:** keep the repository's **Settings → Actions → General → Fork pull request workflows** setting off (the default for a private repository), so a pull request from a fork never starts a workflow at all. That setting is the boundary: a pull request's workflow file comes from the pull request itself, so a fork could edit any check written in it. `.github/workflows/ci.yml` adds defense in depth for honest forks: it never uses `pull_request_target`, sets `permissions: contents: read` and `persist-credentials: false`, guards every self-hosted job with `github.event.pull_request.head.repo.full_name == github.repository`, and its `ci-ok` gate fails a fork's run on a hosted runner, so a run whose jobs were all skipped never reads as green.
- **Persistent workspace hygiene:** a non-ephemeral runner reuses its `_work` directory between jobs. Every `actions/checkout` step passes `clean: true` to wipe untracked and ignored build outputs before starting, temporary binaries (such as pinned `gitleaks`) install into `$RUNNER_TEMP` (cleared automatically after each job), and user-space toolchains install into the runner account's home (`~/.bun`, `~/.cache/ms-playwright`, `_tool/node`). `oven-sh/setup-bun` runs with `no-cache: true` so it never restores an Actions cache archive recorded with another runner's paths.

## System packages (Ubuntu 24.04 LTS x86_64)

Install all system packages as root when provisioning the container or VM, before starting the unprivileged runner service.

### Base build and lint tools

```sh
apt-get update && apt-get install -y --no-install-recommends \
  build-essential \
  ca-certificates \
  curl \
  git \
  jq \
  libssl-dev \
  pkg-config \
  shellcheck \
  tar \
  unzip \
  xz-utils \
  zstd
```

### Playwright Chromium and Xvfb (33 packages)

Playwright downloads the Chromium binary into `~/.cache/ms-playwright` via `bunx playwright install chromium` (without `--with-deps`). Preinstall the exact Ubuntu 24.04 (`ubuntu24.04-x64`) runtime libraries, fonts, and `xvfb` it expects:

```sh
apt-get update && apt-get install -y --no-install-recommends \
  fonts-freefont-ttf \
  fonts-ipafont-gothic \
  fonts-liberation \
  fonts-noto-color-emoji \
  fonts-tlwg-loma-otf \
  fonts-unifont \
  fonts-wqy-zenhei \
  libasound2t64 \
  libatk-bridge2.0-0t64 \
  libatk1.0-0t64 \
  libatspi2.0-0t64 \
  libcairo2 \
  libcups2t64 \
  libdbus-1-3 \
  libdrm2 \
  libfontconfig1 \
  libfreetype6 \
  libgbm1 \
  libglib2.0-0t64 \
  libnspr4 \
  libnss3 \
  libpango-1.0-0 \
  libx11-6 \
  libxcb1 \
  libxcomposite1 \
  libxdamage1 \
  libxext6 \
  libxfixes3 \
  libxkbcommon0 \
  libxrandr2 \
  xfonts-cyrillic \
  xfonts-scalable \
  xvfb
```

### Jobs that do not run here

The Linux `desktop` job (the Tauri debug app and its D-Bus/Xvfb smokes) runs on a hosted `ubuntu-latest` runner, where
it installs WebKitGTK and the app's other system libraries with `apt-get`; the self-hosted runner needs none of them. The
Windows source suite and installer build run on hosted Windows.

Bun, Node.js 24 and Chromium itself do not need system packages: the workflow installs and reuses them in the unprivileged runner user's home and `_tool` directory.

## Registering the runner

1. Create an unprivileged user (`runner`) with no `sudo` access and install the official GitHub Actions runner release (`linux-x64`) under `/home/runner/actions-runner`.
2. In the repository's **Settings → Actions → Runners**, generate a short-lived registration token and configure the runner with the `meshrooms-ci` custom label:

   ```sh
   su - runner -c 'cd ~/actions-runner && ./config.sh \
     --url https://github.com/<owner>/<repo> \
     --token <registration-token> \
     --labels meshrooms-ci \
     --unattended'
   ```

   GitHub adds the read-only `self-hosted`, `Linux`, and `X64` labels automatically alongside `meshrooms-ci`.
3. Run the agent under `systemd` as `User=runner` with `NoNewPrivileges=true` and `LimitNOFILE=65536` (or higher), and enable it so it reconnects across restarts. Adding more runners with the same `meshrooms-ci` label scales the parallel fast-lane jobs and the four Playwright shards horizontally without workflow changes.
