import electron from "electron";
import { build } from "esbuild";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const parent = path.resolve(tmpdir());
const directoryPrefix = "pinhao-ui-";
async function main() {
  const { app, BrowserWindow } = electron;
  const directory = process.env.PINHAO_UI_TEST_DIR;
  if (!directory) throw new Error("Run this check through npm run test:ui");
  app.setPath("userData", path.join(directory, "profile"));
  let window;
  let code = 1;
  try {
    const availableSuites = [
      { fixture: "workbench-races", run: "runEditorChecks" },
      { fixture: "onboarding", run: "runOnboardingChecks" },
      { fixture: "theme", run: "runThemeChecks" },
      { fixture: "settings-feedback", run: "runSettingsFeedbackChecks" },
      { fixture: "assist-controls", run: "runAssistControlsChecks" },
    ];
    const selectedSuite = process.env.PINHAO_UI_TEST_SUITE;
    const suites = selectedSuite ? availableSuites.filter(suite => suite.fixture === selectedSuite) : availableSuites;
    if (!suites.length) throw new Error(`Unknown UI test suite: ${selectedSuite}`);
    if (selectedSuite) console.log(`UI suites skipped: PINHAO_UI_TEST_SUITE selects ${selectedSuite} only.`);
    await build({
      entryPoints: suites.map(({ fixture }) => path.join(root, `apps/desktop/electron/tests/fixtures/${fixture}.tsx`)),
      outdir: directory,
      bundle: true,
      format: "esm",
      platform: "browser",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
    });
    for (const { fixture } of suites) {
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
      const suiteResults = await window.webContents.executeJavaScript(`window.${run}()`);
      if (!suiteResults.length) throw new Error(`UI suite returned no checks: ${fixture}`);
      const passed = suiteResults.filter(result => result.passed).length;
      console.log(`UI suite results: ${fixture} ${passed} passed, ${suiteResults.length - passed} failed`);
      results.push(...suiteResults);
    }
    code = results.every((result) => result.passed) ? 0 : 1;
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
  const directory = await mkdtemp(path.join(parent, directoryPrefix));
  try {
    const result = spawnSync(electron, [fileURLToPath(import.meta.url)], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      env: { ...process.env, PINHAO_UI_TEST_DIR: directory },
    });
    process.stdout.write(result.stdout || "");
    process.stderr.write(result.stderr || "");
    const line = result.stdout
      ?.split(/\r?\n/)
      .find((value) => value.startsWith('{"uiRegression":'));
    const passed =
      line && JSON.parse(line).uiRegression.every((item) => item.passed);
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status === 0 && passed ? 0 : 1;
  } finally {
    // Profile handles are released only after the Electron child has exited.
    if (
      path.dirname(directory) !== parent ||
      !path.basename(directory).startsWith(directoryPrefix)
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
