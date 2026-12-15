import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { prepareInstallation } from "../../../scripts/manage-installation.mjs";

const sourceRoot = fileURLToPath(new URL("../../..", import.meta.url));
let directory: string | undefined;

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

async function fixture() {
  directory = await mkdtemp(join(tmpdir(), "agent-office-launch-"));
  const root = join(directory, "moved app with spaces");
  const data = join(directory, "persistent data");
  await mkdir(join(root, "apps", "server", "dist"), { recursive: true });
  await cp(join(sourceRoot, "scripts"), join(root, "scripts"), { recursive: true });
  await cp(join(sourceRoot, "apps", "server", "dist"), join(root, "apps", "server", "dist"), {
    recursive: true,
  });
  await cp(join(sourceRoot, "apps", "web", "dist"), join(root, "apps", "web", "dist"), {
    recursive: true,
  });
  await symlink(join(sourceRoot, "node_modules"), join(root, "node_modules"), "junction");
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No port assigned.");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  await writeFile(
    join(root, ".env.example"),
    `HOST=127.0.0.1\nPORT=${port}\nAGENT_PROVIDER=mock\nAGENT_OFFICE_HOOK_TOKEN=\nDATABASE_URL=file:./dev.db\n`,
  );
  const environment: NodeJS.ProcessEnv = { ...process.env, AGENT_OFFICE_DATA_DIR: data };
  environment.COPILOT_USAGE_DB_PATH = join(data, "missing-usage.db");
  environment.VSCODE_USAGE_TRACKING = "false";
  for (const key of [
    "HOST",
    "PORT",
    "WEB_PORT",
    "AGENT_PROVIDER",
    "AGENT_OFFICE_HOOK_TOKEN",
    "DATABASE_URL",
    "NODE_ENV",
  ]) {
    delete environment[key];
  }
  const prepared = spawnSync(
    process.execPath,
    [join(root, "scripts", "manage-installation.mjs"), "prepare"],
    { env: environment, encoding: "utf8" },
  );
  expect(prepared.status, prepared.stderr).toBe(0);
  expect(
    JSON.parse(await readFile(join(root, ".agent-office", "installation.json"), "utf8"))
      .installationRoot,
  ).toBe(root);
  const migration = spawnSync(
    process.execPath,
    [
      join(sourceRoot, "node_modules", "prisma", "build", "index.js"),
      "migrate",
      "deploy",
      "--schema",
      join(sourceRoot, "apps", "server", "prisma", "schema.prisma"),
    ],
    {
      env: { ...environment, DATABASE_URL: `file:${join(data, "dev.db").replaceAll("\\", "/")}` },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  expect(migration.status, migration.stderr).toBe(0);
  return { root, data, environment, port };
}

describe.skipIf(process.platform !== "win32" || process.env.AGENT_OFFICE_INSTALL_TEST !== "true")(
  "Windows production launcher",
  () => {
    it("verifies the migrated database, API and dashboard then stops its smoke-test server", async () => {
      const { root: originalRoot, data, environment, port } = await fixture();
      const root = `${originalRoot} relocated`;
      await rename(originalRoot, root);
      await prepareInstallation(root, environment);
      const manifest = JSON.parse(
        await readFile(join(root, ".agent-office", "installation.json"), "utf8"),
      );
      expect(manifest.dataDirectory).toBe(data);
      expect(manifest.installationRoot).toBe(root);
      const result = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          join(root, "scripts", "Launch-AgentOffice.ps1"),
          "-SmokeTest",
          "-NoBrowser",
        ],
        { env: environment, encoding: "utf8", timeout: 45_000 },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("Startup check passed");
      const completed = spawnSync(
        process.execPath,
        [join(root, "scripts", "manage-installation.mjs"), "complete"],
        { env: environment, encoding: "utf8" },
      );
      expect(completed.status, completed.stderr).toBe(0);
      expect(
        JSON.parse(await readFile(join(root, ".agent-office", "installation.json"), "utf8"))
          .initialized,
      ).toBe(true);
      await expect(fetch(`http://127.0.0.1:${port}/api/v1/health`)).rejects.toThrow();
      await expect(readFile(join(root, ".agent-office", "server.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }, 60_000);

    it("prints the actual server error when startup fails", async () => {
      const { root, data, environment } = await fixture();
      await writeFile(
        join(data, ".env"),
        (await readFile(join(data, ".env"), "utf8")).replace(
          "AGENT_OFFICE_HOOK_TOKEN=",
          "AGENT_OFFICE_HOOK_TOKEN=invalid",
        ),
      );
      const result = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          join(root, "scripts", "Launch-AgentOffice.ps1"),
          "-SmokeTest",
          "-NoBrowser",
        ],
        { env: environment, encoding: "utf8", timeout: 45_000 },
      );
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain("Invalid environment configuration: AGENT_OFFICE_HOOK_TOKEN");
    }, 60_000);

    it("registers an owned shortcut, launches in the background, and disables without stopping the server", async () => {
      const { root, environment, port } = await fixture();
      const startup = join(directory!, "isolated Startup");
      await mkdir(startup);
      const manage = (action: string, appRoot = root, share = false) =>
        spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            join(appRoot, "scripts", "Manage-Autostart.ps1"),
            "-Action",
            action,
            "-StartupDirectory",
            startup,
            ...(share ? ["-Share"] : []),
          ],
          { env: environment, encoding: "utf8", timeout: 45_000 },
        );
      const shortcut = join(startup, "Copilot Agent Office.lnk");
      const enable = manage("Enable");
      expect(enable.status, enable.stdout + enable.stderr).toBe(0);
      expect(manage("Enable").stdout).toContain("already enabled");
      const readShortcut = () => {
        const probe = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_SHORTCUT); $s | Select-Object TargetPath,Arguments,WorkingDirectory | ConvertTo-Json -Compress",
          ],
          { env: { ...environment, TEST_SHORTCUT: shortcut }, encoding: "utf8" },
        );
        expect(probe.status, probe.stderr).toBe(0);
        return JSON.parse(probe.stdout) as {
          TargetPath: string;
          Arguments: string;
          WorkingDirectory: string;
        };
      };
      const spec = readShortcut();
      expect(spec.TargetPath.toLowerCase()).toMatch(/powershell\.exe$/);
      expect(spec.Arguments).toContain(
        `-File "${join(root, "scripts", "Start-AgentOfficeAutostart.ps1")}"`,
      );
      expect(spec.WorkingDirectory).toBe(root);

      const shared = manage("Enable", root, true);
      expect(shared.status, shared.stdout + shared.stderr).toBe(0);
      expect(readShortcut().Arguments).toBe(`${spec.Arguments} -Share`);
      expect(manage("Enable", root, true).stdout).toContain("already enabled");
      expect(manage("Enable").status).toBe(0);
      expect(readShortcut().Arguments).toBe(spec.Arguments);

      try {
        const run = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "$s = New-Object -ComObject WScript.Shell; exit $s.Run(('\"' + $env:TEST_SHORTCUT + '\"'), 0, $false)",
          ],
          { env: { ...environment, TEST_SHORTCUT: shortcut }, stdio: "ignore", timeout: 10_000 },
        );
        expect(run.status).toBe(0);
        let health: { data?: { application?: string } } | undefined;
        for (let attempt = 0; attempt < 60 && !health; attempt++) {
          try {
            health = await fetch(`http://127.0.0.1:${port}/api/v1/health`).then((r) => r.json());
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
        expect(health?.data?.application).toBe("copilot-agent-office");
        let log = "";
        for (let attempt = 0; attempt < 30 && !log.includes("Agent Office is running"); attempt++) {
          log = await readFile(join(root, ".agent-office", "autostart.log"), "utf8");
          if (!log.includes("Agent Office is running"))
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        expect(log).toContain("Agent Office is running");
        expect(manage("Enable", root, true).status).toBe(0);
        expect(manage("Disable").status).toBe(0);
        expect((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).ok).toBe(true);
        expect(manage("Disable").stdout).toContain("not enabled");
        await expect(readFile(shortcut)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        const stop = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            join(root, "scripts", "Stop-AgentOffice.ps1"),
          ],
          { env: environment, encoding: "utf8", timeout: 30_000 },
        );
        expect(stop.status, stop.stdout + stop.stderr).toBe(0);
      }
    }, 90_000);

    it("passes shared mode through the sign-in launcher without changing settings", async () => {
      directory = await mkdtemp(join(tmpdir(), "agent-office-autostart-"));
      const scripts = join(directory, "scripts");
      await mkdir(scripts);
      await cp(
        join(sourceRoot, "scripts", "Start-AgentOfficeAutostart.ps1"),
        join(scripts, "Start-AgentOfficeAutostart.ps1"),
      );
      await writeFile(
        join(scripts, "Launch-AgentOffice.ps1"),
        "param([switch]$NoBrowser, [switch]$Share)\n" +
          "if (-not $NoBrowser -or -not $Share) { exit 1 }\n" +
          "Write-Output 'Shared launch received'\n",
      );
      const result = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          join(scripts, "Start-AgentOfficeAutostart.ps1"),
          "-Share",
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(await readFile(join(directory, ".agent-office", "autostart.log"), "utf8")).toContain(
        "Shared launch received",
      );
    });

    it("switches an owned startup shortcut between configured and shared modes", async () => {
      directory = await mkdtemp(join(tmpdir(), "agent-office-shortcut-"));
      const startup = directory;
      const shortcut = join(startup, "Copilot Agent Office.lnk");
      const run = (action: string, share = false) =>
        spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            ". $env:TEST_SCRIPT; Set-OfficeAutostart $env:TEST_ACTION $env:TEST_ROOT $env:TEST_STARTUP -Share:($env:TEST_SHARE -eq 'true')",
          ],
          {
            env: {
              ...process.env,
              TEST_SCRIPT: join(sourceRoot, "scripts", "Office-Autostart.ps1"),
              TEST_ACTION: action,
              TEST_ROOT: sourceRoot,
              TEST_STARTUP: startup,
              TEST_SHARE: String(share),
            },
            encoding: "utf8",
          },
        );
      const argumentsOf = () => {
        const probe = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "(New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_SHORTCUT).Arguments",
          ],
          { env: { ...process.env, TEST_SHORTCUT: shortcut }, encoding: "utf8" },
        );
        expect(probe.status, probe.stderr).toBe(0);
        return probe.stdout.trim();
      };
      expect(run("Enable").status).toBe(0);
      const local = argumentsOf();
      expect(run("Enable", true).status).toBe(0);
      expect(argumentsOf()).toBe(`${local} -Share`);
      expect(run("Enable").status).toBe(0);
      expect(argumentsOf()).toBe(local);
      expect(run("Enable", true).status).toBe(0);
      expect(run("Disable").status).toBe(0);
      await expect(readFile(shortcut)).rejects.toMatchObject({ code: "ENOENT" });
    }, 60_000);

    it("preserves a startup shortcut owned by another installation", async () => {
      const { root, environment } = await fixture();
      const startup = join(directory!, "isolated Startup");
      await mkdir(startup);
      const path = join(startup, "Copilot Agent Office.lnk");
      const create = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_SHORTCUT); $s.TargetPath = $env:ComSpec; $s.Save()",
        ],
        { env: { ...environment, TEST_SHORTCUT: path }, encoding: "utf8" },
      );
      expect(create.status, create.stderr).toBe(0);
      const original = await readFile(path);
      for (const [action, share] of [
        ["Enable", false],
        ["Enable", true],
        ["Disable", false],
      ] as const) {
        const result = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            join(root, "scripts", "Manage-Autostart.ps1"),
            "-Action",
            action,
            "-StartupDirectory",
            startup,
            ...(share ? ["-Share"] : []),
          ],
          { env: environment, encoding: "utf8", timeout: 45_000 },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("another installation");
        expect(await readFile(path)).toEqual(original);
      }
    }, 60_000);

    it("records launch failures in the autostart log", async () => {
      const { root, data, environment } = await fixture();
      await writeFile(
        join(data, ".env"),
        (await readFile(join(data, ".env"), "utf8")).replace(
          "AGENT_OFFICE_HOOK_TOKEN=",
          "AGENT_OFFICE_HOOK_TOKEN=invalid",
        ),
      );
      const result = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          join(root, "scripts", "Start-AgentOfficeAutostart.ps1"),
        ],
        { env: environment, encoding: "utf8", timeout: 45_000 },
      );
      expect(result.status).toBe(1);
      const log = await readFile(join(root, ".agent-office", "autostart.log"), "utf8");
      expect(log).toContain("Invalid environment configuration");
      expect(log).toContain("Autostart failed");
    }, 60_000);
  },
);
