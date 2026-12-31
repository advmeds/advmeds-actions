# advmeds-actions

Monorepo for custom GitHub Actions

## Actions

- [pr-review-stats](./actions/pr-review-stats) - 取得 PR 的 Reviewer 數量與審核狀態

## Reusable Workflows

前端 repo 共用的 CI 流程，以 `workflow_call` 提供。各 repo 只要把 [`callers/`](./callers) 裡對應的檔案複製到自己的 `.github/workflows/` 即可，檔名照 `callers/` 內的命名。

| Workflow | Caller 範本 | 用途 |
| --- | --- | --- |
| [`fe-lint-test.yml`](./.github/workflows/fe-lint-test.yml) | [`callers/lint-test.yml`](./callers/lint-test.yml) | PR 全員 approve 或貼上 `run-tests` label 後，跑 lint、type check 與測試 |
| [`assign-reviewers.yml`](./.github/workflows/assign-reviewers.yml) | [`callers/assign-reviewers.yml`](./callers/assign-reviewers.yml) | 依 PR 大小從 team 成員中挑選並指派 reviewer |
| [`release-please.yml`](./.github/workflows/release-please.yml) | [`callers/release-please.yml`](./callers/release-please.yml) | 執行 release-please |

### 共通需求

- Organization secret `PERSONAL_ACCESS_TOKEN`：caller 以 `secrets: inherit` 傳入。
- 版本：caller 一律 pin `@v1`，例如 `uses: advmeds/advmeds-actions/.github/workflows/fe-lint-test.yml@v1`。
- 權限：被呼叫的 workflow 拿不到比 caller 更多的權限，所以 caller 範本裡的 `permissions:` 不要刪。

### fe-lint-test

沒有 inputs，要跑哪些檢查完全由 repo 自己的 `package.json` 與 `node_modules/.bin` 決定。每次執行的 job summary 會列出每項檢查是 passed、failed 還是 skipped（含跳過原因）。

`package.json` 慣例：

| 項目 | 用途 |
| --- | --- |
| `engines.node` | Node 版本（`actions/setup-node` 的 `node-version-file: package.json`） |
| `packageManager` | pnpm 版本（`pnpm/action-setup`），例如 `pnpm@12.23.0`；pnpm 10 也支援 |
| `scripts.type-check` | 有這個 script 且有 JS／TS／Vue 檔變更時執行 |
| `scripts.test:unit` | 有這個 script 就執行 |
| `scripts.ci:extra` | 有這個 script 就執行；repo 專屬的檢查（Vite build、NX lint 等）放這裡 |

依賴 GitHub Packages 私有套件（例如 `@advmeds/mcore_frontend`）時，安裝步驟用 caller 的 `GITHUB_TOKEN` 認證，需要兩項設定：

- caller 的 `permissions:` 加上 `packages: read`（`lint-test` job 沿用 caller 的權限）。
- 到套件頁的 **Package settings → Manage Actions access** 把 caller repo 加進去（Read 即可），否則安裝會回 401 或 403。

Lint 工具只檢查 PR 相對於 base branch 有變更的檔案，而且只有在 `node_modules/.bin` 找得到該工具時才執行：

| Binary | 檢查的副檔名 |
| --- | --- |
| `eslint` | `vue` `js` `jsx` `cjs` `mjs` `ts` `tsx` `cts` `mts` |
| `prettier`（`--check`） | 同上 |
| `stylelint` | `vue` `css` `scss` `sass` `less` |

Labels：

- `run-tests`：貼上後不等 approve 直接執行；每次執行結束都會移除。
- `✅state: waiting update`：檢查開始時移除，所有檢查通過後才加回。

### assign-reviewers

| Input | 預設值 | 說明 |
| --- | --- | --- |
| `team` | `f2e` | 可被指派為 reviewer 的 team slug |
| `passed-probation-team` | `f2e_passed_probation` | 已通過試用期成員的 team slug |
| `senior-team` | `f2e_senior` | 資深成員的 team slug |
| `exclude-paths` | 無 | 計算變更行數與檔案數時，除了內建清單外要再排除的路徑，一行一個 git pathspec |
| `dry-run` | `false` | 只在 log 印出挑選結果，不實際指派 |

Organization 取自呼叫端 repo 的 owner。PR 作者與 `CODEOWNERS` 中符合變更檔案的個人帳號不會被選到。

人數依變更行數與檔案數決定，由上而下第一個符合的生效：

| 變更行數 | 變更檔案數 | Reviewer 總人數 |
| --- | --- | --- |
| ≤ 50 | ≤ 3 | 1 |
| ≤ 500 | 不限 | 2 |
| 其他 | | 3 |

總人數包含 GitHub 依 `CODEOWNERS` 自動指派的人（作者本人除外），workflow 只補足差額，且不會超過可指派的人數。例如 `CODEOWNERS` 是 `* @alice` 時，別人開的小 PR 只由 alice review，不會再指派其他人。

總人數 2 人以上時至少包含一位已通過試用期的成員，3 人以上時至少再包含一位資深成員，code owner 符合資格也算；其餘名額隨機挑選。

以下檔案不論在哪一層目錄，都不計入變更行數與檔案數：

- `pnpm-lock.yaml`、`package-lock.json`、`yarn.lock`
- `CHANGELOG.md`、`.release-please-manifest.json`
- `swaggerTypescriptApi/`、`mCoreUI/`、`aiDocloop/` 底下的檔案

`exclude-paths` 會加在這份清單之後，不會取代它。其中 `*/foo/**` 不會比對到 repo 根目錄的 `foo/`，要排除根目錄請寫 `foo/**`。

覆寫 input 的寫法：

```yaml
jobs:
  assign-reviewers:
    permissions:
      contents: read
    uses: advmeds/advmeds-actions/.github/workflows/assign-reviewers.yml@v1
    with:
      team: backend
      exclude-paths: |
        */generated/**
        docs/**
    secrets: inherit
```

### release-please

| Input | 必填 | 說明 |
| --- | --- | --- |
| `target-branch` | 是 | release-please 要追蹤並開 release PR 的分支 |

設定檔路徑固定為 `.github/release-please-config.json` 與 `.github/.release-please-manifest.json`。

## 發版

1. Feature 分支發 PR 到 `release`。合併後 [`release.yml`](./.github/workflows/release.yml) 執行 release-please，在 `release` 上開或更新 release PR。`feat` 升 minor、`fix` 升 patch，其他 type 不會觸發發版。
2. 合併 release PR 後，在 `release` 上建立 `vX.Y.Z` tag 與 GitHub Release。
3. 發 PR 把 `release` 合併進 `main`（用 merge commit，不要 squash）。合併後 [`update-major-tag.yml`](./.github/workflows/update-major-tag.yml) 會把 `v<major>` tag（例如 `v1`）移到 `main` 的最新 commit，caller 下次執行就會用到新版。

`main` 上的版本還沒在 `release` 發佈時不會移動 tag。不要手動移動 `v1`。

## Development

This project uses pnpm workspaces for monorepo management.

### Setup

```bash
pnpm install
```

### Build

```bash
# Build all actions
pnpm build

# Build specific action
cd actions/pr-review-stats
pnpm build
```

### Test

```bash
pnpm test
```

測試會從 `assign-reviewers.yml` 取出挑選 reviewer 的 `run:` 區塊直接執行，本機需要有 `bash`、`jq` 與 `shuf`（Windows 請在 Git Bash 下執行）。
