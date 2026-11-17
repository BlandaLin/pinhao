import electron from "electron";
import { build } from "esbuild";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const parent = path.join(root, "local/ui-regression");
const availableSuites = [
  { fixture: "workbench-races", run: "runEditorChecks" },
  { fixture: "onboarding", run: "runOnboardingChecks" },
  { fixture: "theme", run: "runThemeChecks" },
  { fixture: "settings-feedback", run: "runSettingsFeedbackChecks" },
];
async function main() {
  const { app, BrowserWindow } = electron;
  const directory = process.env.PINHAO_UI_TEST_DIR;
  if (!directory) throw new Error("Run this check through npm run test:ui");
  app.setPath("userData", path.join(directory, "profile"));
  let window;
  let code = 1;
  try {
    const selectedSuite = process.env.PINHAO_UI_TEST_SUITE;
    const suites = selectedSuite ? availableSuites.filter(suite => suite.fixture === selectedSuite) : availableSuites;
    if (!suites.length) throw new Error(`Unknown UI test suite: ${selectedSuite}`);
    for (const { fixture } of suites) {
      await build({
        entryPoints: [
          path.join(root, `apps/desktop/electron/tests/fixtures/${fixture}.tsx`),
        ],
        outfile: path.join(directory, `${fixture}.js`),
        bundle: true,
        format: "esm",
        platform: "browser",
        jsx: "automatic",
        define: { "process.env.NODE_ENV": '"production"' },
      });
      await writeFile(
        path.join(directory, `${fixture}.html`),
        `<!doctype html><meta charset="utf-8">${fixture === "theme" ? '<link rel="stylesheet" href="./theme.css">' : ""}<script type="module" src="./${fixture}.js"></script>`,
      );
    }
    await app.whenReady();
    window = new BrowserWindow({
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const results = [];
    for (const { fixture, run } of suites) {
      console.log(`UI suite: ${fixture}`);
      // Separate documents keep each fixture's captured API mock isolated.
      await window.loadFile(path.join(directory, `${fixture}.html`));
      results.push(...await window.webContents.executeJavaScript(`window.${run}()`));
    }
    code = results.length > 0 && results.every((result) => result.passed === true) ? 0 : 1;
    console.log(JSON.stringify({ uiRegression: results }));
  } catch (error) {
    console.error(error);
  } finally {
    window?.destroy();
    app.exit(code);
  }
}
if (process.versions.electron) {
  void main().catch((error) => {
    console.error(error);
    electron.app.exit(1);
  });
} else
  void run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

async function run() {
  const selected = process.env.PINHAO_UI_TEST_SUITE;
  const suites = selected ? availableSuites.filter(suite => suite.fixture === selected) : availableSuites;
  if (!suites.length) throw new Error(`Unknown UI test suite: ${selected}`);
  const deadline = Date.now() + 120_000, results = [];
  for (const { fixture } of suites) {
    try { results.push(...await runSuite(fixture, deadline)); }
    catch (error) { results.push({ suite: fixture, name: `${fixture} launcher`, passed: false, error: String(error) }); }
  }
  console.log(JSON.stringify({ uiRegression: results }));
  process.exitCode = results.every(result => result.passed === true) ? 0 : 1;
}

async function runSuite(fixture, deadline) {
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, "editor-"));
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("UI regression exceeded its total deadline");
    const result = spawnSync(electron, [fileURLToPath(import.meta.url)], {
      encoding: "utf8",
      windowsHide: true,
      timeout: Math.min(30_000, remaining),
      env: { ...process.env, PINHAO_UI_TEST_DIR: directory, PINHAO_UI_TEST_SUITE: fixture },
    });
    const lines = (result.stdout || "").split(/\r?\n/);
    const records = lines.filter(value => value.startsWith('{"uiRegression":'));
    process.stdout.write(lines.filter(value => !value.startsWith('{"uiRegression":')).join("\n"));
    process.stderr.write(result.stderr || "");
    if (result.error) throw result.error;
    if (result.status !== 0 || records.length !== 1) throw new Error(`UI suite ${fixture} failed or returned no unique result`);
    const results = JSON.parse(records[0]).uiRegression;
    if (!Array.isArray(results) || !results.length || !results.every(item => item && typeof item.name === "string" && item.name.length > 0 && item.passed === true))
      throw new Error(`UI suite ${fixture} returned invalid or failing results`);
    return results.map(item => ({ ...item, suite: fixture }));
  } finally {
    // Profile handles are released only after the Electron child has exited.
    if (
      path.dirname(directory) !== parent ||
      !path.basename(directory).startsWith("editor-")
    )
      throw new Error("Unexpected test directory");
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
}
