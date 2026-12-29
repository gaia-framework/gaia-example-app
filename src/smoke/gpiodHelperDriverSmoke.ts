import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GpiodHelperDriver } from "@gaia-framework/raspberry-pi-runtime/testing";

async function main() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gaia-gpio-helper-smoke-"));
  const helperPath = path.join(tempDir, "fake-gpiod-helper.mjs");
  const logPath = path.join(tempDir, "commands.jsonl");

  await fs.writeFile(helperPath, fakeHelperSource(), { mode: 0o700 });

  const driver = new GpiodHelperDriver({
    chip: "gpiochip-smoke",
    outputLines: [17],
    inputLines: [18],
    helperPath,
    pythonExecutable: process.execPath,
  });

  await driver.initialize();
  await driver.setOutput(17, true);
  await driver.setOutput(17, false);
  const inputValue = await driver.readInput(18);
  if (inputValue !== true) {
    throw new Error("Fake GPIO helper did not return the expected input value");
  }
  await driver.dispose();

  const commands = (await fs.readFile(logPath, "utf8"))
    .trim()
    .split(/\r?\n/)
    .map(line => JSON.parse(line));

  if (!commands.some(command => command.command === "set" && command.line === 17 && command.value === true)) {
    throw new Error(`Fake GPIO helper did not receive set true command: ${JSON.stringify(commands)}`);
  }

  if (!commands.some(command => command.command === "set" && command.line === 17 && command.value === false)) {
    throw new Error(`Fake GPIO helper did not receive set false command: ${JSON.stringify(commands)}`);
  }

  if (!commands.some(command => command.command === "read" && command.line === 18)) {
    throw new Error(`Fake GPIO helper did not receive read command: ${JSON.stringify(commands)}`);
  }

  if (!commands.some(command => command.command === "close")) {
    throw new Error(`Fake GPIO helper did not receive close command: ${JSON.stringify(commands)}`);
  }

  console.log("GPIO helper driver smoke test passed");
}

function fakeHelperSource(): string {
  return [
    "#!/usr/bin/env node",
    "import fs from \"node:fs\";",
    "import path from \"node:path\";",
    "import readline from \"node:readline\";",
    "import { fileURLToPath } from \"node:url\";",
    "",
    "const logPath = path.join(path.dirname(fileURLToPath(import.meta.url)), \"commands.jsonl\");",
    "",
    "function write(message) {",
    String.raw`  process.stdout.write(JSON.stringify(message) + "\n");`,
    "}",
    "",
    "write({ type: \"ready\", chip: \"gpiochip-smoke\", outputLines: [17], inputLines: [18] });",
    "",
    "const reader = readline.createInterface({ input: process.stdin });",
    "reader.on(\"line\", line => {",
    "  const message = JSON.parse(line);",
    String.raw`  fs.appendFileSync(logPath, JSON.stringify(message) + "\n");`,
    "  write({ id: message.id, ok: true, value: message.command === \"read\" ? true : undefined });",
    "  if (message.command === \"close\") process.exit(0);",
    "});",
    "",
  ].join("\n");
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
